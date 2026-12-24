"""
Agent Runtime (v10.1) REQ-12 and REQ-13, Core's side: the project's checkout
lock.

The lock is one record per project (``checkout_lock``'s primary key is the
project). A writer's thread takes it through ``POST /projects/checkout-lock``
and releases it by its lock id; it never expires, so a lock whose writer
cannot release it stays held until an operator deletes it in Core's admin.
Every call goes through Core's HTTP routes with the project's token, as the
runtime makes it.
"""

from __future__ import annotations

import threading
from datetime import timedelta

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import Client
from django.utils import timezone

from tests.artifacts_support import give_second_factor
from tests.test_v101_threads import (  # noqa: F401 - threads_db is a fixture, used by name
    PROJECT, Runtime, threads_db, token_for, work_item,
)
from workitems.models import CheckoutLock

LOCK = '/projects/checkout-lock'


def take(runtime, thread_id, holder='runtime-a'):
    return runtime.call('post', LOCK, {'threadId': thread_id, 'holder': holder})


def release(runtime, lock_id):
    return runtime.call('delete', LOCK, {'lockId': lock_id})


def test_req12_a_second_writer_is_refused_with_the_holders_thread_until_the_first_releases(threads_db):
    runtime = Runtime(token_for(PROJECT))
    writer, second = work_item(), work_item()
    held = take(runtime, writer)
    assert held.status_code == 201
    lock = held.json()
    assert lock['held'] is True and lock['threadId'] == writer and lock['lockId']

    refused = take(runtime, second, holder='runtime-b')
    assert refused.status_code == 409
    body = refused.json()
    assert (body['held'], body['threadId'], body['holder']) == (False, writer, 'runtime-a')
    assert 'lockId' not in body, 'the holder\'s lock id is not handed to another writer'

    assert release(runtime, lock['lockId']).json() == {'project': PROJECT, 'released': True}
    assert take(runtime, second).status_code == 201


def test_req13_the_same_thread_cannot_take_its_lock_again_and_only_its_lock_id_releases_it(threads_db):
    """A restarted runtime redelivered the crashed writer's thread: the lock
    it held stays held, since its processes cannot be confirmed ended."""
    runtime = Runtime(token_for(PROJECT))
    writer = work_item()
    lock = take(runtime, writer).json()
    again = take(runtime, writer)
    assert again.status_code == 409 and again.json()['threadId'] == writer
    wrong = release(runtime, '00000000-0000-0000-0000-000000000000')
    assert wrong.status_code == 409 and wrong.json()['error'] == 'not-holder'
    assert CheckoutLock.objects.get(project=PROJECT).lock_id.hex == lock['lockId'].replace('-', '')
    assert release(runtime, lock['lockId']).status_code == 200
    assert release(runtime, lock['lockId']).status_code == 404, 'no lock left to release'


def test_req13_the_lock_never_expires(threads_db):
    runtime = Runtime(token_for(PROJECT))
    writer, second = work_item(), work_item()
    take(runtime, writer)
    CheckoutLock.objects.update(acquired_at=timezone.now() - timedelta(days=30))
    refused = take(runtime, second)
    assert refused.status_code == 409 and refused.json()['threadId'] == writer


def test_req13_an_operator_removes_a_held_lock_in_cores_admin(threads_db):
    runtime = Runtime(token_for(PROJECT))
    writer, second = work_item(), work_item()
    take(runtime, writer)

    give_second_factor(get_user_model().objects.create_superuser('operator', 'op@example.com', 'password123'))
    admin = Client()
    assert admin.login(username='operator', password='password123')
    changelist = admin.get('/django-admin/workitems/checkoutlock/')
    assert changelist.status_code == 200 and writer in changelist.content.decode()
    assert admin.get('/django-admin/workitems/checkoutlock/add/').status_code == 403, 'no lock is added by hand'
    deleted = admin.post(f'/django-admin/workitems/checkoutlock/{PROJECT}/delete/', {'post': 'yes'})
    assert deleted.status_code == 302
    assert not CheckoutLock.objects.exists()
    assert take(runtime, second).status_code == 201


def test_req12_two_writers_taking_the_lock_at_once_get_it_once(threads_db):
    token = token_for(PROJECT)
    writers = [work_item(), work_item()]
    barrier = threading.Barrier(2)
    answers = {}

    def attempt(thread_id):
        try:
            barrier.wait()
            answers[thread_id] = take(Runtime(token), thread_id).status_code
        finally:
            connection.close()

    workers = [threading.Thread(target=attempt, args=(w,)) for w in writers]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    assert sorted(answers.values()) == [201, 409]
    (winner,) = [w for w, code in answers.items() if code == 201]
    assert CheckoutLock.objects.get(project=PROJECT).thread_id == winner


def test_req12_the_lock_is_taken_for_a_thread_core_knows(threads_db):
    runtime = Runtime(token_for(PROJECT))
    assert runtime.call('post', LOCK, {}).status_code == 400
    assert take(runtime, '00000000-0000-0000-0000-000000000001').status_code == 404
    assert not CheckoutLock.objects.exists()
