"""
Verdict Check and Rework REQ-01, Core's side: `GET /a2a/tasks/<task id>` also
gives the thread's `qe-report` and `qe-verdict`, each with its value and the
time it was recorded (`ThreadValue.updated_at`), in one field, `values`, and
no other value of the thread.

The values are written as the runtime writes them, through
`PUT /a2a/tasks/<task id>/values/<key>` with the project's token, and read
as ScrumMaster reads the Task, with no token.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.db import connection
from django.test import Client
from django.utils import timezone

from library.auth import issue_project_token
from workitems import store
from workitems.models import A2AVerdict, ThreadValue

PROJECT = 'test-project'

TABLES = ('thread_lease', 'thread_value', 'thread_step', 'runtime_thread', 'project_token', 'a2a_verdict')

# The fields the Task read gave before `values`. The runtime reads this
# answer too, so none of them may go.
PRESENT_FIELDS = {
    'id', 'recorded', 'contextId', 'project', 'workItemId', 'associationError', 'createdFromMessageId',
    'createdAt', 'state', 'stateHistory', 'messages', 'artifacts', 'unarchivedVerdicts', 'conflicts', 'steps',
}

REPORT = [
    {'criterion': 'The endpoint returns 404 for an unknown id', 'verdict': 'pass',
     'proof': 'api/views.py:42; test_unknown_id passed'},
    {'criterion': 'The list is sorted by date', 'verdict': 'fail', 'proof': 'api/views.py:58 orders by id'},
    {'criterion': 'The page shows the total', 'verdict': 'ambiguous', 'readings': ['The count', 'The sum']},
]


@pytest.fixture
def values_db(clean_db):
    """``clean_db``'s truncation, and the thread and verdict tables, which it
    does not list."""
    with connection.cursor() as cursor:
        cursor.execute(f"TRUNCATE {', '.join(TABLES)} CASCADE")
    yield


@pytest.fixture
def runtime(values_db):
    return Client(HTTP_AUTHORIZATION=f'Bearer {issue_project_token(PROJECT)[1]}')


def work_item() -> str:
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'A verification',
                            'status': 'proposed'}, actor='tester')
    store.transition_status(item_id, 'in-progress', actor='tester')
    return str(item_id)


def put(runtime, task_id, key, value):
    answer = runtime.put(f'/a2a/tasks/{task_id}/values/{key}', data=json.dumps(value),
                         content_type='application/json')
    assert answer.status_code == 200, answer.content
    return answer


def task_read(task_id):
    answer = Client().get(f'/a2a/tasks/{task_id}')
    assert answer.status_code == 200, answer.content
    return answer.json()


def recorded_at(task_id, key) -> str:
    return ThreadValue.objects.get(thread_id=task_id, key=key).updated_at.isoformat()


def test_the_task_read_gives_qe_report_and_qe_verdict_with_their_times_and_no_other_value(runtime):
    task = work_item()
    put(runtime, task, 'qe-report', REPORT)
    put(runtime, task, 'qe-verdict', 'fail')
    put(runtime, task, 'other-value', {'kept': 'out'})

    body = task_read(task)
    assert body['values'] == {
        'qe-report': {'value': REPORT, 'recordedAt': recorded_at(task, 'qe-report')},
        'qe-verdict': {'value': 'fail', 'recordedAt': recorded_at(task, 'qe-verdict')},
    }
    assert 'other-value' not in body['values'], 'a third value of the thread is not in the answer'
    # The accepted report comes back with its proofs and readings, equal to what was submitted.
    assert body['values']['qe-report']['value'] == REPORT
    assert body['values']['qe-report']['recordedAt'] <= body['values']['qe-verdict']['recordedAt']


def test_the_task_read_keeps_every_present_field_and_adds_only_values(runtime):
    task = work_item()
    put(runtime, task, 'qe-verdict', 'pass')
    body = task_read(task)
    assert set(body) == PRESENT_FIELDS | {'values'}
    # The read with the project's token gives the same field.
    with_token = runtime.get(f'/a2a/tasks/{task}').json()
    assert with_token['values'] == body['values']


def test_a_value_that_is_not_set_has_no_key(runtime):
    task = work_item()
    put(runtime, task, 'qe-verdict', 'pass')
    assert task_read(task)['values'] == {'qe-verdict': {'value': 'pass', 'recordedAt': recorded_at(task, 'qe-verdict')}}

    # A value set to null is deleted, and so leaves the answer.
    put(runtime, task, 'qe-verdict', None)
    assert task_read(task)['values'] == {}


def test_a_thread_with_neither_value_has_an_empty_object(runtime):
    task = work_item()
    put(runtime, task, 'other-value', 1)
    assert task_read(task)['values'] == {}


def test_a_newer_verdict_carries_its_own_recorded_time(runtime):
    task = work_item()
    put(runtime, task, 'qe-verdict', 'fail')
    first = task_read(task)['values']['qe-verdict']['recordedAt']
    put(runtime, task, 'qe-verdict', 'pass')
    second = task_read(task)['values']['qe-verdict']
    assert second == {'value': 'pass', 'recordedAt': recorded_at(task, 'qe-verdict')}
    assert second['recordedAt'] >= first


def test_a_task_known_only_through_its_verdicts_has_no_thread_and_an_empty_values(values_db):
    task_id = str(uuid.uuid4())
    A2AVerdict.objects.create(task_id=task_id, message_id='m-1', verdict=A2AVerdict.APPLIED,
                              command={'type': 'recordA2AVerdict'}, command_message_id=f'cmd-{task_id}',
                              command_created_at=timezone.now(), project=PROJECT)
    body = task_read(task_id)
    assert body['recorded'] is False and body['unarchivedVerdicts'], 'the Task is known through its verdict'
    assert body['values'] == {}
    assert set(body) == PRESENT_FIELDS | {'values'}


def test_the_paged_enumeration_is_unchanged(runtime):
    """`values` is added to the one Task read, not to the record
    `a2a_task_record` builds for every Task of the enumeration."""
    task = work_item()
    put(runtime, task, 'qe-verdict', 'pass')
    A2AVerdict.objects.create(task_id=task, message_id='m-1', verdict=A2AVerdict.APPLIED,
                              command={'type': 'recordA2AVerdict'}, command_message_id=f'cmd-{task}',
                              command_created_at=timezone.now(), project=PROJECT)
    record = store.a2a_task_record(task)
    assert record is not None and 'values' not in record
    assert 'values' in task_read(task)
