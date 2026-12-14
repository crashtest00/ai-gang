"""Following the owners' changed-since reads (Record Graph REQ-01, REQ-09,
REQ-10).

Memory reads each record class through its owner's read, and no other
(``index.reads``, V6's, consumed as it is): Core's work-item, comment,
delivery-artifact and A2A Task enumerations over HTTP, and the session
listing and manifests through ``memory-api``. It never connects to Core's
database and never reads V6's index.

``RecordFollower`` keeps, in Memory's database, where each read had got to
(``RecordCursor``) and what each read last returned for each record, trimmed
to the fields derivation reads (``RecordMirror``). A catch-up reads a class
on from its cursor, so after any downtime it starts from the cursor it last
completed; a class read from no cursor (the first read, a rebuild, or a
cursor the owner refused) is read in full, and what the owner no longer
returns is dropped. The mirror is a cache of the owners' records, never their
authority: ``reset`` empties it and the cursors, and the next catch-up reads
every class in full, which is what ``rebuild_semantics`` does.

Core's deletion event (``work_item.record_deleted``, ``apply_deletion``)
removes the deleted record at once. A deletion whose event was missed is
caught by the next read of the work item, which names the comments and
delivery artifacts it still holds.

``pending`` asks each owner what it holds beyond the mirror, without reading
it into the mirror: that is the lag the semantic query interface reports
(REQ-09), and it holds while derivation, or this follow, is stopped.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from typing import Callable, Optional

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from index import reads

from ..models import RecordCursor, RecordMirror
from ..vocabulary import digest
from .names import normalize_reference

log = logging.getLogger('memory.semantics.records')

WORK_ITEM, COMMENT, DELIVERY_ARTIFACT, A2A_TASK, SESSION = (
    'work_item', 'comment', 'delivery_artifact', 'a2a_task', 'session')

# read name -> record class. The order is the order a pass reads them in: a
# work item's record names the comments and delivery artifacts it still
# holds, so it is read after them (see ``_reconcile_children``).
CORE_READS = {
    'core:comments': COMMENT,
    'core:delivery_artifacts': DELIVERY_ARTIFACT,
    'core:work_items': WORK_ITEM,
    'core:a2a_tasks': A2A_TASK,
}
SESSIONS = 'memory:sessions'
READS = tuple(CORE_READS) + (SESSIONS,)


# --- trimming: what derivation reads of each owner's record ------------------

def _text(value) -> Optional[str]:
    return None if value is None else str(value)


def trim_work_item(record: dict) -> dict:
    spec = record.get('specification_link')
    return {
        'id': str(record['id']),
        'parent_id': _text(record.get('parent_id')),
        'links': [{'id': str(l['id']), 'from_work_item_id': str(l['from_work_item_id']),
                   'to_work_item_id': str(l['to_work_item_id']), 'link_type': l.get('link_type')}
                  for l in record.get('links') or []],
        'specification_link': ({'artifact_id': str(spec['artifact_id']), 'requirement_id': str(spec['requirement_id'])}
                               if spec else None),
        'artifact_links': [{'id': str(a['id']), 'artifact_id': str(a['artifact_id'])}
                           for a in record.get('artifact_links') or []],
    }


def trim_comment(record: dict) -> dict:
    return {'id': str(record['id']), 'work_item_id': str(record['work_item_id'])}


def trim_delivery_artifact(record: dict) -> dict:
    return {'id': str(record['id']), 'work_item_id': str(record['work_item_id']),
            'artifact_type': record.get('artifact_type'), 'reference': _text(record.get('reference')),
            'pull_request_ref': _text(record.get('pull_request_ref'))}


def trim_task(record: dict) -> dict:
    messages = []
    for message in record.get('messages') or []:
        metadata = message.get('metadata') if isinstance(message.get('metadata'), dict) else {}
        session_id = metadata.get('sessionId')
        messages.append({'messageId': str(message['messageId']),
                         'sessionId': session_id if isinstance(session_id, str) and session_id else None})
    return {'id': str(record['id']), 'workItemId': _text(record.get('workItemId')), 'messages': messages}


def trim_session(manifest: dict) -> dict:
    return {
        'session_id': str(manifest['session_id']),
        'pull_requests': [normalize_reference(p.get('url')) for p in manifest.get('pull_requests') or []
                          if p.get('url')],
        'commits': [str(c['hash']).lower() for c in manifest.get('commits') or [] if c.get('hash')],
    }


TRIM: dict[str, Callable[[dict], dict]] = {
    WORK_ITEM: trim_work_item, COMMENT: trim_comment, DELIVERY_ARTIFACT: trim_delivery_artifact,
    A2A_TASK: trim_task, SESSION: trim_session,
}


def stamp_of(payload: dict) -> str:
    return digest(json.dumps(payload, sort_keys=True))


def key_of(kind: str, record_id: str) -> str:
    return f'{kind}:{record_id}'


def split_key(key: str) -> tuple[str, str]:
    kind, _, record_id = key.partition(':')
    return kind, record_id


class RecordFollower:
    """The mirror of the owners' records and the reads that keep it current."""

    def __init__(self):
        self._lock = threading.RLock()       # one read, or one deletion, at a time
        self._loaded = False
        self._pending_cache: tuple[float, list[str]] = (0.0, [])

    # --- the mirror ----------------------------------------------------------

    @staticmethod
    def stamps() -> dict[str, str]:
        return {key_of(kind, key): stamp for kind, key, stamp in RecordMirror.objects.values_list(
            'kind', 'key', 'stamp')}

    @staticmethod
    def payload(key: str) -> Optional[dict]:
        kind, record_id = split_key(key)
        row = RecordMirror.objects.filter(kind=kind, key=record_id).first()
        return row.payload if row is not None else None

    @staticmethod
    def _store(kind: str, payload: dict) -> None:
        record_id = payload['session_id'] if kind == SESSION else payload['id']
        RecordMirror.objects.update_or_create(kind=kind, key=record_id,
                                              defaults={'stamp': stamp_of(payload), 'payload': payload})

    def reset(self) -> None:
        """Forget what was read: the next catch-up reads every class in full
        (a rebuild takes its inputs from the records alone)."""
        with self._lock, transaction.atomic():
            RecordMirror.objects.all().delete()
            RecordCursor.objects.all().delete()
            self._loaded = False

    # --- reading the owners ----------------------------------------------------

    def ensure_loaded(self) -> None:
        """Read every class once in this process, so derivation that runs
        without ``run_semantics``'s follow (a rebuild, ``--once``) never
        derives from a mirror the owners have outrun. An owner that cannot be
        read leaves the mirror as it was, and the next poll tries again."""
        with self._lock:
            if self._loaded:
                return
            try:
                self.catch_up()
            except reads.SourceUnavailable as err:
                log.warning('the records could not be read, deriving from what was read before: %s', err)

    def catch_up(self, names=None) -> int:
        """Read the named reads (all of them by default) on from their
        cursors. Raises ``reads.SourceUnavailable`` with the cursor where it
        stopped. Returns how many records were read."""
        count = 0
        with self._lock:
            wanted = [n for n in READS if names is None or n in names]
            for name in wanted:
                count += self._follow_sessions() if name == SESSIONS else self._follow_core(name)
            if names is None:
                self._loaded = True
        return count

    def _cursor(self, name: str) -> RecordCursor:
        return RecordCursor.objects.get_or_create(name=name)[0]

    def _follow_core(self, name: str) -> int:
        kind = CORE_READS[name]
        cursor_row = self._cursor(name)
        cursor, started_full, seen, count = cursor_row.cursor, not cursor_row.cursor, set(), 0
        while True:
            records, next_cursor, has_more = reads.core_page(name, cursor)
            with transaction.atomic():
                for record in records:
                    payload = TRIM[kind](record)
                    self._store(kind, payload)
                    seen.add(payload['id'])
                    if kind == WORK_ITEM:
                        self._reconcile_children(record)
                RecordCursor.objects.filter(name=name).update(cursor=next_cursor)
            count += len(records)
            cursor = next_cursor
            if not has_more:
                break
        if started_full:
            self._drop_unseen(kind, seen)
        RecordCursor.objects.filter(name=name).update(completed_at=timezone.now())
        return count

    def _follow_sessions(self) -> int:
        cursor_row = self._cursor(SESSIONS)
        cursor, started_full, seen, count = cursor_row.cursor, not cursor_row.cursor, set(), 0
        while True:
            try:
                page = reads.sessions_changed(cursor)
            except reads.StaleCursor:
                # Memory's database was rebuilt since this cursor was issued:
                # the class is read in full, and what the archive no longer
                # lists is dropped.
                log.warning('%s: cursor refused as stale; reading in full', SESSIONS)
                cursor, started_full, seen = '', True, set()
                RecordCursor.objects.filter(name=SESSIONS).update(cursor='')
                continue
            manifests = []
            for session_id in page.get('sessions') or []:
                manifest = reads.session_manifest(session_id)
                if manifest is not None:
                    manifests.append(manifest)
                    seen.add(str(manifest['session_id']))
            with transaction.atomic():
                for manifest in manifests:
                    self._store(SESSION, trim_session(manifest))
                cursor = page.get('cursor') or cursor
                RecordCursor.objects.filter(name=SESSIONS).update(cursor=cursor)
            count += len(manifests)
            if not page.get('more'):
                break
        if started_full:
            self._drop_unseen(SESSION, seen)
        RecordCursor.objects.filter(name=SESSIONS).update(completed_at=timezone.now())
        return count

    @staticmethod
    def _drop_unseen(kind: str, seen: set) -> None:
        RecordMirror.objects.filter(kind=kind).exclude(key__in=seen).delete()

    @staticmethod
    def _reconcile_children(record: dict) -> None:
        """A work item's record names the comments and delivery artifacts it
        holds: a mirrored one of this work item that it no longer names was
        deleted (REQ-10), whether or not its deletion event was read. Comments
        and delivery artifacts are read before work items, so one the record
        does not name yet is one deleted, not one not read yet."""
        work_item_id = str(record['id'])
        for kind, field in ((COMMENT, 'comments'), (DELIVERY_ARTIFACT, 'artifacts')):
            held = {str(r['id']) for r in record.get(field) or []}
            for row in RecordMirror.objects.filter(kind=kind, payload__work_item_id=work_item_id):
                if row.key not in held:
                    row.delete()

    # --- deletion (REQ-10) -------------------------------------------------------

    def apply_deletion(self, data: dict) -> None:
        """Core's ``work_item.record_deleted`` outbox row: the record is gone
        from the mirror at once, and the survivor Core stamped is read again
        by the next catch-up of work items."""
        record_class, record_id = data.get('recordClass'), str(data.get('id') or '')
        work_item_id = str(data.get('workItemId') or '')
        with self._lock, transaction.atomic():
            if record_class == 'work_item':
                RecordMirror.objects.filter(kind=WORK_ITEM, key=record_id).delete()
                RecordMirror.objects.filter(kind__in=(COMMENT, DELIVERY_ARTIFACT),
                                            payload__work_item_id=record_id).delete()
            elif record_class == 'comment':
                RecordMirror.objects.filter(kind=COMMENT, key=record_id).delete()
            elif record_class == 'delivery_artifact':
                RecordMirror.objects.filter(kind=DELIVERY_ARTIFACT, key=record_id).delete()
            elif record_class in ('work_item_link', 'specification_link', 'artifact_link'):
                self._drop_link(record_class, record_id, work_item_id, str(data.get('toWorkItemId') or ''))

    def _drop_link(self, record_class: str, record_id: str, work_item_id: str, to_work_item_id: str) -> None:
        for row in RecordMirror.objects.filter(kind=WORK_ITEM, key__in=[work_item_id, to_work_item_id]):
            payload = dict(row.payload)
            if record_class == 'work_item_link':
                payload['links'] = [l for l in payload['links'] if l['id'] != record_id]
            elif record_class == 'specification_link':
                payload['specification_link'] = None
            else:
                payload['artifact_links'] = [a for a in payload['artifact_links'] if a['id'] != record_id]
            row.payload, row.stamp = payload, stamp_of(payload)
            row.save(update_fields=['payload', 'stamp'])

    # --- the lag (REQ-09) ----------------------------------------------------------

    def pending(self) -> list[str]:
        """What the owners hold that the mirror does not, as reasons for the
        incompleteness signal; empty when the mirror is current. Each owner
        is asked from the mirror's own cursor and nothing is written, so this
        holds whether or not anything is following."""
        now = time.monotonic()
        ttl = settings.MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS
        if ttl and now - self._pending_cache[0] < ttl:
            return list(self._pending_cache[1])
        reasons = []
        for name in READS:
            try:
                changed = self._changes_beyond_mirror(name)
            except reads.SourceUnavailable as err:
                reasons.append(f'records: {name} cannot be read ({err})')
                continue
            if changed:
                reasons.append(f'records: {changed} change(s) at {name} not read yet')
        self._pending_cache = (now, reasons)
        return list(reasons)

    def _changes_beyond_mirror(self, name: str) -> int:
        cursor = RecordCursor.objects.filter(name=name).values_list('cursor', flat=True).first() or ''
        if name == SESSIONS:
            try:
                return len(reads.sessions_changed(cursor).get('sessions') or [])
            except reads.StaleCursor:
                return 1
        kind = CORE_READS[name]
        records, _next, _more = reads.core_page(name, cursor)
        have = {key: stamp for key, stamp in RecordMirror.objects.filter(
            kind=kind, key__in=[str(r['id']) for r in records]).values_list('key', 'stamp')}
        return sum(1 for r in records if have.get(str(r['id'])) != stamp_of(TRIM[kind](r)))
