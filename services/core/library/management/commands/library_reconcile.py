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

The same loop runs the In Progress pass (Definition Work Tracking REQ-14,
``artifacts.in_progress.reconcile_pass``) on every iteration. REQ-14 requires
the pass at least every 30 minutes, so the loop never waits longer than
``IN_PROGRESS_MAX_INTERVAL_SECONDS``: when ``LIBRARY_RECONCILE_SECONDS`` is
longer, the git pass still runs only once that many seconds have passed since
its last run, so the setting keeps its meaning for the git reconcile.
"""

from __future__ import annotations

import logging
import time

from django.conf import settings
from django.core.management.base import BaseCommand
from django.db import close_old_connections, transaction

from artifacts import in_progress
from artifacts.models import SOURCE_GIT, Artifact

from library import announce, gitrepo

ACTOR = 'library:reconcile'

# REQ-14: the In Progress pass's interval must not exceed 30 minutes.
IN_PROGRESS_MAX_INTERVAL_SECONDS = 30 * 60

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


def loop_interval() -> int:
    """Seconds between two iterations: ``LIBRARY_RECONCILE_SECONDS``, but no
    more than the In Progress pass's 30 minutes."""
    return min(settings.LIBRARY_RECONCILE_SECONDS, IN_PROGRESS_MAX_INTERVAL_SECONDS)


class Command(BaseCommand):
    help = "Record commits that reached the library's main without Core's merge."

    def add_arguments(self, parser):
        parser.add_argument('--once', action='store_true', help='Run one pass and exit.')

    def handle(self, *args, once=False, **options):
        last_git_pass = None
        while True:
            started = time.monotonic()
            if last_git_pass is None or started - last_git_pass >= settings.LIBRARY_RECONCILE_SECONDS:
                last_git_pass = started
                try:
                    checked, announced = reconcile_pass()
                    self.stdout.write(f'[{ACTOR}] pass: {checked} document(s) checked, {announced} announced, '
                                      f'{time.monotonic() - started:.3f} s')
                except Exception:  # noqa: BLE001 — a failed pass is retried at the next one
                    if once:
                        raise
                    logger.exception('%s: pass failed', ACTOR)
            try:
                result = in_progress.reconcile_pass()
                self.stdout.write(f'[{ACTOR}] in-progress pass: {result.briefs} build brief(s) examined, '
                                  f'{result.set} specification(s) set In Progress, {result.empty} linking no '
                                  f'Feature Specification')
            except Exception:  # noqa: BLE001 — as above
                if once:
                    raise
                logger.exception('%s: in-progress pass failed', ACTOR)
            if once:
                return
            close_old_connections()
            time.sleep(loop_interval())
