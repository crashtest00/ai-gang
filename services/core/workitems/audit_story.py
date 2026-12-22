"""
Shovel Ready Audit Story (v8.2) — the audit story's rules inside Core's
work-item writes.

An **audit story** is a work item whose ``type`` is step 6's IRI,
``artifacts.definition_steps.AUDIT_STEP_IRI`` (REQ-01). A **task of the audit
story** is a work item of type ``task`` whose parent chain reaches it. A
task's **kind** is the prefix of its ``displayName`` before ``': '``, one of
``KINDS`` (REQ-03); a task naming no kind is accepted and has no kind rule.

``store.py`` calls this module at four points, and nothing else does:

- ``create_work_item``: ``refuse_nested_pass_task`` before the row is written
  (REQ-07), and ``create_scope_task`` after an audit story is written, in the
  same transaction (REQ-01).
- ``_validate_transition`` and ``_recompute_parent_rollup``: ``done_refusal``
  (REQ-14's ``done``-without-verdict refusal, REQ-15's audit-story refusal).
  The rollup does not pass through ``_validate_transition``, so it asks
  separately and leaves the parent open on a refusal.
- ``_apply_status_change``: ``after_status_change`` records ``Abandoned`` for
  an ``audit-pass`` task that ends ``failed`` or ``cancelled`` and creates
  the next pass task (REQ-14).

``pass_records.py`` (start-pass and record-pass) uses ``create_next_pass_task``
and the kind and story readers.
"""

from __future__ import annotations

import uuid
from typing import Optional

from django.utils import timezone

from artifacts.definition_steps import AUDIT_STEP_IRI

from . import assignment, project_config, status_vocabulary, write_gate
from .models import PassRecord, WorkItem

KIND_SCOPE = 'audit-scope'
KIND_MECHANICAL = 'audit-mechanical'
KIND_CODE_CLAIMS = 'audit-code-claims'
KIND_PASS = 'audit-pass'
KIND_FACT = 'audit-fact'
KIND_REMEDIATION = 'audit-remediation'
KINDS = (KIND_SCOPE, KIND_MECHANICAL, KIND_CODE_CLAIMS, KIND_PASS, KIND_FACT, KIND_REMEDIATION)
KIND_SEPARATOR = ': '

TASK_TYPE = 'task'
# Every PM Agent task of the audit story is `pm-drafting-agent`'s (REQ-01).
RESPONSIBLE_AGENT = 'pm-drafting-agent'
# The actor of every write Core makes on its own account here.
ACTOR = 'platform:core'

# The parent chain is walked at most this far; a longer chain is not a
# well-formed work tree and is treated as reaching no audit story.
_MAX_DEPTH = 64


def kind_of(display_name: Optional[str]) -> Optional[str]:
    """The kind a ``displayName`` names by its prefix, or None (REQ-03)."""
    if not display_name or KIND_SEPARATOR not in display_name:
        return None
    prefix = display_name.split(KIND_SEPARATOR, 1)[0]
    return prefix if prefix in KINDS else None


def kind_name(kind: str, subject: str) -> str:
    return f'{kind}{KIND_SEPARATOR}{subject}'


def is_audit_story(item: Optional[WorkItem]) -> bool:
    return item is not None and item.type == AUDIT_STEP_IRI


def story_of(item: WorkItem) -> Optional[WorkItem]:
    """The audit story an item's parent chain reaches, or None. The item
    itself is not counted."""
    parent_id, depth = item.parent_id, 0
    while parent_id is not None and depth < _MAX_DEPTH:
        parent = WorkItem.objects.filter(id=parent_id).first()
        if parent is None:
            return None
        if is_audit_story(parent):
            return parent
        parent_id, depth = parent.parent_id, depth + 1
    return None


def is_pass_task(item: Optional[WorkItem]) -> bool:
    """An ``audit-pass`` task of an audit story."""
    return (item is not None and item.type == TASK_TYPE and kind_of(item.display_name) == KIND_PASS
            and story_of(item) is not None)


def story_tasks(story: WorkItem) -> list[WorkItem]:
    """Every task of the audit story: each work item of type ``task`` whose
    parent chain reaches it, at any depth."""
    found, frontier, seen = [], [story.id], {story.id}
    while frontier:
        children = list(WorkItem.objects.filter(parent_id__in=frontier).order_by('created_at', 'id'))
        frontier = []
        for child in children:
            if child.id in seen:
                continue
            seen.add(child.id)
            frontier.append(child.id)
            if child.type == TASK_TYPE:
                found.append(child)
    return found


def _baseline(item: WorkItem, status: str) -> Optional[str]:
    return status_vocabulary.baseline_of(status, project_config.get_custom_statuses(item.project))


def records_in_local_mode(project: str) -> bool:
    """The audit story's own writes are recorded only where Core is the
    write authority: a project in Jira mode refuses a create from any origin
    but Jira's webhook, so Core makes none of them there."""
    return write_gate.route(project, write_gate.Origins.DIRECT) == write_gate.RECORD


def responsible_agent_for(project: str) -> Optional[str]:
    """``pm-drafting-agent`` when the platform's assignment validator accepts
    it for the project, else None: a project whose agents list does not name
    it gets the task unassigned, for a person to assign."""
    verdict = assignment.validate_assignment(project, RESPONSIBLE_AGENT)
    return RESPONSIBLE_AGENT if verdict.get('ok') else None


# ----------------------------------------------------------------- creation

def refuse_nested_pass_task(input: dict) -> None:
    """REQ-07: an ``audit-pass`` task MUST NOT be created as the child of an
    ``audit-pass`` task. Every other child, the adjudication task included,
    is accepted."""
    from .store import ValidationError

    if input.get('type') != TASK_TYPE or kind_of(input.get('displayName')) != KIND_PASS:
        return
    parent_id = input.get('parentId')
    if not parent_id:
        return
    parent = WorkItem.objects.filter(id=parent_id).first()
    if is_pass_task(parent):
        raise ValidationError(
            f'createWorkItem: audit-pass-under-audit-pass: an {KIND_PASS} task cannot be the child of the '
            f'{KIND_PASS} task {parent.id}; a pass is one task over the whole set'
        )


def create_scope_task(story: WorkItem) -> Optional[WorkItem]:
    """REQ-01: the audit story's one ``audit-scope`` task, ``proposed``,
    created by the caller in the story's own creating transaction."""
    from .store import create_work_item

    if not is_audit_story(story) or not records_in_local_mode(story.project):
        return None
    if responsible_agent_for(story.project) is None:
        # No project without pm-drafting-agent gets an unassignable task (the
        # rule delivery_check.py applies to the Delivered task).
        return None
    return create_work_item({
        'id': uuid.uuid4(), 'project': story.project, 'type': TASK_TYPE,
        'displayName': kind_name(KIND_SCOPE, story.display_name), 'status': 'proposed',
        'parentId': story.id, 'assigneeAgentId': responsible_agent_for(story.project),
    }, actor=ACTOR)


def create_next_pass_task(story: WorkItem) -> Optional[WorkItem]:
    """REQ-14: the next ``audit-pass`` task, for ``pm-drafting-agent``, unless
    the story is ``done``, ``cancelled`` or ``failed``. It is
    ``waiting-on-dependency`` with a ``blocks`` link from every task of the
    story that is not ``done`` and is not an ``audit-pass`` task, or
    ``ready`` when there is none. Called inside the transaction that records
    the outcome."""
    from .store import _create_link_core, create_work_item

    story = WorkItem.objects.filter(id=story.id).first()
    if story is None or _baseline(story, story.status) in status_vocabulary.TERMINAL_STATUSES:
        return None
    if responsible_agent_for(story.project) is None:
        return None
    tasks = story_tasks(story)
    blockers = [t for t in tasks if _baseline(t, t.status) != 'done' and kind_of(t.display_name) != KIND_PASS]
    number = sum(1 for t in tasks if kind_of(t.display_name) == KIND_PASS) + 1
    task_id = uuid.uuid4()
    create_work_item({
        'id': task_id, 'project': story.project, 'type': TASK_TYPE,
        'displayName': kind_name(KIND_PASS, f'{story.display_name} (pass {number})'),
        'status': 'waiting-on-dependency' if blockers else 'ready',
        'parentId': story.id, 'assigneeAgentId': responsible_agent_for(story.project),
    }, actor=ACTOR)
    for blocker in blockers:
        _create_link_core(blocker.id, task_id, 'blocks', actor=ACTOR)
    return WorkItem.objects.get(id=task_id)


# ------------------------------------------------------------------- guards

def done_refusal(item: WorkItem) -> Optional[str]:
    """Why ``item`` may not reach ``done``, or None.

    - An audit story needs a recorded ``Pass`` (REQ-15).
    - An ``audit-pass`` task needs a recorded verdict, ``Pass`` or ``Fail``
      (REQ-14).

    Asked by a caller's transition and by Core's parent rollup alike."""
    if is_audit_story(item):
        if not PassRecord.objects.filter(story_id=item.id, outcome=PassRecord.PASS).exists():
            return (f'audit-story-without-pass: the audit story {item.id} reaches done only when a pass '
                    f'records Pass')
        return None
    if item.type == TASK_TYPE and kind_of(item.display_name) == KIND_PASS and story_of(item) is not None:
        if not PassRecord.objects.filter(task_id=item.id, outcome__in=[PassRecord.PASS, PassRecord.FAIL]).exists():
            return (f'audit-pass-without-verdict: the {KIND_PASS} task {item.id} reaches done only when its '
                    f'pass record holds a verdict')
    return None


# ------------------------------------------------------ after a status change

def after_status_change(item: WorkItem, new_status: str) -> None:
    """REQ-14: an ``audit-pass`` task that reaches ``failed`` or ``cancelled``
    with its pass record open closes it ``Abandoned``; with no pass record,
    Core creates one ``Abandoned`` with the task and no commit, ``Run by`` or
    documents. Either way the next pass task follows. A task whose record is
    already closed (a verdict, or REQ-08's ``Refused``) changes nothing here:
    that outcome's own transaction made the next task."""
    if item.type != TASK_TYPE or kind_of(item.display_name) != KIND_PASS:
        return
    if _baseline(item, new_status) not in ('failed', 'cancelled'):
        return
    story = story_of(item)
    if story is None or not records_in_local_mode(item.project):
        return
    records = list(PassRecord.objects.select_for_update().filter(task_id=item.id))
    now = timezone.now()
    open_records = [r for r in records if r.outcome == PassRecord.OPEN]
    if open_records:
        PassRecord.objects.filter(id__in=[r.id for r in open_records]).update(
            outcome=PassRecord.ABANDONED, ended_at=now)
    elif not records:
        PassRecord.objects.create(story_id=story.id, task_id=item.id, outcome=PassRecord.ABANDONED,
                                  started_at=now, ended_at=now)
    else:
        return
    create_next_pass_task(story)
