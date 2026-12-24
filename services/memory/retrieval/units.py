"""From what a relation reaches to passages of V6's index (Semantic
Retrieval REQ-03).

- **A specification entity** (a document, section or item) becomes the units
  of its artifact that overlap its span: from its own line to the line before
  the next entity of the document that is not under it, or to the document's
  end. ``related.rq`` returns the entity's line and that next entity's line
  (``?spanNext``), read from the same lines and parents.
- **A statement** becomes the units of its source reference's artifact that
  hold the reference's lines: a citation's, or a promoted fact's evidence. A
  record-location evidence becomes that record's units.
- **A record entity** becomes the units whose reference carries the record's
  id: a work item its ``work_item`` units (not its comments' or delivery
  artifacts', which also carry its id), a comment, A2A message or session the
  units with its ``commentId``, ``messageId`` or ``sessionId``, a delivery
  artifact the units whose ``deliveryArtifactId`` is a row one of its
  ``aig:produced`` statements was read from. An A2A Task, and a claim, become
  no units.

**The stamp check.** A library or specification unit carries the stamp of
the extraction it was cut from (``stamp.updatedAt``, ``stamp.sha256``), and a
statement's source reference the stamp it was derived from
(``sourceUpdatedAt``, ``sourceSha256``). They are compared as instants and
digests, not as strings. When they differ, the index and the semantic layer
were derived from different extractions: no unit of the artifact is selected
through that relation, and the mismatch is reported (``Mapped.mismatched``).
A promoted fact's evidence is the exception: it keeps the stamp it was
promoted against, and is matched by its lines in the current units, since
evidence whose text changed is not followed (``related.rq``, REQ-09 of
Assertions).

Only current ``project`` units are selected (REQ-10; Corpus Indexing REQ-04).
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import Optional

from django.db import connection

from index.models import (CLASS_A2A, CLASS_COMMENT, CLASS_DELIVERY, CLASS_LIBRARY, CLASS_SESSION,
                          CLASS_SPECIFICATION, CLASS_WORK_ITEM, SCOPE_PROJECT)

AIG = 'urn:vertair:ontology:'
SPEC_TYPES = {AIG + 'Document', AIG + 'Section', AIG + 'Item'}
DELIVERY_TYPES = {AIG + 'PullRequest', AIG + 'Commit', AIG + 'CIBuild', AIG + 'Deployment'}
_ARTIFACT_ROW = re.compile(r'#artifacts\[([^\]]+)\]$')
_FIELD_ID = re.compile(r'^(comments|artifacts|messages)\[([^\]]+)\]')


@dataclass
class Mapped:
    """Units selected, in their source's order, and the artifacts whose
    stamps did not match."""
    units: list = field(default_factory=list)
    mismatched: set = field(default_factory=set)


def same_instant(a, b) -> bool:
    try:
        return datetime.fromisoformat(str(a)) == datetime.fromisoformat(str(b))
    except ValueError:
        return False


def _stamp_matches(reference: dict, updated_at, sha256) -> bool:
    stamp = reference.get('stamp') or {}
    return (updated_at is not None and same_instant(stamp.get('updatedAt'), updated_at)
            and (sha256 is None or stamp.get('sha256') == sha256))


def _select(where: str, args: list) -> list:
    sql = ('SELECT id, source_class, reference FROM index_unit WHERE current AND scope = %s AND '
           + where + ' ORDER BY position, id')
    with connection.cursor() as cur:
        cur.execute(sql, [SCOPE_PROJECT] + args)
        return [(row[0], row[1], json.loads(row[2]) if isinstance(row[2], str) else row[2])
                for row in cur.fetchall()]


def _document_units(artifact: str, first: int, last: Optional[int], stamp: Optional[tuple]) -> Mapped:
    """The artifact's units overlapping lines ``first``..``last`` (``last``
    None: to the end), checked against ``stamp`` (``(updatedAt, sha256)``)
    unless it is None."""
    where = "source_class IN (%s, %s) AND reference->>'artifactId' = %s AND (reference->>'lineEnd')::int >= %s"
    args = [CLASS_LIBRARY, CLASS_SPECIFICATION, artifact, first]
    if last is not None:
        where += " AND (reference->>'lineStart')::int <= %s"
        args.append(last)
    out = Mapped()
    for unit_id, _, reference in _select(where, args):
        if stamp is not None and not _stamp_matches(reference, *stamp):
            out.mismatched.add(artifact)
            continue
        out.units.append(unit_id)
    if out.mismatched:
        out.units = []
    return out


def _record_units(source_class: str, key: str, value: str) -> Mapped:
    if source_class == CLASS_WORK_ITEM:
        rows = _select('source_class = %s AND work_item_id::text = %s', [source_class, value])
    else:
        rows = _select(f"source_class = %s AND reference->>'{key}' = %s", [source_class, value])
    return Mapped(units=[r[0] for r in rows])


def of_entity(types: set, identity: Optional[str], line: Optional[int], span_next: Optional[int],
              artifact: Optional[str], updated_at, sha256, produced: set) -> Mapped:
    """The units an entity becomes."""
    if types & SPEC_TYPES:
        if not artifact or line is None:
            return Mapped()
        return _document_units(artifact, line, span_next - 1 if span_next is not None else None,
                               (updated_at, sha256))
    if AIG + 'WorkItem' in types and identity:
        return _record_units(CLASS_WORK_ITEM, 'workItemId', identity)
    if AIG + 'Comment' in types and identity:
        return _record_units(CLASS_COMMENT, 'commentId', identity)
    if AIG + 'A2AMessage' in types and identity:
        return _record_units(CLASS_A2A, 'messageId', identity)
    if AIG + 'Session' in types and identity:
        return _record_units(CLASS_SESSION, 'sessionId', identity)
    if types & DELIVERY_TYPES:
        out = Mapped()
        for record in sorted(produced):
            found = _ARTIFACT_ROW.search(record)
            if found:
                out.units += [u for u in _record_units(CLASS_DELIVERY, 'deliveryArtifactId', found.group(1)).units
                              if u not in out.units]
        return out
    return Mapped()


def of_statement(source: dict, *, evidence: bool) -> Mapped:
    """The units a statement becomes, from its source reference: a
    citation's (stamp-checked) or a promoted fact's evidence (matched by
    its lines)."""
    if source.get('artifactId') and source.get('lineStart') is not None:
        stamp = None if evidence else (source.get('sourceUpdatedAt'), source.get('sourceSha256'))
        return _document_units(source['artifactId'], int(source['lineStart']),
                               int(source.get('lineEnd') or source['lineStart']), stamp)
    if evidence and source.get('recordClass') and source.get('recordId'):
        return _record_location(source['recordClass'], source['recordId'], source.get('recordField') or '')
    return Mapped()


def _record_location(record_class: str, record_id: str, record_field: str) -> Mapped:
    """A record-location evidence's units: the record its field names (a
    work item's comment or delivery artifact, a Task's message), or else the
    record's own."""
    found = _FIELD_ID.match(record_field)
    if record_class == 'work_item':
        if found and found.group(1) == 'comments':
            return _record_units(CLASS_COMMENT, 'commentId', found.group(2))
        if found and found.group(1) == 'artifacts':
            return _record_units(CLASS_DELIVERY, 'deliveryArtifactId', found.group(2))
        return _record_units(CLASS_WORK_ITEM, 'workItemId', record_id)
    if record_class == 'a2a_task':
        if found and found.group(1) == 'messages':
            return _record_units(CLASS_A2A, 'messageId', found.group(2))
        return _record_units(CLASS_A2A, 'taskId', record_id)
    if record_class == 'session':
        return _record_units(CLASS_SESSION, 'sessionId', record_id)
    return Mapped()
