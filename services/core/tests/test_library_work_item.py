"""
Work Item Modal REQ-03: ``GET /api/work-items/<id>``, one work item with its
comments and what Core's rows say about it as a decision, through Core's real
HTTP routes and real session middleware.

The seeding helpers here are shared with ``test_library_work_item_comment``.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.test import Client

from tests.test_library_app_support import AGENT, bearer, csrf, issue, lib, person as _person
from tests.test_v91_published_port import published, refused_by_the_port_gate
from workitems import assignment, project_config, store
from workitems.models import AccessLog, WorkItem

__all__ = ['lib']

PROJECT = 'test-project'


def person(username: str = 'alice', **options) -> Client:
    """The shared login helper's client, for a user who can also be a User Assignee."""
    client = _person(username, **options)
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    get_user_model().objects.get(username=username).groups.add(group)
    return client


def new_item(*, type='task', status='proposed', **fields) -> str:
    item_id = str(uuid.uuid4())
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': type, 'displayName': 'an item',
                            'status': status, **fields}, actor='tester')
    return item_id


def new_decision(status='ready', task_statuses=('proposed',), assignee='alice') -> tuple[str, list[str]]:
    """A decision as ``create_person_task`` leaves it, with one record task
    for each status given: the decision's id, and its record tasks' ids in
    order."""
    decision = new_item(status=status, **({'assigneeUser': assignee} if assignee else {}))
    tasks = sorted(new_item(assigneeAgentId='backend-agent', status=s) for s in task_statuses)
    for task in tasks:
        store.create_link(task, decision, 'records', actor='tester')
    return decision, tasks


def set_status(item_id: str, status: str) -> None:
    store.transition_status(item_id, status, actor='tester')


def status_of(item_id: str) -> str:
    return WorkItem.objects.get(pk=item_id).status


def read_item(client: Client, item_id: str):
    return client.get(f'/api/work-items/{item_id}')


def read_state(client: Client, item_id: str) -> tuple:
    response = read_item(client, item_id)
    assert response.status_code == 200, response.content
    body = response.json()
    return body['decision'], body['commentable']


def test_req03_a_story_answers_its_list_entry_with_its_comments_oldest_first(lib):
    alice = person()
    story = new_item(type='story', description='What it does.', assigneeUser='alice', priority=2)
    new_item(type='story')
    first = store.append_comment(story, 'bob', 'first')
    second = store.append_comment(story, 'alice', 'second')

    response = read_item(alice, story)

    assert response.status_code == 200
    body = response.json()
    [entry] = [item for item in alice.get('/api/work-items').json() if item['id'] == story]
    comments = body.pop('comments')
    assert body == {**entry, 'decision': None, 'commentable': True}
    assert [(c['id'], c['work_item_id'], c['author'], c['body']) for c in comments] == [
        (first['id'], story, 'bob', 'first'), (second['id'], story, 'alice', 'second')]
    assert set(comments[0]) == {'id', 'work_item_id', 'author', 'body', 'reference_file', 'reference_function',
                                'source_message_id', 'relayed_by', 'created_at'}
    assert comments[0]['created_at'] < comments[1]['created_at']


def test_req03_an_item_with_no_comments_answers_an_empty_list(lib):
    alice = person()
    assert read_item(alice, new_item()).json()['comments'] == []


def test_req03_a_decision_is_open_then_closed_and_commentable_once_its_record_task_moves_on(lib):
    alice = person()
    decision, [task] = new_decision()
    assert read_state(alice, decision) == ('open', False)
    set_status(decision, 'cancelled')
    assert read_state(alice, decision) == ('closed', False)
    set_status(task, 'ready')
    assert read_state(alice, decision) == ('closed', True)


def test_req03_an_open_decision_is_not_commentable_after_its_record_task_moves_on(lib):
    alice = person()
    decision, _ = new_decision(task_statuses=('in-progress',))
    assert read_state(alice, decision) == ('open', False)


@pytest.mark.parametrize('status', ['done', 'cancelled', 'failed'])
def test_req03_each_terminal_status_closes_a_decision(lib, status):
    alice = person()
    decision, _ = new_decision(status=status, task_statuses=('done',))
    assert read_state(alice, decision) == ('closed', True)


def test_req03_a_custom_status_counts_as_the_baseline_it_declares(lib):
    alice = person()
    project_config.declare_custom_status(PROJECT, 'settled', 'done')
    project_config.declare_custom_status(PROJECT, 'under-discussion', 'in-progress')
    settled, _ = new_decision(status='settled', task_statuses=('done',))
    discussed, _ = new_decision(status='under-discussion', task_statuses=('done',))
    assert read_state(alice, settled) == ('closed', True)
    assert read_state(alice, discussed) == ('open', False)


def test_req03_one_proposed_record_task_of_several_keeps_a_closed_decision_uncommentable(lib):
    alice = person()
    decision, tasks = new_decision(status='done', task_statuses=('done', 'proposed'))
    assert read_state(alice, decision) == ('closed', False)
    for task in tasks:
        WorkItem.objects.filter(pk=task).update(status='done')
    assert read_state(alice, decision) == ('closed', True)


def test_req03_only_an_incoming_records_link_and_a_user_assignee_make_a_decision(lib):
    alice = person()
    unassigned, _ = new_decision(assignee=None)
    assert read_state(alice, unassigned) == (None, True)

    decision, [task] = new_decision()
    assert read_state(alice, task) == (None, True)  # the link's other end

    blocked = new_item(assigneeUser='alice')
    store.create_link(new_item(), blocked, 'blocks', actor='tester')
    assert read_state(alice, blocked) == (None, True)


# ------------------------------------------------------------------ refusals

def test_req03_without_a_session_the_answer_is_401_naming_the_login(lib):
    response = read_item(Client(), new_item())
    assert response.status_code == 401
    assert response.json()['login'] == '/accounts/login/'


def test_req03_an_agent_token_and_a_person_without_the_permission_are_refused_403(lib):
    item = new_item()
    token = issue(AGENT).token
    assert Client().get(f'/api/work-items/{item}', headers=bearer(token)).status_code == 403
    assert read_item(person('carol', permitted=False), item).status_code == 403


@pytest.mark.parametrize('method', ['post', 'put', 'patch', 'delete'])
def test_req03_any_method_but_get_is_405(lib, method):
    alice = person()
    response = getattr(alice, method)(f'/api/work-items/{new_item()}', data=json.dumps({}),
                                      content_type='application/json', headers={'X-CSRFToken': csrf(alice)})
    assert response.status_code == 405
    assert response['Allow'] == 'GET'


def test_req03_a_well_formed_id_that_names_no_item_is_404_with_error(lib):
    response = read_item(person(), str(uuid.uuid4()))
    assert response.status_code == 404
    assert response.json() == {'error': 'no such work item'}


@pytest.mark.parametrize('malformed', ['not-an-id', '7', '00000000-0000-0000-0000-00000000000'])
def test_req03_a_malformed_id_is_404_from_the_apis_last_route(lib, malformed):
    response = read_item(person(), malformed)
    assert response.status_code == 404
    assert response.json() == {'error': 'not found'}


# --------------------------------------------------------- log, published port

def test_req03_one_read_writes_one_access_log_row_with_the_persons_username(lib):
    alice = person()
    decision, _ = new_decision()
    AccessLog.objects.all().delete()
    assert read_item(alice, decision).status_code == 200
    assert [(r.operation, str(r.work_item_id), r.project, r.actor) for r in AccessLog.objects.all()] == [
        ('getWorkItem', decision, PROJECT, 'alice')]


def test_req03_the_route_answers_on_the_published_port(lib):
    item = new_item()
    signed_out = published().get(f'/api/work-items/{item}')
    assert signed_out.status_code == 401 and not refused_by_the_port_gate(signed_out)

    person()
    signed_in = published()
    signed_in.force_login(get_user_model().objects.get(username='alice'))
    response = signed_in.get(f'/api/work-items/{item}')
    assert response.status_code == 200, response.content
    assert response.json()['id'] == item
