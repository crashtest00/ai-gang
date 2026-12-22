"""Core's metadata notifications (Document Declarations REQ-01, REQ-04;
Ontology Profile REQ-07).

Core announces a change to a document's type, status or supersession links
as ``artifact.metadata_changed``, a change to a row of its valid-types table
as ``document_type.changed``, and an upload as ``artifact.uploaded``, all on
``vertair:artifacts:events`` (``services/core/artifacts/events.py``).
``memory-semantics`` reads that stream through a consumer group of its own,
``memory-semantics``; V6's two consumers skip the first two kinds
(``extraction/events.py`` acknowledges and skips an entry that is not an
upload).

An entry is acknowledged only after Core's metadata it names has been read
and applied, so an entry the consumer stopped on, or could not apply because
Core was unreachable, is read again from the group's pending list.

The group starts at the stream's end: what was announced before the group
existed is covered by ``CoreMetadata.catch_up``, which runs after the group
exists. A group created later than a catch-up (Redis was down at start)
therefore triggers one more catch-up before it reads.

This reads what happened; it is not a schedule. A change whose announcement
Redis itself lost before this consumer read it (Redis syncs its append-only
file once a second, so a hard crash can drop the last second's writes;
``services/redis/docker-compose.yml``) is not read here, and no re-read
repairs it short of the next catch-up. No deployed job trims the stream.
"""

from __future__ import annotations

import json
import logging
import uuid
from typing import Optional

import redis

from extraction.core_client import CoreUnavailable
from .core import CoreMetadata

log = logging.getLogger('memory.semantics.declarations')

STREAM = 'vertair:artifacts:events'
GROUP = 'memory-semantics'
ARTIFACT_EVENTS = ('artifact.uploaded', 'artifact.metadata_changed')
TYPE_EVENT = 'document_type.changed'


class MetadataConsumer:
    def __init__(self, core: CoreMetadata, url: str, consumer: str, *, stream: str = STREAM, group: str = GROUP):
        self.core = core
        self.client = redis.Redis.from_url(url, decode_responses=True)
        self.stream, self.group, self.consumer = stream, group, consumer
        self._backlog = True    # first drain this consumer's own unacknowledged entries
        self._group_ready = False

    def ensure_group(self) -> bool:
        """Create the group if it does not exist. True when this call
        created it."""
        if self._group_ready:
            return False
        created = True
        try:
            self.client.xgroup_create(self.stream, self.group, id='$', mkstream=True)
        except redis.ResponseError as err:
            if 'BUSYGROUP' not in str(err):
                raise
            created = False
        self._group_ready = True
        return created

    @staticmethod
    def _read(fields: dict) -> tuple[Optional[str], Optional[str]]:
        """What an entry names: ``(kind, artifact id)``; ``(None, None)``
        for an entry that names nothing Memory reads."""
        try:
            payload = json.loads(fields.get('data', '')).get('payload') or {}
            kind = payload.get('eventType')
            if kind in ARTIFACT_EVENTS:
                return kind, str(uuid.UUID(str(payload.get('artifactId'))))
            if kind == TYPE_EVENT:
                return kind, None
        except (ValueError, TypeError, AttributeError):
            pass
        return None, None

    def _read_entries(self, block_ms: int) -> list:
        response = self.client.xreadgroup(self.group, self.consumer, {self.stream: '0' if self._backlog else '>'},
                                          count=100,
                                          # BLOCK 0 would wait forever: no block at all instead.
                                          block=None if self._backlog or block_ms <= 0 else block_ms)
        return response[0][1] if response else []

    def poll(self, block_ms: int = 1000) -> int:
        """Read once (blocking up to ``block_ms``), apply what the entries
        name, and acknowledge them. Returns how many entries were handled.
        Raises ``CoreUnavailable`` with the entries left pending."""
        if self.ensure_group() and self.core.loaded:
            self.core.catch_up()
        entries = self._read_entries(block_ms)
        if self._backlog and not entries:   # nothing of this consumer's own left pending: on to new entries
            self._backlog = False
            entries = self._read_entries(block_ms)
        artifacts, types_changed = [], False
        for _entry_id, fields in entries:
            kind, artifact_id = self._read(fields or {})
            if kind == TYPE_EVENT:
                types_changed = True
            elif artifact_id is not None and artifact_id not in artifacts:
                artifacts.append(artifact_id)
        try:
            if types_changed:
                self.core.refresh_types()
            for artifact_id in artifacts:
                self.core.refresh_artifact(artifact_id)
        except CoreUnavailable:
            self._backlog = True    # read these entries again, from the pending list
            raise
        for entry_id, _fields in entries:
            self.client.xack(self.stream, self.group, entry_id)
        return len(entries)

    def run(self, stop, idle_seconds: float = 1.0) -> None:
        """Poll until ``stop`` (a ``threading.Event``) is set. A Core or
        Redis that cannot be reached is logged and tried again."""
        while not stop.is_set():
            try:
                self.poll()
            except (CoreUnavailable, redis.RedisError, OSError) as err:
                log.warning('reading Core\'s metadata notifications: %s', err)
                stop.wait(idle_seconds * 5)
