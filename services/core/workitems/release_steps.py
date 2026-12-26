"""
The steps of a release in production (Release in Vertair REQ-09 and REQ-10,
Core's part).

The production job merges a release, deploys it and tags it. After each step
it reports the step here. Each value is written once, so a job that stopped
can run again and go on from where it was.

A step is accepted at any status of the release, `cancelled` too, because it
states what happened. Nothing here reads or changes the status.
"""

from __future__ import annotations

import re
from typing import Any

from django.db import transaction
from django.utils import timezone

from . import audit_story, store
from .models import WorkItem, WorkItemReleaseDetail

MERGE = 'merge'
DEPLOYMENT = 'deployment'
TAG = 'tag'

# The keys of each step's body, the step included.
_KEYS = {MERGE: {'step', 'commit'}, DEPLOYMENT: {'step'}, TAG: {'step', 'tag'}}
_COMMIT = re.compile(r'[0-9a-f]{40}')


class ReleaseStepConflict(Exception):
    """The step names another value than the one recorded."""

    code = 'RELEASE_STEP_CONFLICT'


def _invalid(message: str) -> store.ValidationError:
    return store.ValidationError(f'releaseStep: {message}')


def _parse(body: Any) -> tuple[str, Any]:
    """The step and its value, or ``store.ValidationError``."""
    if not isinstance(body, dict):
        raise _invalid('the body must be an object')
    step = body.get('step')
    if not isinstance(step, str) or step not in _KEYS:
        raise _invalid(f'step must be one of {", ".join(_KEYS)}')
    if set(body) != _KEYS[step]:
        raise _invalid(f'a {step} step has exactly the keys {", ".join(sorted(_KEYS[step]))}')
    if step == MERGE:
        commit = body['commit']
        if not isinstance(commit, str) or not _COMMIT.fullmatch(commit):
            raise _invalid('commit must be 40 lower-case hexadecimal characters')
        return step, commit
    if step == TAG:
        tag = body['tag']
        if not isinstance(tag, str) or not tag:
            raise _invalid('tag must be text that is not empty')
        return step, tag
    return step, None


def _to_write(what: str, recorded, sent) -> bool:
    """True when the value is still to be written. The same value again
    changes nothing, and another one is a conflict."""
    if not recorded:
        return True
    if recorded != sent:
        raise ReleaseStepConflict(f'releaseStep: the {what} {recorded} is recorded, not {sent}')
    return False


def _answer(detail: WorkItemReleaseDetail) -> dict:
    deployed_at = detail.deployed_at
    return {'mergeSha': detail.merge_sha, 'deployedAt': deployed_at.isoformat() if deployed_at else None,
            'tag': detail.tag}


@transaction.atomic
def record_step(release_id, body: Any) -> dict:
    """Records one step under the release's row lock, as ``decide_cut`` takes
    it. The cancellation of a release reads the merge commit under the same
    lock. The answer is the three values as recorded after the step."""
    step, value = _parse(body)
    release = WorkItem.objects.select_for_update().filter(id=release_id, type='release').first()
    if release is None:
        raise _invalid(f'no release work item {release_id}')
    detail = (WorkItemReleaseDetail.objects.filter(work_item_id=release.id).first()
              or WorkItemReleaseDetail(work_item=release))

    if step == MERGE and _to_write('merge commit', detail.merge_sha, value):
        detail.merge_sha = value
        detail.save()
    elif step == DEPLOYMENT and detail.deployed_at is None:
        # Core's own clock. A repeated report keeps the first time.
        detail.deployed_at = timezone.now()
        detail.save()
    elif step == TAG and _to_write('tag', detail.tag, value):
        # Where Core records status, the tag is the approved version.
        if audit_story.records_in_local_mode(release.project) and value != detail.version:
            if not detail.version:
                raise _invalid(f'the tag {value} comes before any approved version')
            raise _invalid(f'the tag {value} is not the approved version {detail.version}')
        detail.tag = value
        detail.save()
    return _answer(detail)
