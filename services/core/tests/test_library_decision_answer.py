"""
Decision Card REQ-06 (Core's half), REQ-08 and REQ-10:
``POST /api/decisions/<id>/answer`` through Core's real HTTP routes, session
middleware and CSRF check, against the real write gate and, for the tests of
two writers at once, two real database connections.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.db import transaction
from django.test import Client

from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_decision_put import manager, pm_agents, put_decision
from tests.test_library_decisions import read_decision
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, set_status, status_of
from tests.test_library_work_item_comment import (
    WAIT_S, finish, in_thread, row_is_locked, wait_for_a_blocked_backend,
)
from workitems import project_config, store
from workitems.models import OutboxEvent, WorkItem, WorkItemComment

__all__ = ['lib', 'committed_lib', 'permissive_jira', 'pm_agents']


def answer(client: Client, decision_id: str, body, *, token: str | None = None):
    return client.post(f'/api/decisions/{decision_id}/answer',
                       data=body if isinstance(body, bytes) else json.dumps(body), content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def refused(response, status: int, error: str, *, comments: int = 0) -> str:
    """The refusal's message, after checking that nothing was written."""
    assert response.status_code == status, response.content
    assert response.json()['error'] == error
    assert response.json()['message']
    assert WorkItemComment.objects.count() == comments
    return response.json()['message']


def the_comment() -> tuple:
    [comment] = WorkItemComment.objects.all()
    return comment.author, comment.body, comment.relayed_by


# ----------------------------------------------------------------- REQ-06

def test_req06_an_answer_with_a_reason_is_one_comment_and_readies_the_record_task(lib):
    alice = person()
    decision, [task] = new_decision()

    response = answer(alice, decision, {'option': 2, 'reason': 'fits the budget'})

    assert response.status_code == 200, response.content
    assert the_comment() == ('alice', '2. fits the budget', None)
    assert status_of(task) == 'ready'
    body = response.json()
    assert body == read_decision(alice, decision)
    assert (body['outcome'], body['answer']['body'], body['answer']['relayedBy']) == (
        'answer-taken', '2. fits the budget', None)


@pytest.mark.parametrize('reason, text', [
    (..., '2'), ('', '2'), (' \n\t ', '2'),
    ('3) is worse', '2. 3) is worse'), ('- not this', '2. - not this'),
    ('  two  lines,\nkept é \n', '2. two  lines,\nkept é'),
])
def test_req06_the_comments_text(lib, reason, text):
    alice = person()
    decision, _ = new_decision()
    body = {'option': 2} if reason is ... else {'option': 2, 'reason': reason}
    assert answer(alice, decision, body).status_code == 200
    assert the_comment() == ('alice', text, None)


@pytest.mark.parametrize('body', [
    b'', b'not json', b'[]', b'2', b'null', b'\xff', {},
    *({'option': value} for value in (0, -1, '2', 2.5, 2.0, True, None, [2])),
    *({'option': 2, 'reason': value} for value in (None, 7, ['x'], 'a\0b', '\ud800')),
    *({'option': 2, 'relay': value} for value in ('true', 1, 0, None)),
    *({'option': 2, key: 'alice'} for key in ('actor', 'author', 'relayed_by', 'unknown')),
])
def test_req06_a_malformed_body_answers_400_and_writes_nothing(lib, body):
    alice = person()
    decision, [task] = new_decision()
    refused(answer(alice, decision, body), 400, 'INVALID_REQUEST')
    assert status_of(task) == 'proposed'


def test_req06_another_person_answers_403(lib):
    person()
    bob = person('bob')
    decision, [task] = new_decision()
    assert 'alice' in refused(answer(bob, decision, {'option': 1}), 403, 'NOT_THE_ASSIGNEE')
    assert status_of(task) == 'proposed'


def test_req06_a_story_or_a_missing_item_answers_404(lib):
    alice = person()
    for item_id in (new_item(type='story', assigneeUser='alice'), str(uuid.uuid4())):
        refused(answer(alice, item_id, {'option': 1}), 404, 'NOT_A_DECISION')


def test_req06_a_closed_decision_whose_record_task_is_proposed_answers_404(lib):
    alice = person()
    decision, _ = new_decision(status='cancelled')
    refused(answer(alice, decision, {'option': 1}), 404, 'DECISION_CLOSED')


def test_req06_the_checks_are_made_in_the_order_the_specification_gives(lib, permissive_jira):
    """Each step repairs the refusal the step before it met, on a decision
    that fails every check at once."""
    alice, bob = person(), person('bob')
    story = new_item(type='story')
    decision, [task] = new_decision(status='done', task_statuses=('done',))
    project_config.set_mode(PROJECT, 'jira')
    refused(answer(bob, story, {'option': 0}), 400, 'INVALID_REQUEST')
    refused(answer(bob, story, {'option': 1}), 404, 'NOT_A_DECISION')
    refused(answer(bob, decision, {'option': 1}), 403, 'NOT_THE_ASSIGNEE')
    refused(answer(alice, decision, {'option': 1}), 409, 'ALREADY_ANSWERED')
    WorkItem.objects.filter(pk=task).update(status='proposed')
    refused(answer(alice, decision, {'option': 1}), 404, 'DECISION_CLOSED')
    WorkItem.objects.filter(pk=decision).update(status='ready')
    refused(answer(alice, decision, {'option': 1}), 409, 'WRITE_GATE_REJECTED')


def test_req06_no_session_no_csrf_token_and_an_agent_token_are_refused(lib):
    alice = person()
    decision, _ = new_decision()
    body = json.dumps({'option': 1})
    url = f'/api/decisions/{decision}/answer'
    assert answer(Client(), decision, {'option': 1}, token='').status_code == 401
    assert alice.post(url, data=body, content_type='application/json').status_code == 403
    assert Client().post(url, data=body, content_type='application/json',
                         headers=bearer(issue(AGENT).token)).status_code == 403
    assert alice.get(url).status_code == 405
    assert WorkItemComment.objects.count() == 0


# ----------------------------------------------------------------- REQ-08

def test_req08_a_repeat_answers_409_and_the_next_read_shows_the_first_answer(lib):
    alice = person()
    decision, _ = new_decision()
    assert answer(alice, decision, {'option': 1}).status_code == 200
    refused(answer(alice, decision, {'option': 2}), 409, 'ALREADY_ANSWERED', comments=1)
    assert read_decision(alice, decision)['answer']['body'] == '1'


def test_req08_the_record_tasks_stored_status_is_checked_not_its_baseline(lib):
    alice = person()
    project_config.declare_custom_status(PROJECT, 'queued', 'proposed')
    decision, _ = new_decision(task_statuses=('queued',))
    refused(answer(alice, decision, {'option': 1}), 409, 'ALREADY_ANSWERED')


def test_req08_every_one_of_several_record_tasks_must_be_proposed(lib):
    alice = person()
    decision, tasks = new_decision(task_statuses=('proposed', 'proposed', 'proposed'))
    for task in tasks:
        set_status(task, 'ready')
        refused(answer(alice, decision, {'option': 1}), 409, 'ALREADY_ANSWERED')
        set_status(task, 'proposed')
    assert answer(alice, decision, {'option': 1}).status_code == 200
    assert [status_of(task) for task in tasks] == ['ready'] * 3


def test_req08_a_project_whose_gate_does_not_record_is_refused_with_its_reason_and_nothing_is_forwarded(
        lib, permissive_jira):
    alice = person()
    decision, [task] = new_decision()
    project_config.set_mode(PROJECT, 'jira')
    assert 'Jira mode' in refused(answer(alice, decision, {'option': 1}), 409, 'WRITE_GATE_REJECTED')
    assert permissive_jira.received == []
    assert status_of(task) == 'proposed'


def test_req08_a_failure_after_the_comment_leaves_no_comment_and_a_proposed_task(lib, monkeypatch):
    alice = person()
    decision, [task] = new_decision()
    OutboxEvent.objects.all().delete()

    def fail(*_args, **_kwargs):
        assert WorkItemComment.objects.count() == 1
        raise RuntimeError('injected')

    monkeypatch.setattr(store, '_apply_status_change', fail)
    alice.raise_request_exception = False
    assert answer(alice, decision, {'option': 1}).status_code == 500
    assert WorkItemComment.objects.count() == 0
    assert status_of(task) == 'proposed'
    assert OutboxEvent.objects.count() == 0


def test_req08_two_answers_at_the_same_moment_leave_one_comment(committed_lib):
    """Two real connections, released together by a barrier, five times."""
    alice = person()
    token = csrf(alice)
    for round_ in range(1, 6):
        decision, [task] = new_decision()
        barrier = threading.Barrier(2)

        def send(option):
            barrier.wait(WAIT_S)
            return answer(alice, decision, {'option': option}, token=token).status_code

        running = [in_thread(lambda o=option: send(o)) for option in (1, 2)]
        assert sorted(finish(*one) for one in running) == [200, 409]
        assert WorkItemComment.objects.filter(work_item_id=decision).count() == 1
        assert WorkItemComment.objects.count() == round_
        assert status_of(task) == 'ready'


def held_append(monkeypatch) -> tuple[threading.Event, threading.Event]:
    """Stops the first answer after its checks, just before its comment."""
    checked, write = threading.Event(), threading.Event()
    real = store.append_comment

    def held(*args, **kwargs):
        checked.set()
        assert write.wait(WAIT_S)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'append_comment', held)
    return checked, write


def test_req08_a_second_answer_waits_for_the_first_and_then_answers_409(committed_lib, monkeypatch):
    """Two real connections, with the worst interleaving forced: the first
    answer has passed every check and not yet written."""
    alice = person()
    token = csrf(alice)
    decision, _ = new_decision()
    checked, write = held_append(monkeypatch)
    first = in_thread(lambda: answer(alice, decision, {'option': 1}, token=token))
    assert checked.wait(WAIT_S)
    second = in_thread(lambda: answer(alice, decision, {'option': 2}, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    write.set()

    assert finish(*first).status_code == 200
    refused(finish(*second), 409, 'ALREADY_ANSWERED', comments=1)
    assert the_comment() == ('alice', '1', None)


def test_req08_an_answer_that_waits_for_a_reassignment_answers_403(committed_lib):
    alice = person()
    person('bob')
    token = csrf(alice)
    decision, [task] = new_decision()
    with transaction.atomic():
        store.assign_work_item(decision, user='bob', actor='admin')
        thread, outcome = in_thread(lambda: answer(alice, decision, {'option': 1}, token=token))
        wait_for_a_blocked_backend()
        assert outcome == {}
    refused(finish(thread, outcome), 403, 'NOT_THE_ASSIGNEE')
    assert status_of(task) == 'proposed'


def test_req08_a_reassignment_waits_for_the_answer_that_came_first(committed_lib, monkeypatch):
    alice = person()
    person('bob')
    token = csrf(alice)
    decision, [task] = new_decision()
    checked, write = held_append(monkeypatch)
    answering = in_thread(lambda: answer(alice, decision, {'option': 1}, token=token))
    assert checked.wait(WAIT_S)
    reassigning = in_thread(lambda: store.assign_work_item(decision, user='bob', actor='admin'))
    wait_for_a_blocked_backend()
    assert reassigning[1] == {}
    write.set()

    assert finish(*answering).status_code == 200
    finish(*reassigning)
    assert the_comment() == ('alice', '1', None)
    assert status_of(task) == 'ready'


def test_req08_the_locks_are_the_decisions_row_and_then_each_record_task_in_order_of_id(committed_lib):
    alice = person()
    token = csrf(alice)
    decision, tasks = new_decision(task_statuses=('proposed',) * 3)
    with transaction.atomic():
        WorkItem.objects.select_for_update().get(pk=tasks[1])
        thread, outcome = in_thread(lambda: answer(alice, decision, {'option': 1}, token=token))
        wait_for_a_blocked_backend()
        assert [row_is_locked(row) for row in (decision, tasks[0], tasks[2])] == [True, True, False]
    assert finish(thread, outcome).status_code == 200


# ----------------------------------------------------------------- REQ-10

def test_req10_a_relay_names_the_decider_and_the_person_who_relayed(lib, pm_agents):
    alice, session = person(), manager()
    decision = put_decision(session)

    response = answer(session, decision, {'option': 1, 'reason': 'yes, keep it', 'relay': True})

    assert response.status_code == 200, response.content
    assert the_comment() == ('alice', '1. yes, keep it', 'manager')
    body = response.json()
    assert body == read_decision(alice, decision)
    assert (body['answer']['author'], body['answer']['relayedBy']) == ('alice', 'manager')
    assert body['comments'][0]['relayed_by'] == 'manager'
    assert body['recordTask']['status'] == 'ready'


def test_req10_relay_false_is_the_same_as_no_relay(lib, pm_agents):
    alice, session = person(), manager()
    decision = put_decision(session)
    refused(answer(session, decision, {'option': 1, 'relay': False}), 403, 'NOT_THE_ASSIGNEE')
    assert answer(alice, decision, {'option': 1, 'relay': False}).status_code == 200
    assert the_comment() == ('alice', '1', None)


@pytest.mark.parametrize('relayed_first', [True, False])
def test_req10_a_card_answer_and_a_relay_never_both_land(lib, pm_agents, relayed_first):
    alice, session = person(), manager()
    decision = put_decision(session)
    sends = [lambda: answer(session, decision, {'option': 1, 'relay': True}),
             lambda: answer(alice, decision, {'option': 2})]
    first, second = sends if relayed_first else reversed(sends)
    assert first().status_code == 200
    refused(second(), 409, 'ALREADY_ANSWERED', comments=1)


def test_req10_a_relay_of_a_decision_the_caller_did_not_put_answers_403(lib, pm_agents):
    person()
    session, second = manager(), manager('second')
    agents, _ = new_decision()
    others = put_decision(second)
    for decision in (agents, others):
        refused(answer(session, decision, {'option': 1, 'relay': True}), 403, 'MAY_NOT_RELAY')


def test_req10_a_relay_by_the_user_assignee_answers_403(lib, pm_agents):
    alice, session = person(), manager()
    decision = put_decision(session)
    refused(answer(alice, decision, {'option': 1, 'relay': True}), 403, 'MAY_NOT_RELAY')
    # Also when the User Assignee is, since a reassignment, the one who put it.
    store.assign_work_item(decision, user='manager', actor='admin')
    refused(answer(session, decision, {'option': 1, 'relay': True}), 403, 'MAY_NOT_RELAY')


def test_req10_a_relay_with_an_agents_token_answers_403(lib, pm_agents):
    person()
    decision = put_decision(manager())
    response = Client().post(f'/api/decisions/{decision}/answer', data=json.dumps({'option': 1, 'relay': True}),
                             content_type='application/json', headers=bearer(issue(AGENT).token))
    assert response.status_code == 403
    assert WorkItemComment.objects.count() == 0


def test_req10_a_relay_is_refused_by_the_write_gate_and_not_forwarded(lib, pm_agents, permissive_jira):
    person()
    session = manager()
    decision = put_decision(session)
    project_config.set_mode(PROJECT, 'jira')
    refused(answer(session, decision, {'option': 1, 'relay': True}), 409, 'WRITE_GATE_REJECTED')
    assert permissive_jira.received == []


def test_req10_a_comment_by_any_other_caller_has_a_null_relayed_by(lib):
    alice = person()
    item = new_item(type='story')
    store.append_comment(item, 'alice', 'a comment')
    [comment] = alice.get(f'/api/work-items/{item}').json()['comments']
    assert comment['relayed_by'] is None


# ----------------------------------------------------------------- REQ-14

def test_req14_an_own_answer_is_one_comment_and_readies_the_record_task(lib):
    alice = person()
    decision, [task] = new_decision()

    response = answer(alice, decision, {'own': 'Mark items deleted, and keep the rows'})

    assert response.status_code == 200, response.content
    assert the_comment() == ('alice', 'Own answer: Mark items deleted, and keep the rows', None)
    assert status_of(task) == 'ready'
    body = response.json()
    assert body == read_decision(alice, decision)
    assert (body['outcome'], body['answer']['body']) == (
        'answer-taken', 'Own answer: Mark items deleted, and keep the rows')


@pytest.mark.parametrize('own, text', [
    ('2 containers at most', 'Own answer: 2 containers at most'),
    ('  two  lines,\nkept é \n', 'Own answer: two  lines,\nkept é'),
    ('Need more info, and a budget', 'Own answer: Need more info, and a budget'),
])
def test_req14_the_own_answers_text_keeps_its_fixed_start_and_is_trimmed(lib, own, text):
    alice = person()
    decision, _ = new_decision()
    assert answer(alice, decision, {'own': own}).status_code == 200
    assert the_comment() == ('alice', text, None)


@pytest.mark.parametrize('body', [
    {'option': 1, 'own': 'x'}, {'own': ' '}, {'own': ''}, {'own': 'x', 'reason': 'y'}, {'own': 'x', 'reason': ''},
    {'own': 3}, {'own': None}, {'own': ['x']}, {'own': 'a\0b'}, {'own': '\ud800'}, {'own': 'x', 'relay': 'true'},
    {'reason': 'y'}, {},
])
def test_req14_a_malformed_own_answer_answers_400_and_writes_nothing(lib, body):
    alice = person()
    decision, [task] = new_decision()
    refused(answer(alice, decision, body), 400, 'INVALID_REQUEST')
    assert status_of(task) == 'proposed'


@pytest.mark.parametrize('own', ['Need more info', ' need  MORE info ', 'NEED MORE INFO'])
def test_req14_an_own_answer_of_need_more_info_answers_400_and_names_the_option(lib, own):
    alice = person()
    decision, [task] = new_decision()
    message = refused(answer(alice, decision, {'own': own}), 400, 'INVALID_REQUEST')
    assert 'Need more info option' in message
    assert status_of(task) == 'proposed'


@pytest.mark.parametrize('first, second', [
    ({'option': 1}, {'own': 'my words'}), ({'own': 'my words'}, {'option': 1}),
    ({'own': 'my words'}, {'own': 'other words'}),
])
def test_req14_an_answer_after_an_answer_answers_409(lib, first, second):
    alice = person()
    decision, _ = new_decision()
    assert answer(alice, decision, first).status_code == 200
    refused(answer(alice, decision, second), 409, 'ALREADY_ANSWERED', comments=1)


def test_req14_another_persons_own_answer_answers_403(lib):
    person()
    bob = person('bob')
    decision, [task] = new_decision()
    refused(answer(bob, decision, {'own': 'my words'}), 403, 'NOT_THE_ASSIGNEE')
    assert status_of(task) == 'proposed'


def test_req14_a_relayed_own_answer_names_the_owner_and_the_session(lib, pm_agents):
    alice, session = person(), manager()
    decision = put_decision(session)

    response = answer(session, decision, {'own': 'Mark items deleted, and keep the rows', 'relay': True})

    assert response.status_code == 200, response.content
    assert the_comment() == ('alice', 'Own answer: Mark items deleted, and keep the rows', 'manager')
    body = response.json()
    assert (body['answer']['author'], body['answer']['relayedBy']) == ('alice', 'manager')
    assert body['recordTask']['status'] == 'ready'


def test_req14_a_relayed_own_answer_by_the_user_assignee_answers_403(lib, pm_agents):
    alice, session = person(), manager()
    decision = put_decision(session)
    refused(answer(alice, decision, {'own': 'my words', 'relay': True}), 403, 'MAY_NOT_RELAY')


def test_req13_an_answer_returns_the_decisions_number_unchanged(lib):
    alice = person()
    decision, _ = new_decision()
    number = read_decision(alice, decision)['decisionNumber']
    assert answer(alice, decision, {'own': 'my words'}).json()['decisionNumber'] == number

