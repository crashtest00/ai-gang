"""``memory-indexer``'s process (Corpus Indexing REQ-04).

On start it asks every Core enumeration for a catch-up and indexes the
platform corpus if the checkout's commit is new. That is how an indexer
stopped for longer than the streams keep their entries recovers (§4). Then
it loops:

- joins any new work-item event stream (every
  MEMORY_INDEX_STREAM_DISCOVERY_SECONDS);
- reads and acts on events (``index.events``);
- runs each catch-up an event asked for (``index.follow.catch_up_core``);
- follows the archive's session listing and notes read (every
  MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS) and the extraction record (every
  MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS);
- retries recorded failures (every MEMORY_INDEX_RETRY_SECONDS, REQ-09);
- embeds again, a few at a time, the units whose vector another embedding
  model made (Projection Integrity REQ-05). While any is left, every pass
  takes some; once none is, it looks again every
  MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS.

``--once`` runs each of those once, after draining every event, and exits.

The library pass is bounded (BF-080). In the running loop it indexes files
until about LIBRARY_TURN_SECONDS have gone or SIGTERM has arrived, checked
between files; a file in hand always finishes. When files are left, the next
turn of the loop writes the heartbeat, reads events without blocking, runs
the other due steps and continues the pass, without waiting for
MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS; that interval applies again once
nothing is left. A file that failed in a pass is not tried again in it. A
pass that ended early does not record the library as caught up. ``--once``
runs the pass to its end, stopping between files only on SIGTERM.

SIGTERM (``docker compose stop``) lets the step in hand finish, so an
in-flight unit write completes, skips the rest of that pass and returns, so
the process exits 0. Inside the library pass it stops after the file in
hand. A single step that outlasts the stop grace period, such as one Core
catch-up over many records, is still killed; the next start reads again what
it had not recorded. The handler is installed
only on the main thread: the tests run the command in a thread, where
``signal.signal`` is refused.
"""

import logging
import signal
import socket
import threading
import time

import redis
from django.conf import settings
from django.core.management.base import BaseCommand
from django.db import close_old_connections
from django.utils import timezone

from index import embedding, follow, reads, store
from index.events import EventConsumer
from index.models import IndexCursor, IndexState
from index.status import index_status

log = logging.getLogger('memory.index')

# How long one turn of the running loop gives the library pass before it
# reads events and writes the heartbeat again (BF-080).
LIBRARY_TURN_SECONDS = 10.0


def _heartbeat():
    IndexState.objects.get_or_create(pk=1)
    IndexState.objects.filter(pk=1).update(heartbeat_at=timezone.now())


def _attempt(what, step):
    try:
        return step()
    except reads.SourceUnavailable as err:
        log.warning('%s: owner unavailable (%s); tried again on the next pass', what, err)
    return 0


def _core_catch_ups():
    done = 0
    for name in reads.CORE_ENUMERATIONS:
        row = IndexCursor.objects.filter(name=name).first()
        if row is None or not row.caught_up or row.requested > row.completed:
            done += _attempt(name, lambda n=name: follow.catch_up_core(n)) or 0
    return done


def _reembed():
    """How many units of another model this pass took, or None when the
    model cannot run: those units stay as they are, and the next pass tries
    again."""
    try:
        return store.reembed_units()
    except embedding.ModelUnavailable as err:
        log.warning('units of another embedding model: %s; tried again on the next pass', err)
    return None


def _library_limit(stop, once):
    """The ``limit`` one library pass is given: SIGTERM, and in the running
    loop also LIBRARY_TURN_SECONDS from now. ``--once`` has no time limit."""
    until = None if once else time.monotonic() + LIBRARY_TURN_SECONDS

    def limit():
        return stop.requested or (until is not None and time.monotonic() >= until)
    return limit


class _Stop:
    """Set by SIGTERM. The handler only records it: logging from a signal
    handler can deadlock on a lock the interrupted code holds."""

    def __init__(self):
        self.requested = False

    def __call__(self, signum, frame):
        self.requested = True


def _on_sigterm(stop):
    """Install ``stop`` for SIGTERM; return the handler it replaced, or None
    when this is not the main thread (left as it was)."""
    if threading.current_thread() is not threading.main_thread():
        return None
    return signal.signal(signal.SIGTERM, stop)


class Command(BaseCommand):
    help = 'Keep the corpus index current (corpus-indexing.md).'

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true', help='One full pass, then exit.')
        parser.add_argument('--max-seconds', type=float, default=None, help='Stop after this long.')

    def handle(self, *args, once=False, max_seconds=None, **options):
        stop = _Stop()
        previous = _on_sigterm(stop)
        try:
            self._run(stop, once, max_seconds)
        finally:
            if previous is not None:
                signal.signal(signal.SIGTERM, previous)
        if stop.requested:
            log.info('memory-indexer stopped on SIGTERM')

    def _run(self, stop, once, max_seconds):
        consumer = EventConsumer(settings.MEMORY_REDIS_URL, settings.MEMORY_INDEX_CONSUMER or socket.gethostname())
        for name in reads.CORE_ENUMERATIONS:
            store.request_catch_up(name)
        with store.index_lock():
            follow.follow_platform()
        due = {'discover': 0.0, 'archive': 0.0, 'library': 0.0, 'retry': time.monotonic(), 'reembed': 0.0,
               'status': 0.0}
        started, idle, library_left, library_since = time.monotonic(), False, False, None
        log.info('memory-indexer started (consumer %s)', consumer.consumer)
        while not stop.requested and (max_seconds is None or time.monotonic() - started < max_seconds):
            close_old_connections()
            _heartbeat()
            now = time.monotonic()
            handled = 0
            try:
                if once or now >= due['discover']:
                    consumer.discover()
                    due['discover'] = now + settings.MEMORY_INDEX_STREAM_DISCOVERY_SECONDS
                while True:
                    count = consumer.poll(block_ms=0 if once else (500 if idle else 0))
                    handled += count
                    if not once or count == 0:
                        break
            except redis.RedisError as err:
                log.warning('event streams unavailable (%s); the followed reads continue', err)
                time.sleep(1)
            if stop.requested:
                return
            with store.index_lock():
                work = _core_catch_ups()
                if stop.requested:
                    return
                if once or now >= due['archive']:
                    work += _attempt('sessions', follow.follow_sessions) + _attempt('notes', follow.follow_notes)
                    due['archive'] = now + settings.MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS
                if stop.requested:
                    return
                if once or library_left or now >= due['library']:
                    if not library_left:
                        library_since = timezone.now()   # a new pass begins
                    library = follow.follow_library(limit=_library_limit(stop, once), since=library_since)
                    work += library.tried
                    library_left = not library.finished
                    if library.finished:
                        due['library'] = now + settings.MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS
                if stop.requested:
                    return
                if once or now >= due['retry']:
                    _attempt('retry', follow.retry_failures)
                    due['retry'] = now + settings.MEMORY_INDEX_RETRY_SECONDS
                if stop.requested:
                    return
                if once or now >= due['reembed']:
                    taken = _reembed()
                    work += taken or 0
                    if taken == 0:
                        due['reembed'] = now + settings.MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS
            if now >= due['status']:
                status = index_status(consumer.client)
                log.info('index %s: %s', 'incomplete' if status['incomplete'] else 'current',
                         '; '.join(status['reasons']) or 'no lag')
                due['status'] = now + 60
            if once:
                return
            idle = handled == 0 and not work and not library_left
