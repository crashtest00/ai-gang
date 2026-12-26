"""The record follow's event consumer (Record Graph REQ-09, REQ-10).

Core's transactional outbox publishes every committed write on its project's
work-item stream, ``vertair:workitems:<project>:events``. This consumer reads
every such stream (found by name, as V6's indexer finds them) through a
consumer group of its own, ``memory-semantics-records``, created at the
stream's beginning, so it never shares an entry with V6's ``memory-indexer``
or with ``memory-semantics``' metadata consumer:

- A work-item or A2A event asks for a catch-up of the classes it can have
  changed, which ``RecordFollower.catch_up`` reads from its cursor, so one
  read covers every record the event's transaction wrote.
- A ``work_item.record_deleted`` event removes the deleted record from the
  mirror directly (REQ-10), as V6's indexer removes its units.

The archive announces nothing, so the session listing is followed on an
interval (``MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS``, V6's: REQ-04's exception
for sessions). An entry is acknowledged only after what it caused is
committed to the mirror, so an entry the consumer stopped on, or could not
act on because an owner was unreachable, is read again from the group's
pending list. After a Redis outage every class is read from its cursor again,
since announcements may have gone unread meanwhile.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Optional

import redis
from django.conf import settings

from index import reads

from . import follow
from .follow import RecordFollower

log = logging.getLogger('memory.semantics.records')

GROUP = 'memory-semantics-records'
WORK_ITEM_STREAMS = 'vertair:workitems:*:events'
RECORD_DELETED = 'work_item.record_deleted'
RECORD_RESTORED = 'work_item.record_restored'


def catch_ups_for(event_type: str) -> set:
    """Which reads an event's write can have changed."""
    if event_type.startswith('a2a.'):
        return {'core:a2a_tasks'}
    if event_type == 'work_item.comment_added':
        return {'core:comments', 'core:work_items'}
    if event_type == 'work_item.artifact_attached':
        return {'core:delivery_artifacts', 'core:work_items'}
    if event_type == RECORD_RESTORED:
        # BF-042: a restore brings back the item, its comments and its
        # artifacts; Core stamped all three in the restore's transaction.
        return {'core:work_items', 'core:comments', 'core:delivery_artifacts'}
    if event_type.startswith('work_item.'):
        return {'core:work_items'}
    return set(follow.CORE_READS)   # a type this consumer does not know: read everything that may have changed


def _payload(fields: dict) -> Optional[dict]:
    try:
        payload = json.loads(fields.get('data') or '').get('payload')
    except (ValueError, TypeError, AttributeError):
        return None
    return payload if isinstance(payload, dict) else None


class RecordConsumer:
    def __init__(self, follower: RecordFollower, url: str, consumer: str):
        self.follower = follower
        self.client = redis.Redis.from_url(url, decode_responses=True)
        self.consumer = consumer
        self.streams: dict[str, bool] = {}   # stream -> still draining its own pending entries
        self._discovered = 0.0
        self._sessions_due = 0.0
        self._resync = False

    def discover(self) -> None:
        for stream in sorted(self.client.scan_iter(match=WORK_ITEM_STREAMS, _type='STREAM')):
            if stream in self.streams:
                continue
            try:
                self.client.xgroup_create(stream, GROUP, id='0')
            except redis.ResponseError as err:
                if 'BUSYGROUP' not in str(err):
                    raise
            self.streams[stream] = True

    def poll(self, block_ms: int = 1000) -> int:
        """Read once from every joined stream, act on each entry, acknowledge
        them. Raises ``reads.SourceUnavailable`` or ``redis.RedisError`` with
        the entries left pending. Returns how many entries were handled."""
        now = time.monotonic()
        if now >= self._discovered:
            self.discover()
            self._discovered = now + settings.MEMORY_INDEX_STREAM_DISCOVERY_SECONDS
        if self._resync:
            self.follower.catch_up()
            self._resync = False
        handled = 0
        backlog = {s: '0' for s, draining in self.streams.items() if draining}
        if backlog:
            handled += self._read(backlog, None)
        live = {s: '>' for s, draining in self.streams.items() if not draining}
        if live:
            handled += self._read(live, block_ms if block_ms > 0 and not handled else None)
        return handled

    def _read(self, streams: dict, block) -> int:
        response = self.client.xreadgroup(GROUP, self.consumer, streams, count=100, block=block) or []
        got = {stream: entries for stream, entries in response}
        handled, names = 0, set()
        acks: list[tuple[str, str]] = []
        for stream, position in streams.items():
            entries = got.get(stream) or []
            if position == '0' and not entries:
                self.streams[stream] = False
            for entry_id, fields in entries:
                payload = _payload(fields or {})
                event_type = (payload or {}).get('eventType') or ''
                if event_type == RECORD_DELETED:
                    self.follower.apply_deletion(payload.get('data') or {})
                names |= catch_ups_for(event_type) if payload is not None else set(follow.CORE_READS)
                acks.append((stream, entry_id))
        if names:
            try:
                self.follower.catch_up(names)
            except Exception:
                # Nothing is acknowledged: read this consumer's own pending
                # entries again before any new one.
                for stream in self.streams:
                    self.streams[stream] = True
                raise
        for stream, entry_id in acks:
            self.client.xack(stream, GROUP, entry_id)
            handled += 1
        return handled

    def follow_sessions(self) -> None:
        """The archive's session listing, on its interval."""
        now = time.monotonic()
        if now >= self._sessions_due:
            self.follower.catch_up({follow.SESSIONS})
            self._sessions_due = now + settings.MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS

    def run(self, stop, idle_seconds: float = 1.0) -> None:
        """Poll until ``stop`` (a ``threading.Event``) is set. An owner or
        Redis that cannot be reached is logged and tried again."""
        from django.db import close_old_connections
        while not stop.is_set():
            close_old_connections()
            try:
                self.follow_sessions()
            except (reads.SourceUnavailable, OSError) as err:
                log.warning('reading the session archive: %s', err)
            try:
                self.poll()
            except redis.RedisError as err:
                log.warning('reading Core\'s event streams: %s', err)
                self._resync = True
                stop.wait(idle_seconds * 5)
            except (reads.SourceUnavailable, OSError) as err:
                log.warning('reading the records: %s', err)
                stop.wait(idle_seconds * 5)
