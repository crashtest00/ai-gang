"""
The parked marker (Verdict Check and Rework REQ-08 to REQ-10, Core's part).

A parked item is one the platform has stopped working on and that waits for a
person. ScrumMaster sets and clears the marker with the commands ``park`` and
``unpark``; a person clears it with ``resume`` (``library/work_items.py``);
and ``store._apply_status_change`` calls ``after_status_change`` for every
recorded status change, so a caller's transition and the rollup both reach it.

Every function that writes takes the item's row lock first, so two commands,
or two clicks, on one item run one after the other. The two unique
constraints of ``WorkItemParking`` hold the same rules in the database.
"""

from __future__ import annotations

import uuid
from typing import Optional

from django.db import transaction
from django.utils import timezone

from . import project_config, status_vocabulary, write_gate
from .models import WorkItem, WorkItemArtifact, WorkItemParking

ACTOR = 'system'

# How a marker was cleared, for the ways that Core decides. `unpark` names its
# own ways, and may not use one of these.
RESUMED = 'resumed'
MOVED = 'moved'
REPLACED = 'replaced'
CORE_WAYS = (RESUMED, MOVED, REPLACED, 'done', 'cancelled', 'in-review')

# The origins of a person's own status change.
PERSON_ORIGINS = (write_gate.Origins.ADMIN_UI, write_gate.Origins.JIRA_WEBHOOK)


class ResumeRefusedError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _text(args: dict, command: str, name: str, *, required: bool = True) -> Optional[str]:
    from .store import ValidationError

    value = args.get(name)
    if value is None and not required:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ValidationError(f'{command}: {name} must be a string that is not blank')
    return value


def _locked_item(args: dict, command: str) -> WorkItem:
    from .store import ValidationError

    item = WorkItem.objects.select_for_update().filter(id=_uuid(args, command, 'workItemId')).first()
    if item is None:
        raise ValidationError(f'{command}: no work item {args["workItemId"]}')
    return item


def _uuid(args: dict, command: str, name: str, *, required: bool = True) -> Optional[uuid.UUID]:
    from .store import ValidationError

    value = _text(args, command, name, required=required)
    try:
        return uuid.UUID(value) if value is not None else None
    except ValueError:
        raise ValidationError(f'{command}: {name} is not an id') from None


def _open_marker(item: WorkItem) -> Optional[WorkItemParking]:
    return WorkItemParking.objects.filter(work_item_id=item.id, cleared_at__isnull=True).first()


def _clear(marker: WorkItemParking, how: str, actor: Optional[str], message_id: Optional[str] = None) -> None:
    marker.cleared_at = timezone.now()
    marker.cleared_how = how
    marker.cleared_by = actor or ACTOR
    marker.cleared_message_id = message_id
    marker.save(update_fields=['cleared_at', 'cleared_how', 'cleared_by', 'cleared_message_id'])


@transaction.atomic
def park(args: dict, *, actor: Optional[str] = None) -> Optional[WorkItemParking]:
    """The ``park`` command: the marker, its one comment and its status, in
    one transaction. Returns None when it changes nothing: the item has had a
    marker with this cause key before, open or cleared, or it is already
    ``done`` or ``cancelled``. An open marker with another key is replaced."""
    from . import store

    item = _locked_item(args, 'park')
    cause = args.get('cause')
    if cause not in WorkItemParking.CAUSES:
        raise store.ValidationError(f'park: cause must be one of {", ".join(WorkItemParking.CAUSES)}')
    cause_key = _text(args, 'park', 'causeKey')
    reason = _text(args, 'park', 'reason')
    comment = _text(args, 'park', 'comment')
    pull_request = _text(args, 'park', 'pullRequest', required=False)
    new_status = _text(args, 'park', 'newStatus', required=False)
    verification_id = _uuid(args, 'park', 'verificationId', required=cause == WorkItemParking.NO_VERDICT)
    if verification_id and not WorkItem.objects.filter(id=verification_id, project=item.project).exists():
        raise store.ValidationError(f'park: the project has no verification {verification_id}')

    if WorkItemParking.objects.filter(work_item_id=item.id, cause_key=cause_key).exists():
        return None
    if store.work_item_baseline(item) in ('done', 'cancelled'):
        return None

    # The status that parking gave the item, which `unpark` may take back. A
    # replaced marker hands its own on while the item still has it.
    moved_to = None
    replaced = _open_marker(item)
    if replaced is not None:
        moved_to = replaced.moved_to if replaced.moved_to == item.status else None
        _clear(replaced, REPLACED, actor)
    if new_status is not None and new_status != item.status:
        store.transition_status(item.id, new_status, actor=actor)
        moved_to = new_status
    marker = WorkItemParking.objects.create(
        work_item=item, cause=cause, cause_key=cause_key, reason=reason, verification_id=verification_id,
        pull_request=store.normalize_reference(pull_request), moved_to=moved_to,
    )
    store.append_comment(item.id, actor or ACTOR, comment)
    return marker


@transaction.atomic
def unpark(args: dict, *, actor: Optional[str] = None, message_id: Optional[str] = None) -> bool:
    """The ``unpark`` command. False when it changes nothing: the item is not
    parked, or this message already cleared a marker, so a second delivery
    cannot clear a newer one. The new status is applied only to an item that
    parking had moved and that has not moved since."""
    from . import store

    item = _locked_item(args, 'unpark')
    why = _text(args, 'unpark', 'why')
    if why in CORE_WAYS:
        raise store.ValidationError(f'unpark: "{why}" is a way that only Core gives')
    new_status = _text(args, 'unpark', 'newStatus', required=False)

    marker = _open_marker(item)
    if marker is None:
        return False
    if message_id and WorkItemParking.objects.filter(work_item_id=item.id, cleared_message_id=message_id).exists():
        return False
    _clear(marker, why, actor, message_id)
    if new_status is not None and marker.moved_to == item.status:
        store.transition_status(item.id, new_status, actor=actor)
    return True


def after_status_change(item: WorkItem, old_status: str, actor: Optional[str], origin: str) -> None:
    """Clears the marker when the item becomes ``done`` or ``cancelled``, when
    a person moves it out of ``needs-clarification``, and when a story parked
    for its check reaches ``in-review``, by a pass or by a person who
    overrides the check (Story Gate REQ-08). The caller holds the row lock."""
    marker = _open_marker(item)
    if marker is None:
        return
    custom_statuses = project_config.get_custom_statuses(item.project)
    old = status_vocabulary.baseline_of(old_status, custom_statuses)
    new = status_vocabulary.baseline_of(item.status, custom_statuses)
    if new in ('done', 'cancelled') or (new == 'in-review' and marker.cause == WorkItemParking.STORY_CHECK):
        _clear(marker, new, actor)
    elif old == 'needs-clarification' and new != old and origin in PERSON_ORIGINS:
        _clear(marker, MOVED, actor)


def _resume_comment(item: WorkItem, marker: WorkItemParking, username: str) -> str:
    pull_request = marker.pull_request or WorkItemArtifact.objects.filter(
        work_item_id=item.id, artifact_type='pull_request',
    ).order_by('-created_at').values_list('reference', flat=True).first()
    if not pull_request:
        return (f'{username} resumed this item. No pull request is recorded for it. Report the pull request '
                'when the work is done.')
    return (f'{username} resumed this item. Its open pull request is {pull_request}. Push to the branch of that '
            'pull request, do not open a new one, and report it when the work is done.')


@transaction.atomic
def resume(item: WorkItem, *, username: str) -> None:
    """A person's Resume (REQ-10) of an item whose row the caller has locked.
    The marker is cleared first, so the status change finds none. A move that
    the store refuses raises, and the marker and the comment roll back with
    it."""
    from . import store

    origin = write_gate.Origins.ADMIN_UI
    marker = _open_marker(item)
    if marker is None:
        raise ResumeRefusedError('NOT_PARKED', 'This item is not parked, so there is nothing to resume.')
    if marker.cause == WorkItemParking.STORY_CHECK:
        raise ResumeRefusedError(
            'STORY_CHECK', 'This story is parked by its check and cannot be resumed. Add a subtask. Or move the '
                           'story by hand to in-review, then accept it in the acceptance view on its card. That '
                           'overrides the check. Or cancel the story.')
    _clear(marker, RESUMED, username)
    if marker.cause == WorkItemParking.NO_VERDICT:
        verification = WorkItem.objects.select_for_update().filter(id=marker.verification_id).first()
        if verification is None or store.work_item_baseline(verification) != 'failed':
            raise ResumeRefusedError(
                'VERIFICATION_NOT_FAILED', 'The verification of this item is no longer failed, so there is no '
                                           'verification to start again.')
        store.transition_status(verification.id, 'ready', actor=username, origin=origin)
        return
    store.append_comment(item.id, ACTOR, _resume_comment(item, marker, username), origin=origin)
    store.transition_status(item.id, 'ready', actor=username, origin=origin)


def open_markers(items) -> dict:
    """The open marker of each of ``items`` that has one, by item id, in one
    query for any number of items."""
    markers = WorkItemParking.objects.filter(
        work_item_id__in=[item.id for item in items], cleared_at__isnull=True).select_related('verification')
    return {marker.work_item_id: marker for marker in markers}


def project_markers(project: str) -> list[tuple]:
    """``(work item id, open marker or None, newest cleared marker or None)``
    for each item of the project that is parked or was ever cleared. A
    replaced marker is no clearing: the item stayed parked."""
    # BF-042: the markers of a deleted item are left out.
    markers = WorkItemParking.objects.filter(work_item__project=project, work_item__deleted_at__isnull=True)
    parked = {marker.work_item_id: marker for marker in markers.filter(cleared_at__isnull=True)}
    cleared = {marker.work_item_id: marker for marker in markers.filter(cleared_at__isnull=False).exclude(
        cleared_how=REPLACED).order_by('work_item_id', '-cleared_at').distinct('work_item_id')}
    return [(item_id, parked.get(item_id), cleared.get(item_id)) for item_id in sorted({*parked, *cleared})]
