"""
Pull Request Verification REQ-04, Core's side: `GET /work-items?project=
<project>&pullRequest=<reference>` gives the project's work items that record
this pull request, in the order in which they recorded it, in the same row
shape as the unfiltered list.

The associations are written as ScrumMaster's completion and Jenkins write
them, through `store.attach_artifact`, which normalizes the reference; a row
the tests need with a fixed creation time is written to the table directly.
"""

from __future__ import annotations

import logging
import uuid
from datetime import timedelta

from django.test import Client
from django.utils import timezone

from workitems import store
from workitems.models import AccessLog, WorkItemArtifact

PROJECT = 'test-project'
OTHER_PROJECT = 'other-project'
PR = 'https://github.com/Vertair/Source/pull/42'
PR_AS_JENKINS_SENDS_IT = 'https://GitHub.com/vertair/source/pull/42/'
NORMALIZED_PR = 'https://github.com/vertair/source/pull/42'


def work_item(project: str = PROJECT, *, priority: int = 0, status: str = 'proposed', name: str = 'item') -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': name,
                            'status': 'proposed', 'priority': priority}, actor='tester')
    if status != 'proposed':
        store.transition_status(item_id, status, actor='tester')
    return item_id


def listed(**params) -> list[dict]:
    answer = Client().get('/work-items', params)
    assert answer.status_code == 200, answer.content
    return answer.json()


def ids(rows: list[dict]) -> list[str]:
    return [row['id'] for row in rows]


def test_the_items_that_record_the_pull_request_in_the_order_they_recorded_it(clean_db):
    # Created first, highest priority, but records the pull request last.
    late = work_item(priority=1, name='late')
    early = work_item(priority=4, name='early')
    store.attach_artifact(early, 'pull_request', PR)
    store.attach_artifact(late, 'pull_request', PR_AS_JENKINS_SENDS_IT)
    work_item(name='unrelated')

    rows = listed(project=PROJECT, pullRequest=PR)
    assert ids(rows) == [early, late], 'the order of the association rows, not of the items or their priority'
    # The reference is normalized: another form of the same pull request finds the same items.
    assert ids(listed(project=PROJECT, pullRequest=PR_AS_JENKINS_SENDS_IT)) == [early, late]


def test_rows_have_the_same_shape_as_in_the_unfiltered_list(clean_db):
    item = work_item()
    store.attach_artifact(item, 'pull_request', PR)
    [filtered] = listed(project=PROJECT, pullRequest=PR)
    [unfiltered] = [row for row in listed(project=PROJECT) if row['id'] == item]
    assert filtered == unfiltered


def test_only_the_pull_request_kind_matches_never_a_commit_or_a_completion_marker_with_the_same_text(clean_db):
    recorded = work_item(name='records the pull request')
    as_commit = work_item(name='a commit with the same text')
    as_marker = work_item(name='a completion marker with the same text')
    store.attach_artifact(recorded, 'pull_request', PR)
    store.attach_artifact(as_commit, 'commit', NORMALIZED_PR)
    store.record_completion_marker(as_marker, 'verify', NORMALIZED_PR)
    assert ids(listed(project=PROJECT, pullRequest=PR)) == [recorded]


def test_only_the_named_projects_items(clean_db):
    ours = work_item()
    theirs = work_item(OTHER_PROJECT)
    store.attach_artifact(theirs, 'pull_request', PR)
    store.attach_artifact(ours, 'pull_request', PR)
    assert ids(listed(project=PROJECT, pullRequest=PR)) == [ours]
    assert ids(listed(project=OTHER_PROJECT, pullRequest=PR)) == [theirs]


def test_each_item_appears_once_at_its_first_association(clean_db):
    first, second = work_item(name='first'), work_item(name='second')
    base = timezone.now()
    WorkItemArtifact.objects.create(work_item_id=first, artifact_type='pull_request', reference=NORMALIZED_PR,
                                    created_at=base)
    WorkItemArtifact.objects.create(work_item_id=second, artifact_type='pull_request', reference=NORMALIZED_PR,
                                    created_at=base + timedelta(seconds=1))
    # A second row of the first item, as an older write that predates the dedupe left it.
    WorkItemArtifact.objects.create(work_item_id=first, artifact_type='pull_request', reference=NORMALIZED_PR,
                                    created_at=base + timedelta(seconds=2))
    assert ids(listed(project=PROJECT, pullRequest=PR)) == [first, second]


def test_two_associations_recorded_at_the_same_instant_keep_one_stable_order(clean_db):
    items = [work_item(name=f'tied {n}') for n in range(4)]
    at = timezone.now()
    rows = [WorkItemArtifact.objects.create(work_item_id=item, artifact_type='pull_request',
                                            reference=NORMALIZED_PR, created_at=at) for item in items]
    expected = [str(row.work_item_id) for row in sorted(rows, key=lambda row: str(row.id))]
    for _ in range(3):
        assert ids(listed(project=PROJECT, pullRequest=PR)) == expected


def test_an_unknown_reference_gives_an_empty_list_and_logs_no_error(clean_db, caplog):
    store.attach_artifact(work_item(), 'pull_request', PR)
    with caplog.at_level(logging.DEBUG):
        assert listed(project=PROJECT, pullRequest='https://github.com/vertair/source/pull/999') == []
    assert [r for r in caplog.records if r.levelno >= logging.ERROR] == []


def test_an_empty_pull_request_gives_an_empty_list_not_the_whole_project(clean_db):
    store.attach_artifact(work_item(), 'pull_request', PR)
    work_item()
    assert listed(project=PROJECT, pullRequest='') == []
    assert listed(project=PROJECT, pullRequest='   ') == []


def test_pull_request_without_project_is_refused_with_400(clean_db):
    store.attach_artifact(work_item(), 'pull_request', PR)
    for params in ({'pullRequest': PR}, {'pullRequest': PR, 'project': ''}, {'pullRequest': ''}):
        answer = Client().get('/work-items', params)
        assert answer.status_code == 400, (params, answer.content)
        assert answer.json()['error'] == 'VALIDATION_ERROR'


def test_pull_request_combines_with_the_present_filters(clean_db):
    open_item = work_item(status='in-progress', name='open')
    done_item = work_item(status='in-progress', name='done')
    store.transition_status(done_item, 'done', actor='tester')
    for item in (done_item, open_item):
        store.attach_artifact(item, 'pull_request', PR)
    assert ids(listed(project=PROJECT, pullRequest=PR)) == [done_item, open_item]
    assert ids(listed(project=PROJECT, pullRequest=PR, status='done')) == [done_item]
    assert ids(listed(project=PROJECT, pullRequest=PR, status='in-progress')) == [open_item]


def test_the_read_is_recorded_in_the_access_log_as_before(clean_db):
    store.attach_artifact(work_item(), 'pull_request', PR)
    actor = f'scrummaster-{uuid.uuid4()}'
    Client().get('/work-items', {'project': PROJECT, 'pullRequest': PR}, HTTP_X_ACTOR=actor)
    Client().get('/work-items', {'project': PROJECT, 'pullRequest': 'https://github.com/vertair/source/pull/7'},
                 HTTP_X_ACTOR=actor)
    rows = AccessLog.objects.filter(actor=actor).order_by('occurred_at')
    assert [(r.operation, r.project) for r in rows] == [('listWorkItems', PROJECT), ('listWorkItems', PROJECT)]


def test_without_pull_request_the_answer_is_unchanged(clean_db):
    first = work_item(priority=2, name='first')
    second = work_item(priority=1, name='second')
    store.attach_artifact(first, 'pull_request', PR)
    # By priority, as before; no item is left out for lacking the pull request.
    assert ids(listed(project=PROJECT)) == [second, first]
