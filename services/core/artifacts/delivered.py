"""
Delivered, set through Core's status call — Definition Work Tracking REQ-17.

A call setting Delivered must name two things beyond the status:

- ``taskId``: a work item that is a delivery-check task (it has a work-item
  link of type ``delivery-check-for`` from itself to a story) and is assigned
  to the calling agent. Anything else is 403
  ``status-not-settable-by-caller``, the same refusal an agent gets for a
  status outside its row: ``require_delivery_check_task``.
- ``basis``: the artifacts whose linked stories decide it. Every artifact in
  the basis must have at least one work item whose specification link names
  it, and every such work item must be ``done`` (its status resolving to the
  ``done`` baseline, as Core's parent rollup reads it). Otherwise 409
  ``delivered-condition-not-met``, naming the work items not ``done`` and the
  artifacts with none: ``require_basis_done``.

Both read work items only, never another document's status. ``apply_metadata``
calls them inside its own transaction, after the caller row and before the
write, so a refusal writes nothing.
"""

from __future__ import annotations

import uuid

DELIVERY_CHECK_LINK = 'delivery-check-for'


def _refused(message: str, code: str, http_status: int):
    from .models import MetadataRefused

    return MetadataRefused(message, code=code, http_status=http_status)


def require_delivery_check_task(task_id, *, agent_id: str | None) -> None:
    """403 ``status-not-settable-by-caller`` unless ``task_id`` names a
    delivery-check task assigned to ``agent_id``."""
    from workitems.models import WorkItem, WorkItemLink

    from .models import ERROR_STATUS_NOT_SETTABLE_BY_CALLER

    def refuse(reason: str):
        return _refused(f'Delivered needs the calling agent\'s delivery-check task: {reason}',
                        ERROR_STATUS_NOT_SETTABLE_BY_CALLER, 403)

    if task_id is None:
        raise refuse('no taskId was given')
    try:
        task_uuid = task_id if isinstance(task_id, uuid.UUID) else uuid.UUID(str(task_id))
    except ValueError:
        raise refuse('taskId is not a work item id') from None
    task = WorkItem.objects.filter(pk=task_uuid).first()
    if task is None:
        raise refuse(f'no work item {task_uuid}')
    if agent_id is None or task.assignee_agent_id != agent_id:
        raise refuse(f'work item {task_uuid} is not assigned to the calling agent')
    if not WorkItemLink.objects.filter(from_work_item=task, link_type=DELIVERY_CHECK_LINK).exists():
        raise refuse(f'work item {task_uuid} is not a delivery-check task')


def require_basis_done(basis) -> None:
    """409 ``delivered-condition-not-met`` unless every artifact in
    ``basis`` has a linked work item and all of them are ``done``. A basis
    that is missing or empty is a 400: it would hold vacuously."""
    from workitems import project_config, status_vocabulary
    from workitems.models import WorkItemSpecificationLink

    from .models import ERROR_DELIVERED_CONDITION_NOT_MET, MetadataRefused

    if not basis:
        raise MetadataRefused('basis (a non-empty list of artifact ids) is required to set Delivered')
    custom_by_project: dict[str, list] = {}
    unlinked: list[str] = []
    open_items: list[str] = []
    for artifact_id in dict.fromkeys(str(a) for a in basis):
        # BF-042: a deleted item is not counted, done or not.
        links = list(WorkItemSpecificationLink.objects.filter(artifact_id=artifact_id,
                                                              work_item__deleted_at__isnull=True)
                     .select_related('work_item').order_by('work_item_id'))
        if not links:
            unlinked.append(artifact_id)
        for link in links:
            item = link.work_item
            if item.project not in custom_by_project:
                custom_by_project[item.project] = project_config.get_custom_statuses(item.project)
            if status_vocabulary.baseline_of(item.status, custom_by_project[item.project]) != 'done':
                open_items.append(f'{item.pk} ({item.status})')
    if open_items or unlinked:
        parts = []
        if open_items:
            parts.append('work items not done: ' + ', '.join(open_items))
        if unlinked:
            parts.append('artifacts no work item links: ' + ', '.join(unlinked))
        raise _refused('; '.join(parts), ERROR_DELIVERED_CONDITION_NOT_MET, 409)
