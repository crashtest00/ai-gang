"""Core's document metadata, as Memory last read it (Document Declarations
REQ-01, REQ-04, REQ-08; Ontology Profile REQ-07).

Memory reads a document's type and supersession links from Core's artifact
record, over HTTP, as any client does (``GET /artifacts/<id>?record=true``,
``GET /artifacts/document-types`` and the listing ``GET /artifacts``); it
never connects to Core's database and never derives either from the file.

``CoreMetadata`` is what Memory last read: one entry per library file, and
Core's table of valid types. It is kept current two ways, and no other:

- **Catch-up** (``catch_up``): the table, the listing, and one record read
  for every file the listing names. It runs when ``memory-semantics``
  starts, so a notification missed during downtime cannot leave a type or a
  link stale (Ontology Profile REQ-07).
- **Notifications** (``events.MetadataConsumer``): one record read for the
  artifact an ``artifact.uploaded`` or ``artifact.metadata_changed`` event
  names, and a re-read of the table for ``document_type.changed``.

Each record read writes one ``ArtifactAccessLog`` row in Core
(``services/core/artifacts/readstore.py``); the listing writes none.
Nothing here polls Core or re-reads on a schedule.
"""

from __future__ import annotations

import json
import logging
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import datetime
from typing import Optional

from django.conf import settings

from extraction.core_client import CoreUnavailable, list_artifacts, parse_time

log = logging.getLogger('memory.semantics.declarations')

ACTOR = 'memory-semantics'
TIMEOUT_SECONDS = 30


@dataclass(frozen=True)
class DocumentType:
    """One row of Core's valid-types table (REQ-08)."""
    name: str
    template: str
    is_specification: bool


@dataclass(frozen=True)
class Link:
    """One supersession link on an artifact's record: ``id`` is the Core
    link record it was read from (REQ-07), ``other`` the artifact on its
    other end."""
    id: int
    other: str


@dataclass(frozen=True)
class ArtifactMeta:
    """What Memory reads from one artifact's Core record: its present
    ``updatedAt`` (the extraction's currency is judged against it), its type
    (None when untyped) and the links it holds as the superseding artifact."""
    artifact_id: str
    updated_at: datetime
    document_type: Optional[str]
    supersedes: tuple[Link, ...] = ()


class CoreReader:
    """Core's artifact reads, over HTTP. Raises ``CoreUnavailable`` when
    Core cannot be read."""

    def _get(self, path: str) -> Optional[dict]:
        request = urllib.request.Request(f'{settings.MEMORY_CORE_URL}{path}', headers={'X-Actor': ACTOR})
        try:
            with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as err:
            if err.code == 404:
                return None
            raise CoreUnavailable(f'read of {path}: HTTP {err.code}') from err
        except (urllib.error.URLError, OSError, ValueError) as err:
            raise CoreUnavailable(f'read of {path}: {err}') from err

    def document_types(self) -> list[DocumentType]:
        body = self._get('/artifacts/document-types')
        if body is None:
            raise CoreUnavailable('Core has no valid-types table to read')
        try:
            return [DocumentType(str(row['name']), str(row.get('template') or ''), bool(row['specificationType']))
                    for row in body['documentTypes']]
        except (KeyError, TypeError) as err:
            raise CoreUnavailable(f'the valid-types table is malformed: {err!r}') from err

    def artifact_ids(self) -> list[str]:
        return [artifact_id for artifact_id, _updated in list_artifacts()]

    def record(self, artifact_id: str) -> Optional[ArtifactMeta]:
        body = self._get(f'/artifacts/{artifact_id}?record=true')
        if body is None:
            return None
        try:
            return ArtifactMeta(
                artifact_id=str(body['id']), updated_at=parse_time(body['updatedAt']),
                document_type=body.get('documentType') or None,
                supersedes=tuple(Link(int(link['id']), str(link['artifactId']))
                                 for link in body.get('supersedes') or []))
        except (KeyError, TypeError, ValueError) as err:
            raise CoreUnavailable(f'the record of {artifact_id} is malformed: {err!r}') from err


class CoreMetadata:
    """The metadata Memory last read from Core. Safe to read from the
    derivation loop while the event consumer updates it."""

    def __init__(self, reader: Optional[CoreReader] = None):
        self.reader = reader or CoreReader()
        self._lock = threading.RLock()     # the fields below
        self._io = threading.RLock()       # a read and its application, in one order
        self._artifacts: dict[str, ArtifactMeta] = {}
        self._types: dict[str, DocumentType] = {}
        self.loaded = False

    def reset(self) -> None:
        with self._io, self._lock:
            self._artifacts, self._types, self.loaded = {}, {}, False

    # --- reading Core -----------------------------------------------------------

    def catch_up(self) -> dict:
        """Read the whole of Core's metadata: the types table, the listing,
        and one record per listed file (one ``ArtifactAccessLog`` row each).
        What the listing no longer names is dropped. Raises
        ``CoreUnavailable``; what was read stays, and ``loaded`` stays false
        until a pass completes."""
        with self._lock:
            before = set(self._artifacts)
        self.refresh_types()
        ids = self.reader.artifact_ids()
        for artifact_id in ids:
            self.refresh_artifact(artifact_id)
        with self._lock:
            # Only what was held before this pass: an artifact a notification
            # added meanwhile is not in a listing read earlier.
            for gone in before - set(ids):
                self._artifacts.pop(gone, None)
            self.loaded = True
            counts = {'artifacts': len(self._artifacts), 'types': len(self._types)}
        log.info('read Core\'s metadata: %(artifacts)s artifact(s), %(types)s type(s)', counts)
        return counts

    def refresh_artifact(self, artifact_id: str) -> None:
        """Read one artifact's record and take it as present; an artifact
        Core no longer has is dropped."""
        with self._io:
            meta = self.reader.record(artifact_id)
            with self._lock:
                if meta is None:
                    self._artifacts.pop(artifact_id, None)
                else:
                    self._artifacts[artifact_id] = meta
                missing = meta is not None and meta.document_type and meta.document_type not in self._types
            if missing:   # a type added since the table was read
                self.refresh_types()

    def refresh_types(self) -> None:
        with self._io:
            rows = self.reader.document_types()
            with self._lock:
                self._types = {row.name: row for row in rows}

    def ensure_loaded(self) -> None:
        """Read Core's metadata once if it never was. Derivation calls this,
        so a command that derives without ``run_semantics`` (a rebuild) never
        derives from nothing."""
        with self._io:
            if not self.loaded:
                self.catch_up()

    # --- what was read ----------------------------------------------------------

    def artifact(self, artifact_id: str) -> Optional[ArtifactMeta]:
        with self._lock:
            return self._artifacts.get(artifact_id)

    def artifacts(self) -> list[ArtifactMeta]:
        with self._lock:
            return list(self._artifacts.values())

    def types(self) -> dict[str, DocumentType]:
        with self._lock:
            return dict(self._types)

    def untyped_count(self) -> int:
        """The library files Core has no type for, as last read (REQ-03)."""
        with self._lock:
            return sum(1 for meta in self._artifacts.values() if meta.document_type is None)
