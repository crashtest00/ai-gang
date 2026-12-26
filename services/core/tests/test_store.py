"""
Mirrors the Node reference implementation's store.test.js (not carried
into this repository) one-for-one: same scenarios, same assertions,
ported onto workitems/store.py + pytest.
"""

from __future__ import annotations

import uuid

import pytest

from workitems import project_config, store, write_gate
from workitems.models import OutboxEvent, WorkItemHistory, WorkItemReleaseDetail

from tests.jira_fixture import permissive_jira, posted_comment_texts  # noqa: F401 - a pytest fixture, used by name
from tests.test_release_approval import approve_as

PROJECT = 'test-project'


def outbox_events_for(work_item_id):
    return list(OutboxEvent.objects.filter(work_item_id=work_item_id).order_by('created_at'))


def history_for(work_item_id):
    return list(WorkItemHistory.objects.filter(work_item_id=work_item_id).order_by('occurred_at'))


def test_create_work_item_req01_req05_req06(clean_db):
    item_id = uuid.uuid4()
    item = store.create_work_item(
        {'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'Do the thing', 'description': 'desc'},
        actor='tester',
    )
    assert item.id == item_id
    assert item.status == 'proposed'

    history = history_for(item_id)
    assert len(history) == 1
    assert history[0].field == 'status'
    assert history[0].new_value == 'proposed'

    events = outbox_events_for(item_id)
    assert len(events) == 1
    assert events[0].event_type == 'work_item.created'
    assert events[0].published_at is None


def test_create_work_item_req17_story_with_all_fields(clean_db):
    item_id = uuid.uuid4()
    item = store.create_work_item({
        'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': 'A story', 'status': 'ready',
        'storyDetail': {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'oos'},
    }, actor='tester')
    assert item.status == 'ready'


def test_create_work_item_req17_story_missing_field_rejected(clean_db):
    item_id = uuid.uuid4()
    with pytest.raises(store.ValidationError, match='(?i)Acceptance'):
        store.create_work_item({
            'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': 'Incomplete story', 'status': 'ready',
            'storyDetail': {'behavior': 'b', 'acceptanceCriteria': '', 'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'oos'},
        }, actor='tester')


def test_create_work_item_rejects_unknown_status(clean_db):
    with pytest.raises(store.ValidationError):
        store.create_work_item({'id': uuid.uuid4(), 'project': PROJECT, 'type': 'task', 'displayName': 'X', 'status': 'bogus'})


def test_create_work_item_accepts_declared_custom_status(clean_db):
    project_config.declare_custom_status(PROJECT, 'in-qa', 'in-review', 'QA Review')
    item_id = uuid.uuid4()
    item = store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X', 'status': 'in-qa'})
    assert item.status == 'in-qa'


def test_assign_work_item_req03_accepts_valid_agent(clean_db):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X'})
    item = store.assign_work_item(item_id, 'backend-agent', actor='tester')
    assert item.assignee_agent_id == 'backend-agent'

    history = history_for(item_id)
    assign_entry = next(h for h in history if h.field == 'assignee_agent_id')
    assert assign_entry.new_value == 'backend-agent'


def test_assign_work_item_rejects_agent_not_permitted_for_project(clean_db):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X'})
    with pytest.raises(store.AssignmentRejectedError):
        store.assign_work_item(item_id, 'frontend-agent', actor='tester')  # not enabled for test-project


def test_assign_work_item_rejects_unknown_catalog_agent(clean_db):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X'})
    with pytest.raises(store.AssignmentRejectedError):
        store.assign_work_item(item_id, 'ghost-agent', actor='tester')


def test_transition_status_req04_dependency_gate(clean_db):
    blocker = uuid.uuid4()
    dependent = uuid.uuid4()
    store.create_work_item({'id': blocker, 'project': PROJECT, 'type': 'task', 'displayName': 'Blocker'})
    store.create_work_item({'id': dependent, 'project': PROJECT, 'type': 'task', 'displayName': 'Dependent'})
    store.create_link(blocker, dependent, 'blocks', actor='tester')

    with pytest.raises(store.DependencyGateError):
        store.transition_status(dependent, 'ready', actor='tester')

    store.transition_status(blocker, 'in-progress', actor='tester')
    store.transition_status(blocker, 'done', actor='tester')

    item = store.transition_status(dependent, 'ready', actor='tester')
    assert item.status == 'ready'


def test_a_proposed_story_with_no_contract_can_be_cancelled(clean_db):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': 'Abandoned idea'}, actor='tester')

    item = store.transition_status(item_id, 'cancelled', actor='tester')

    assert item.status == 'cancelled'


def test_a_proposed_story_with_no_contract_is_still_refused_a_move_to_ready_after_the_cancel_exception(clean_db):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'story', 'displayName': 'Not ready'}, actor='tester')

    with pytest.raises(store.ValidationError, match='(?i)missing required fields'):
        store.transition_status(item_id, 'ready', actor='tester')
    # "cancel" in the name selects this with the first; the item stays proposed, so cancelling still works.
    assert store.transition_status(item_id, 'cancelled', actor='tester').status == 'cancelled'


def test_create_link_idempotent(clean_db):
    a = uuid.uuid4()
    b = uuid.uuid4()
    store.create_work_item({'id': a, 'project': PROJECT, 'type': 'task', 'displayName': 'A'})
    store.create_work_item({'id': b, 'project': PROJECT, 'type': 'task', 'displayName': 'B'})

    first = store.create_link(a, b, 'blocks', actor='tester')
    second = store.create_link(a, b, 'blocks', actor='tester')
    assert first['deduped'] is False
    assert second['deduped'] is True
    assert first['id'] == second['id']

    from workitems.models import WorkItemLink
    assert WorkItemLink.objects.filter(from_work_item_id=a).count() == 1


def test_req20_parent_rolls_up_to_done_only_when_all_children_done(clean_db):
    parent = uuid.uuid4()
    c1, c2, c3 = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    store.create_work_item({'id': parent, 'project': PROJECT, 'type': 'task', 'displayName': 'Parent',
                             'status': 'in-progress'})
    for c in (c1, c2, c3):
        store.create_work_item({'id': c, 'project': PROJECT, 'type': 'task', 'displayName': str(c),
                                 'status': 'in-progress', 'parentId': parent})

    from workitems.models import WorkItem

    store.transition_status(c1, 'done', actor='tester')
    assert WorkItem.objects.get(id=parent).status == 'in-progress'

    store.transition_status(c2, 'done', actor='tester')
    store.transition_status(c3, 'done', actor='tester')

    assert WorkItem.objects.get(id=parent).status == 'done'

    events = outbox_events_for(parent)
    assert any(e.event_type == 'work_item.status_changed' for e in events)


def test_req20_terminal_non_done_child_holds_parent(clean_db):
    parent = uuid.uuid4()
    c1, c2 = uuid.uuid4(), uuid.uuid4()
    story_detail = {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'oos'}
    store.create_work_item({'id': parent, 'project': PROJECT, 'type': 'story', 'displayName': 'Parent',
                             'status': 'in-progress', 'storyDetail': story_detail})
    store.create_work_item({'id': c1, 'project': PROJECT, 'type': 'task', 'displayName': str(c1),
                             'status': 'in-progress', 'parentId': parent})
    store.create_work_item({'id': c2, 'project': PROJECT, 'type': 'task', 'displayName': str(c2),
                             'status': 'in-progress', 'parentId': parent})

    store.transition_status(c1, 'cancelled', actor='tester')

    from workitems.models import WorkItem
    assert WorkItem.objects.get(id=parent).status == 'in-progress'


def test_attach_artifact_req19_completion_marker_idempotent(clean_db):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X'})

    first = store.record_completion_marker(item_id, 'evidence:beta-promoted', 'build-42', actor='jenkins')
    assert first['alreadyMarked'] is False

    second = store.record_completion_marker(item_id, 'evidence:beta-promoted', 'build-42', actor='jenkins')
    assert second['alreadyMarked'] is True

    from workitems.models import WorkItemArtifact
    assert WorkItemArtifact.objects.filter(work_item_id=item_id, artifact_type='evidence:beta-promoted').count() == 1


def test_append_comment_req18_idempotent_redelivery(clean_db):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X'})

    first = store.append_comment(item_id, 'backend-agent', 'PR opened', source_message_id='msg-1')
    second = store.append_comment(item_id, 'backend-agent', 'PR opened', source_message_id='msg-1')
    assert first['id'] == second['id']

    from workitems.models import WorkItemComment
    assert WorkItemComment.objects.filter(work_item_id=item_id).count() == 1


def test_req09_the_router_pushes_a_machine_write_refuses_the_admin_and_records_a_webhook_in_jira_mode(
        clean_db, permissive_jira):
    """canonical-delivery-state.md REQ-09, "The routing layer" — what the
    v5.1 gate called "a direct write" now has three outcomes rather than
    two. A machine origin is PUSHED to Jira and records nothing; the Django
    admin, a person's edit interface, is REFUSED; a validated
    Jira-originated event is RECORDED, as before."""
    jira_project = 'jira-project'
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': jira_project, 'type': 'task',
                             'displayName': 'X', 'externalKey': 'JP-1'})
    project_config.set_mode(jira_project, 'jira')

    # A machine write: pushed, posted result, no canonical change.
    result = store.transition_status(item_id, 'in-progress', actor='tester',
                                      origin=write_gate.Origins.DIRECT)
    assert result == {'posted': True, 'workItemId': str(item_id), 'deferred': False}
    assert store.get_work_item(item_id).status == 'proposed', \
        'nothing is recorded until Jira\'s webhook returns'

    # The admin: refused.
    with pytest.raises(write_gate.WriteGateRejectedError):
        store.transition_status(item_id, 'in-progress', actor='an-operator',
                                 origin=write_gate.Origins.ADMIN_UI)

    # The same change, arriving as a validated Jira-originated event, is recorded.
    item = store.transition_status(item_id, 'in-progress', actor='jira-webhook', origin=write_gate.Origins.JIRA_WEBHOOK)
    assert item.status == 'in-progress'


def test_req09_a_local_mode_project_is_unaffected_by_the_router(clean_db):
    """The other half of REQ-09's routing: in local mode `route` answers
    `record` for every origin, so each of the five handlers behaves exactly
    as it did — including the admin's, which is the edit interface there."""
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X'})

    for origin in (write_gate.Origins.DIRECT, write_gate.Origins.ADMIN_UI,
                   write_gate.Origins.EXTERNAL_API, write_gate.Origins.ROLLUP):
        assert write_gate.route(PROJECT, origin) == write_gate.RECORD

    assert store.transition_status(item_id, 'in-progress', actor='an-operator',
                                    origin=write_gate.Origins.ADMIN_UI).status == 'in-progress'
    assert store.assign_work_item(item_id, 'backend-agent', actor='an-operator',
                                   origin=write_gate.Origins.ADMIN_UI).assignee_agent_id == 'backend-agent'


def _make_release(clean_db, project=PROJECT, **extra):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'release', 'displayName': 'Release', **extra})
    return item_id


def test_a_release_request_is_proposed_to_in_progress_and_publishes_requested(clean_db):
    """release-mode-parity.md REQ-09/REQ-10: a local Release's request is
    the move `proposed` -> `in-progress`, and it publishes `requested`."""
    release_id = _make_release(clean_db)
    item = store.transition_status(release_id, 'in-progress', actor='tester')
    assert item.status == 'in-progress'

    events = outbox_events_for(release_id)
    release_events = [e for e in events if e.event_type == store.RELEASE_EVENT_TYPE]
    assert len(release_events) == 1
    assert release_events[0].payload == {'kind': 'requested', 'workItemId': str(release_id), 'project': PROJECT}
    assert release_events[0].project == PROJECT, "a local Release's event is on item.project's stream"
    assert 'jiraIssueKey' not in release_events[0].payload


def test_a_local_release_moved_straight_to_in_review_publishes_nothing(clean_db):
    """REQ-10: "`requested` on `proposed` -> `in-progress` only" — a move to
    `in-review` is the candidate's, and publishes nothing."""
    release_id = _make_release(clean_db)
    store.transition_status(release_id, 'in-review', actor='tester')

    assert not any(e.event_type == store.RELEASE_EVENT_TYPE for e in outbox_events_for(release_id))


def test_release_request_in_a_jira_mode_project_is_rejected_when_its_beta_queue_is_dirty(clean_db, permissive_jira):
    """The gate at the request stays where Core pushes the request to Jira
    (Release in Vertair REQ-03)."""
    outstanding = uuid.uuid4()
    story_detail = {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'oos'}
    store.create_work_item({'id': outstanding, 'project': PROJECT, 'type': 'story', 'displayName': 'Awaiting review',
                             'status': 'in-review', 'storyDetail': story_detail, 'externalKey': 'TP-1'})
    release_id = _make_release(clean_db, externalKey='TP-2')
    project_config.set_mode(PROJECT, 'jira')

    with pytest.raises(store.ReleaseGateError) as exc_info:
        store.transition_status(release_id, 'in-progress', actor='tester')
    assert exc_info.value.outstanding == [str(outstanding)]

    item = store.get_work_item(release_id)
    assert item.status == 'proposed'  # rejected — never transitioned
    assert not any(e.event_type == store.RELEASE_EVENT_TYPE for e in outbox_events_for(release_id))

    [comment] = posted_comment_texts()
    assert 'Awaiting review' in comment
    assert 'TP-1' in comment


def test_release_request_ignores_other_releases_in_review(clean_db):
    """A different Release work item sitting in 'in-review' must not itself
    count as outstanding beta-queue work — the Jira-mode-mirrored
    query explicitly excludes `issuetype != Release`."""
    other_release = _make_release(clean_db)
    store.transition_status(other_release, 'in-review', actor='tester')

    release_id = _make_release(clean_db)
    item = store.transition_status(release_id, 'in-progress', actor='tester')
    assert item.status == 'in-progress'


def test_release_done_req05_publishes_release_event_kind_done(clean_db):
    release_id = _make_release(clean_db)
    store.transition_status(release_id, 'in-progress', actor='tester')
    store.transition_status(release_id, 'in-review', actor='tester')
    WorkItemReleaseDetail.objects.create(work_item_id=release_id, candidate_sha='c' * 40, contents={})
    approve_as(release_id)
    assert store.get_work_item(release_id).status == 'done'

    kinds = [e.payload['kind'] for e in outbox_events_for(release_id) if e.event_type == store.RELEASE_EVENT_TYPE]
    assert kinds == ['requested', 'done']


def test_release_abandoned_req06_publishes_release_event_kind_abandoned(clean_db):
    release_id = _make_release(clean_db)
    store.transition_status(release_id, 'in-progress', actor='tester')
    item = store.transition_status(release_id, 'cancelled', actor='tester')
    assert item.status == 'cancelled'

    kinds = [e.payload['kind'] for e in outbox_events_for(release_id) if e.event_type == store.RELEASE_EVENT_TYPE]
    assert kinds == ['requested', 'abandoned']


def test_record_release_candidate_req04_writeback_is_write_once_per_candidate(clean_db):
    release_id = _make_release(clean_db)
    store.transition_status(release_id, 'in-progress', actor='tester')
    # The candidate that the cut recorded (test_release_cut.py).
    WorkItemReleaseDetail.objects.create(work_item_id=release_id, candidate_sha='abc123')

    item = store.record_release_candidate(
        release_id, candidate_sha='abc123', build_identifier='build-1', preview_url='https://preview.example/abc123',
        actor='jenkins',
    )
    detail = item.release_detail
    assert detail.candidate_sha == 'abc123'
    assert detail.build_identifier == 'build-1'
    assert detail.preview_url == 'https://preview.example/abc123'

    from workitems.models import WorkItemComment
    assert WorkItemComment.objects.filter(work_item_id=release_id, body__icontains='abc123').exists()

    # A second report of the candidate replaces its build, not appends, and
    # another candidate is refused (Release in Vertair REQ-11).
    store.record_release_candidate(release_id, candidate_sha='abc123', actor='jenkins')
    with pytest.raises(store.ValidationError):
        store.record_release_candidate(release_id, candidate_sha='def456', actor='jenkins')
    detail.refresh_from_db()
    assert detail.candidate_sha == 'abc123'
    assert detail.build_identifier is None


def test_req10_write_gate_does_not_gate_comments_or_artifacts(clean_db):
    jira_project = 'jira-project-2'
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': jira_project, 'type': 'task', 'displayName': 'X'})
    project_config.set_mode(jira_project, 'jira')

    # Neither of these should raise WriteGateRejectedError.
    store.append_comment(item_id, 'human', 'note')
    store.attach_artifact(item_id, 'commit', 'abc123')
