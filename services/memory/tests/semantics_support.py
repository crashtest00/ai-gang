"""Shared helpers for the semantic layer's tests (test_semantics_*.py).

The production registry has no document deriver or resolver of its own yet:
Document Declarations and Specification Semantics register theirs. These
tests therefore run the real driver, store, loader, inference and SHACL
validation with a small test deriver and resolver that read the profile's
recognition declarations, as the fixed parsers will:

- ``HeaderDeriver`` records a document's type (``aig:Document``), its
  identifier, title and target version where the profile's recognition says
  they are carried, and keeps each ``Cites: <identifier>`` line as an
  internal statement for the resolver.
- ``CitationResolver`` resolves each kept citation against the documents
  currently derived, as a ``aig:cites`` relation between documents.

Documents are written as V6's extraction records, which the driver follows.
"""

from __future__ import annotations

import gc
import re
import uuid
from datetime import datetime, timedelta, timezone as dt_timezone
from pathlib import Path

from pyoxigraph import Literal, NamedNode

from extraction.models import OUTCOME_EXTRACTED, OUTCOME_FAILED, ExtractionRecord
from semantics import driver
from semantics.derivation import Derivation, Registry, SourceReference, Statement
from semantics.vocabulary import AIG, RDF_TYPE

AIG_DOCUMENT = NamedNode(AIG + 'Document')
AIG_CITES = NamedNode(AIG + 'cites')
AIG_IDENTIFIER = NamedNode(AIG + 'documentIdentifier')
AIG_TITLE = NamedNode(AIG + 'title')
AIG_TARGET_VERSION = NamedNode(AIG + 'targetVersion')
RAW_CITATION = NamedNode('urn:test:rawCitation')

PREFIXES = '''@prefix aig: <urn:vertair:ontology:> .
@prefix rec: <urn:vertair:recognition:> .
@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
@prefix owl: <http://www.w3.org/2002/07/owl#> .
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
@prefix dcterms: <http://purl.org/dc/terms/> .
'''

# A test profile's recognition: Vertair's conventions.
RECOGNITION = '''
aig:recognition a rec:Recognition ;
    rec:identifierField "Document ID" ;
    rec:titleSource rec:FirstLevelOneHeading ;
    rec:targetVersionField "Target version" .
'''

BASE = PREFIXES + '''
aig:Document a owl:Class .
aig:cites a owl:ObjectProperty .
''' + RECOGNITION

STAMP = datetime(2026, 12, 1, 9, 0, tzinfo=dt_timezone.utc)


def write_profile(directory: Path, **files: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    for name, text in files.items():
        (directory / f'{name}.ttl').write_text(text)
    return directory


def document(identifier=None, title=None, version=None, cites=(), field='Document ID') -> str:
    lines = [f'# {title}' if title else '# ', '', '| Field | Value |', '| --- | --- |']
    if identifier:
        lines.append(f'| {field} | {identifier} |')
    if version:
        lines.append(f'| Target version | {version} |')
    lines.append('')
    lines += [f'Cites: {c}' for c in cites]
    return '\n'.join(lines) + '\n'


def record(artifact_id: str, text: str, *, updated_at=None, outcome=OUTCOME_EXTRACTED, filename='doc.md'):
    updated_at = updated_at or STAMP
    values = dict(source_updated_at=updated_at, source_sha256=('f' * 64), outcome=outcome, format='text/markdown',
                  text=text if outcome == OUTCOME_EXTRACTED else None,
                  failure_reason=None if outcome == OUTCOME_EXTRACTED else 'unreadable',
                  original_filename=filename, extracted_at=updated_at)
    if outcome == OUTCOME_FAILED:
        values['format'] = None
    ExtractionRecord.objects.update_or_create(artifact_id=artifact_id, defaults=values)
    return artifact_id


def new_id() -> str:
    return str(uuid.uuid4())


def later(minutes=1):
    return STAMP + timedelta(minutes=minutes)


def doc_iri(artifact_id: str) -> NamedNode:
    return NamedNode(f'urn:vertair:artifact:{artifact_id}')


class HeaderDeriver:
    name = 'test-header'

    def __init__(self):
        self.calls = []

    def context(self, artifact_ids):
        return {}

    def derive(self, document, profile) -> Derivation:
        self.calls.append(document.artifact_id)
        recognition = profile.recognition
        node = doc_iri(document.artifact_id)
        out = Derivation()

        def ref(line):
            return SourceReference(document.artifact_id, document.updated_at, document.sha256, line, line)

        lines = document.text.split('\n')
        out.statements.append(Statement(node, RDF_TYPE, AIG_DOCUMENT, ref(1)))
        fields = {}
        for number, line in enumerate(lines, start=1):
            row = re.match(r'^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|$', line)
            if row and row.group(1) not in ('Field', '---'):
                fields.setdefault(row.group(1), (row.group(2), number))
            heading = re.match(r'^# (.+)$', line)
            if heading and recognition.title_from_first_heading and 'title' not in fields:
                fields['title'] = (heading.group(1).strip(), number)
            cite = re.match(r'^Cites: (\S+)$', line)
            if cite:
                out.internal.append(Statement(node, RAW_CITATION, Literal(cite.group(1)), ref(number)))
        for key, predicate in ((recognition.identifier_field, AIG_IDENTIFIER),
                               (recognition.title_field or ('title' if recognition.title_from_first_heading
                                                            else None), AIG_TITLE),
                               (recognition.target_version_field, AIG_TARGET_VERSION)):
            if key and key in fields and fields[key][0]:
                value, number = fields[key]
                out.statements.append(Statement(node, predicate, Literal(value), ref(number)))
        return out


class CitationResolver:
    name = 'test-cites'

    def __init__(self):
        self.runs = 0

    def resolve(self, view, profile) -> Derivation:
        self.runs += 1
        by_identifier = {}
        for st in view.statements(AIG_IDENTIFIER):
            by_identifier.setdefault(st.object.value, []).append(st.subject)
        out = Derivation()
        for st in view.statements(RAW_CITATION, internal=True):
            for target in by_identifier.get(st.object.value, []):
                out.statements.append(Statement(st.subject, AIG_CITES, target, st.source))
        return out


def make_registry(resolver=True) -> Registry:
    registry = Registry()
    registry.register_document_deriver(HeaderDeriver())
    if resolver:
        registry.register_resolver(CitationResolver())
    return registry


def open_semantics(store_path: Path, profile_dir, registry, **kwargs):
    return driver.open_store(store_path, profile_dir, registry, **kwargs)


def close(semantics) -> None:
    """Release the store's lock, as a stopped process does."""
    semantics.store.flush()
    del semantics.store
    gc.collect()


def select(store, query: str) -> list[dict]:
    rows = []
    result = store.query(query, use_default_graph_as_union=True)
    variables = [v.value for v in result.variables]
    for solution in result:
        rows.append({name: (solution[name].value if solution[name] is not None else None) for name in variables})
    return rows


def statements(store) -> set:
    """Every served statement, as (subject, predicate, object) strings."""
    return {(str(q.subject), str(q.predicate), str(q.object)) for q in store
            if q.graph_name.value.startswith('urn:vertair:semantics:graph:')}


def dataset(store) -> set:
    """Everything in the store: every quad, graph names included."""
    return {(str(q.subject), str(q.predicate), str(q.object), str(q.graph_name)) for q in store}


def has(store, s, p, o) -> bool:
    return (str(s), str(p), str(o)) in statements(store)


def sources_of(store, s, p, o) -> set:
    """The source references a statement carries: (artifact, first line)
    pairs, over every graph it is in."""
    query = f'''
        PREFIX aig: <urn:vertair:ontology:>
        SELECT ?artifact ?line WHERE {{
          GRAPH ?g {{ {s} {p} {o} }}
          ?g aig:sourceReference ?r .
          ?r aig:artifactId ?artifact .
          OPTIONAL {{ ?r aig:lineStart ?line }}
        }}'''
    return {(row['artifact'], int(row['line']) if row['line'] else None) for row in select(store, query)}
