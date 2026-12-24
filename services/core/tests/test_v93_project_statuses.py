"""
v9.3 Workflow View REQ-01 to REQ-03 through Core's real HTTP routes (Django's
test client, CSRF enforced, middleware and URL conf included). The lifecycle
relay talks to a stub memory-api on a real socket. The admin check uses the
real Django admin. No test calls a model.
"""

from __future__ import annotations

import json
import logging
import socket
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.test import Client

from tests.artifacts_support import give_second_factor
from tests.test_admin import _work_item_form
from tests.test_library_app_support import AGENT, bearer, csrf, issue, person
from tests.test_v93_semantics_relay import StubMemory
from workitems import project_config, store
from workitems.models import ProjectStatusConfig, WorkItem
from workitems.status_vocabulary import MINIMUM_STATUSES

LIFECYCLE = json.dumps({'steps': [{'order': 1, 'label': 'Draft the PRD'}]}, sort_keys=True).encode()
PROJECT = 'alpha'


@pytest.fixture
def api_stub(settings):
    stub = StubMemory()
    settings.MEMORY_API_URL = stub.url
    stub.replies[('GET', '/lifecycle')] = (200, 'application/json', LIFECYCLE, {})
    yield stub
    stub.close()


def editor(username='ed', perms=('add', 'change', 'delete')) -> Client:
    client = person(username)
    user = get_user_model().objects.get(username=username)
    for verb in perms:
        user.user_permissions.add(Permission.objects.get(codename=f'{verb}_projectstatusconfig'))
    return client


def put(client, status, body, project=PROJECT):
    return client.put(f'/api/projects/{project}/statuses/{status}', data=json.dumps(body),
                      content_type='application/json', headers={'X-CSRFToken': csrf(client)})


def delete(client, status, project=PROJECT):
    return client.delete(f'/api/projects/{project}/statuses/{status}', headers={'X-CSRFToken': csrf(client)})


def listing(client, project=PROJECT):
    response = client.get(f'/api/projects/{project}/statuses')
    assert response.status_code == 200
    return response.json()


def item(status='proposed', project=PROJECT):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'X'})
    if status != 'proposed':
        WorkItem.objects.filter(id=item_id).update(status=status)
    return item_id


# ------------------------------------------------------------------ REQ-01

def test_req01_the_lifecycle_is_memory_apis_bytes_unchanged(db, api_stub):
    response = person().get('/api/semantics/lifecycle')
    assert response.status_code == 200 and response.content == LIFECYCLE
    assert [(s['method'], s['path']) for s in api_stub.received] == [('GET', '/lifecycle')]


def test_req01_no_session_is_401_and_an_agent_token_403(db, api_stub):
    assert Client().get('/api/semantics/lifecycle').status_code == 401
    assert Client().get('/api/semantics/lifecycle', headers=bearer(issue(AGENT).token)).status_code == 403
    assert api_stub.received == []


def test_req01_a_stopped_memory_api_is_502_and_a_slow_one_504(db, api_stub, settings, monkeypatch):
    from library import semantics
    monkeypatch.setattr(semantics, 'RELAY_TIMEOUT_SECONDS', 0.3)
    api_stub.delay = 2
    assert person().get('/api/semantics/lifecycle').status_code == 504
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        settings.MEMORY_API_URL = f'http://127.0.0.1:{probe.getsockname()[1]}'
    assert person('grace').get('/api/semantics/lifecycle').status_code == 502


# ------------------------------------------------------------------ REQ-02

def test_req02_the_ten_and_the_custom_ones_sorted_with_only_status_and_baseline(db):
    project_config.declare_custom_status(PROJECT, 'in-qa', 'in-review', 'QA')
    project_config.declare_custom_status(PROJECT, 'blocked', 'in-progress')
    project_config.declare_custom_status('other', 'zzz', 'done')
    body = listing(person())
    assert body == {'minimum': list(MINIMUM_STATUSES), 'custom': [
        {'status': 'blocked', 'baseline': 'in-progress'}, {'status': 'in-qa', 'baseline': 'in-review'}]}


def test_req02_a_project_with_none_has_an_empty_custom_list(db):
    assert listing(person())['custom'] == []


def test_req02_no_session_401_agent_403_post_405(db):
    assert Client().get(f'/api/projects/{PROJECT}/statuses').status_code == 401
    assert Client().get(f'/api/projects/{PROJECT}/statuses', headers=bearer(issue(AGENT).token)).status_code == 403
    client = person()
    assert client.post(f'/api/projects/{PROJECT}/statuses', headers={'X-CSRFToken': csrf(client)}).status_code == 405


# ------------------------------------------------------------------ REQ-03

def test_req03_put_creates_201_changes_200_keeps_the_tracker_name_and_the_admin_accepts_the_status(clean_db):
    client = editor()
    created = put(client, 'in-qa', {'baseline': 'in-review'})
    assert created.status_code == 201 and created.json() == {'status': 'in-qa', 'baseline': 'in-review'}
    assert ProjectStatusConfig.objects.get(project=PROJECT, status='in-qa').jira_status_name is None
    assert {'status': 'in-qa', 'baseline': 'in-review'} in listing(client)['custom']

    ProjectStatusConfig.objects.filter(project=PROJECT, status='in-qa').update(jira_status_name='QA column')
    changed = put(client, 'in-qa', {'baseline': 'in-progress'})
    assert changed.status_code == 200 and changed.json()['baseline'] == 'in-progress'
    row = ProjectStatusConfig.objects.get(project=PROJECT, status='in-qa')
    assert (row.baseline_status, row.jira_status_name) == ('in-progress', 'QA column')

    # Django's admin can move a work item of that project to the new status.
    item_id = item()
    give_second_factor(get_user_model().objects.create_superuser('root', 'r@example.com', 'password123'))
    admin = Client()
    assert admin.login(username='root', password='password123')
    response = admin.post(f'/django-admin/workitems/workitem/{item_id}/change/',
                          data=_work_item_form(item_id, {'status': 'in-qa'}))
    assert response.status_code == 302
    assert WorkItem.objects.get(id=item_id).status == 'in-qa'


def test_req03_delete_is_409_while_an_item_carries_it_then_204(clean_db):
    client = editor()
    put(client, 'in-qa', {'baseline': 'in-review'})
    item_id = item('in-qa')
    refused = delete(client, 'in-qa')
    assert refused.status_code == 409 and '1 work item' in refused.json()['error']
    assert ProjectStatusConfig.objects.filter(project=PROJECT, status='in-qa').exists()
    WorkItem.objects.filter(id=item_id).update(status='proposed')
    assert delete(client, 'in-qa').status_code == 204
    assert listing(client)['custom'] == []


def test_req03_delete_of_an_undeclared_status_is_404(db):
    assert delete(editor(), 'nope').status_code == 404


@pytest.mark.parametrize('status, body', [
    ('done', {'baseline': 'in-review'}), ('Upper', {'baseline': 'done'}), ('a' * 65, {'baseline': 'done'}),
    ('in-qa', {'baseline': 'shipped'}), ('in-qa', {}), ('in-qa', {'baseline': 'done', 'extra': 1}),
    ('in-qa', ['done']),
])
def test_req03_a_bad_status_baseline_or_field_is_400_and_nothing_changes(db, status, body):
    assert put(editor(), status, body).status_code == 400
    assert not ProjectStatusConfig.objects.exists()


def test_req03_a_malformed_json_body_is_400(db):
    client = editor()
    response = client.put(f'/api/projects/{PROJECT}/statuses/in-qa', data='{', content_type='application/json',
                          headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 400


def test_req03_each_write_needs_the_admins_model_permission(db):
    project_config.declare_custom_status(PROJECT, 'in-qa', 'in-review')
    assert delete(editor('nodel', perms=('add', 'change')), 'in-qa').status_code == 403
    assert put(editor('noadd', perms=('change', 'delete')), 'new-one', {'baseline': 'done'}).status_code == 403
    assert put(editor('nochange', perms=('add', 'delete')), 'in-qa', {'baseline': 'done'}).status_code == 403
    assert put(person('plain'), 'in-qa', {'baseline': 'done'}).status_code == 403
    assert ProjectStatusConfig.objects.get(project=PROJECT, status='in-qa').baseline_status == 'in-review'
    assert put(editor('addonly', perms=('add',)), 'brand-new', {'baseline': 'done'}).status_code == 201


def test_req03_a_project_not_in_local_mode_is_409_and_its_rows_are_unchanged(db):
    project_config.declare_custom_status(PROJECT, 'in-qa', 'in-review', 'QA')
    project_config.set_mode(PROJECT, project_config.JIRA, jira_project_key='ALP')
    client = editor()
    for response in (put(client, 'in-qa', {'baseline': 'done'}), put(client, 'new', {'baseline': 'done'}),
                     delete(client, 'in-qa')):
        assert response.status_code == 409 and 'jira' in response.json()['error']
    assert list(ProjectStatusConfig.objects.values_list('status', 'baseline_status', 'jira_status_name')) == \
        [('in-qa', 'in-review', 'QA')]


def test_req03_a_write_without_the_csrf_token_is_403_and_an_agent_token_403(db):
    client = editor()
    response = client.put(f'/api/projects/{PROJECT}/statuses/in-qa', data='{"baseline":"done"}',
                          content_type='application/json')
    assert response.status_code == 403
    assert Client().put(f'/api/projects/{PROJECT}/statuses/in-qa', data='{"baseline":"done"}',
                        content_type='application/json', headers=bearer(issue(AGENT).token)).status_code == 403
    assert not ProjectStatusConfig.objects.exists()


def test_req03_each_write_is_logged_at_info_with_the_actor(db, caplog):
    client = editor()
    with caplog.at_level(logging.INFO, logger='core.library.statuses'):
        put(client, 'in-qa', {'baseline': 'in-review'})
        delete(client, 'in-qa')
    lines = [r.getMessage() for r in caplog.records if r.name == 'core.library.statuses']
    assert len(lines) == 2
    assert all('actor=ed' in l and 'project=alpha' in l and 'status=in-qa' in l and 'baseline=in-review' in l
               for l in lines)


def test_req03_remove_custom_status_reports_whether_a_row_existed(db):
    project_config.declare_custom_status(PROJECT, 'in-qa', 'done')
    assert project_config.remove_custom_status(PROJECT, 'in-qa') is True
    assert project_config.remove_custom_status(PROJECT, 'in-qa') is False
