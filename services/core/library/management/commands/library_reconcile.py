"""
``python manage.py library_reconcile [--once]`` — Core learns a commit that
reached the library's ``main`` without its merge (Agent Document Access
REQ-19, §4 "Settled here" 2, E-4).

Runs in its own container from Core's image (``library-reconcile`` in
``docker-compose.yml``), which mounts ``main`` read-only. At start and then
every ``LIBRARY_RECONCILE_SECONDS``, one pass, under the library's git lock:
for each registered git document (``source`` ``git``), in Core's database,
``git log -1 --format=%H main -- <path>``; where that differs from the
recorded latest commit, REQ-18's announcement (``updated_at``, the commit,
an ``artifact.uploaded`` event ``replaced``); its log lines are labelled ``library:reconcile``.
A document whose file is gone from ``main`` is left as it is. It registers
no file: a file with no record stays without one.

This is also how a merge whose database write failed after its commit is
announced (``coreNotified`` ``no``).
"""

from __future__ import annotations

import logging
import time

from django.conf import settings
from django.core.management.base import BaseCommand
from django.db import close_old_connections, transaction

from artifacts.models import SOURCE_GIT, Artifact

from library import announce, gitrepo

ACTOR = 'library:reconcile'

logger = logging.getLogger(__name__)


def reconcile_pass() -> tuple[int, int]:
    """One pass. Returns (documents checked, documents announced)."""
    checked = announced = 0
    repos: dict[str, gitrepo.Repo | None] = {}
    with gitrepo.git_lock():
        for artifact in Artifact.objects.filter(source=SOURCE_GIT).order_by('id'):
            parts = gitrepo.split_record_path(artifact.path)
            if parts is None:
                continue
            name, relative = parts
            if name not in repos:
                try:
                    repo = gitrepo.Repo(name)
                    repos[name] = repo if repo.exists() else None
                except gitrepo.BadPath:
                    repos[name] = None
            repo = repos[name]
            if repo is None:
                continue
            checked += 1
            commit = repo.latest_commit(relative)
            if commit and commit != artifact.latest_commit:
                with transaction.atomic():
                    announce.announce_change(Artifact.objects.select_for_update().get(pk=artifact.pk),
                                             commit=commit)
                announced += 1
                logger.info('%s: %s is at %s', ACTOR, artifact.path, commit)
    return checked, announced


class Command(BaseCommand):
    help = "Record commits that reached the library's main without Core's merge."

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true', help='Run one pass and exit.')

    def handle(self, *args, once=False, **options):
        while True:
            started = time.monotonic()
            try:
                checked, announced = reconcile_pass()
                self.stdout.write(f'[{ACTOR}] pass: {checked} document(s) checked, {announced} announced, '
                                  f'{time.monotonic() - started:.3f} s')
            except Exception:  # noqa: BLE001 — a failed pass is retried at the next one
                if once:
                    raise
                logger.exception('%s: pass failed', ACTOR)
            if once:
                return
            close_old_connections()
            time.sleep(settings.LIBRARY_RECONCILE_SECONDS)
