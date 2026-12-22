"""
The authors of a document — Shovel Ready Audit Story REQ-09 (S1).

Derived on demand from three records that already exist; Core keeps no
authorship table:

==============  =========================================================
Source          Evidence
==============  =========================================================
``Creation``    the artifact record's creator, when an agent registered it
                (``uploaded_by`` is ``<agentId>:<sessionId>``)
``Commits``     each commit on ``main`` up to the upper commit that changed
                the document, whose ``Actor:`` trailer names an agent
                session (``<agentId>:<sessionId>``)
``person``      such a commit whose actor names no session: a person's name
``unattributed``such a commit with no ``Actor:`` trailer
``Tasks``       each task linked to the document by an artifact link or a
                specification link, whose kind is not one of the audit's
                own (``audit-scope``, ``audit-mechanical``,
                ``audit-code-claims``, ``audit-fact``, ``audit-pass``), with
                each session that submitted an A2A message on it
==============  =========================================================

Each row is ``{source, actor, sessionId, commit, taskId, time}``; a field the
source does not have is null. A ``person`` or ``unattributed`` row has no
session, so it never matches a calling session (REQ-08).

Callers: ``views.document_authors`` (the read) and ``pass_records`` (the
start-pass call's independence check and its stored commits).
"""

from __future__ import annotations

from typing import Optional

from library import gitrepo

from .audit_story import (
    KIND_CODE_CLAIMS, KIND_FACT, KIND_MECHANICAL, KIND_PASS, KIND_SCOPE, TASK_TYPE, kind_of,
)
from .models import A2AMessage, WorkItem, WorkItemArtifactLink, WorkItemSpecificationLink

SOURCE_CREATION = 'Creation'
SOURCE_COMMITS = 'Commits'
SOURCE_TASKS = 'Tasks'
SOURCE_PERSON = 'person'
SOURCE_UNATTRIBUTED = 'unattributed'
UNACCOUNTED_SOURCES = (SOURCE_PERSON, SOURCE_UNATTRIBUTED)

EXCLUDED_KINDS = (KIND_SCOPE, KIND_MECHANICAL, KIND_CODE_CLAIMS, KIND_FACT, KIND_PASS)

_FIELD = '\x1f'
_RECORD = '\x1e'


class NotAGitDocument(Exception):
    """The document is not a file of a library repository."""


def _row(source: str, *, actor: Optional[str] = None, session_id: Optional[str] = None,
         commit: Optional[str] = None, task_id: Optional[str] = None, time: Optional[str] = None) -> dict:
    return {'source': source, 'actor': actor, 'sessionId': session_id, 'commit': commit, 'taskId': task_id,
            'time': time}


def _session_of(actor: str) -> Optional[str]:
    """The session of an ``<agentId>:<sessionId>`` actor, or None for any
    actor that names no session."""
    if ':' not in actor:
        return None
    agent_id, session_id = actor.split(':', 1)
    return session_id if agent_id and session_id else None


def location(artifact) -> tuple[gitrepo.Repo, str]:
    """``(repository, path)`` of a library document, or NotAGitDocument."""
    split = gitrepo.split_record_path(artifact.path or '')
    if split is None:
        raise NotAGitDocument(f'{artifact.id} is not a file of a library repository')
    name, relative = split
    try:
        repo = gitrepo.Repo(name)
    except gitrepo.BadPath as err:
        raise NotAGitDocument(str(err)) from err
    if not repo.exists():
        raise NotAGitDocument(f'{artifact.id}: the repository {name!r} does not exist')
    return repo, relative


def commit_rows(repo: gitrepo.Repo, relative: str, up_to: str, since: Optional[str] = None) -> list[dict]:
    """The ``Commits``, ``person`` and ``unattributed`` rows of every commit
    that changed the path, reachable from ``up_to`` (and, with ``since``, not
    from ``since``), newest first."""
    revision = f'{since}..{up_to}' if since else up_to
    log = repo.out('log', f'--format=%H{_FIELD}%cI{_FIELD}%(trailers:key=Actor,valueonly,separator=%x2C){_RECORD}',
                   revision, '--', relative)
    rows = []
    for entry in log.split(_RECORD):
        entry = entry.strip()
        if not entry:
            continue
        commit, time, actor = (entry.split(_FIELD) + ['', ''])[:3]
        actor = actor.strip()
        if not actor:
            rows.append(_row(SOURCE_UNATTRIBUTED, commit=commit, time=time))
        elif _session_of(actor):
            rows.append(_row(SOURCE_COMMITS, actor=actor, session_id=_session_of(actor), commit=commit, time=time))
        else:
            rows.append(_row(SOURCE_PERSON, actor=actor, commit=commit, time=time))
    return rows


def _creation_rows(artifact) -> list[dict]:
    actor = artifact.uploaded_by or ''
    session_id = _session_of(actor)
    if not session_id:
        return []
    return [_row(SOURCE_CREATION, actor=actor, session_id=session_id, time=artifact.created_at.isoformat())]


def _task_rows(artifact) -> list[dict]:
    linked_ids = set(WorkItemArtifactLink.objects.filter(artifact_id=artifact.id).values_list('work_item_id', flat=True))
    linked_ids |= set(WorkItemSpecificationLink.objects.filter(artifact_id=artifact.id)
                      .values_list('work_item_id', flat=True))
    tasks = WorkItem.objects.filter(id__in=linked_ids, type=TASK_TYPE).order_by('created_at', 'id')
    rows = []
    for task in tasks:
        if kind_of(task.display_name) in EXCLUDED_KINDS:
            continue
        messages = A2AMessage.objects.filter(task__work_item_id=task.id, direction=A2AMessage.SUBMISSION) \
            .order_by('entry_ms', 'stream', 'entry_seq')
        seen = set()
        for message in messages:
            session_id = (message.metadata or {}).get('sessionId')
            if not isinstance(session_id, str) or not session_id or session_id in seen:
                continue
            seen.add(session_id)
            rows.append(_row(SOURCE_TASKS, actor=f'{task.assignee_agent_id or ""}:{session_id}',
                             session_id=session_id, task_id=str(task.id), time=message.recorded_at.isoformat()))
    return rows


def authors(artifact, up_to: Optional[str] = None) -> list[dict]:
    """Every authorship row of ``artifact`` up to the commit ``up_to``
    (``main``'s head when None). Raises NotAGitDocument for a document that
    is not a library file, and ``gitrepo.GitError`` for an unknown commit."""
    repo, relative = location(artifact)
    upper = up_to or repo.rev(gitrepo.MAIN_BRANCH)
    return [*_creation_rows(artifact), *commit_rows(repo, relative, upper), *_task_rows(artifact)]
