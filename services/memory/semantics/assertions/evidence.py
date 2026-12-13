"""Evidence references and their digests (Assertions REQ-02, REQ-07, REQ-09).

An evidence reference takes one of the two source-reference forms the
semantic layer already resolves:

``library``
    ``{"artifactId", "lineStart", "lineEnd"}``: a line range of a library
    file. Its text is the current extraction record's text at those lines
    (V6's ``ExtractionRecord``, lines split on ``\\n`` and numbered from 1, as
    every deriver numbers them). The location exists while the artifact's
    current extraction holds the range (build brief I-64); the reference
    keeps the stamp of the extraction its digest was taken from
    (``source_updated_at``, ``source_sha256``), so a re-upload that leaves the
    cited lines as they were leaves the evidence unchanged.
``record``
    ``{"owner", "recordClass", "recordId", "recordField"}``: a field of a
    record, read through its owner's direct read of that one record (Record
    Graph REQ-08): Core's work-item read with its full record
    (``core``/``work_item``), Core's A2A Task read (``core``/``a2a_task``), or
    memory-api's session manifest read (``memory``/``session``). The field is
    a path into the read's JSON body: names separated by ``.``, each optionally
    followed by ``[<id>]``, the element of that array whose ``id`` (or
    ``messageId``) is ``<id>``, as the record graph names a link record
    (``comments[<id>].body``). Its text is the value itself when it is a
    string, and otherwise its JSON (keys sorted). The location exists while
    the read returns the record and the path reaches a value.

``digest`` is the one function entry, promotion and the comparison use
(build brief I-08): the SHA-256, in hex, of the text's lines encoded as
UTF-8, each ending in ``\\n``.
"""

from __future__ import annotations

import hashlib
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Optional

from django.conf import settings

from extraction.models import OUTCOME_EXTRACTED, ExtractionRecord

ACTOR = 'memory-semantics'
TIMEOUT_SECONDS = 30

LIBRARY, RECORD = 'library', 'record'
# owner -> record class -> (base URL setting, the read's path for an id)
RECORD_READS = {
    'core': {
        'work_item': ('MEMORY_CORE_URL', '/work-items/{id}?full=true'),
        'a2a_task': ('MEMORY_CORE_URL', '/a2a/tasks/{id}'),
    },
    'memory': {
        'session': ('MEMORY_API_URL', '/sessions/{id}'),
    },
}
_STEP = re.compile(r'^([^.\[\]]+)(?:\[([^\[\]]+)\])?$')


class Unresolved(Exception):
    """The reference's location does not exist in its source's current
    state, or the reference is not one of the two forms."""


class Unavailable(Exception):
    """The source could not be read, so whether the location exists is not
    known."""


@dataclass(frozen=True)
class Location:
    """A reference as resolved now: its digest and, for a library file, the
    stamp of the extraction it was read from."""
    digest: str
    source_updated_at: Optional[datetime] = None
    source_sha256: Optional[str] = None


def digest(lines: list[str]) -> str:
    h = hashlib.sha256()
    for line in lines:
        h.update(line.encode('utf-8'))
        h.update(b'\n')
    return h.hexdigest()


def text_lines(text: str) -> list[str]:
    """A text's lines, numbered from 1 by position: a final line feed ends
    the last line and starts no new one."""
    lines = text.split('\n')
    if text.endswith('\n'):
        lines.pop()
    return lines


# --- reading a reference from a request --------------------------------------

def parse(raw) -> dict:
    """A reference as a request gives it, checked for its form. Raises
    ``Unresolved`` naming what is wrong."""
    if not isinstance(raw, dict):
        raise Unresolved('an evidence reference is an object')
    if 'artifactId' in raw:
        artifact, start, end = raw.get('artifactId'), raw.get('lineStart'), raw.get('lineEnd')
        try:
            artifact = str(uuid.UUID(str(artifact)))
        except ValueError:
            raise Unresolved(f'{artifact!r} is not an artifact\'s canonical id') from None
        if not all(isinstance(n, int) and not isinstance(n, bool) for n in (start, end)) or not 1 <= start <= end:
            raise Unresolved('lineStart and lineEnd are line numbers, from 1, with lineStart <= lineEnd')
        return {'kind': LIBRARY, 'artifactId': artifact, 'lineStart': start, 'lineEnd': end}
    owner, record_class = raw.get('owner'), raw.get('recordClass')
    record_id, field = raw.get('recordId'), raw.get('recordField')
    if not all(isinstance(v, str) and v for v in (owner, record_class, record_id, field)):
        raise Unresolved('an evidence reference names artifactId, lineStart and lineEnd, or owner, recordClass, '
                         'recordId and recordField')
    if record_class not in RECORD_READS.get(owner, {}):
        known = ', '.join(f'{o}/{c}' for o, classes in RECORD_READS.items() for c in classes)
        raise Unresolved(f'{owner}/{record_class} is not a record Memory reads ({known})')
    _steps(field)
    return {'kind': RECORD, 'owner': owner, 'recordClass': record_class, 'recordId': record_id,
            'recordField': field}


def _steps(field: str) -> list[tuple[str, Optional[str]]]:
    steps = []
    for part in field.split('.'):
        match = _STEP.match(part)
        if not match:
            raise Unresolved(f'{field!r} is not a field path (name, name[<id>], joined by ".")')
        steps.append((match.group(1), match.group(2)))
    return steps


# --- resolving a reference in its source's current state ---------------------

def resolve(reference: dict) -> Location:
    """The reference's location as its source holds it now. Raises
    ``Unresolved`` when it does not exist and ``Unavailable`` when the source
    cannot be read."""
    if reference['kind'] == LIBRARY:
        return _library(reference['artifactId'], reference['lineStart'], reference['lineEnd'])
    return Location(digest(text_lines(record_text(reference))))


def _library(artifact_id: str, start: int, end: int) -> Location:
    record = ExtractionRecord.objects.filter(artifact_id=artifact_id).first()
    if record is None or record.outcome != OUTCOME_EXTRACTED:
        raise Unresolved(f'artifact {artifact_id} has no current extraction')
    lines = text_lines(record.text or '')
    if end > len(lines):
        raise Unresolved(f'artifact {artifact_id}\'s current extraction has {len(lines)} line(s); '
                         f'lines {start}-{end} are not in it')
    return Location(digest(lines[start - 1:end]), record.source_updated_at, record.source_sha256)


def record_text(reference: dict) -> str:
    base_setting, path = RECORD_READS[reference['owner']][reference['recordClass']]
    url = getattr(settings, base_setting) + path.format(id=urllib.parse.quote(reference['recordId'], safe=''))
    request = urllib.request.Request(url, headers={'X-Actor': ACTOR})
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            body = json.loads(response.read())
    except urllib.error.HTTPError as err:
        if err.code in (404, 410):
            raise Unresolved(f'the owner holds no {reference["recordClass"]} {reference["recordId"]}') from None
        raise Unavailable(f'GET {url}: HTTP {err.code}') from None
    except (urllib.error.URLError, OSError, ValueError) as err:
        raise Unavailable(f'GET {url}: {err}') from None
    value = body
    for name, selected in _steps(reference['recordField']):
        if not isinstance(value, dict) or name not in value:
            raise Unresolved(f'{reference["recordClass"]} {reference["recordId"]} has no field '
                             f'{reference["recordField"]!r}')
        value = value[name]
        if selected is not None:
            found = [e for e in value if isinstance(e, dict) and selected in (str(e.get('id')), str(e.get('messageId')))] \
                if isinstance(value, list) else []
            if not found:
                raise Unresolved(f'{reference["recordClass"]} {reference["recordId"]} has no {name}[{selected}]')
            value = found[0]
    return value if isinstance(value, str) else json.dumps(value, sort_keys=True, ensure_ascii=False)
