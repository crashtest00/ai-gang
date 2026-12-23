"""
Agent Runtime (v10.1) REQ-03, Core's side: the per-project token.

The token is issued by ``python manage.py issue_project_token --project
<name>``, which prints it once. Core keeps only its hash, derives the project
from it on every thread route, never from the request, and refuses a thread
of another project with 403 and no change. Every call goes through Core's
HTTP routes, as the runtime makes it.
"""

from __future__ import annotations

import hashlib
import io
import json

import pytest
from django.core.management import CommandError, call_command
from django.db import IntegrityError, transaction
from django.test import Client
from django.utils import timezone

from artifacts import credentials
from workitems.models import CheckoutLock, ProjectToken, RuntimeThread, ThreadLease, ThreadStep, ThreadValue

from tests.test_v101_threads import (  # noqa: F401 - threads_db is a fixture, used by name
    OTHER_PROJECT, PROJECT, Runtime, threads_db, token_for, work_item,
)


def issue_by_command(project: str) -> tuple[str, str]:
    out, err = io.StringIO(), io.StringIO()
    call_command('issue_project_token', '--project', project, stdout=out, stderr=err)
    return out.getvalue(), err.getvalue()


def test_req03_the_command_prints_the_token_once_and_core_keeps_only_its_hash(threads_db):
    out, err = issue_by_command(PROJECT)
    token = out.strip()
    assert out == token + '\n', 'the token alone on standard output'
    (record,) = ProjectToken.objects.all()
    assert record.project == PROJECT and f'issued project token {record.id} for project {PROJECT}' in err
    assert record.token_hash == hashlib.sha256(token.encode()).hexdigest() and token not in err
    assert len(token) >= 43, '256 random bits, URL-safe'
    # The printed token authenticates its project's runtime.
    task = work_item()
    assert Runtime(token).start_step(task).status_code == 201


def test_req03_the_database_refuses_a_token_stored_in_place_of_its_hash(threads_db):
    with pytest.raises(IntegrityError, match='ck_project_token_hash'):
        with transaction.atomic():
            ProjectToken.objects.create(project=PROJECT, token_hash='not-a-hash')


def test_req03_the_command_refuses_a_name_that_is_not_a_project_name(threads_db):
    for name in ('', 'Test Project', '../etc', '-x'):
        with pytest.raises(CommandError):
            issue_by_command(name)
    assert ProjectToken.objects.count() == 0


def test_req03_every_thread_route_refuses_a_call_with_no_live_project_token(threads_db):
    task = work_item()
    revoked = token_for(PROJECT)
    ProjectToken.objects.update(revoked_at=timezone.now())
    _, library_token = credentials.issue('agent', 'pm-drafting-agent')
    calls = [
        ('post', f'/a2a/tasks/{task}/steps', {}), ('post', f'/a2a/tasks/{task}/lease', {'holder': 'r'}),
        ('put', f'/a2a/tasks/{task}/values/k', 1), ('get', f'/a2a/tasks/{task}/values/k', None),
        ('post', f'/a2a/tasks/{task}/children', {'as': 'x'}), ('get', f'/a2a/threads/{task}', None),
        ('post', '/projects/checkout-lock', {'threadId': task}),
    ]
    for header in (None, 'Bearer nonsense', f'Bearer {revoked}', f'Bearer {library_token}', 'Basic abc'):
        client = Client(HTTP_AUTHORIZATION=header) if header else Client()
        for method, path, body in calls:
            response = getattr(client, method)(path, data=json.dumps(body) if body is not None else '',
                                               content_type='application/json')
            assert response.status_code == 401, f'{method} {path} with {header}'
    assert not RuntimeThread.objects.exists() and not ThreadStep.objects.exists()


def test_req03_a_write_naming_a_thread_of_another_project_is_refused_and_changes_nothing(threads_db):
    mine, theirs = Runtime(token_for(PROJECT)), Runtime(token_for(OTHER_PROJECT))
    task = work_item(PROJECT)
    step = mine.start_step(task, messageId='m-1').json()
    mine.value('put', task, 'k', 'v')
    lease = mine.lease('post', task, holder='runtime-a').json()
    child = mine.child(task, **{'as': 'helper'}).json()
    before = {
        'steps': list(ThreadStep.objects.values()), 'values': list(ThreadValue.objects.values()),
        'leases': list(ThreadLease.objects.values()), 'threads': list(RuntimeThread.objects.values()),
    }

    refused = [
        theirs.start_step(task, messageId='m-2'),
        theirs.end_step(task, step['id'], outcome='completed'),
        theirs.value('put', task, 'k', 'stolen'),
        theirs.value('delete', task, 'k'),
        theirs.value('get', task, 'k'),
        theirs.lease('post', task, holder='runtime-b'),
        theirs.lease('put', task, leaseId=lease['leaseId']),
        theirs.lease('delete', task, leaseId=lease['leaseId']),
        theirs.child(task, **{'as': 'intruder'}),
        theirs.thread(task),
        theirs.thread(child['id']),
        theirs.start_step(child['id']),
        theirs.value('put', child['id'], 'k', 'stolen'),
        theirs.call('post', '/projects/checkout-lock', {'threadId': task}),
        theirs.task(task),
    ]
    for response in refused:
        assert response.status_code == 403, response.content
        assert response.json()['error'] == 'other-project'
    assert before == {
        'steps': list(ThreadStep.objects.values()), 'values': list(ThreadValue.objects.values()),
        'leases': list(ThreadLease.objects.values()), 'threads': list(RuntimeThread.objects.values()),
    }, 'nothing changed'
    assert not CheckoutLock.objects.exists()


def test_req03_the_project_is_the_tokens_and_never_the_requests(threads_db):
    """A body or header naming a project is not read: the thread record and
    the checkout lock carry the token's project."""
    runtime = Runtime(token_for(PROJECT))
    task = work_item(PROJECT)
    response = runtime.client.post(f'/a2a/tasks/{task}/children', data=json.dumps({'as': 'x', 'project': OTHER_PROJECT}),
                                   content_type='application/json', HTTP_X_PROJECT=OTHER_PROJECT)
    assert response.json()['project'] == PROJECT
    assert set(RuntimeThread.objects.values_list('project', flat=True)) == {PROJECT}
    lock = runtime.call('post', '/projects/checkout-lock', {'threadId': task, 'project': OTHER_PROJECT}).json()
    assert lock['project'] == PROJECT and CheckoutLock.objects.get().project == PROJECT

    # Another project's token finds no lock of its own to release.
    theirs = Runtime(token_for(OTHER_PROJECT))
    assert theirs.call('delete', '/projects/checkout-lock', {'lockId': lock['lockId']}).status_code == 404
    assert CheckoutLock.objects.filter(project=PROJECT).exists()
