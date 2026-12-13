"""``memory-semantics``'s process: the derived store's one owner (Ontology
Profile REQ-07).

It loads AI Gang's built-in profile and refuses to start on a refused one,
so nothing is derived from it (REQ-01). It opens the store on Memory's
``memory-semantics`` volume, rebuilds it when the shipped profile changed
since the store was derived (build brief I-75), and then loops: each pass
compares the inputs' stamps with what was derived and derives what is
behind (``Semantics.step``), so a document is derived once its extraction
record becomes current, and catch-up after downtime is the first pass. It
logs the lag every minute while the store may be incomplete.

Before it opens the store it reads Core's document metadata whole (catch-up,
Ontology Profile REQ-07: a notification missed during downtime cannot leave a
type or a supersession link stale), after creating its consumer group on
Core's artifact event stream so that nothing announced from then on is
missed. From then on a thread applies Core's metadata notifications
(``semantics.declarations.events``); the loop itself never reads Core.

It serves the Semantic Query Interface (``semantics.query``) from the same
process, on ``--port`` (9300): once the store is open, the endpoint's
threads answer queries while the loop derives, and after each pass the loop
brings the endpoint's copy of the served statements up to the store.

The record graph (``semantics.records``) is read the same way: the owners'
changed-since reads are caught up from their stored cursors before the store
is opened, and from then on a thread follows Core's work-item event streams
(catch-up requests and deletions) and the session archive's listing, writing
only the mirror the derivation loop compares with what it derived.

The assertion record (``semantics.assertions``) is a source like the others,
so each pass writes what it holds and compares a promoted fact's evidence when
its source is derived again. Its write routes are served by the same endpoint:
an entry, promotion or rejection is written into the store by
``Semantics.write_claims``, under the lock every pass takes, so this process
stays the store's one writer and the call returns once the store holds it.

``--once`` runs one pass and exits, serving nothing.
"""

import logging
import socket
import threading
import time

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import close_old_connections

from extraction.core_client import CoreUnavailable
from index.reads import SourceUnavailable
from semantics import assertions, driver, profile, query, records
from semantics.declarations import CORE
from semantics.declarations.events import MetadataConsumer
from semantics.derivation import REGISTRY
from semantics.records.events import RecordConsumer
from semantics.query.endpoint import serve
from semantics.query.served import QueryFailed

log = logging.getLogger('memory.semantics')


class Command(BaseCommand):
    help = 'Keep the semantic layer derived (ontology-profile.md REQ-07).'

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true', help='One pass, then exit.')
        parser.add_argument('--max-seconds', type=float, default=None, help='Stop after this long.')
        parser.add_argument('--port', type=int, default=query.PORT,
                            help='The Semantic Query Interface\'s port (not with --once).')

    def _catch_up(self, once, max_seconds):
        """Read Core's metadata whole. Without it nothing can be derived
        correctly, so an unreachable Core is waited for (not with ``--once``)."""
        started = time.monotonic()
        while True:
            try:
                return CORE.catch_up()
            except CoreUnavailable as err:
                if once or (max_seconds is not None and time.monotonic() - started >= max_seconds):
                    raise CommandError(f'Core\'s document metadata could not be read: {err}') from None
                log.warning('Core\'s document metadata could not be read, trying again: %s', err)
                time.sleep(settings.MEMORY_SEMANTICS_FOLLOW_SECONDS)

    def _catch_up_records(self, once, max_seconds):
        """Read the record graph's owners on from their cursors, waiting for
        an owner that cannot be read (not with ``--once``)."""
        started = time.monotonic()
        while True:
            try:
                return records.FOLLOWER.catch_up()
            except SourceUnavailable as err:
                if once or (max_seconds is not None and time.monotonic() - started >= max_seconds):
                    raise CommandError(f'The records could not be read: {err}') from None
                log.warning('The records could not be read, trying again: %s', err)
                time.sleep(settings.MEMORY_SEMANTICS_FOLLOW_SECONDS)

    def handle(self, *args, once=False, max_seconds=None, port=query.PORT, **options):
        records.register(REGISTRY)
        assertions.register(REGISTRY)
        consumer, stop = None, threading.Event()
        if not once:
            consumer = MetadataConsumer(CORE, settings.MEMORY_REDIS_URL, socket.gethostname())
            try:
                consumer.ensure_group()
            except OSError as err:   # Redis down: the consumer joins, and catches up again, once it is up
                log.warning('Core\'s event stream is not reachable yet: %s', err)
        self._catch_up(once, max_seconds)
        self._catch_up_records(once, max_seconds)
        try:
            semantics = driver.open_store(settings.MEMORY_SEMANTICS_STORE, profile.BUILT_IN, REGISTRY)
        except profile.ProfileRefused as refused:
            raise CommandError(str(refused)) from None
        log.info('memory-semantics started (profile %s, store %s)', semantics.profile_digest,
                 settings.MEMORY_SEMANTICS_STORE)
        if consumer is not None:
            threading.Thread(target=consumer.run, args=(stop,), name='core-metadata-events', daemon=True).start()
        if not once:
            record_consumer = RecordConsumer(records.FOLLOWER, settings.MEMORY_REDIS_URL,
                                             settings.MEMORY_SEMANTICS_RECORD_CONSUMER or socket.gethostname())
            threading.Thread(target=record_consumer.run, args=(stop,), name='record-follow', daemon=True).start()
        endpoint = None if once else serve(semantics, port=port)
        started, report_due = time.monotonic(), 0.0
        try:
            while max_seconds is None or time.monotonic() - started < max_seconds:
                close_old_connections()
                done = semantics.step()
                if endpoint is not None:
                    try:
                        endpoint.sync()
                    except QueryFailed as err:   # the next pass, or the next query, starts it again
                        log.error('the query process could not take the derived statements: %s', err)
                if done.get('derived') or done.get('removed'):
                    log.info('derived %s input(s), removed %s, %s failed, in %ss', done['derived'], done['removed'],
                             done['failed'], done.get('seconds'))
                now = time.monotonic()
                if once:
                    return
                if now >= report_due:
                    status = semantics.status()
                    if status['incomplete']:
                        log.info('semantic layer incomplete: %s', '; '.join(status['reasons']))
                    report_due = now + 60
                if not done.get('derived'):
                    time.sleep(settings.MEMORY_SEMANTICS_FOLLOW_SECONDS)
        finally:
            stop.set()
            if endpoint is not None:
                endpoint.close()
