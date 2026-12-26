"""
Release in Vertair REQ-09 and REQ-10 (Core's part): the production job
reports the merge, the deployment and the tag of a release, and Core writes
each value once.

Every step goes through the endpoint that the production job calls.
"""

from __future__ import annotations

import json

import pytest
from django.test import Client

from workitems import acceptance, project_config, store
from workitems.models import WorkItem, WorkItemReleaseDetail

from tests.jira_fixture import permissive_jira  # noqa: F401 - a pytest fixture
from tests.test_release_cut import at_the_same_time, detail, requested, through_the_lock, written
from tests.test_subtask_completion import CANDIDATE, PROJECT, cut, make, move, status

MERGE_SHA = 'a' * 40
OTHER_SHA = 'e' * 40
VERSION = 'v1.3.0'


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def post_step(release, body):
    data = body if isinstance(body, str) else json.dumps(body)
    return Client().post(f'/admin/work-items/{release}/release-steps', data=data, content_type='application/json')


def step(release, body):
    """The answer that the production job gets for a step it reports."""
    response = post_step(release, body)
    assert response.status_code == 200, response.content
    return response.json()


def merge(commit=MERGE_SHA):
    return {'step': 'merge', 'commit': commit}


def deployment():
    return {'step': 'deployment'}


def tag(name=VERSION):
    return {'step': 'tag', 'tag': name}


def approve_version(release, version=VERSION):
    """The approved version, as the approval writes it."""
    WorkItemReleaseDetail.objects.update_or_create(work_item_id=release, defaults={'version': version})


def recorded(release):
    row = WorkItemReleaseDetail.objects.get(work_item_id=release)
    return row.merge_sha, row.deployed_at, row.tag


# ---------------------------------------------------------------------------
# REQ-10: each step is written once
# ---------------------------------------------------------------------------

def test_req10_a_merge_reported_twice_is_recorded_once_with_the_same_answer(clean_db):
    release = requested()

    first = step(release, merge())
    second = step(release, merge())

    assert first == second == {'mergeSha': MERGE_SHA, 'deployedAt': None, 'tag': None}
    assert detail(release)['mergeSha'] == MERGE_SHA


def test_req10_a_deployment_reported_twice_keeps_the_first_time(clean_db):
    release = requested()

    first = step(release, deployment())
    deployed_at = recorded(release)[1]
    second = step(release, deployment())

    assert deployed_at is not None
    assert first == second == {'mergeSha': None, 'deployedAt': deployed_at.isoformat(), 'tag': None}
    assert recorded(release)[1] == deployed_at
    assert detail(release)['deployedAt'] == deployed_at.isoformat()


def test_req10_a_tag_reported_twice_is_recorded_once_with_the_same_answer(clean_db):
    release = requested()
    approve_version(release)

    first = step(release, tag())
    second = step(release, tag())

    assert first == second == {'mergeSha': None, 'deployedAt': None, 'tag': VERSION}
    assert detail(release)['tag'] == VERSION


def test_req10_the_answer_holds_every_step_recorded_so_far(clean_db):
    release = requested()
    approve_version(release)

    step(release, merge())
    step(release, deployment())
    answer = step(release, tag())

    merge_sha, deployed_at, tag_name = recorded(release)
    assert answer == {'mergeSha': merge_sha, 'deployedAt': deployed_at.isoformat(), 'tag': tag_name}
    assert (merge_sha, tag_name) == (MERGE_SHA, VERSION)


def test_req10_another_merge_commit_is_refused_and_the_first_stays(clean_db):
    release = requested()
    step(release, merge())

    response = post_step(release, merge(OTHER_SHA))

    assert response.status_code == 409
    body = response.json()
    assert body['error'] == 'RELEASE_STEP_CONFLICT'
    assert MERGE_SHA in body['message'] and OTHER_SHA in body['message']
    assert recorded(release)[0] == MERGE_SHA


def test_req10_another_tag_is_refused_and_the_first_stays(clean_db):
    """The conflict is found before the tag is compared with the version, so a
    second tag gets 409 even when it is not the approved version."""
    release = requested()
    approve_version(release)
    step(release, tag())

    response = post_step(release, tag('v9.9.9'))

    assert response.status_code == 409
    body = response.json()
    assert body['error'] == 'RELEASE_STEP_CONFLICT'
    assert VERSION in body['message'] and 'v9.9.9' in body['message']
    assert recorded(release)[2] == VERSION


def test_req10_a_tag_that_is_not_the_approved_version_is_refused(clean_db):
    release = requested()
    approve_version(release)

    response = post_step(release, tag('v1.2.9'))

    assert response.status_code == 400
    assert response.json()['error'] == 'VALIDATION_ERROR'
    assert recorded(release)[2] is None


def test_req10_a_tag_before_any_approval_is_refused(clean_db):
    release = requested()
    before = written(release)

    response = post_step(release, tag())

    assert response.status_code == 400
    assert response.json()['error'] == 'VALIDATION_ERROR'
    assert written(release) == before


def test_req10_a_tag_in_a_project_with_an_external_tracker_needs_no_approved_version(
        clean_db, permissive_jira):  # noqa: F811
    release = make('A release', type_='release', status='in-progress', key='TP-2')
    project_config.set_mode(PROJECT, 'jira')

    assert step(release, tag('release-2026-12'))['tag'] == 'release-2026-12'
    assert recorded(release)[2] == 'release-2026-12'
    assert post_step(release, tag('')).status_code == 400


def test_req10_a_step_on_a_cancelled_release_is_recorded_and_the_status_stays(clean_db):
    release = make('A release', type_='release', status='proposed')
    move(release, 'in-progress', 'cancelled')
    approve_version(release)

    step(release, merge())
    step(release, deployment())
    step(release, tag())

    merge_sha, deployed_at, tag_name = recorded(release)
    assert (merge_sha, tag_name) == (MERGE_SHA, VERSION) and deployed_at is not None
    assert status(release) == 'cancelled'


@pytest.mark.parametrize('body', [
    'not json',
    '[]',
    '"merge"',
    {},
    {'step': 'rollback'},
    {'step': None},
    {'commit': MERGE_SHA},
    {'step': 'merge'},
    {'step': 'merge', 'commit': MERGE_SHA, 'tag': VERSION},
    {'step': 'merge', 'commit': 'A' * 40},
    {'step': 'merge', 'commit': 'a' * 39},
    {'step': 'merge', 'commit': 'a' * 64},
    {'step': 'merge', 'commit': MERGE_SHA + '\n'},
    {'step': 'merge', 'commit': None},
    {'step': 'deployment', 'at': '2026-12-26T10:00:00+00:00'},
    {'step': 'tag'},
    {'step': 'tag', 'tag': 1},
    {'step': 'tag', 'tag': VERSION, 'commit': MERGE_SHA},
])
def test_req10_a_malformed_step_is_refused_and_nothing_is_written(clean_db, body):
    release = requested()
    approve_version(release)
    before = written(release)

    response = post_step(release, body)

    assert response.status_code == 400
    assert response.json()['error'] == 'VALIDATION_ERROR'
    assert written(release) == before


@pytest.mark.parametrize('body', [merge(), deployment(), tag()])
def test_req10_a_step_on_an_item_that_is_not_a_live_release_is_refused(clean_db, body):
    task = make('A task')
    gone = requested('A deleted release')
    store.mark_work_item_deleted(gone, actor='tester')
    before = WorkItemReleaseDetail.objects.count()

    for item in (task, gone):
        response = post_step(item, body)
        assert response.status_code == 400
        assert response.json()['error'] == 'VALIDATION_ERROR'
    assert WorkItemReleaseDetail.objects.count() == before


def test_req10_of_two_merge_commits_at_once_one_is_recorded_and_the_other_refused(clean_db):
    release = requested()
    answers, threads = at_the_same_time(lambda: post_step(release, merge()),
                                        lambda: post_step(release, merge(OTHER_SHA)))

    through_the_lock(release, threads)

    codes = sorted(answer.status_code for answer in answers.values())
    assert codes == [200, 409]
    [won] = [answer.json() for answer in answers.values() if answer.status_code == 200]
    assert recorded(release)[0] == won['mergeSha']


# ---------------------------------------------------------------------------
# REQ-09: the read of the approved revision
# ---------------------------------------------------------------------------

def test_req09_the_release_shows_the_approved_revision_once_it_is_approved(clean_db):
    release = requested()
    assert cut(release, 1)['decision'] == 'cut'
    assert detail(release)['approvedRevision'] is None

    acceptance.record_acceptance(WorkItem.objects.get(id=release), person='a-person', criteria=[], entries=[],
                                 revision=CANDIDATE)

    assert detail(release)['approvedRevision'] == CANDIDATE
