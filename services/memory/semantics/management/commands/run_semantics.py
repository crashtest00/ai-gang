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

``--once`` runs one pass and exits.
"""

import logging
import time

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import close_old_connections

from semantics import driver, profile
from semantics.derivation import REGISTRY

log = logging.getLogger('memory.semantics')


class Command(BaseCommand):
    help = 'Keep the semantic layer derived (ontology-profile.md REQ-07).'

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true', help='One pass, then exit.')
        parser.add_argument('--max-seconds', type=float, default=None, help='Stop after this long.')

    def handle(self, *args, once=False, max_seconds=None, **options):
        try:
            semantics = driver.open_store(settings.MEMORY_SEMANTICS_STORE, profile.BUILT_IN, REGISTRY)
        except profile.ProfileRefused as refused:
            raise CommandError(str(refused)) from None
        log.info('memory-semantics started (profile %s, store %s)', semantics.profile_digest,
                 settings.MEMORY_SEMANTICS_STORE)
        started, report_due = time.monotonic(), 0.0
        while max_seconds is None or time.monotonic() - started < max_seconds:
            close_old_connections()
            done = semantics.step()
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
