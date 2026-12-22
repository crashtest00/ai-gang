"""
The start-pass and record-pass calls, and the pass-record read — Shovel
Ready Audit Story REQ-02's refusal, REQ-06, REQ-08, REQ-10, REQ-13, REQ-14
and REQ-15.

Both calls are made by a PM Agent with its own library credential under the
existing ``status`` scope; ``views.py`` authenticates them as the status call
does and passes the credential's agent id here. The agent id is never read
from the body (REQ-10).

A refused call raises ``PassRefused`` with a code and an HTTP status, inside
the call's transaction, so it changes no record. The one refusal that does
write, REQ-08's independence refusal, returns a ``Refusal`` instead of
raising, so its ``Refused`` record, the task's comment and cancellation and
the next pass task commit together.

On ``Pass``, REQ-16: Core calls Definition Work Tracking REQ-15's Audited
operation (``artifacts.audited.set_audited``) with each snapshot document's
``auditedChangeCommit``, the commit that last changed it as of commit C. The
operation decides each document on its own and refuses, without failing the
others or the verdict, a document that is not of a specification type
(``no-statuses-for-type``) or whose ``latest_commit`` is not that commit
(``document-changed-since-pass``); such a document keeps its status, and the
pass record's snapshot is its coverage.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Optional

from django.db import transaction
from django.utils import timezone

from artifacts.audited import AuditedDocument, set_audited
from artifacts.models import Artifact
from library import gitrepo

from . import audit_story, authorship, project_config, status_vocabulary
from .models import A2AMessage, PassRecord, WorkItem, WorkItemArtifactLink

START_KEYS = {'sessionId', 'kind', 'model', 'previousCommit', 'agentId', 'actor'}
RECORD_KEYS = {'sessionId', 'verdict', 'agentId', 'actor'}
VERDICTS = (PassRecord.PASS, PassRecord.FAIL)


class PassRefused(Exception):
    def __init__(self, code: str, message: str, http_status: int = 409, **detail):
        super().__init__(message)
        self.code = code
        self.http_status = http_status
        self.detail = detail


@dataclass
class Refusal:
    """REQ-08's refusal: the record it wrote and the evidence that matched."""
    record: PassRecord
    evidence: list = field(default_factory=list)
    next_task_id: Optional[str] = None


def serialize(record: PassRecord) -> dict:
    return {
        'id': record.id, 'storyId': str(record.story_id), 'taskId': str(record.task_id),
        'runBy': record.run_by, 'kind': record.kind, 'model': record.model, 'commit': record.commit,
        'previousCommit': record.previous_commit, 'documents': record.documents,
        'unaccountedCommits': record.unaccounted_commits, 'evidence': record.evidence,
        'outcome': record.outcome, 'startedAt': record.started_at.isoformat(),
        'endedAt': record.ended_at.isoformat() if record.ended_at else None,
    }


def records_for_story(story_id) -> list[dict]:
    """REQ-10's read: every pass record of the story, all outcomes, oldest
    first."""
    return [serialize(r) for r in PassRecord.objects.filter(story_id=story_id).order_by('started_at', 'id')]


# ------------------------------------------------------------------ helpers

def _session(body: dict) -> str:
    session_id = body.get('sessionId')
    if not isinstance(session_id, str) or not session_id.strip():
        raise PassRefused('session-id-required', 'sessionId (a non-empty string) is required', 400)
    return session_id


def _check_keys(body: dict, allowed: set) -> None:
    unknown = set(body) - allowed
    if unknown:
        raise PassRefused('unknown-keys', f'unknown keys: {sorted(unknown)}', 400)


def _baseline(item: WorkItem) -> Optional[str]:
    return status_vocabulary.baseline_of(item.status, project_config.get_custom_statuses(item.project))


def _pass_task_and_story(task_id, agent_id: str, *, lock: bool) -> tuple[WorkItem, WorkItem]:
    task = WorkItem.objects.filter(id=task_id).first()
    if task is None:
        raise PassRefused('no-such-task', f'no work item {task_id}', 404)
    story = audit_story.story_of(task)
    if story is None or not audit_story.is_pass_task(task):
        raise PassRefused('not-an-audit-pass-task', f'{task.id} is not an audit-pass task of an audit story')
    if lock:
        # Serialises start-pass calls on one story (INV-01's index refuses a
        # second open record anyway).
        story = WorkItem.objects.select_for_update().get(id=story.id)
        task = WorkItem.objects.select_for_update().get(id=task.id)
    if task.assignee_agent_id != agent_id:
        raise PassRefused('not-assigned-to-caller', f'{task.id} is not assigned to {agent_id}', 403)
    return task, story


def _story_links(story: WorkItem) -> tuple[Artifact, list[Artifact]]:
    """REQ-02: the audit record at position 0, the audited set from 1 on."""
    links = list(WorkItemArtifactLink.objects.filter(work_item_id=story.id).select_related('artifact')
                 .order_by('position'))
    record = next((link.artifact for link in links if link.position == 0), None)
    audited = [link.artifact for link in links if link.position >= 1]
    if record is None:
        raise PassRefused('audit-record-missing', f'the audit story {story.id} has no link at position 0')
    if not audited:
        raise PassRefused('audited-set-empty', f'the audit story {story.id} has no link at position 1')
    return record, audited


def _location(artifact: Artifact) -> tuple[gitrepo.Repo, str]:
    try:
        return authorship.location(artifact)
    except authorship.NotAGitDocument as err:
        raise PassRefused('document-not-on-main', str(err), artifact=str(artifact.id)) from err


def _main_head(repo: gitrepo.Repo) -> str:
    try:
        return repo.rev(gitrepo.MAIN_BRANCH)
    except gitrepo.GitError as err:
        raise PassRefused('main-unresolvable', f'main of {repo.name!r} cannot be resolved', 503) from err


def _snapshot(audited: list[Artifact], repo: gitrepo.Repo, commit: str) -> list[dict]:
    """REQ-06 step 4: each document's artifact id, path and the commit that
    last changed it as of commit C. A document that is not a file of the
    audit record's repository on ``main`` at C refuses the start, named."""
    documents = []
    for artifact in audited:
        doc_repo, relative = _location(artifact)
        if doc_repo.name != repo.name:
            raise PassRefused('document-not-on-main',
                              f'{artifact.id} ({artifact.path}) is not in the audit record\'s repository '
                              f'{repo.name!r}', artifact=str(artifact.id))
        last = repo.out('log', '-1', '--format=%H', commit, '--', relative)
        if not last or repo.git('cat-file', '-e', f'{commit}:{relative}', check=False).returncode != 0:
            raise PassRefused('document-not-on-main', f'{artifact.id} ({artifact.path}) is not on main at {commit}',
                              artifact=str(artifact.id))
        documents.append({'artifactId': str(artifact.id), 'path': artifact.path, 'commit': last})
    return documents


def _previous_fail(story: WorkItem) -> Optional[PassRecord]:
    """REQ-06 step 6: the story's latest pass record whose outcome is
    ``Fail``."""
    return PassRecord.objects.filter(story_id=story.id, outcome=PassRecord.FAIL) \
        .order_by('-started_at', '-id').first()


def _check_kind(body: dict, previous: Optional[PassRecord]) -> tuple[str, Optional[str]]:
    kind = body.get('kind')
    if kind not in PassRecord.KINDS:
        raise PassRefused('kind-invalid', f'kind must be one of {list(PassRecord.KINDS)}', 400)
    if previous is None:
        if kind != PassRecord.FULL:
            raise PassRefused('first-pass-must-be-full', 'the story\'s first pass must be full')
        return kind, None
    if kind == PassRecord.VERIFICATION and body.get('previousCommit') != previous.commit:
        raise PassRefused('previous-commit-mismatch',
                          f'a verification pass names the previous pass\'s commit, {previous.commit}')
    return kind, previous.commit


def _model(body: dict) -> str:
    model = body.get('model')
    if not isinstance(model, str) or not model.strip():
        raise PassRefused('model-required', 'model (the value dispatch gave the task, or "none named") is '
                                            'required', 400)
    return model


def _unaccounted(repo: gitrepo.Repo, documents: list[dict], commit: str, since: Optional[str]) -> list[dict]:
    """REQ-09: the ``person`` and ``unattributed`` commits that changed the
    set since the previous pass's commit, or since creation for a first
    pass."""
    rows = []
    for document in documents:
        _, relative = gitrepo.split_record_path(document['path'])
        for row in authorship.commit_rows(repo, relative, commit, since):
            if row['source'] in authorship.UNACCOUNTED_SOURCES:
                rows.append({**row, 'artifactId': document['artifactId'], 'path': document['path']})
    return rows


def _matching_evidence(audited: list[Artifact], commit: str, session_id: str) -> list[dict]:
    """REQ-08: every authorship row, of any audited document, naming the
    calling session."""
    matched = []
    for artifact in audited:
        for row in authorship.authors(artifact, commit):
            if row['sessionId'] == session_id:
                matched.append({**row, 'artifactId': str(artifact.id), 'path': artifact.path})
    return matched


def _refusal_comment(evidence: list[dict]) -> str:
    lines = ['[platform:core] pass refused: the calling session authored an audited document.']
    for row in evidence:
        where = f'commit {row["commit"]}' if row['commit'] else f'task {row["taskId"]}' if row['taskId'] else 'creation'
        lines.append(f'  - {row["path"]} ({row["artifactId"]}): {row["source"]}, {row["actor"]}, {where}')
    return '\n'.join(lines)


# --------------------------------------------------------------- start-pass

@transaction.atomic
def start_pass(task_id, agent_id: str, body: dict):
    """REQ-06. Returns the open ``PassRecord``, or a ``Refusal`` (REQ-08)."""
    from .store import _transition_status_core, append_comment

    _check_keys(body, START_KEYS)
    session_id = _session(body)
    task, story = _pass_task_and_story(task_id, agent_id, lock=True)
    if _baseline(task) != 'in-progress':
        raise PassRefused('task-not-in-progress', f'{task.id} is {task.status}, not in-progress')
    if _baseline(story) == 'done':
        raise PassRefused('story-done', f'the audit story {story.id} is done')
    # REQ-14: each pass is a new task, so a task whose pass has a verdict (or
    # was refused) does not start again; only an open record is retried.
    recorded = PassRecord.objects.filter(
        task_id=task.id, outcome__in=[PassRecord.PASS, PassRecord.FAIL, PassRecord.REFUSED]).first()
    if recorded is not None:
        raise PassRefused('pass-already-recorded',
                          f'{task.id} already has pass record {recorded.id} with outcome {recorded.outcome}')
    record_artifact, audited = _story_links(story)
    model = _model(body)

    # Step 2: one open record per story; the same task's is a retry.
    open_record = PassRecord.objects.select_for_update().filter(story_id=story.id, outcome=PassRecord.OPEN).first()
    if open_record is not None and open_record.task_id != task.id:
        raise PassRefused('pass-already-open', f'pass record {open_record.id} of task {open_record.task_id} is open')

    previous = _previous_fail(story)
    kind, previous_commit = _check_kind(body, previous)

    # Steps 3 and 4: commit C is main's head; the caller does not choose it.
    repo, _ = _location(record_artifact)
    commit = _main_head(repo)
    documents = _snapshot(audited, repo, commit)

    now = timezone.now()
    if open_record is not None:
        # A retry of the same task supersedes its open record; the same task
        # continues, so no next pass task is created (REQ-14).
        PassRecord.objects.filter(id=open_record.id).update(outcome=PassRecord.ABANDONED, ended_at=now)

    run_by = f'{agent_id}:{session_id}'
    fields = {'story_id': story.id, 'task_id': task.id, 'agent_id': agent_id, 'session_id': session_id,
              'run_by': run_by, 'kind': kind, 'model': model, 'previous_commit': previous_commit}

    # Step 5: REQ-08's independence check.
    evidence = _matching_evidence(audited, commit, session_id)
    if evidence:
        record = PassRecord.objects.create(**fields, evidence=evidence, outcome=PassRecord.REFUSED,
                                           started_at=now, ended_at=now)
        append_comment(task.id, audit_story.ACTOR, _refusal_comment(evidence))
        _transition_status_core(task.id, 'cancelled', actor=audit_story.ACTOR)
        next_task = audit_story.create_next_pass_task(story)
        return Refusal(record=record, evidence=evidence, next_task_id=str(next_task.id) if next_task else None)

    # Step 7.
    return PassRecord.objects.create(
        **fields, commit=commit, documents=documents,
        unaccounted_commits=_unaccounted(repo, documents, commit, previous_commit),
        outcome=PassRecord.OPEN, started_at=now,
    )


# -------------------------------------------------------------- record-pass

def _check_sessions(task: WorkItem, session_id: str) -> None:
    """REQ-10: when the pass task has A2A submissions in the archive, one of
    them carries the verdict's session id."""
    sessions = {(m or {}).get('sessionId') for m in A2AMessage.objects.filter(
        task__work_item_id=task.id, direction=A2AMessage.SUBMISSION).values_list('metadata', flat=True)}
    if sessions and session_id not in sessions:
        raise PassRefused('session-not-in-archive',
                          f'no archived submission on {task.id} carries the session {session_id}')


def _check_audit_record(record_artifact: Artifact, record: PassRecord) -> None:
    """REQ-13: the audit record, read at ``main``'s head, contains the pass
    record's ``Run by`` and the full commit C."""
    repo, relative = _location(record_artifact)
    head = _main_head(repo)
    shown = repo.git('show', f'{head}:{relative}', check=False)
    content = shown.stdout.decode('utf-8', 'replace') if shown.returncode == 0 else ''
    missing = [label for label, value in (('Run by', record.run_by), ('commit', record.commit)) if value not in content]
    if missing:
        raise PassRefused('audit-record-incomplete',
                          f'the audit record at main {head} lacks the pass\'s {" and ".join(missing)}',
                          missing=missing)


def _open_tasks(story: WorkItem, task: WorkItem) -> list[WorkItem]:
    """REQ-13 condition 1: every other task of the story that is not
    ``done``, except an earlier ``audit-pass`` task whose record holds its
    outcome."""
    closed_pass_tasks = set(PassRecord.objects.filter(story_id=story.id).exclude(outcome=PassRecord.OPEN)
                            .values_list('task_id', flat=True))
    return [t for t in audit_story.story_tasks(story)
            if t.id != task.id and audit_story._baseline(t, t.status) != 'done'
            and not (audit_story.kind_of(t.display_name) == audit_story.KIND_PASS and t.id in closed_pass_tasks)]


def _changed_since(repo: gitrepo.Repo, record: PassRecord) -> list[dict]:
    """REQ-13 condition 2: each snapshot document whose last change on
    ``main`` is not commit C or an ancestor of it."""
    changed = []
    for document in record.documents:
        _, relative = gitrepo.split_record_path(document['path'])
        last = repo.latest_commit(relative)
        if not last or repo.git('merge-base', '--is-ancestor', last, record.commit, check=False).returncode != 0:
            changed.append({**document, 'lastCommit': last or None})
    return changed


@transaction.atomic
def record_pass(task_id, agent_id: str, body: dict) -> PassRecord:
    """REQ-13. Idempotent: a repeat with the recorded verdict returns the
    record; a conflicting verdict is refused."""
    from .store import _transition_status_core

    _check_keys(body, RECORD_KEYS)
    session_id = _session(body)
    verdict = body.get('verdict')
    if verdict not in VERDICTS:
        raise PassRefused('verdict-invalid', f'verdict must be one of {list(VERDICTS)}', 400)
    task, story = _pass_task_and_story(task_id, agent_id, lock=True)

    record = PassRecord.objects.select_for_update().filter(
        task_id=task.id, outcome__in=[PassRecord.OPEN, *VERDICTS]).order_by('-started_at', '-id').first()
    if record is None:
        raise PassRefused('no-pass-record', f'{task.id} has no started pass')
    if record.agent_id != agent_id or record.session_id != session_id:
        raise PassRefused('session-mismatch', f'the pass was started by {record.run_by}')
    if record.outcome != PassRecord.OPEN:
        if record.outcome == verdict:
            return record
        raise PassRefused('verdict-conflict', f'pass record {record.id} already holds {record.outcome}')

    _check_sessions(task, session_id)
    record_artifact, _ = _story_links(story)
    _check_audit_record(record_artifact, record)

    if verdict == PassRecord.PASS:
        open_tasks = _open_tasks(story, task)
        if open_tasks:
            raise PassRefused('tasks-not-done', 'every other task of the audit story must be done: ' + ', '.join(
                f'{t.display_name} ({t.id}, {t.status})' for t in open_tasks),
                tasks=[str(t.id) for t in open_tasks])
        repo, _ = _location(record_artifact)
        changed = _changed_since(repo, record)
        if changed:
            raise PassRefused('documents-changed-since-pass', 'changed on main after the pass\'s commit: ' + ', '.join(
                d['path'] for d in changed), documents=changed)

    PassRecord.objects.filter(id=record.id).update(outcome=verdict, ended_at=timezone.now())
    record.refresh_from_db()

    if verdict == PassRecord.PASS:
        # REQ-15: the story and the pass task reach done in this transaction.
        _transition_status_core(story.id, 'done', actor=audit_story.ACTOR)
        _transition_status_core(task.id, 'done', actor=audit_story.ACTOR)
        # REQ-16: Audited follows the passing pass, in this transaction.
        set_audited(AuditedDocument(d['artifactId'], d['commit']) for d in record.documents)
    else:
        audit_story.create_next_pass_task(story)
    return record
