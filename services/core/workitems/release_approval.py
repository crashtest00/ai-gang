"""
A person's acts on a release (Release in Vertair REQ-01), its approval
(REQ-07) and the guard that makes the approval the only way to `done`
(REQ-08).

Each act but the creation names the status that the person saw. It is compared
under the release's row lock, so of two requests sent at once the second finds
the release moved. The production job's reports take the same lock, so a
cancellation reads the merge commit as it is.
"""

from __future__ import annotations

import uuid
from typing import Optional

from django.db import transaction

from . import acceptance, audit_story, project_config, releases, status_vocabulary, store, write_gate
from .models import AcceptanceEntry, AcceptanceRecord, WorkItem, WorkItemReleaseDetail
from .serializers import serialize_release_detail

# No tag name is longer, and Python refuses to read a number of thousands of digits.
_MAX_VERSION_LENGTH = 100


class ReleaseNotFoundError(Exception):
    """No release has this id."""


def _baseline(release: WorkItem, status: str) -> Optional[str]:
    return status_vocabulary.baseline_of(status, project_config.get_custom_statuses(release.project))


def _detail(release: WorkItem) -> Optional[WorkItemReleaseDetail]:
    return WorkItemReleaseDetail.objects.filter(work_item_id=release.id).first()


# ---------------------------------------------------------------------------
# REQ-08: the guard, which the shared transition validation asks
# ---------------------------------------------------------------------------

def transition_refusal(item: WorkItem, new_status: str, *, approving: bool = False) -> Optional[str]:
    """Why ``item`` may not make this move, or None. It is asked for every
    item and answers for a release whose status Core records. Who asks does
    not count: ``approving`` is ``approve``'s own."""
    if (item.type != 'release' or new_status == item.status
            or not audit_story.records_in_local_mode(item.project)):
        return None
    detail, to = _detail(item), _baseline(item, new_status)
    if detail is not None and detail.merge_sha:
        return (f'release-merged: the release {item.id} is merged as {detail.merge_sha}, so it keeps the status '
                f'`{item.status}`')
    if _baseline(item, item.status) == 'done':
        if to == 'cancelled' and acceptance.newest_accepting(item.id) is not None:
            return None
        return (f'release-done: the release {item.id} is at `{item.status}` and keeps it. Only a release that has '
                f'an approval in Vertair and is not merged can still be cancelled')
    if to == 'done' and not approving:
        return (f'release-not-approved: the release {item.id} is completed by its approval in Vertair, not by a '
                f'status change')
    return None


# ---------------------------------------------------------------------------
# REQ-01: create, request, cancel
# ---------------------------------------------------------------------------

def create(*, project: str, name: str, person: str) -> WorkItem:
    return store.create_work_item({'id': uuid.uuid4(), 'project': project, 'type': 'release', 'displayName': name},
                                  actor=person, origin=write_gate.Origins.ADMIN_UI)


def _check_seen(release: Optional[WorkItem], release_id, status: str) -> WorkItem:
    """The locked release, when it is as the person saw it and Core records
    its status."""
    if release is None:
        raise ReleaseNotFoundError(f'no release {release_id}')
    if release.status != status:
        raise acceptance.AcceptanceConflictError(
            'STATUS_CHANGED', f'The release is `{release.status}` and no longer `{status}`. Read it again.')
    if write_gate.route(release.project, write_gate.Origins.ADMIN_UI) != write_gate.RECORD:
        write_gate.refuse(write_gate.Origins.ADMIN_UI, 'an act on a release')
    return release


def _move(release: WorkItem, new_status: str, person: str) -> WorkItem:
    return store.transition_status(release.id, new_status, actor=person, origin=write_gate.Origins.ADMIN_UI)


@transaction.atomic
def request(release_id, *, status: str, person: str) -> WorkItem:
    release = _check_seen(WorkItem.objects.select_for_update().filter(id=release_id, type='release').first(),
                          release_id, status)
    if release.status != 'proposed':
        raise acceptance.AcceptanceConflictError(
            'NOT_PROPOSED', f'The release is `{release.status}`, and only a release at `proposed` can be requested.')
    return _move(release, 'in-progress', person)


@transaction.atomic
def cancel(release_id, *, status: str, person: str) -> WorkItem:
    release = _check_seen(WorkItem.objects.select_for_update().filter(id=release_id, type='release').first(),
                          release_id, status)
    if _baseline(release, release.status) == 'cancelled':
        raise acceptance.AcceptanceConflictError('ALREADY_CANCELLED', 'The release is already cancelled.')
    return _move(release, 'cancelled', person)


# ---------------------------------------------------------------------------
# REQ-07: the approval
# ---------------------------------------------------------------------------

def verdict_refusal(release: WorkItem, entries: list[dict], check_id: Optional[str],
                    verdict_at: Optional[str]) -> Optional[str]:
    """Why the check of the release's candidate refuses this approval, or None.
    Release Candidate Verdict REQ-05 adds its rule here, and until then no
    check refuses one. It is asked while the release's row is locked;
    ``entries`` match the release's criteria, and the last two are the check
    and the time of its verdict as the person saw them."""
    return None


def _version_refusal(release: WorkItem, detail: WorkItemReleaseDetail, version: str,
                     others: list[WorkItem]) -> Optional[str]:
    parsed = releases.parse_version(version) if len(version) <= _MAX_VERSION_LENGTH else None
    if parsed is None:
        return 'The version must have the form `v<major>.<minor>.<patch>`, for example `v1.2.3`.'
    last_tag = releases.parse_version(detail.last_version_tag) if detail.last_version_tag else None
    if last_tag is not None and parsed <= last_tag:
        return f'The version `{version}` is not above `{detail.last_version_tag}`, the last version tag of the project.'
    done = [other.id for other in others if other.id != release.id and _baseline(other, other.status) == 'done']
    taken = [each for each in WorkItemReleaseDetail.objects.filter(work_item_id__in=done, version__isnull=False)
             .values_list('version', flat=True) if releases.parse_version(each)]
    highest = max(taken, key=releases.parse_version, default=None)
    if highest is not None and parsed <= releases.parse_version(highest):
        return f'The version `{version}` is not above `{highest}`, the version of another approved release.'
    return None


@transaction.atomic
def approve(release_id, *, person: str, status: str, candidate_sha: str, version: str, notes: str,
            entries: list[dict], check_id: Optional[str], verdict_at: Optional[str]) -> AcceptanceRecord:
    """Records ``person``'s approval, stores the version and the notes, and
    moves the release to `done`. ``entries`` come from
    ``acceptance.validate_entries``.

    Every release of the project is locked, in the order of the ids, so of two
    approvals at once the second sees the first one's status and version. A
    deleted release is among them, because its version may already be a tag.
    An exception leaves nothing written: ``ReleaseNotFoundError``,
    ``AcceptanceConflictError``, ``CriteriaMismatchError``, or the gate's or
    the transition's own refusal."""
    refuse = acceptance.AcceptanceConflictError
    project = WorkItem.objects.filter(id=release_id, type='release').values_list('project', flat=True).first()
    locked = list(WorkItem.all_objects.select_for_update().filter(project=project, type='release').order_by('id'))
    release = _check_seen(
        next((each for each in locked if str(each.id) == str(release_id) and each.deleted_at is None), None),
        release_id, status)
    if release.status != 'in-review':
        raise refuse('NOT_IN_REVIEW',
                     f'The release is `{release.status}`, and only a release at `in-review` can be approved.')
    if acceptance.newest_accepting(release.id) is not None:
        raise refuse('ALREADY_APPROVED', 'The release was approved before, and an approval never changes. Cancel it '
                                         'and request a new one.')
    detail = _detail(release)
    if detail is None or detail.contents is None:
        raise refuse('NO_CONTENTS', 'The release has no recorded contents. Cancel it and request a new one.')
    if candidate_sha != detail.candidate_sha:
        raise refuse('CANDIDATE_CHANGED', 'The candidate is not the one that was shown. Read the release again.')
    if any(entry['decision'] == AcceptanceEntry.REJECTED for entry in entries):
        raise refuse('REJECTED_CRITERION', 'An approval accepts every criterion. Cancel a release that you do not '
                                           'accept.')
    criteria = detail.criteria or []
    matched = acceptance.match_entries(criteria, entries)
    reason = _version_refusal(release, detail, version, locked)
    if reason is not None:
        raise refuse('VERSION_REFUSED', reason)
    reason = verdict_refusal(release, matched, check_id, verdict_at)
    if reason is not None:
        raise refuse('VERDICT_REFUSED', reason)

    record = acceptance.record_acceptance(
        release, person=person, criteria=criteria, entries=matched, revision=detail.candidate_sha,
        build_identifier=detail.build_identifier, beta_url=detail.preview_url)
    detail.version, detail.release_notes = version, notes
    detail.save(update_fields=['version', 'release_notes'])
    store._transition_status_core(release.id, 'done', actor=person, origin=write_gate.Origins.ADMIN_UI,
                                  accepting=True)
    return record


# ---------------------------------------------------------------------------
# REQ-01: what the interface shows
# ---------------------------------------------------------------------------

def _approval_refusal(release: WorkItem, detail: Optional[WorkItemReleaseDetail], user) -> Optional[str]:
    """Why this account cannot approve the release now, in one sentence, or
    None when the approval's form can be offered."""
    if release.status != 'in-review':
        return f'The release is `{release.status}`, and only a release at `in-review` can be approved.'
    if not acceptance.may_accept(user):
        return (f'Your account is not in the group `{acceptance.ASSIGNABLE_USERS_GROUP}`, whose members may approve '
                f'a release.')
    if acceptance.newest_accepting(release.id) is not None:
        return 'The release was approved before. Cancel it and request a new one.'
    if detail is None or detail.contents is None:
        return 'The release has no recorded contents. Cancel it and request a new one.'
    return None


def read_release(release: WorkItem, user) -> dict:
    """The whole answer of the read. The interface offers an act when its
    ``can...`` value is true and repeats no rule of its own."""
    detail = _detail(release)
    recorded = audit_story.records_in_local_mode(release.project)
    shown = serialize_release_detail(detail or WorkItemReleaseDetail(work_item=release))
    reason = (_approval_refusal(release, detail, user) if recorded else
              "The project's statuses are kept in its external tracker, so change the release's status there.")
    return {
        'id': str(release.id),
        'project': release.project,
        'name': release.display_name,
        'status': release.status,
        'recorded': recorded,
        'canRequest': recorded and release.status == 'proposed',
        'canCancel': (recorded and _baseline(release, release.status) != 'cancelled'
                      and transition_refusal(release, 'cancelled') is None),
        'canApprove': reason is None,
        'reason': reason,
        'notes': shown['release_notes'],
        'candidateSha': shown['candidate_sha'],
        'buildIdentifier': shown['build_identifier'],
        'previewUrl': shown['preview_url'],
        **{key: shown[key] for key in ('baseSha', 'contents', 'lastVersionTag', 'proposedVersion', 'proposalRule',
                                       'version', 'mergeSha', 'deployedAt', 'tag')},
        'criteria': [{'position': position, 'criterion': criterion}
                     for position, criterion in enumerate(shown['criteria'] or [], start=1)],
    }
