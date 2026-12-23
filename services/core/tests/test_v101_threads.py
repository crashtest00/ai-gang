"""
Agent Runtime (v10.1), Core's side: the thread records (REQ-03), the thread
lease (REQ-05), child threads (REQ-09), the key-value store (REQ-11) and the
baseline read at renewal (REQ-13).

Every call goes through Core's HTTP routes with a per-project token, as the
runtime's Core client makes it, so each test exercises the production path:
the URL routing, the token's authentication, the view and the store.
"""

from __future__ import annotations

import json
import threading
import uuid
from datetime import timedelta

import pytest
from django.db import DatabaseError, connection, transaction
from django.test import Client
from django.utils import timezone

from library.auth import issue_project_token
from workitems import project_config, store
from workitems.models import ThreadLease, ThreadStep

PROJECT = 'test-project'
OTHER_PROJECT = 'other-project'

THREAD_TABLES = ('checkout_lock', 'thread_lease', 'thread_value', 'thread_step', 'runtime_thread', 'project_token')


@pytest.fixture
def threads_db(clean_db):
    """``clean_db``'s truncation, and this stage's own tables, which it does
    not list."""
    with connection.cursor() as cursor:
        cursor.execute(f"TRUNCATE {', '.join(THREAD_TABLES)} CASCADE")
    yield


def token_for(project: str = PROJECT) -> str:
    return issue_project_token(project)[1]


def work_item(project: str = PROJECT, status: str = 'in-progress') -> str:
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'A runtime task',
                            'status': 'proposed'}, actor='tester')
    if status != 'proposed':
        store.transition_status(item_id, status, actor='tester')
    return str(item_id)


class Runtime:
    """A project's runtime as Core sees it: an HTTP client carrying the
    project's token."""

    def __init__(self, token: str):
        self.client = Client(HTTP_AUTHORIZATION=f'Bearer {token}')

    def call(self, method: str, path: str, body=None):
        data = json.dumps(body) if body is not None else ''
        return getattr(self.client, method)(path, data=data, content_type='application/json')

    def start_step(self, task_id, **body):
        return self.call('post', f'/a2a/tasks/{task_id}/steps', body)

    def end_step(self, task_id, step_id, **body):
        return self.call('patch', f'/a2a/tasks/{task_id}/steps/{step_id}', body)

    def lease(self, method, task_id, **body):
        return self.call(method, f'/a2a/tasks/{task_id}/lease', body)

    def value(self, method, task_id, key, value=None):
        if method == 'put':
            return self.client.put(f'/a2a/tasks/{task_id}/values/{key}', data=json.dumps(value),
                                   content_type='application/json')
        return getattr(self.client, method)(f'/a2a/tasks/{task_id}/values/{key}')

    def child(self, task_id, **body):
        return self.call('post', f'/a2a/tasks/{task_id}/children', body)

    def thread(self, thread_id):
        return self.client.get(f'/a2a/threads/{thread_id}')

    def task(self, task_id):
        return self.client.get(f'/a2a/tasks/{task_id}')


@pytest.fixture
def runtime(threads_db):
    return Runtime(token_for(PROJECT))


# ---------------------------------------------------------------------------
# REQ-03 — each step's records are in Core before the next step starts
# ---------------------------------------------------------------------------

def test_req03_three_steps_with_a_function_tool_call_are_each_readable_before_the_next_starts(runtime):
    task = work_item()
    step_ends = []
    for n in range(1, 4):
        if step_ends:
            # The previous step's record is readable through Core's API before
            # this step's start is written.
            steps = runtime.task(task).json()['steps']
            assert [s['seq'] for s in steps] == list(range(1, n))
            assert steps[-1]['endedAt'] == step_ends[-1]['endedAt']
        started = runtime.start_step(task, messageId=f'm-{n}', session='s-1',
                                     messages=[{'role': 'user', 'text': f'turn {n}'}])
        assert started.status_code == 201, started.content
        step = started.json()
        assert step['seq'] == n and step['endedAt'] is None and step['outcome'] is None
        tool_calls = [{'id': 'call-1', 'name': 'lookup', 'arguments': {'q': 'x'}}] if n == 2 else []
        tool_results = [{'callId': 'call-1', 'result': {'found': True}}] if n == 2 else []
        ended = runtime.end_step(task, step['id'], outcome='completed', toolCalls=tool_calls,
                                 toolResults=tool_results, messages=[{'role': 'agent', 'text': f'done {n}'}])
        assert ended.status_code == 200, ended.content
        step_ends.append(ended.json())

    steps = runtime.task(task).json()['steps']
    assert [s['seq'] for s in steps] == [1, 2, 3]
    for earlier, later in zip(steps, steps[1:]):
        assert earlier['endedAt'] <= later['startedAt'], 'each step persisted before the next started'
    assert steps[1]['toolCalls'][0]['name'] == 'lookup'
    assert steps[1]['toolResults'] == [{'callId': 'call-1', 'result': {'found': True}}]
    assert [s['messages'][0]['text'] for s in steps] == ['done 1', 'done 2', 'done 3']
    assert all(s['outcome'] == 'completed' and s['session'] == 's-1' for s in steps)


def test_req03_the_task_read_carries_the_steps_beside_the_archives_record(runtime):
    task = work_item()
    step = runtime.start_step(task, messageId='m-1').json()
    body = runtime.task(task).json()
    assert body['id'] == task and body['recorded'] is False, 'no archived message yet'
    assert body['messages'] == [] and [s['id'] for s in body['steps']] == [step['id']]
    # The read without a token is unchanged, and carries the steps too.
    assert [s['id'] for s in Client().get(f'/a2a/tasks/{task}').json()['steps']] == [step['id']]


def test_req03_a_redelivered_message_starts_no_second_step_and_returns_the_recorded_one(runtime):
    task = work_item()
    first = runtime.start_step(task, messageId='m-1').json()
    again = runtime.start_step(task, messageId='m-1')
    assert again.status_code == 409
    assert again.json()['error'] == 'duplicate-message' and again.json()['step']['id'] == first['id']
    assert ThreadStep.objects.filter(thread_id=task).count() == 1


def test_req13_a_step_a_crash_left_unended_is_found_by_its_message_and_ended_failed_once(runtime):
    task = work_item()
    started = runtime.start_step(task, messageId='m-1').json()
    # The restarted runtime reclaims the entry: Core answers the unended step.
    found = runtime.start_step(task, messageId='m-1').json()['step']
    assert found['id'] == started['id'] and found['endedAt'] is None
    assert runtime.end_step(task, found['id'], outcome='failed', detail={'reason': 'restart'}).status_code == 200
    late = runtime.end_step(task, found['id'], outcome='failed')
    assert late.status_code == 409 and late.json()['error'] == 'step-ended'
    (step,) = runtime.task(task).json()['steps']
    assert step['outcome'] == 'failed' and step['detail'] == {'reason': 'restart'}


def test_req13_a_late_result_after_a_cancel_is_refused_and_the_record_is_unchanged(runtime):
    task = work_item()
    step = runtime.start_step(task, messageId='m-1').json()
    cancelled = runtime.end_step(task, step['id'], outcome='cancelled', stop='cancel').json()
    late = runtime.end_step(task, step['id'], outcome='completed', messages=[{'text': 'late'}])
    assert late.status_code == 409 and late.json()['error'] == 'step-ended'
    (stored,) = runtime.task(task).json()['steps']
    assert stored == cancelled and stored['messages'] == []


def test_req13_the_database_refuses_any_change_to_an_ended_step(runtime):
    """The trigger ``thread_step_end_final`` (migration 0016), whichever code
    path writes."""
    task = work_item()
    step = runtime.start_step(task).json()
    runtime.end_step(task, step['id'], outcome='completed')
    for change in (lambda: ThreadStep.objects.filter(id=step['id']).update(outcome='failed'),
                   lambda: ThreadStep.objects.filter(id=step['id']).delete()):
        with pytest.raises(DatabaseError, match='its end is recorded'):
            with transaction.atomic():
                change()
    assert ThreadStep.objects.get(id=step['id']).outcome == 'completed'


def test_req03_a_step_end_names_one_of_the_outcomes(runtime):
    task = work_item()
    step = runtime.start_step(task).json()
    response = runtime.end_step(task, step['id'], outcome='done')
    assert response.status_code == 400
    assert ThreadStep.objects.get(id=step['id']).ended_at is None


def test_req03_a_step_of_an_unknown_thread_or_another_thread_is_not_found(runtime):
    task, other = work_item(), work_item()
    step = runtime.start_step(task).json()
    assert runtime.start_step(str(uuid.uuid4())).status_code == 404
    assert runtime.end_step(other, step['id'], outcome='completed').status_code == 404


# ---------------------------------------------------------------------------
# REQ-05 — one flow per thread, held by a lease
# ---------------------------------------------------------------------------

def test_req05_a_held_lease_refuses_a_second_holder_until_released(runtime):
    task = work_item()
    taken = runtime.lease('post', task, holder='runtime-a')
    assert taken.status_code == 201
    lease = taken.json()
    refused = runtime.lease('post', task, holder='runtime-b')
    assert refused.status_code == 409
    assert refused.json()['error'] == 'lease-held' and refused.json()['holder'] == 'runtime-a'

    assert runtime.lease('delete', task, leaseId=str(uuid.uuid4())).status_code == 409, 'not its lease'
    assert runtime.lease('delete', task, leaseId=lease['leaseId']).json() == {'threadId': task, 'released': True}
    assert runtime.lease('post', task, holder='runtime-b').status_code == 201


def test_req05_a_lease_renewed_by_its_id_stays_held_and_an_expired_one_is_taken_over(runtime):
    task = work_item()
    lease = runtime.lease('post', task, holder='runtime-a', ttlSeconds=60).json()
    renewed = runtime.lease('put', task, leaseId=lease['leaseId'])
    assert renewed.status_code == 200 and renewed.json()['expiresAt'] >= lease['expiresAt']
    assert runtime.lease('put', task, leaseId=str(uuid.uuid4())).json()['error'] == 'lease-lost'

    # The holder stopped renewing: once its lease expires another takes it,
    # and the first holder's renewal is refused.
    ThreadLease.objects.filter(thread_id=task).update(expires_at=timezone.now() - timedelta(seconds=1))
    assert runtime.lease('post', task, holder='runtime-b').status_code == 201
    lost = runtime.lease('put', task, leaseId=lease['leaseId'])
    assert lost.status_code == 409 and lost.json()['error'] == 'lease-lost'


def test_req05_two_runtimes_taking_one_threads_lease_at_once_get_it_once(runtime, threads_db):
    task = work_item()
    token = token_for(PROJECT)
    barrier = threading.Barrier(2)
    answers = []

    def take(holder):
        try:
            barrier.wait()
            answers.append((holder, Runtime(token).lease('post', task, holder=holder).status_code))
        finally:
            connection.close()

    workers = [threading.Thread(target=take, args=(f'runtime-{n}',)) for n in range(2)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    assert sorted(code for _, code in answers) == [201, 409]
    (lease,) = ThreadLease.objects.filter(thread_id=task)
    assert lease.holder == next(holder for holder, code in answers if code == 201)


# ---------------------------------------------------------------------------
# REQ-13 — the lease answers the work item's status and its baseline
# ---------------------------------------------------------------------------

def test_req13_take_and_renew_answer_the_status_and_a_custom_statuss_cancelled_baseline(runtime):
    project_config.declare_custom_status(PROJECT, 'withdrawn', 'cancelled')
    task = work_item()
    lease = runtime.lease('post', task, holder='runtime-a').json()
    assert (lease['status'], lease['baseline']) == ('in-progress', 'in-progress')

    store.transition_status(task, 'withdrawn', actor='tester')
    renewed = runtime.lease('put', task, leaseId=lease['leaseId']).json()
    assert (renewed['status'], renewed['baseline']) == ('withdrawn', 'cancelled')

    store.transition_status(task, 'cancelled', actor='tester')
    renewed = runtime.lease('put', task, leaseId=lease['leaseId']).json()
    assert (renewed['status'], renewed['baseline']) == ('cancelled', 'cancelled')


def test_req13_the_work_item_read_answers_the_statuss_baseline_bare_and_full(runtime):
    project_config.declare_custom_status(PROJECT, 'withdrawn', 'cancelled')
    task = work_item()
    assert Client().get(f'/work-items/{task}').json()['baseline'] == 'in-progress'
    store.transition_status(task, 'withdrawn', actor='tester')
    bare = Client().get(f'/work-items/{task}').json()
    full = Client().get(f'/work-items/{task}', {'full': 'true'}).json()
    assert (bare['status'], bare['baseline']) == ('withdrawn', 'cancelled')
    assert (full['status'], full['baseline']) == ('withdrawn', 'cancelled')


# ---------------------------------------------------------------------------
# REQ-11 — each thread has a durable key-value store (CP-25 to CP-31, Core's side)
# ---------------------------------------------------------------------------

def test_req11_cp25_cp26_a_value_set_is_read_back_by_a_later_runtime(runtime, threads_db):
    task = work_item()
    assert runtime.value('put', task, 'k', 'v').json() == 'v'
    # A restarted runtime is a new client with the same project's token.
    assert Runtime(token_for(PROJECT)).value('get', task, 'k').json() == 'v'
    runtime.value('put', task, 'k', 'v2')
    assert runtime.value('get', task, 'k').json() == 'v2'


def test_req11_cp27_a_value_set_on_one_thread_is_unset_on_another(runtime):
    task, other = work_item(), work_item()
    runtime.value('put', task, 'k', 'v')
    response = runtime.value('get', other, 'k')
    assert response.status_code == 200 and response.json() is None


def test_req11_cp28_an_object_with_nested_arrays_round_trips(runtime):
    task = work_item()
    value = {'a': [1, [2, 3], {'b': [True, None, 'x']}], 'n': 1.5, 'e': {}}
    runtime.value('put', task, 'nested', value)
    assert runtime.value('get', task, 'nested').json() == value


def test_req11_cp29_an_unset_key_reads_null(runtime):
    task = work_item()
    response = runtime.value('get', task, 'never-set')
    assert response.status_code == 200 and response.content == b'null'


def test_req11_cp30_a_key_set_to_null_or_deleted_is_gone(runtime):
    task = work_item()
    runtime.value('put', task, 'a', 1)
    runtime.value('put', task, 'b', 2)
    assert runtime.value('put', task, 'a', None).json() is None
    assert runtime.value('delete', task, 'b').json() is None
    assert runtime.value('get', task, 'a').json() is None and runtime.value('get', task, 'b').json() is None
    assert runtime.thread(task).json()['values'] == {}


def test_req11_cp31_a_child_created_after_its_parent_set_a_key_reads_null(runtime):
    task = work_item()
    runtime.value('put', task, 'k', 'parent')
    child = runtime.child(task, **{'as': 'helper', 'arguments': {}}).json()
    assert runtime.value('get', child['id'], 'k').json() is None
    runtime.value('put', child['id'], 'k', 'child')
    assert runtime.value('get', task, 'k').json() == 'parent', 'never synchronized back'


# ---------------------------------------------------------------------------
# REQ-09 — child threads, linked to their parent, with no work item
# ---------------------------------------------------------------------------

def test_req09_a_child_thread_has_its_parent_link_relationship_and_arguments_and_no_work_item(runtime):
    task = work_item()
    created = runtime.child(task, **{'as': 'researcher', 'arguments': {'topic': 'queues', 'depth': [1, 2]}})
    assert created.status_code == 201
    child = created.json()
    assert (child['parentId'], child['as'], child['project']) == (task, 'researcher', PROJECT)

    read = runtime.thread(child['id']).json()
    assert (read['parentId'], read['as'], read['workItemId']) == (task, 'researcher', None)
    assert read['arguments'] == {'topic': 'queues', 'depth': [1, 2]}
    assert read['messages'] == [] and read['steps'] == [] and read['values'] == {}

    parent = runtime.thread(task).json()
    assert parent['children'] == [{'id': child['id'], 'as': 'researcher', 'createdAt': child['createdAt']}]
    assert parent['parentId'] is None and parent['workItemId'] == task


def test_req09_a_childs_steps_and_values_use_the_same_routes_keyed_by_its_id(runtime):
    task = work_item()
    child = runtime.child(task, **{'as': 'helper'}).json()
    step = runtime.start_step(child['id'], messageId='c-1').json()
    runtime.end_step(child['id'], step['id'], outcome='completed', messages=[{'text': 'child done'}])
    runtime.value('put', child['id'], 'progress', {'pct': 100})
    read = runtime.thread(child['id']).json()
    assert [s['messages'] for s in read['steps']] == [[{'text': 'child done'}]]
    assert read['values'] == {'progress': {'pct': 100}}
    assert runtime.task(task).json()['steps'] == [], "the child's steps are its own"


def test_req09_a_child_names_its_relationship_and_the_children_list_by_relationship(runtime):
    task = work_item()
    assert runtime.child(task, arguments={}).status_code == 400
    first = runtime.child(task, **{'as': 'a'}).json()
    second = runtime.child(task, **{'as': 'b'}).json()
    grandchild = runtime.child(first['id'], **{'as': 'c'}).json()
    assert [(c['as'], c['id']) for c in runtime.thread(task).json()['children']] == [
        ('a', first['id']), ('b', second['id'])]
    assert runtime.thread(grandchild['id']).json()['parentId'] == first['id']


def test_req09_a_child_reads_with_its_lease_status_null_since_it_has_no_work_item(runtime):
    task = work_item()
    child = runtime.child(task, **{'as': 'helper'}).json()
    lease = runtime.lease('post', child['id'], holder='runtime-a').json()
    assert (lease['status'], lease['baseline']) == (None, None)
