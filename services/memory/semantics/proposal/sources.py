"""The named sources of a proposal request, and what the model is given from
them (Assertions REQ-04).

A source is one of two kinds, named in the request:

``{"artifactId": "<canonical id>"}``
    A typed library document with a current extraction. Typed, as the
    semantic layer holds it: the document's node is an ``aig:Document``
    (Document Declarations REQ-03). Its text is the extraction record's text,
    one block named by the file's original filename (or, when two named
    files share one, by the name and the canonical id), numbered from 1 as
    every deriver numbers lines. Its entities are the sections and items
    Specification Semantics derived from it (``aig:inDocument``), each with
    its identity and title.
``{"workItemId": "<id>"}``
    A work item the record graph holds. Its text is two fields of Core's
    full read of it, ``display_name`` and ``description``, each one block
    named ``work-item/<id>/<field>`` (a field without text is left out). Its
    entity is the work item itself.

Anything else is refused ``invalid-source``, naming it: an untyped or unknown
document, a work item the layer does not hold, a document with no current
extraction, a kind that is not one of the two.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass
from typing import Optional

from pyoxigraph import NamedNode

from extraction.models import OUTCOME_EXTRACTED, ExtractionRecord

from ..assertions import evidence as ev
from ..assertions.record import Refused
from ..declarations.derive import DOCUMENT, artifact_node
from ..records.names import IDENTITY as RECORD_IDENTITY
from ..records.names import WORK_ITEM, work_item_node
from ..specifications.derive import IDENTITY, IN_DOCUMENT, LINE, TITLE
from ..vocabulary import RDF_TYPE, SEMANTICS

INVALID_SOURCE = 'invalid-source'
SOURCE_UNAVAILABLE = 'source-unavailable'
WORK_ITEM_FIELDS = ('display_name', 'description')
_SERVED = SEMANTICS + 'graph:'


@dataclass(frozen=True)
class Entity:
    iri: str
    identity: str
    title: str


@dataclass
class Block:
    """One source text the model is given: its name in the prompt, its lines,
    and the evidence reference (without lines) a piece of evidence in it
    becomes."""
    name: str
    lines: list[str]
    reference: dict


@dataclass
class Resolved:
    blocks: list[Block]
    entities: list[Entity]
    sources: list[dict]


def _served(store, subject, predicate, obj) -> list:
    return [q for q in store.quads_for_pattern(subject, predicate, obj, None)
            if isinstance(q.graph_name, NamedNode) and q.graph_name.value.startswith(_SERVED)]


def _literal(store, node, predicate) -> Optional[str]:
    for q in _served(store, node, predicate, None):
        return q.object.value
    return None


def _refuse(raw, why: str) -> Refused:
    return Refused(422, INVALID_SOURCE, f'{raw!r} is not a source: {why}', {'source': raw})


def resolve(store, named: list) -> Resolved:
    """The blocks, entities and run-record sources for ``named``. Raises
    ``Refused`` for a source that is not one."""
    blocks: list[Block] = []
    entities: list[Entity] = []
    sources: list[dict] = []
    seen: set[str] = set()
    for raw in named:
        if not isinstance(raw, dict) or set(raw) not in ({'artifactId'}, {'workItemId'}):
            raise _refuse(raw, 'a source is {"artifactId": ...} (a typed library document) or '
                               '{"workItemId": ...} (a work item)')
        if 'artifactId' in raw:
            found = _library(store, raw)
        else:
            found = _work_item(store, raw)
        if found.key in seen:
            raise Refused(400, 'invalid-request', f'sources: {raw!r} is named twice', {'source': raw})
        seen.add(found.key)
        taken = {b.name for b in blocks}
        for block in found.blocks:
            if block.name in taken:    # two named files with one original filename
                block.name = f'{block.name} ({found.key})'
            taken.add(block.name)
        blocks += found.blocks
        entities += found.entities
        sources.append(found.record)
    return Resolved(blocks, entities, sources)


@dataclass
class _Found:
    key: str
    blocks: list[Block]
    entities: list[Entity]
    record: dict


def _library(store, raw: dict) -> _Found:
    try:
        artifact = str(uuid.UUID(str(raw['artifactId'])))
    except ValueError:
        raise _refuse(raw, f'{raw["artifactId"]!r} is not an artifact\'s canonical id') from None
    node = artifact_node(artifact)
    if not _served(store, node, RDF_TYPE, DOCUMENT):
        raise _refuse(raw, f'artifact {artifact} is not a typed library document: Core has not typed it, or the '
                           'semantic layer holds no such document')
    extraction = ExtractionRecord.objects.filter(artifact_id=artifact).first()
    if extraction is None or extraction.outcome != OUTCOME_EXTRACTED:
        raise _refuse(raw, f'artifact {artifact} has no current extraction')
    lines = ev.text_lines(extraction.text or '')
    entities = []
    for quad in _served(store, None, IN_DOCUMENT, node):
        subject = quad.subject
        line = _literal(store, subject, LINE)
        entities.append((int(line) if line and line.isdigit() else 0, Entity(
            subject.value, _literal(store, subject, IDENTITY) or subject.value,
            _literal(store, subject, TITLE) or '')))
    entities = [e for _, e in sorted(entities, key=lambda pair: (pair[0], pair[1].iri))]
    name = extraction.original_filename or artifact
    block = Block(name, lines, {'artifactId': artifact})
    record = {'kind': 'library', 'name': name, 'artifactId': artifact,
              'sourceUpdatedAt': extraction.source_updated_at.isoformat(),
              'sourceSha256': extraction.source_sha256, 'lines': len(lines),
              'entities': [e.identity for e in entities]}
    return _Found(artifact, [block], entities, record)


def _work_item(store, raw: dict) -> _Found:
    work_item = raw['workItemId']
    if not isinstance(work_item, str) or not work_item:
        raise _refuse(raw, 'a work item\'s id is a non-empty string')
    node = work_item_node(work_item)
    if not _served(store, node, RDF_TYPE, WORK_ITEM):
        raise _refuse(raw, f'the semantic layer holds no work item {work_item}')
    blocks, fields, title = [], [], ''
    for name in WORK_ITEM_FIELDS:
        reference = {'owner': 'core', 'recordClass': 'work_item', 'recordId': work_item, 'recordField': name}
        try:
            text = ev.record_text(reference)
        except ev.Unresolved as err:
            raise _refuse(raw, str(err)) from None
        except ev.Unavailable as err:
            raise Refused(503, SOURCE_UNAVAILABLE, f'work item {work_item} could not be read: {err}',
                          {'source': raw}) from None
        # A field Core holds as null reads back as the text "null".
        if not text.strip() or text == 'null':
            continue
        blocks.append(Block(f'work-item/{work_item}/{name}', ev.text_lines(text), reference))
        fields.append(name)
        if name == 'display_name':
            title = text.splitlines()[0]
    if not blocks:
        raise _refuse(raw, f'work item {work_item} has no text')
    entity = Entity(node.value, _literal(store, node, RECORD_IDENTITY) or work_item, title)
    record = {'kind': 'work-item', 'workItemId': work_item, 'owner': 'core', 'recordClass': 'work_item',
              'fields': fields, 'entities': [entity.identity]}
    return _Found(f'work-item:{work_item}', blocks, [entity], record)
