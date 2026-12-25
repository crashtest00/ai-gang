"""
A failure, a deployment or a late push that no work item claims
(delivery-monitoring.md REQ-08).

A build message names pull requests, and `beta_deployment` resolves each one to
the work items that recorded it. A reference that no work item recorded comes
here. So does a late push whose pull request no work item recorded
(repository-hygiene.md REQ-04), through `surface_late_push`. When the pull request's branch names an item of the project, that item
gets one comment. Otherwise the project's activity gets one row.

The branch name is only a hint: no status moves, no association is recorded
and nobody is dispatched because of it. A person decides.
"""

from __future__ import annotations

import uuid
from typing import Any, Optional

from django.db.models import Q
from django.utils import timezone

from . import activity, registry, store
from .models import WorkItem

ACTIVITY_KIND = 'delivery-unattributed'
FAILURE = 'failure'
DEPLOYMENT = 'deployment'
LATE_PUSH = 'late-push'

UNCLAIMED_AUTHOR = 'system'

# What the comment on a marked failure says, also on an item that recorded the
# pull request (REQ-07). A project failure's text asks the reader to fix the
# code, which would be wrong here.
INFRASTRUCTURE_FAILURE_TEXT = (
    'The CI infrastructure failed during a build of this pull request. The failure does not come from the '
    "project's code. The build will not be started again by itself."
)


def is_infrastructure_failure(payload: dict[str, Any]) -> bool:
    """REQ-06's mark, which is `true` or absent."""
    return payload.get('infrastructure') is True


def _branch_of(reference: str, payload: dict[str, Any]) -> Optional[str]:
    """The branch that the message gives for the reference, or None: a message
    from an older build file has no `branches`. Both sides are compared in
    normalized form."""
    branches = payload.get('branches')
    if not isinstance(branches, dict):
        return None
    wanted = store.normalize_reference(reference)
    for url, branch in branches.items():
        if store.normalize_reference(url) == wanted and isinstance(branch, str) and branch:
            return branch
    return None


def _as_id(text: str) -> Optional[uuid.UUID]:
    """The text as a work item's id, or None. `uuid.UUID` also reads forms
    that nobody writes an id in, such as 32 digits with no hyphens."""
    try:
        parsed = uuid.UUID(text)
    except ValueError:
        return None
    return parsed if str(parsed) == text.lower() else None


def item_named_by_branch(branch: Optional[str], project: str) -> Optional[WorkItem]:
    """The project's item that the branch names, or None. Agents name a branch
    `feature/<reference>-short-slug`, where the reference is the item's
    external key or its id. The text after the first `/` must be the reference,
    or start with it and go on with `-`. The longest match wins."""
    _, slash, name = (branch or '').partition('/')
    if not slash:
        return None
    parts = name.split('-')
    candidates = [part for part in ('-'.join(parts[:n]) for n in range(len(parts), 0, -1)) if part]
    ids = {candidate: _as_id(candidate) for candidate in candidates}
    items = list(WorkItem.objects.filter(
        Q(external_key__in=candidates) | Q(id__in=[item_id for item_id in ids.values() if item_id]),
        project__iexact=registry.normalize_project_name(project),
    ))
    for candidate in candidates:
        for item in items:
            if item.external_key == candidate or item.id == ids[candidate]:
                return item
    return None


# The closing sentences of every comment that a branch name earns.
CLOSING_TEXT = (
    'This work item had not recorded the pull request. It gets this comment because the branch names it. '
    'Its status was not changed, and nobody was dispatched for it. A person decides what happens next.'
)


def comment_body(reference: str, branch: str, event: str, payload: dict[str, Any]) -> str:
    if event == DEPLOYMENT:
        happened = 'This pull request was deployed to beta.'
    elif is_infrastructure_failure(payload):
        happened = INFRASTRUCTURE_FAILURE_TEXT
    else:
        happened = 'A build that contains this pull request failed.'
    lines = [f'{happened}\n', f'Pull request: {reference}', f'Branch: {branch}']
    if event == FAILURE and payload.get('failed_stage'):
        lines.append(f'Failed stage: {payload["failed_stage"]}')
    if payload.get('build_url'):
        lines.append(f'Build log: {payload["build_url"]}')
    lines.append(f'\n{CLOSING_TEXT}')
    return '\n'.join(lines)


def late_push_comment_body(reference: str, branch: str, head_commit: str) -> str:
    return '\n'.join([
        'A commit was pushed to the branch after its pull request had merged.\n',
        f'Pull request: {reference}', f'Branch: {branch}', f'Commit: {head_commit}',
        f'\n{CLOSING_TEXT}',
    ])


def late_push_key(project: str, reference: str, head_commit: str) -> str:
    """The key of the comment or the row. Every build that finds the same
    commit sends a message with an id of its own, so the key comes from what
    the message says: the project, the normalized pull request and the
    commit. Both keys are unique across all projects, so the project is in
    it."""
    return (f'delivery-unclaimed:{LATE_PUSH}:{registry.normalize_project_name(project)}:'
            f'{store.normalize_reference(reference)}:{head_commit}')


def surface_late_push(reference: str, branch: Optional[str], head_commit: str, project: str) -> None:
    """One comment on the item of the project that the branch names, or one
    row of the project's activity. Unlike `surface`, the message's own
    `branch` is the branch, and there is no build log and no failed stage."""
    key = late_push_key(project, reference, head_commit)
    item = item_named_by_branch(branch, project)
    if item is not None:
        store.append_comment(
            item.id, UNCLAIMED_AUTHOR, late_push_comment_body(reference, branch, head_commit), source_message_id=key,
        )
        return
    activity.record_activity(
        project, ACTIVITY_KIND, timezone.now(),
        {
            'reference': reference, 'branch': branch, 'event': LATE_PUSH, 'head_commit': head_commit,
            'build_url': None, 'failed_stage': None,
        },
        key,
    )


def surface(references: list[str], payload: dict[str, Any], project: str, *, event: str,
            source_message_id: Optional[str]) -> None:
    """One comment or one activity row for each reference. The message's id
    and the reference key both, so a redelivered message adds nothing."""
    for reference in references:
        key = f'delivery-unclaimed:{source_message_id}:{store.normalize_reference(reference)}'
        branch = _branch_of(reference, payload)
        item = item_named_by_branch(branch, project)
        if item is not None:
            store.append_comment(
                item.id, UNCLAIMED_AUTHOR, comment_body(reference, branch, event, payload), source_message_id=key,
            )
            continue
        activity.record_activity(
            project, ACTIVITY_KIND, timezone.now(),
            {
                'reference': reference, 'branch': branch, 'event': event, 'build_url': payload.get('build_url'),
                'failed_stage': payload.get('failed_stage') if event == FAILURE else None,
            },
            key,
        )
