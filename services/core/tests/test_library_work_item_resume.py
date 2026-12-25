"""
Verdict Check and Rework REQ-10, Core's part: ``POST
/api/work-items/<id>/resume`` through Core's real HTTP routes, session
middleware and CSRF check, and, for the two clicks, two real connections.
"""

from __future__ import annotations

import uuid

import pytest
from django.db import transaction
from django.test import Client

from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_work_item import PROJECT, new_item, person, status_of
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_parking import (
    PULL_REQUEST, cleared, comments, marker, new_story, park, parked_items,
)
from tests.test_v101_threads import token_for
from workitems import project_config, store
from workitems.models import OutboxEvent, WorkItemParking

__all__ = ['lib', 'committed_lib', 'permissive_jira']


def post(client: Client, item_id: str, data='{}', *, token: str | None = None, **headers):
    return client.post(f'/api/work-items/{item_id}/resume', data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client), **headers})


def moves(item_id: str) -> list[str]:
    """The status of each status event of the item, in order: what
    ScrumMaster dispatches from."""
    return [event.payload['status'] for event in OutboxEvent.objects.filter(
        event_type='work_item.status_changed', work_item_id=item_id).order_by('id')]


def parked_after_rework(status='in-progress', **args) -> str:
    item = new_item(status=status)
    park(item, **{'pullRequest': PULL_REQUEST, 'newStatus': 'needs-clarification', **args})
    OutboxEvent.objects.all().delete()
    return item


def refused_and_unchanged(response, item: str, status: int, error: str | None = None) -> None:
    assert response.status_code == status, response.content
    assert marker(item) is not None
    assert len(comments(item)) == 1, 'only the comment that parking wrote'
    assert not OutboxEvent.objects.filter(event_type='work_item.status_changed').exists()
    if error:
        assert response.json()['error'] == error and response.json()['message']


# --------------------------------------------------------------- each cause

@pytest.mark.parametrize('cause', ['rework-exhausted', 'unreported-pull-request'])
def test_req10_resume_moves_the_delivered_item_to_ready_with_one_comment_that_names_the_pull_request(lib, cause):
    item = parked_after_rework(cause=cause)

    response = post(person(), item)

    assert response.status_code == 200, response.content
    assert response.json()['id'] == item
    assert (response.json()['status'], response.json()['parked']) == ('ready', None)
    assert marker(item) is None and cleared(item) == [('resumed', 'alice')]
    assert moves(item) == ['ready']
    [_, (author, body)] = comments(item)
    assert author == 'system'
    assert PULL_REQUEST in body and 'alice' in body
    assert 'Push to the branch' in body and 'report it' in body


def test_req10_an_unreported_pull_request_of_a_failed_item_is_resumed_to_ready(lib):
    item = new_item(status='failed')
    park(item, 'unreported-pull-request', pullRequest=PULL_REQUEST)
    assert post(person(), item).status_code == 200
    assert status_of(item) == 'ready'


def test_req10_a_marker_with_no_address_takes_the_items_newest_recorded_pull_request(lib):
    item = parked_after_rework(pullRequest=None)
    for number in (7, 8):
        store.attach_artifact(item, 'pull_request', f'https://github.com/acme/app/pull/{number}', actor='x')
    assert post(person(), item).status_code == 200
    assert 'https://github.com/acme/app/pull/8' in comments(item)[-1][1]


def test_req10_with_no_pull_request_at_all_the_comment_says_so(lib):
    item = parked_after_rework(pullRequest=None)
    assert post(person(), item).status_code == 200
    assert 'No pull request is recorded' in comments(item)[-1][1]


def test_req10_with_no_verdict_the_verification_goes_back_to_ready_and_the_delivered_item_does_not_change(lib):
    item, verification = new_item(status='in-review'), new_story('failed')
    park(item, 'no-verdict', verificationId=verification)
    OutboxEvent.objects.all().delete()

    assert post(person(), item).status_code == 200

    assert marker(item) is None and cleared(item) == [('resumed', 'alice')]
    assert (status_of(item), status_of(verification)) == ('in-review', 'ready')
    assert moves(verification) == ['ready'] and moves(item) == []
    assert len(comments(item)) == 1


@pytest.mark.parametrize('status', ['ready', 'in-progress', 'done', 'cancelled'])
def test_req10_a_verification_that_is_no_longer_failed_is_not_started_again(lib, status):
    item, verification = new_item(status='in-review'), new_story(status)
    park(item, 'no-verdict', verificationId=verification)
    OutboxEvent.objects.all().delete()
    refused_and_unchanged(post(person(), item), item, 409, 'VERIFICATION_NOT_FAILED')


def test_req10_services_read_that_the_item_was_resumed_and_when(lib):
    item = parked_after_rework()
    assert post(person(), item).status_code == 200
    row = parked_items()[item]
    assert row['parked'] is None
    assert (row['lastCleared']['how'], row['lastCleared']['actor']) == ('resumed', 'alice')
    assert row['lastCleared']['at'] == WorkItemParking.objects.get(work_item_id=item).cleared_at.isoformat()


# --------------------------------------------------------------- refusals

def test_req10_an_item_that_is_not_parked_is_409_with_that_reason_so_a_second_click_does_nothing(lib):
    alice, item = person(), parked_after_rework()
    assert post(alice, item).status_code == 200
    second = post(alice, item)
    assert second.status_code == 409
    assert second.json()['error'] == 'NOT_PARKED' and 'not parked' in second.json()['message']
    assert moves(item) == ['ready'] and len(comments(item)) == 2


def test_req10_two_clicks_at_one_time_cause_one_dispatch(committed_lib):
    alice, item = person(), parked_after_rework()
    token = csrf(alice)
    with transaction.atomic():
        store.WorkItem.objects.select_for_update().get(pk=item)
        clicks = [in_thread(lambda: post(alice, item, token=token)) for _ in range(2)]
        wait_for_a_blocked_backend()
    assert sorted(finish(*click).status_code for click in clicks) == [200, 409]
    assert moves(item) == ['ready'] and len(comments(item)) == 2


def test_req10_a_story_parked_by_story_gate_is_409_with_the_reason(lib):
    story = new_story()
    park(story, 'story-check')
    OutboxEvent.objects.all().delete()
    response = post(person(), story)
    refused_and_unchanged(response, story, 409, 'STORY_CHECK')
    assert 'Add a subtask' in response.json()['message']


def test_req10_an_agents_token_is_refused_and_changes_nothing(lib):
    item = parked_after_rework()
    refused_and_unchanged(post(Client(), item, token='', **bearer(issue(AGENT).token)), item, 403)


def test_req10_a_services_token_is_refused_and_changes_nothing(lib):
    item = parked_after_rework()
    refused_and_unchanged(post(Client(), item, token='', **bearer(token_for(PROJECT))), item, 401)


def test_req10_no_session_no_permission_and_no_csrf_token_are_refused(lib):
    item = parked_after_rework()
    signed_out = post(Client(), item, token='')
    refused_and_unchanged(signed_out, item, 401)
    assert signed_out.json()['login'] == '/accounts/login/'
    carol = person('carol', permitted=False)
    carol.handler.enforce_csrf_checks = False  # so that her permission is what refuses her
    not_permitted = post(carol, item, token='')
    refused_and_unchanged(not_permitted, item, 403)
    assert 'permission' in not_permitted.json()['error']
    no_token = post(person(), item, token='')
    refused_and_unchanged(no_token, item, 403)
    assert 'CSRF' in no_token.content.decode()


@pytest.mark.parametrize('data', ['[]', 'null', 'not json', '{"comment": "x"}', '{"actor": "bob"}'])
def test_req10_a_body_that_is_not_empty_is_400(lib, data):
    item = parked_after_rework()
    refused_and_unchanged(post(person(), item, data), item, 400)


def test_req10_an_empty_body_is_accepted(lib):
    assert post(person(), parked_after_rework(), '').status_code == 200


@pytest.mark.parametrize('item_id', [str(uuid.uuid4()), 'not-an-id'])
def test_req10_an_unknown_and_a_malformed_id_are_404(lib, item_id):
    response = post(person(), item_id)
    assert (response.status_code, response.json()) == (404, {'error': 'no such work item'})


def test_req10_any_method_but_post_is_405(lib):
    response = person().get(f'/api/work-items/{new_item()}/resume')
    assert response.status_code == 405 and response['Allow'] == 'POST'


def test_req10_a_move_that_core_refuses_is_409_and_keeps_the_marker(lib):
    item = parked_after_rework()
    store.create_link(new_item(status='in-progress'), item, 'blocks', actor='x')
    refused_and_unchanged(post(person(), item), item, 409, 'DEPENDENCY_GATE_REJECTED')
    assert status_of(item) == 'needs-clarification'


def test_req10_a_project_whose_gate_refuses_a_person_is_409_and_keeps_the_marker(lib, permissive_jira):
    item = parked_after_rework()
    project_config.set_mode(PROJECT, 'jira')
    refused_and_unchanged(post(person(), item), item, 409, 'WRITE_GATE_REJECTED')
    assert permissive_jira.received == []


@pytest.mark.parametrize('stop', ['append_comment', 'transition_status'])
def test_req10_core_stopped_during_a_resume_leaves_the_marker_the_status_and_no_comment(
        committed_lib, monkeypatch, stop):
    alice, item = person(), parked_after_rework()
    token, real = csrf(alice), getattr(store, stop)

    def stopping(*args, **kwargs):
        real(*args, **kwargs)
        raise RuntimeError('stopped')

    with monkeypatch.context() as patched:
        patched.setattr(store, stop, stopping)
        with pytest.raises(RuntimeError):
            post(alice, item, token=token)
    assert marker(item) is not None and len(comments(item)) == 1
    assert status_of(item) == 'needs-clarification' and moves(item) == []
    assert post(alice, item, token=token).status_code == 200


def test_req10_a_resumed_item_can_be_parked_again_with_a_new_key(lib):
    alice, item = person(), parked_after_rework()
    assert post(alice, item).status_code == 200
    park(item, key='v1', newStatus='needs-clarification')
    assert marker(item) is None, 'a late second delivery of the first cause'
    park(item, key='v2', newStatus='needs-clarification')
    assert marker(item) is not None
    assert post(alice, item).status_code == 200
