"""
Automatic Collaboration — the step after a merge's commit (Automatic
Collaboration REQ-01 to REQ-06, REQ-08; Agent Document Access REQ-16).

``after_merge`` is called by ``merge.merge`` after ``_notify_core``, under the
merge's ``git_lock``. It opens a transaction of its own, so nothing it does
can undo the merge's commit or Core's registration of it, and it never
raises: a failure is logged with the merge commit and "task not created", and
the merge's response is unchanged (REQ-01).

A merge creates a task only when every condition of REQ-02 holds, checked
cheapest first; any other merge creates nothing. The task is one work item of
type ``task``, no parent, assigned to ``pm-drafting-agent`` (S3), status
``ready``, named ``Answer waiting threads: <commit>``, created with actor
``platform:core`` (REQ-06). It carries references only: the commit, and for
each document an artifact link, its repository, its path and its path in the
working tree as the PM Agents container mounts it (REQ-05). The cap is a
fixed 5 per rolling 60 minutes (REQ-08).
"""

from __future__ import annotations

import logging
import posixpath
import uuid
from datetime import timedelta

from django.db import transaction
from django.utils import timezone

from workitems import registry, store, write_gate
from workitems.models import ProjectConfig, WorkItem

from . import announce, gitrepo, threads

logger = logging.getLogger(__name__)

RESPONSIBLE_AGENT = 'pm-drafting-agent'
ACTOR = 'platform:core'
NAME_PREFIX = 'Answer waiting threads: '
TASK_TYPE = 'task'
TASK_STATUS = 'ready'
CAP = 5
CAP_WINDOW = timedelta(minutes=60)


def task_name(commit: str) -> str:
    return f'{NAME_PREFIX}{commit}'


def _own_tasks(project: str):
    """REQ-05's lookup: the project's work items of type ``task``, no parent,
    assigned to the responsible agent, named ``Answer waiting threads: ...``.
    A work item lacking any of these is not one of this feature's."""
    return WorkItem.objects.filter(project=project, type=TASK_TYPE, parent__isnull=True,
                                   assignee_agent_id=RESPONSIBLE_AGENT, display_name__startswith=NAME_PREFIX)


def _feature_on(project: str) -> bool:
    return ProjectConfig.objects.filter(project=project, automatic_collaboration=True).exists()


def _documents_with_waiting_threads(repo: gitrepo.Repo, commit: str, paths: list[str]) -> list[tuple[str, object]]:
    """``(path, record)`` for each changed or added Markdown document that has
    a record and holds a waiting thread on ``main`` at ``commit``
    (REQ-02 condition 3)."""
    markdown = sorted(p for p in paths if p.endswith('.md'))
    records = announce.records_by_path(repo.record_path(p) for p in markdown)
    found = []
    for relative in markdown:
        record = records.get(repo.record_path(relative))
        if record is None:
            continue
        content = repo.git('show', f'{commit}:{relative}').stdout.decode('utf-8', 'replace')
        if threads.has_waiting_thread(content):
            found.append((relative, record))
    return found


def _description(repo: gitrepo.Repo, commit: str, documents) -> str:
    lines = [f'Answer the comment threads waiting on a person in the documents merged by commit {commit}.',
             'Read each document in the working tree through the comment-thread skill; this task carries '
             'references only.', '', f'Merge commit: {commit}', '']
    for relative, record in documents:
        lines += [f'Document: {record.id}',
                  f'  Repository: {repo.name}',
                  f'  Path: {relative}',
                  f'  Working tree: {posixpath.join(gitrepo.DEFAULT_WORK_ROOT, repo.name, relative)}']
    return '\n'.join(lines)


def _create_task(repo: gitrepo.Repo, commit: str, documents) -> None:
    store.create_work_item({
        'id': str(uuid.uuid4()),
        'project': repo.name,
        'type': TASK_TYPE,
        'displayName': task_name(commit),
        'description': _description(repo, commit, documents),
        'status': TASK_STATUS,
        'assigneeAgentId': RESPONSIBLE_AGENT,
        'artifactLinks': [record.id for _, record in documents],
    }, actor=ACTOR, origin=write_gate.Origins.DIRECT)


def after_merge(repo: gitrepo.Repo, *, commit: str, added: list[str], changed: list[str]) -> None:
    """Create the task for this merge when REQ-02's conditions hold. Never
    raises."""
    try:
        with transaction.atomic():
            project = registry.get_project(repo.name)  # condition 6
            if project is None:
                return
            if not _feature_on(repo.name):  # condition 1
                return
            if RESPONSIBLE_AGENT not in project['agents']:  # condition 2
                return
            if write_gate.route(repo.name, write_gate.Origins.DIRECT) != write_gate.RECORD:  # condition 5
                return
            documents = _documents_with_waiting_threads(repo, commit, added + changed)  # condition 3
            if not documents:
                return
            if _own_tasks(repo.name).filter(display_name=task_name(commit)).exists():  # REQ-04
                return
            recent = _own_tasks(repo.name).filter(created_at__gt=timezone.now() - CAP_WINDOW).count()
            if recent >= CAP:  # condition 4, REQ-08
                logger.warning('library merge %s: cap reached; no task created', commit)
                return
            _create_task(repo, commit, documents)
    except Exception:  # noqa: BLE001 — the merge stands whatever failed (REQ-01)
        logger.exception('library merge %s: task not created', commit)
