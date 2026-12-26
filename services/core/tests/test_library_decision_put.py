"""
Decision Card REQ-09: ``POST /api/decisions`` through Core's real HTTP routes,
session middleware and CSRF check, against the real assignment check and write
gate, and, for the put that arrives twice at once, two real database
connections.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.test import Client

from tests.jira_fixture import permissive_jira
from tests.test_library_app_support import AGENT, bearer, committed_lib, csrf, issue, lib
from tests.test_library_decisions import listed, read_decision
from tests.test_library_work_item import PROJECT, new_decision, new_item, person
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.test_v82_audit_story_support import BARE_PROJECT, configure_pm_agents
from workitems import project_config, registry, store
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import WorkItem, WorkItemHistory, WorkItemLink

__all__ = ['lib', 'committed_lib', 'permissive_jira']

BLOCK = '### Decision 1: Which store?\n\n| # | What happens |\n|---|---|\n| 1 | Keep it |\n'


@pytest.fixture
def pm_agents(settings, tmp_path):
    """A project that may assign the agent of a record task."""
    original = configure_pm_agents(settings, tmp_path)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def manager(username: str = 'manager') -> Client:
    """The managing session's account: a person who may also add work items."""
    client = person(username)
    get_user_model().objects.get(username=username).user_permissions.add(
        Permission.objects.get(codename='add_workitem', content_type__app_label='workitems'))
    return client


def put_body(**changes) -> dict:
    body = {'id': str(uuid.uuid4()), 'project': PROJECT, 'assignee': 'alice', 'question': 'Which store?',
            'block': BLOCK, **changes}
    return {key: value for key, value in body.items() if value is not ...}


def put(client: Client, body, *, token: str | None = None):
    return client.post('/api/decisions', data=body if isinstance(body, bytes) else json.dumps(body),
                       content_type='application/json',
                       headers={'X-CSRFToken': token if token is not None else csrf(client)})


def put_decision(client: Client, **changes) -> str:
    response = put(client, put_body(**changes))
    assert response.status_code == 201, response.content
    return response.json()['id']


def counts() -> tuple[int, int]:
    return WorkItem.objects.count(), WorkItemLink.objects.count()


def refused(response, status: int, error: str) -> str:
    assert response.status_code == status, response.content
    assert response.json()['error'] == error
    assert response.json()['message']
    return response.json()['message']


# ----------------------------------------------------------------- created

def test_req09_a_put_creates_the_decision_its_record_task_and_one_link(lib, pm_agents):
    alice, session = person(), manager()
    body = put_body()

    response = put(session, body)

    assert response.status_code == 201, response.content
    assert counts() == (2, 1)
    decision = WorkItem.objects.get(pk=body['id'])
    assert (decision.type, decision.status, decision.display_name, decision.project, decision.parent_id,
            decision.assignee_agent_id, decision.assignee_user.username, decision.description) == (
        'task', 'ready', 'Which store?', PROJECT, None, None, 'alice', f'Question key: {body["id"]}\n{BLOCK}')
    [link] = WorkItemLink.objects.all()
    task = link.from_work_item
    assert (link.link_type, link.to_work_item_id) == ('records', decision.id)
    assert (task.type, task.status, task.display_name, task.project, task.parent_id, task.assignee_agent_id,
            task.assignee_user_id, task.description) == (
        'task', 'proposed', 'Record the answer: Which store?', PROJECT, None, 'pm-adjudicating-agent', None,
        f'Question key: {body["id"]}\nPut by outside session: manager')
    assert set(WorkItemHistory.objects.values_list('actor', flat=True)) == {'manager'}

    assert response.json() == read_decision(alice, body['id'])
    [entry] = listed(alice, '?assignee=me')
    assert (entry['id'], entry['outcome']) == (body['id'], 'open')
    assert entry['recordTask']['id'] == str(task.id)


def test_req09_a_put_decision_and_an_agents_have_the_same_form(lib, pm_agents):
    alice = person()
    mine = read_decision(alice, put_decision(manager()))
    agents, _ = new_decision()
    other = read_decision(alice, agents)
    assert set(mine) == set(other)
    assert set(mine['recordTask']) == set(other['recordTask'])


def test_req09_a_put_with_re_presents_makes_the_earlier_decision_read_re_presented(lib, pm_agents):
    alice, session = person(), manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')

    later = put_decision(session, rePresents=earlier.upper())

    assert WorkItem.objects.get(pk=later).description == (
        f'Question key: {later}\nRe-presents: {earlier}\n{BLOCK}')
    body = read_decision(alice, earlier)
    assert (body['outcome'], body['rePresentedBy']) == ('re-presented', later)
    assert read_decision(alice, later)['outcome'] == 'open'


# ---------------------------------------------------------------- repeated

def test_req09_a_repeat_answers_200_with_the_same_decision_and_creates_nothing(lib, pm_agents):
    person()
    session = manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')
    body = put_body(rePresents=earlier)
    first = put(session, body)
    before = counts()

    again = put(session, body)

    assert (first.status_code, again.status_code) == (201, 200)
    assert again.json() == first.json()
    assert counts() == before


def test_req09_a_repeat_after_the_answer_and_a_reassignment_is_still_a_repeat(lib, pm_agents):
    person(), person('bob')
    session = manager()
    body = put_body()
    put(session, body)
    store.append_comment(body['id'], 'alice', '1')
    store.assign_work_item(body['id'], user='bob', actor='admin')
    again = put(session, body)
    assert again.status_code == 200, again.content
    assert again.json()['outcome'] == 'answer-taken'


@pytest.mark.parametrize('change', [
    {'block': BLOCK + 'more'}, {'question': 'Which other store?'}, {'assignee': 'bob'}, {'project': BARE_PROJECT},
])
def test_req09_the_same_id_with_anything_different_answers_409(lib, pm_agents, change):
    person(), person('bob')
    session = manager()
    body = put_body()
    put(session, body)
    refused(put(session, {**body, **change}), 409, 'DECISION_EXISTS')
    assert counts() == (2, 1)
    assert WorkItem.objects.get(pk=body['id']).description.endswith(BLOCK)


def test_req09_the_same_id_with_another_earlier_decision_or_another_caller_answers_409(lib, pm_agents):
    person()
    session, second = manager(), manager('second')
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')
    body = put_body()
    put(session, body)
    refused(put(session, {**body, 'rePresents': earlier}), 409, 'DECISION_EXISTS')
    refused(put(second, body), 409, 'DECISION_EXISTS')
    assert counts() == (4, 2)


def test_req09_the_id_of_a_work_item_that_is_no_decision_answers_409(lib, pm_agents):
    person()
    story = new_item(type='story')
    refused(put(manager(), put_body(id=story)), 409, 'DECISION_EXISTS')
    assert counts() == (1, 0)


def test_req09_two_same_puts_at_once_leave_one_decision(committed_lib, pm_agents, monkeypatch):
    """Two real connections. The first put holds its uncommitted rows until
    PostgreSQL reports the second one waiting on them, so both have found the
    id free."""
    person()
    session = manager()
    token = csrf(session)
    body = put_body()
    created, commit = threading.Event(), threading.Event()
    real = store.create_link

    def held_link(*args, **kwargs):
        if not created.is_set():
            created.set()
            assert commit.wait(15)
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'create_link', held_link)
    first = in_thread(lambda: put(session, body, token=token))
    assert created.wait(15)
    second = in_thread(lambda: put(session, body, token=token))
    wait_for_a_blocked_backend()
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 200)
    assert one.json() == two.json()
    assert counts() == (2, 1)


# ----------------------------------------------------------------- refused

def test_req09_a_caller_without_the_permission_an_agent_and_a_missing_csrf_token_answer_403(lib, pm_agents):
    alice = person()
    person('bob')
    refused(put(alice, put_body(assignee='bob')), 403, 'MAY_NOT_PUT')
    token = issue(AGENT).token
    assert Client().post('/api/decisions', data=json.dumps(put_body()), content_type='application/json',
                         headers=bearer(token)).status_code == 403
    assert manager().post('/api/decisions', data=json.dumps(put_body()),
                          content_type='application/json').status_code == 403
    assert put(Client(), put_body(), token='').status_code == 401
    assert counts() == (0, 0)


@pytest.mark.parametrize('body', [
    b'', b'not json', b'[]', b'null', b'\xff',
    put_body(actor='alice'), put_body(author='alice'), put_body(status='done'),
    put_body(id=...), put_body(id='malformed'), put_body(id=7), put_body(id=uuid.uuid4().hex),
    put_body(rePresents=None), put_body(rePresents=''), put_body(rePresents='malformed'), put_body(rePresents=[]),
    *(put_body(**{key: value}) for key in ('project', 'assignee', 'question', 'block')
      for value in (..., None, '', ' \n', 7, 'a\0b', '\ud800')),
    put_body(block=f'Re-presents: {uuid.uuid4()}\n{BLOCK}'),
])
def test_req09_a_malformed_body_answers_400(lib, pm_agents, body):
    person()
    refused(put(manager(), body), 400, 'INVALID_REQUEST')
    assert counts() == (0, 0)


def test_req09_the_menus_form_is_not_checked(lib, pm_agents):
    person()
    assert put(manager(), put_body(block='no table at all')).status_code == 201


@pytest.mark.parametrize('change, code, named', [
    ({'assignee': 'nobody'}, 'UNKNOWN_USER', 'nobody'),
    ({'project': BARE_PROJECT}, 'AGENT_NOT_AVAILABLE', 'pm-adjudicating-agent'),
    ({'project': 'unheard-of'}, 'UNKNOWN_PROJECT', 'pm-adjudicating-agent'),
])
def test_req09_an_assignment_the_store_refuses_answers_400_with_its_reason(lib, pm_agents, change, code, named):
    person()
    message = refused(put(manager(), put_body(**change)), 400, code)
    assert named in message and code in message
    assert counts() == (0, 0)


def test_req09_an_assignee_who_is_the_caller_answers_400(lib, pm_agents):
    refused(put(manager(), put_body(assignee='manager')), 400, 'ASSIGNEE_IS_CALLER')
    assert counts() == (0, 0)


def test_req09_re_presents_must_name_a_decision_the_caller_put(lib, pm_agents):
    person()
    session, second = manager(), manager('second')
    others = put_decision(second)
    agents, _ = new_decision()
    story = new_item(type='story')
    for decision in (others, agents):
        store.append_comment(decision, 'alice', '3')
    before = counts()
    for earlier in (others, agents, story, str(uuid.uuid4())):
        refused(put(session, put_body(rePresents=earlier)), 403, 'NOT_YOUR_DECISION')
    assert counts() == before


def test_req09_re_presents_of_a_decision_with_no_answer_yet_answers_409(lib, pm_agents):
    person()
    session = manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'bob', '3')
    refused(put(session, put_body(rePresents=earlier)), 409, 'NOT_ANSWERED_YET')
    assert counts() == (2, 1)


def test_req09_a_project_whose_gate_does_not_record_answers_409_with_its_reason(lib, pm_agents, permissive_jira):
    person()
    project_config.set_mode(PROJECT, 'jira')
    assert 'Jira mode' in refused(put(manager(), put_body()), 409, 'WRITE_GATE_REJECTED')
    assert counts() == (0, 0)
    assert permissive_jira.received == []


def test_req09_a_failure_before_the_link_leaves_no_work_item(lib, pm_agents, monkeypatch):
    person()
    session = manager()

    def fail(*_args, **_kwargs):
        assert WorkItem.objects.count() == 2
        raise RuntimeError('injected')

    monkeypatch.setattr(store, 'create_link', fail)
    session.raise_request_exception = False
    assert put(session, put_body()).status_code == 500
    assert counts() == (0, 0)
    assert WorkItemHistory.objects.count() == 0


# ----------------------------------------------------------------- REQ-13

def decision_number(item_id: str):
    return WorkItem.objects.get(pk=item_id).decision_number


def test_req13_a_put_returns_the_next_number_and_an_agents_decision_the_one_after(lib, pm_agents):
    alice, session = person(), manager()
    earlier, _ = new_decision()
    response = put(session, put_body())
    assert response.status_code == 201, response.content
    number = response.json()['decisionNumber']
    assert number == decision_number(earlier) + 1
    # The agent's decision is linked as an agent links it: a createLink
    # command through the command consumer, not a call of the store.
    agents = new_item(status='ready', assigneeUser='alice')
    task = new_item(assigneeAgentId='backend-agent')
    handle_command(build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'createLink', 'actor': 'pm-agent',
        'fromWorkItemId': task, 'toWorkItemId': agents, 'linkType': store.RECORDS_LINK_TYPE}))
    assert WorkItemLink.objects.filter(from_work_item_id=task, to_work_item_id=agents,
                                       link_type=store.RECORDS_LINK_TYPE).exists()
    assert read_decision(alice, agents)['decisionNumber'] == number + 1


def test_req13_a_repeat_of_a_put_keeps_its_number(lib, pm_agents):
    person()
    session = manager()
    body = put_body()
    first = put(session, body)
    put_decision(session)
    again = put(session, body)
    assert again.status_code == 200, again.content
    assert again.json()['decisionNumber'] == first.json()['decisionNumber']


def test_req13_a_decision_that_re_presents_another_gets_a_number_of_its_own(lib, pm_agents):
    alice, session = person(), manager()
    earlier = put_decision(session)
    store.append_comment(earlier, 'alice', '3')
    later = put_decision(session, rePresents=earlier)
    assert read_decision(alice, later)['decisionNumber'] == read_decision(alice, earlier)['decisionNumber'] + 1


def advisory_lock_waiters() -> int:
    from django.db import connection
    with connection.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted")
        return cursor.fetchone()[0]


def test_req13_two_puts_at_once_get_two_consecutive_numbers(committed_lib, pm_agents, monkeypatch):
    """Two real connections. The first put holds the number lock, uncommitted,
    until PostgreSQL reports the second one waiting on it."""
    person()
    session = manager()
    token = csrf(session)
    numbered, commit = threading.Event(), threading.Event()
    real = store._number_decision

    def held_number(*args, **kwargs):
        real(*args, **kwargs)
        if not numbered.is_set():
            numbered.set()
            assert commit.wait(15)

    monkeypatch.setattr(store, '_number_decision', held_number)
    first = in_thread(lambda: put(session, put_body(), token=token))
    assert numbered.wait(15)
    second = in_thread(lambda: put(session, put_body(), token=token))
    wait_for_a_blocked_backend()
    assert advisory_lock_waiters() == 1
    assert second[1] == {}
    commit.set()

    one, two = finish(*first), finish(*second)
    assert (one.status_code, two.status_code) == (201, 201)
    assert two.json()['decisionNumber'] == one.json()['decisionNumber'] + 1

