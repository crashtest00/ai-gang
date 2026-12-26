"""
What Core's stored rows say about a decision, for the library API's reads and
writes (Work Item Modal REQ-03, REQ-05).

A **decision** is a work item with a User Assignee that a ``records`` link
points to, from its record task (PM Agents REQ-17). It is closed when its
baseline status is terminal (``done``, ``cancelled`` or ``failed``), so a
project's custom status counts as the baseline it declares, and open
otherwise.

A comment by the decision's User Assignee moves a ``proposed`` record task to
``ready`` (``store._ready_record_tasks_on_answer``), whatever the decision's
own status. A free comment would then count as an answer, so
``comment_refusal`` refuses one on an open decision and on a closed one that
still has a ``proposed`` record task. That test reads the task's stored
status, as the code it guards against does.

**Lock order.** A write that depends on these facts takes its locks with
``lock_with_record_tasks``: the work item's row, then each record task's row
in order of id.
"""

from __future__ import annotations

from dataclasses import dataclass

from django.db.models import Exists, OuterRef, Q

from workitems import store
from workitems.models import ProjectStatusConfig, WorkItem, WorkItemLink
from workitems.status_vocabulary import MINIMUM_STATUSES, TERMINAL_STATUSES

OPEN = 'open'
CLOSED = 'closed'


@dataclass(frozen=True)
class CommentRefusal:
    error: str
    message: str


OPEN_DECISION = CommentRefusal(
    'OPEN_DECISION', 'This is an open decision. Answer it instead of commenting on it.')
RECORD_TASK_PROPOSED = CommentRefusal(
    'RECORD_TASK_PROPOSED', 'This decision is closed, but its record task has not started. '
                            'A comment now could be recorded as its answer.')


def record_tasks(work_item_id, *, lock: bool = False) -> list[WorkItem]:
    """The work items that a ``records`` link joins to this one, in order of
    id; with ``lock``, their rows are locked in that order."""
    ids = list(WorkItemLink.objects.filter(
        to_work_item_id=work_item_id, link_type=store.RECORDS_LINK_TYPE,
    ).values_list('from_work_item_id', flat=True))
    rows = WorkItem.objects.select_for_update() if lock else WorkItem.objects
    return list(rows.filter(id__in=ids).order_by('id'))


def lock_with_record_tasks(work_item_id) -> tuple[WorkItem | None, list[WorkItem]]:
    """The work item and its record tasks, locked in the one order every
    write takes them; ``(None, [])`` when there is no such item. Call it
    inside a transaction. The lock on the item's row also holds back a new
    ``records`` link to it, whose foreign key needs that row."""
    item = WorkItem.objects.select_for_update().filter(id=work_item_id).first()
    if item is None:
        return None, []
    return item, record_tasks(work_item_id, lock=True)


def decision_state(item: WorkItem, tasks: list[WorkItem]) -> str | None:
    """``OPEN`` or ``CLOSED`` for a decision, None for any other item.
    ``tasks`` are the item's record tasks."""
    if not tasks or item.assignee_user_id is None:
        return None
    return CLOSED if store.work_item_baseline(item) in TERMINAL_STATUSES else OPEN


def decisions():
    """Every decision, open or closed, as a query."""
    return WorkItem.objects.filter(
        # BF-042: a deleted record task does not make its item a decision.
        Exists(WorkItemLink.objects.filter(to_work_item_id=OuterRef('id'), link_type=store.RECORDS_LINK_TYPE,
                                           from_work_item__deleted_at__isnull=True)),
        assignee_user__isnull=False,
    )


def open_decisions():
    """The decisions ``decision_state`` calls ``OPEN``, as a query."""
    declared_terminal = ProjectStatusConfig.objects.filter(
        project=OuterRef('project'), status=OuterRef('status'), baseline_status__in=TERMINAL_STATUSES)
    return decisions().exclude(
        Q(status__in=TERMINAL_STATUSES) | (~Q(status__in=MINIMUM_STATUSES) & Exists(declared_terminal)))


def comment_refusal(item: WorkItem, tasks: list[WorkItem]) -> CommentRefusal | None:
    """Why the comment write refuses this item, or None when it is
    commentable."""
    state = decision_state(item, tasks)
    if state == OPEN:
        return OPEN_DECISION
    if state == CLOSED and any(task.status == 'proposed' for task in tasks):
        return RECORD_TASK_PROPOSED
    return None
