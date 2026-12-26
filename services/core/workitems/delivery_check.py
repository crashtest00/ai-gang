"""
The Delivered task — Definition Work Tracking REQ-16, Story Foundry REQ-10
and REQ-11 (v8.2).

When a work item that carries a specification link reaches ``done`` by any
path, Core's parent rollup included, Core creates one task for
``pm-drafting-agent``: type ``task``, no parent, status ``ready``, an artifact
link to the specification the item links, a work-item link of type
``delivery-check-for`` from the task to the item, and a description naming
the item, the specification and the rule the Delivered call applies.

``store._apply_status_change`` calls ``after_status_change`` for every
recorded status change, so a caller's transition and the rollup both reach
it. Nothing is created:

- for a move to any status but ``done``, or an item with no specification
  link;
- in a project whose ``agents`` list does not name ``pm-drafting-agent``
  (v8.2 audit-record Decision 4), read through the platform's assignment
  validator: the move proceeds as before;
- while a delivery-check task for the item is open, that is, not ``done``,
  ``cancelled`` or ``failed`` (REQ-11). An item moved out of ``done`` and
  back after its task closed gets a new one;
- in a project in Jira mode, where Core creates no work item of its own.
"""

from __future__ import annotations

import uuid

from artifacts.delivered import DELIVERY_CHECK_LINK

from . import project_config, status_vocabulary
from .audit_story import ACTOR, RESPONSIBLE_AGENT, TASK_TYPE, records_in_local_mode, responsible_agent_for
from .models import WorkItem, WorkItemLink, WorkItemSpecificationLink

NAME_PREFIX = 'Delivered check: '


def _open_task_exists(item: WorkItem) -> bool:
    custom_statuses = project_config.get_custom_statuses(item.project)
    # BF-042: a deleted check task is not an open one.
    linked = WorkItemLink.objects.filter(to_work_item_id=item.id, link_type=DELIVERY_CHECK_LINK,
                                         from_work_item__deleted_at__isnull=True) \
        .values_list('from_work_item__status', flat=True)
    return any(status_vocabulary.baseline_of(status, custom_statuses) not in status_vocabulary.TERMINAL_STATUSES
               for status in linked)


def _description(item: WorkItem, link: WorkItemSpecificationLink) -> str:
    artifact = link.artifact
    return (
        f'Delivered check for "{item.display_name}" ({item.id}), which reached done.\n'
        f'Specification: {artifact.original_filename or artifact.path} ({artifact.id}), '
        f'requirement {link.requirement_id}.\n'
        'Rule: the status call setting Delivered names this task as taskId and a basis (the Feature '
        'itself, or for a PRD the Features it governs). Core accepts it only if every artifact in the basis '
        'is linked by at least one work item through its specification link and every such work item is '
        'done; otherwise it refuses with delivered-condition-not-met, naming the work items not done.'
    )


def after_status_change(item: WorkItem, new_status: str) -> None:
    custom_statuses = project_config.get_custom_statuses(item.project)
    if status_vocabulary.baseline_of(new_status, custom_statuses) != 'done':
        return
    link = WorkItemSpecificationLink.objects.filter(work_item_id=item.id).select_related('artifact').first()
    if link is None:
        return
    if not records_in_local_mode(item.project) or responsible_agent_for(item.project) is None:
        return
    if _open_task_exists(item):
        return

    from .store import _create_link_core, create_work_item

    task_id = uuid.uuid4()
    create_work_item({
        'id': task_id, 'project': item.project, 'type': TASK_TYPE,
        'displayName': f'{NAME_PREFIX}{item.display_name}', 'description': _description(item, link),
        'status': 'ready', 'assigneeAgentId': RESPONSIBLE_AGENT, 'artifactLinks': [str(link.artifact_id)],
    }, actor=ACTOR)
    _create_link_core(task_id, item.id, DELIVERY_CHECK_LINK, actor=ACTOR)
