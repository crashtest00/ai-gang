"""
Work Item Modal REQ-05, Core's half: ``POST /api/work-items/<id>/comments``
through Core's real HTTP routes, session middleware and CSRF check, against
the real write gate, a fixture Jira server that records every call, and, for
the lock tests, two real database connections.
"""

from __future__ import annotations

import json
import threading
import time
import uuid

import pytest
from django.db import OperationalError, connection, transaction
from django.test import Client

from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_work_item import (
    PROJECT, new_decision, new_item, person, read_item, set_status, status_of,
)
from workitems import project_config, store
from workitems.models import OutboxEvent, WorkItem, WorkItemComment

__all__ = ['lib', 'committed_lib', 'permissive_jira']


def post(client: Client, item_id: str, body='a comment', *, token: str | None = None):
    return post_raw(client, item_id, json.dumps({'body': body}), token=token)


def post_raw(client: Client, item_id: str, data, *, token: str | None = None):
    return client.post(f'/api/work-items/{item_id}/comments', data=data, content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def refused(response, status: int, error: str | None = None) -> dict:
    """The refusal's body, after checking that nothing was written."""
    assert response.status_code == status, response.content
    assert WorkItemComment.objects.count() == 0
    body = response.json()
    if error is not None:
        assert body['error'] == error
        assert body['message']
    return body


# ------------------------------------------------------------------- written

def test_req05_a_persons_comment_answers_201_and_the_next_read_returns_it_last(lib):
    alice = person()
    item = new_item(type='story')
    store.append_comment(item, 'bob', 'earlier')
    OutboxEvent.objects.all().delete()

    response = post(alice, item, '  two lines,\nkept as sent é ')

    assert response.status_code == 201, response.content
    comments = read_item(alice, item).json()['comments']
    assert [c['body'] for c in comments] == ['earlier', '  two lines,\nkept as sent é ']
    assert comments[-1] == response.json()
    assert comments[-1]['author'] == 'alice'
    [event] = OutboxEvent.objects.filter(event_type='work_item.comment_added')
    assert event.payload['id'] == response.json()['id']


@pytest.mark.parametrize('commenter', ['alice', 'bob'])
def test_req05_a_closed_decision_whose_record_task_is_done_takes_a_comment_and_the_task_does_not_move(lib, commenter):
    clients = {name: person(name) for name in ('alice', 'bob')}
    decision, [task] = new_decision(status='done', task_statuses=('done',))
    assert post(clients[commenter], decision).status_code == 201
    assert status_of(task) == 'done'


# ------------------------------------------------------------------ refusals

def test_req05_without_a_session_the_answer_is_401_naming_the_login(lib):
    response = post(Client(), new_item(), token='')
    assert refused(response, 401)['login'] == '/accounts/login/'


def test_req05_an_agent_token_a_missing_permission_and_a_missing_csrf_token_are_refused_403(lib):
    item = new_item()
    token = issue(AGENT).token
    refused(Client().post(f'/api/work-items/{item}/comments', data=json.dumps({'body': 'x'}),
                          content_type='application/json', headers=bearer(token)), 403)
    refused(post(person('carol', permitted=False), item, token='any'), 403)
    alice = person()
    missing = alice.post(f'/api/work-items/{item}/comments', data=json.dumps({'body': 'x'}),
                         content_type='application/json')
    assert missing.status_code == 403
    assert WorkItemComment.objects.count() == 0


@pytest.mark.parametrize('method', ['get', 'put', 'patch', 'delete'])
@pytest.mark.parametrize('item_id', [None, 'malformed'])
def test_req05_any_method_but_post_is_405_before_the_id_is_looked_at(lib, method, item_id):
    alice = person()
    call = getattr(alice, method)
    url = f'/api/work-items/{item_id or new_item()}/comments'
    response = call(url) if method == 'get' else call(url, data='{}', content_type='application/json',
                                                      headers={'X-CSRFToken': csrf(alice)})
    refused(response, 405)
    assert response['Allow'] == 'POST'


@pytest.mark.parametrize('data', [
    b'', b'not json', b'\xff', b'[]', b'"text"', b'null', b'{}',
    b'{"body": null}', b'{"body": 7}', b'{"body": ["x"]}', b'{"body": ""}', b'{"body": " \\n\\t "}',
    b'{"body": "x", "author": "bob"}', b'{"body": "x", "actor": "bob"}', b'{"body": "x", "extra": 1}',
])
def test_req05_a_body_that_is_not_exactly_one_non_blank_body_string_is_400(lib, data):
    alice = person()
    assert refused(post_raw(alice, new_item(), data), 400)['error']


@pytest.mark.parametrize('data', [b'{"body": "a\\u0000b"}', b'{"body": "a\\ud800b"}'])
def test_req05_a_body_the_database_cannot_hold_is_400(lib, data):
    """A NUL character, and half of a surrogate pair."""
    assert 'cannot be stored' in refused(post_raw(person(), new_item(), data), 400)['error']


def test_req05_a_bad_body_is_refused_before_the_item_is_looked_for(lib):
    alice = person()
    refused(post_raw(alice, str(uuid.uuid4()), b'{}'), 400)
    refused(post_raw(alice, 'malformed', b'{}'), 400)


@pytest.mark.parametrize('item_id', [str(uuid.UUID(int=9)), 'not-an-id', '7', str(uuid.uuid4()).upper() + '0'])
def test_req05_an_unknown_and_a_malformed_id_are_404_with_error(lib, item_id):
    assert refused(post(person(), item_id), 404) == {'error': 'no such work item'}


@pytest.mark.parametrize('commenter', ['alice', 'bob'])
@pytest.mark.parametrize('decision_status, task_status, error', [
    ('ready', 'proposed', 'OPEN_DECISION'),
    ('ready', 'in-progress', 'OPEN_DECISION'),
    ('cancelled', 'proposed', 'RECORD_TASK_PROPOSED'),
    ('done', 'proposed', 'RECORD_TASK_PROPOSED'),
])
def test_req05_an_open_decision_and_a_closed_one_with_a_proposed_record_task_are_409_for_everyone(
        lib, commenter, decision_status, task_status, error):
    """``alice`` is the User Assignee, whose comment would ready the task."""
    clients = {name: person(name) for name in ('alice', 'bob')}
    decision, [task] = new_decision(status=decision_status, task_statuses=(task_status,))
    refused(post(clients[commenter], decision, '2'), 409, error)
    assert status_of(task) == task_status


def test_req05_a_project_whose_gate_refuses_a_person_answers_409_with_its_reason_and_calls_nobody(
        lib, permissive_jira):
    alice = person()
    item = new_item(externalKey='WT-1')
    project_config.set_mode(PROJECT, 'jira')

    body = refused(post(alice, item), 409, 'WRITE_GATE_REJECTED')

    assert 'Jira mode' in body['message']
    assert permissive_jira.received == []
    assert not OutboxEvent.objects.filter(event_type='work_item.comment_added').exists()


def test_req05_a_decision_is_refused_as_one_before_the_gate_is_asked(lib, permissive_jira):
    alice = person()
    decision, _ = new_decision()
    project_config.set_mode(PROJECT, 'jira')
    refused(post(alice, decision), 409, 'OPEN_DECISION')


# --------------------------------------------------- two writers at one time

WAIT_S = 15


def in_thread(work) -> tuple[threading.Thread, dict]:
    """``work`` on its own thread, and so on its own connection."""
    outcome = {}

    def run():
        try:
            outcome['result'] = work()
        except Exception as err:  # noqa: BLE001 - the test asserts on it
            outcome['error'] = err
        finally:
            connection.close()

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return thread, outcome


def finish(thread, outcome):
    thread.join(WAIT_S)
    assert not thread.is_alive()
    assert 'error' not in outcome, outcome
    return outcome['result']


def wait_for_a_blocked_backend() -> None:
    """Until PostgreSQL itself reports a backend of this database waiting on
    another one's lock."""
    deadline = time.monotonic() + WAIT_S
    while time.monotonic() < deadline:
        with connection.cursor() as cursor:
            cursor.execute('SELECT pg_stat_clear_snapshot()')
            cursor.execute('SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() '
                           'AND cardinality(pg_blocking_pids(pid)) > 0')
            if cursor.fetchone()[0]:
                return
        time.sleep(0.02)
    raise AssertionError('nothing waited on a lock')


def row_is_locked(item_id: str) -> bool:
    try:
        with transaction.atomic():
            WorkItem.objects.select_for_update(nowait=True).get(pk=item_id)
        return False
    except OperationalError:
        return True


@pytest.mark.parametrize('moved, status, error', [
    ('decision', 'ready', 'OPEN_DECISION'),
    ('record task', 'proposed', 'RECORD_TASK_PROPOSED'),
])
def test_req05_a_comment_waits_for_a_status_change_that_holds_the_row_and_then_answers_409(
        committed_lib, moved, status, error):
    alice = person()
    token = csrf(alice)
    decision, [task] = new_decision(status='cancelled', task_statuses=('done',))

    with transaction.atomic():
        set_status(decision if moved == 'decision' else task, status)
        thread, outcome = in_thread(lambda: post(alice, decision, '2', token=token))
        wait_for_a_blocked_backend()
        assert outcome == {}

    refused(finish(thread, outcome), 409, error)
    assert status_of(task) == ('done' if moved == 'decision' else 'proposed')


@pytest.mark.parametrize('second', ['reopen the decision', 'reset the record task', 'link a proposed record task'])
def test_req05_a_change_that_would_refuse_the_comment_waits_until_the_comment_is_written(
        committed_lib, monkeypatch, second):
    alice = person()
    token = csrf(alice)
    decision, [task] = new_decision(status='cancelled', task_statuses=('done',))
    other = new_item()
    change = {'reopen the decision': lambda: set_status(decision, 'ready'),
              'reset the record task': lambda: set_status(task, 'proposed'),
              'link a proposed record task': lambda: store.create_link(other, decision, 'records', actor='tester'),
              }[second]
    checked, write = threading.Event(), threading.Event()
    real = store.append_comment

    def held_append(*args, **kwargs):
        checked.set()
        assert write.wait(WAIT_S)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'append_comment', held_append)
    comment = in_thread(lambda: post(alice, decision, '2', token=token))
    assert checked.wait(WAIT_S)
    changing = in_thread(change)
    wait_for_a_blocked_backend()
    assert changing[1] == {}
    write.set()

    assert finish(*comment).status_code == 201
    finish(*changing)
    assert WorkItemComment.objects.count() == 1
    assert status_of(other) == 'proposed'  # the User Assignee's comment readied nothing


def test_req05_the_locks_are_the_items_row_and_then_each_record_task_in_order_of_id(committed_lib):
    alice = person()
    token = csrf(alice)
    decision, tasks = new_decision(status='done', task_statuses=('done', 'done', 'done'))

    with transaction.atomic():
        WorkItem.objects.select_for_update().get(pk=tasks[1])
        thread, outcome = in_thread(lambda: post(alice, decision, token=token))
        wait_for_a_blocked_backend()
        assert [row_is_locked(row) for row in (decision, tasks[0], tasks[2])] == [True, True, False]

    assert finish(thread, outcome).status_code == 201


def test_req05_two_people_commenting_at_the_same_moment_both_write(committed_lib):
    clients = [person('alice'), person('bob')]
    tokens = [csrf(client) for client in clients]
    item, _tasks = new_decision(status='done', task_statuses=('done', 'done'))
    barrier = threading.Barrier(2)

    def comment(client, token):
        barrier.wait(WAIT_S)
        return post(client, item, token=token).status_code

    for _ in range(5):
        running = [in_thread(lambda c=client, t=token: comment(c, t)) for client, token in zip(clients, tokens)]
        assert [finish(*one) for one in running] == [201, 201]

    assert sorted(WorkItemComment.objects.values_list('author', flat=True)) == ['alice'] * 5 + ['bob'] * 5
