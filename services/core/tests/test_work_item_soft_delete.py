"""
BF-042 — the admin's delete marks a work item deleted and keeps its row.

Build brief 12, track X1. The tests sit at the enforcing points: the admin's
own delete view, change list and Restore action; the public store functions;
and the HTTP routes. ScrumMaster's flight records are read through a stand-in
for `redis_client.get_client`, as `test_admission_page.py` does, so no test
here reaches a Redis server through the admin.
"""

from __future__ import annotations

import json
import logging
import uuid

import pytest
import redis
from django.test import Client

from tests.artifacts_support import admin_client
from tests.decision_support import decision_db, decision_payload, send  # noqa: F401 - decision_db is a fixture
from tests.test_library_app_support import lib  # noqa: F401 - lib is a fixture
from tests.test_work_item_references_store import make_artifact, make_work_item
from workitems import admin as admin_module, readstore, redis_client, store
from workitems.models import DecisionWorkItem, OutboxEvent, WorkItem, WorkItemHistory, WorkItemParking

PROJECT = 'soft-delete-project'
CHANGELIST = '/django-admin/workitems/workitem/'
PULL_REQUEST = 'https://github.com/acme/widgets/pull/7'
COMMIT = 'a' * 40
STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': 'a', 'constraints': 'c', 'edgeCases': 'e',
                'outOfScope': 'o'}


# --------------------------------------------------------------- stand-ins

class StandInRedis:
    """Answers the admin's MGET of the flight and hold records."""

    def __init__(self):
        self.values = {}

    def set_flights(self, project, ids):
        key = admin_module.admission_flights_key(project)
        self.values[key] = json.dumps({str(i): {'workItemId': str(i)} for i in ids})

    def mget(self, keys):
        return [self.values.get(k) for k in keys]


class UnreachableRedis:
    def mget(self, keys):
        raise redis.ConnectionError('Error 111 connecting to redis:6379. Connection refused.')


@pytest.fixture
def flights(monkeypatch):
    fake = StandInRedis()
    monkeypatch.setattr(redis_client, 'get_client', lambda: fake)
    return fake


# ----------------------------------------------------------------- helpers

def item(**fields) -> WorkItem:
    return make_work_item(project=PROJECT, **fields)


def row(item_id) -> WorkItem:
    return WorkItem.all_objects.get(id=item_id)


def delete(item_id, actor='tester') -> None:
    store.mark_work_item_deleted(item_id, actor=actor)


def outbox(event_type, item_id) -> list[OutboxEvent]:
    return list(OutboxEvent.objects.filter(event_type=event_type, work_item_id=item_id))


def deleted_at_history(item_id) -> list[WorkItemHistory]:
    return list(WorkItemHistory.objects.filter(work_item_id=item_id, field='deleted_at').order_by('occurred_at'))


def get(path, **params):
    response = Client().get(path, params)
    assert response.status_code == 200, response.content
    return response


def without_history(value):
    """The answer without the history rows of live items: they are append-only,
    so a live item's own history still says that the link was made."""
    if isinstance(value, dict):
        return {k: without_history(v) for k, v in value.items() if k != 'history'}
    return [without_history(v) for v in value] if isinstance(value, list) else value


def every_page(path, key) -> list[dict]:
    records, cursor = [], None
    while True:
        body = get(path, limit=50, **({'cursor': cursor} if cursor else {})).json()
        records.extend(body[key])
        cursor = body['nextCursor']
        if not body['hasMore']:
            return records


def a_deleted_item_with_everything():
    """One deleted item with a parent, a link each way, a comment and a
    delivery artifact; and the live items around it."""
    parent = item(displayName='the parent', type='story')
    other = item(displayName='the other item')
    deleted = item(displayName='soft deleted needle', parentId=str(parent.id))
    sibling = item(displayName='the live sibling', parentId=str(parent.id))
    store.create_link(deleted.id, other.id, 'relates-to', actor='tester')
    store.create_link(other.id, deleted.id, 'relates-to', actor='tester')
    comment = store.append_comment(deleted.id, 'tester', 'a comment on the deleted item')
    artifact = store.attach_artifact(deleted.id, 'pull_request', PULL_REQUEST)
    delete(deleted.id)
    return {'parent': parent, 'other': other, 'deleted': deleted, 'sibling': sibling,
            'comment': comment, 'artifact': artifact}


# ------------------------------------------------- the mark, through the admin

def test_the_delete_button_marks_an_item_with_history_and_a_decision_link(decision_db, flights):
    client = admin_client('soft-delete-admin')
    target = item(displayName='has history and a decision')
    send(decision_payload(workItemIds=[str(target.id)]))
    assert DecisionWorkItem.objects.filter(work_item_id=target.id).exists()
    assert WorkItemHistory.objects.filter(work_item_id=target.id).exists()

    page = client.get(f'{CHANGELIST}{target.id}/delete/')
    assert page.status_code == 200
    text = page.content.decode().lower()
    assert 'has history and a decision' in text
    assert 'protected' not in text, 'the PROTECT key of the decision link does not block the page'

    response = client.post(f'{CHANGELIST}{target.id}/delete/', {'post': 'yes'})

    assert response.status_code == 302
    assert row(target.id).deleted_at is not None
    assert not WorkItem.objects.filter(id=target.id).exists()
    (history,) = deleted_at_history(target.id)
    assert history.actor == 'soft-delete-admin' and history.old_value is None
    (event,) = outbox(store.RECORD_DELETED_EVENT_TYPE, target.id)
    assert event.payload['recordClass'] == 'work_item' and event.payload['deletedBy'] == 'soft-delete-admin'


def test_the_bulk_delete_marks_every_selected_item(decision_db, flights):
    client = admin_client('soft-bulk-admin')
    first, second = item(displayName='first'), item(displayName='second')
    send(decision_payload(workItemIds=[str(first.id)]))

    response = client.post(CHANGELIST, {
        'action': 'delete_selected', '_selected_action': [str(first.id), str(second.id)], 'post': 'yes'})

    assert response.status_code == 302
    for target in (first, second):
        assert row(target.id).deleted_at is not None
        assert [h.actor for h in deleted_at_history(target.id)] == ['soft-bulk-admin']
        assert len(outbox(store.RECORD_DELETED_EVENT_TYPE, target.id)) == 1


def test_the_list_hides_a_deleted_item_and_the_deleted_filter_shows_it_read_only(clean_db, flights):
    client = admin_client('soft-list-admin')
    live, gone = item(displayName='live one'), item(displayName='gone one')
    store.append_comment(gone.id, 'tester', 'a comment that stays visible')
    delete(gone.id)

    default = client.get(CHANGELIST).content.decode()
    assert 'live one' in default and 'gone one' not in default
    deleted = client.get(CHANGELIST, {'deleted': 'yes'}).content.decode()
    assert 'gone one' in deleted and 'live one' not in deleted

    page = client.get(f'{CHANGELIST}{gone.id}/change/')
    assert page.status_code == 200
    assert 'a comment that stays visible' in page.content.decode()
    assert 'name="_save"' not in page.content.decode(), "a deleted item's page opens read-only"
    client.post(f'{CHANGELIST}{gone.id}/change/', {'display_name': 'renamed'})
    assert row(gone.id).display_name == 'gone one'


def test_a_second_delete_and_a_restore_of_a_live_item_write_nothing(clean_db):
    target = item()
    delete(target.id)
    rows = (WorkItemHistory.objects.count(), OutboxEvent.objects.count())
    with pytest.raises(store.ValidationError, match='already deleted'):
        delete(target.id)
    live = item()
    with pytest.raises(store.ValidationError, match='not deleted'):
        store.restore_work_item(live.id, actor='tester')
    assert (WorkItemHistory.objects.count(), OutboxEvent.objects.count()) == (rows[0] + 1, rows[1] + 1), \
        "only the second item's create wrote rows"


# ------------------------------------------------------------------ refusals

def test_an_item_in_flight_is_refused_and_the_whole_selection_with_it(clean_db, flights):
    client = admin_client('soft-flight-admin')
    flying, idle = item(displayName='flying'), item(displayName='idle')
    flights.set_flights(PROJECT, [flying.id])

    response = client.post(CHANGELIST, {
        'action': 'delete_selected', '_selected_action': [str(flying.id), str(idle.id)], 'post': 'yes'},
        follow=True)

    assert 'is in flight. Cancel the work first' in response.content.decode()
    assert row(flying.id).deleted_at is None and row(idle.id).deleted_at is None
    assert not OutboxEvent.objects.filter(event_type=store.RECORD_DELETED_EVENT_TYPE).exists()


def test_unreadable_flight_records_refuse_the_delete(clean_db, monkeypatch):
    monkeypatch.setattr(redis_client, 'get_client', lambda: UnreachableRedis())
    client = admin_client('soft-unreadable-admin')
    target = item(displayName='cannot tell')

    response = client.post(f'{CHANGELIST}{target.id}/delete/', {'post': 'yes'}, follow=True)

    assert 'cannot be read' in response.content.decode()
    assert row(target.id).deleted_at is None


def test_a_parent_with_a_child_that_is_not_deleted_is_refused_unless_the_child_is_selected(clean_db, flights):
    client = admin_client('soft-parent-admin')
    parent = item(displayName='the parent', type='story')
    child = item(displayName='the child', parentId=str(parent.id))

    response = client.post(f'{CHANGELIST}{parent.id}/delete/', {'post': 'yes'}, follow=True)
    content = response.content.decode()
    assert 'has children that are not deleted' in content and str(child.id) in content
    assert row(parent.id).deleted_at is None

    client.post(CHANGELIST, {
        'action': 'delete_selected', '_selected_action': [str(child.id), str(parent.id)], 'post': 'yes'})
    assert row(parent.id).deleted_at is not None and row(child.id).deleted_at is not None
    assert row(parent.id).status == 'proposed', 'the parent went first, so no rollup moved it'


def test_a_jira_mode_restore_is_refused(clean_db, flights):
    from workitems import project_config
    client = admin_client('soft-jira-admin')
    target = item()
    delete(target.id)
    project_config.set_mode(PROJECT, project_config.JIRA, jira_project_key='SDP')

    response = client.post(f'{CHANGELIST}?deleted=yes', {
        'action': 'restore_selected', '_selected_action': [str(target.id)]}, follow=True)

    assert b'Jira mode' in response.content
    assert row(target.id).deleted_at is not None


# ------------------------------------------- what a delete does in the same transaction

def test_a_delete_stamps_its_linked_items_and_rolls_up_its_parent(clean_db):
    parent = item(status='in-progress')
    done_child = item(parentId=str(parent.id), status='done')
    open_child = item(parentId=str(parent.id))
    linked = item()
    store.create_link(open_child.id, linked.id, 'relates-to', actor='tester')
    _, cursor = every_page_with_cursor('/work-items/changes', 'workItems')

    delete(open_child.id)

    changed = {r['id'] for r in every_page_after('/work-items/changes', 'workItems', cursor)}
    assert str(linked.id) in changed and str(open_child.id) not in changed
    (linked_record,) = [r for r in every_page('/work-items/changes', 'workItems') if r['id'] == str(linked.id)]
    assert linked_record['links'] == []
    assert row(parent.id).status == 'done', 'the one child left is done, so the rollup finishes the parent'
    assert row(done_child.id).deleted_at is None


def test_a_deleted_unfinished_blocker_lets_its_dependent_become_ready(clean_db):
    blocker = item(status='in-progress')
    dependent = item(status='waiting-on-dependency')
    store.create_link(blocker.id, dependent.id, 'blocks', actor='tester')

    delete(blocker.id)

    assert row(dependent.id).status == 'ready'


def every_page_with_cursor(path, key):
    records, cursor = [], None
    while True:
        body = get(path, limit=50, **({'cursor': cursor} if cursor else {})).json()
        records.extend(body[key])
        cursor = body['nextCursor']
        if not body['hasMore']:
            return records, cursor


def every_page_after(path, key, cursor):
    records = []
    while True:
        body = get(path, limit=50, cursor=cursor).json()
        records.extend(body[key])
        cursor = body['nextCursor']
        if not body['hasMore']:
            return records


# -------------------------------------------- the reads that need a filter, one each

def test_blockers_of_an_item_leave_out_a_deleted_blocker(clean_db):
    blocker, dependent = item(), item(status='waiting-on-dependency')
    store.create_link(blocker.id, dependent.id, 'blocks', actor='tester')
    delete(blocker.id)
    assert store.inward_blockers_of(row(dependent.id)) == []


def test_the_full_form_leaves_out_a_link_to_a_deleted_item(clean_db):
    world = a_deleted_item_with_everything()
    body = get(f"/work-items/{world['other'].id}", full='true').json()
    assert body['links'] == []
    assert str(world['deleted'].id) not in json.dumps(without_history(body))


def test_the_change_feed_leaves_out_a_link_to_a_deleted_item(clean_db):
    world = a_deleted_item_with_everything()
    (record,) = [r for r in every_page('/work-items/changes', 'workItems') if r['id'] == str(world['other'].id)]
    assert record['links'] == []


def test_the_comment_and_artifact_feeds_leave_out_rows_of_a_deleted_item(clean_db):
    world = a_deleted_item_with_everything()
    comments = every_page('/work-item-comments/changes', 'comments')
    artifacts = every_page('/work-item-artifacts/changes', 'deliveryArtifacts')
    assert world['comment']['id'] not in {c['id'] for c in comments}
    assert str(world['deleted'].id) not in json.dumps(comments) + json.dumps(artifacts)


def test_the_release_queue_leaves_out_a_deleted_delivered_child(clean_db):
    story = item(type='story', status='in-progress', storyDetail=STORY_DETAIL)
    child = item(parentId=str(story.id), status='in-progress')
    store.attach_artifact(child.id, 'pull_request', PULL_REQUEST)
    other_child = item(parentId=str(story.id))
    store.transition_status(child.id, 'done', actor='tester')
    assert story.id in [i.id for i in store._release_beta_queue_outstanding(PROJECT)]

    delete(child.id)

    assert story.id not in [i.id for i in store._release_beta_queue_outstanding(PROJECT)]
    assert row(other_child.id).status == 'proposed', 'an open child keeps the story from counting as delivered'


def test_pull_request_and_commit_references_leave_out_a_deleted_item(clean_db, caplog):
    live, gone = item(), item()
    store.attach_artifact(live.id, 'pull_request', PULL_REQUEST)
    store.attach_artifact(gone.id, 'pull_request', PULL_REQUEST)
    store.attach_artifact(gone.id, 'commit', COMMIT)
    delete(gone.id)

    assert store.work_item_ids_recording_pull_request(PROJECT, PULL_REQUEST) == [str(live.id)]
    assert store.resolve_work_items_for_reference(PULL_REQUEST) == [str(live.id)]
    with caplog.at_level(logging.ERROR):
        assert store.resolve_work_items_for_reference(COMMIT, message='m-1') == []
    assert f'Unresolved delivery reference "{COMMIT}"' in caplog.text


def test_the_specification_link_of_a_deleted_items_delivery_artifact_is_not_found(clean_db):
    target = item()
    delivery = store.attach_artifact(target.id, 'commit', COMMIT)
    path = f"/work-item-artifacts/{delivery['id']}/specification-link"
    assert Client().get(path).status_code == 200
    delete(target.id)
    assert Client().get(path).status_code == 404
    assert readstore.get_specification_link_for_delivery_artifact(delivery['id']) is None


def test_parking_markers_of_a_deleted_item_are_left_out(clean_db):
    target = item(status='in-progress')
    WorkItemParking.objects.create(work_item_id=target.id, cause='no-verdict', cause_key='k', reason='r')
    response = Client().get(f'/projects/{PROJECT}/parked-items', headers={'X-Actor': 'scrummaster'})
    assert str(target.id) in response.content.decode()
    delete(target.id)
    response = Client().get(f'/projects/{PROJECT}/parked-items', headers={'X-Actor': 'scrummaster'})
    assert response.status_code == 200 and str(target.id) not in response.content.decode()


def test_delivered_leaves_out_a_deleted_item_that_links_the_artifact(clean_db):
    from artifacts.delivered import require_basis_done
    from artifacts.models import MetadataRefused
    artifact = make_artifact()
    done = item(status='done')
    open_ = item()
    store.record_specification_link(done.id, artifact.id, 'REQ-01')
    store.record_specification_link(open_.id, artifact.id, 'REQ-01')
    with pytest.raises(MetadataRefused):
        require_basis_done([str(artifact.id)])
    delete(open_.id)
    require_basis_done([str(artifact.id)])


# ------------------------------------------------------------- the guard

def test_no_list_route_of_core_returns_a_deleted_item(clean_db):
    world = a_deleted_item_with_everything()
    needle = str(world['deleted'].id)
    routes = [
        ('/work-items', {'project': PROJECT}),
        ('/work-items', {'parentId': str(world['parent'].id)}),
        ('/work-items', {'project': PROJECT, 'pullRequest': PULL_REQUEST}),
        ('/work-items/changes', {}),
        ('/work-item-comments/changes', {}),
        ('/work-item-artifacts/changes', {}),
        (f'/projects/{PROJECT}/parked-items', {}),
    ]
    for path, params in routes:
        response = Client().get(path, params, headers={'X-Actor': 'scrummaster'})
        assert response.status_code == 200, (path, response.content)
        assert needle not in json.dumps(without_history(response.json())), path
    assert str(world['sibling'].id) in get('/work-items', parentId=str(world['parent'].id)).content.decode()
    assert Client().get(f'/work-items/{needle}').status_code == 404
    assert Client().get(f'/work-items/{needle}', {'full': 'true'}).status_code == 404


def test_no_library_list_route_returns_a_deleted_item(lib):
    from tests.test_library_work_item import new_decision, person
    alice = person()
    world = a_deleted_item_with_everything()
    decision, [task] = new_decision()
    delete(task)
    for needle in (str(world['deleted'].id), decision):
        for path, params in (('/api/work-items', {}), ('/api/decisions', {'state': 'all'}),
                             ('/api/search', {'q': 'soft deleted needle'})):
            response = alice.get(path, params)
            assert response.status_code == 200, (path, response.content)
            if needle == decision and path == '/api/work-items':
                continue  # the decision itself is live; only its record task is deleted
            assert needle not in response.content.decode(), path
    assert task not in alice.get('/api/work-items').content.decode()


# --------------------------------------------------------------- restore

def test_a_restore_returns_the_item_with_its_comments_and_links(clean_db, flights):
    client = admin_client('soft-restore-admin')
    world = a_deleted_item_with_everything()
    deleted = world['deleted']
    _, item_cursor = every_page_with_cursor('/work-items/changes', 'workItems')
    _, comment_cursor = every_page_with_cursor('/work-item-comments/changes', 'comments')
    parent_status = row(world['parent'].id).status

    response = client.post(f'{CHANGELIST}?deleted=yes', {
        'action': 'restore_selected', '_selected_action': [str(deleted.id)]})

    assert response.status_code == 302
    assert row(deleted.id).deleted_at is None
    (history_restore,) = deleted_at_history(deleted.id)[1:]
    assert history_restore.actor == 'soft-restore-admin' and history_restore.new_value is None
    (event,) = outbox(store.RECORD_RESTORED_EVENT_TYPE, deleted.id)
    assert event.payload['restoredBy'] == 'soft-restore-admin'
    changed = {r['id'] for r in every_page_after('/work-items/changes', 'workItems', item_cursor)}
    assert {str(deleted.id), str(world['other'].id)} <= changed
    assert world['comment']['id'] in {
        c['id'] for c in every_page_after('/work-item-comments/changes', 'comments', comment_cursor)}
    body = get(f'/work-items/{deleted.id}', full='true').json()
    assert len(body['links']) == 2 and len(body['comments']) == 1
    assert store.work_item_ids_recording_pull_request(PROJECT, PULL_REQUEST) == [str(deleted.id)]
    assert row(world['parent'].id).status == parent_status, 'a restore runs no rollup'


# ------------------------------------------------- reads that still count a deleted item

def test_a_new_item_with_a_deleted_items_id_or_key_is_refused_with_a_message(clean_db):
    gone = item(externalKey='SDP-1')
    delete(gone.id)
    with pytest.raises(store.ValidationError, match='belongs to a deleted work item'):
        make_work_item(project=PROJECT, id=gone.id)
    with pytest.raises(store.ValidationError, match='belongs to a deleted work item'):
        make_work_item(project=PROJECT, externalKey='SDP-1')


def test_the_next_decision_number_is_one_above_the_highest_deleted_or_not(lib):
    from tests.test_library_work_item import new_decision, person
    person()
    first, [first_task] = new_decision()
    highest = row(first).decision_number
    assert highest is not None
    delete(first_task)
    delete(first)
    second, _ = new_decision()
    assert row(second).decision_number == highest + 1


def test_a_custom_status_a_deleted_item_carries_cannot_be_removed(clean_db):
    from tests.test_v93_project_statuses import delete as delete_status, editor, put as put_status
    client = editor()
    assert put_status(client, 'parked-here', {'baseline': 'in-progress'}, project=PROJECT).status_code == 201
    target = item(status='parked-here')
    delete(target.id)

    refused = delete_status(client, 'parked-here', project=PROJECT)

    assert refused.status_code == 409 and '1 work item' in refused.json()['error']
