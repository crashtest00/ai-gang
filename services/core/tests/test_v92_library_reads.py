"""
v9.2 UI Core Views REQ-04 and REQ-05, through Core's real HTTP routes, real
session middleware and real git repositories:

- REQ-04: ``GET /api/work-items`` (the library API's work-item read, each
  parameter alone and in combination, its refusals, its access log) against
  ``GET /work-items`` on the internal port, which does not change.
- REQ-05: ``GET /api/documents`` carries each registered file's
  ``documentType`` and ``status`` and each repository's ``unmerged`` count.

A person logs in with the shared helper that gives the user a second factor
(``tests.test_library_app_support.person``).
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group, Permission
from django.test import Client

from artifacts.models import Artifact
from tests.test_library_app_support import (
    AGENT, bearer, csrf, git, git_ref, import_folder, issue, lib, merge, person as _new_person, read, record_for, save,
)
from tests.artifacts_support import give_second_factor
from workitems import assignment, store
from workitems.models import AccessLog

__all__ = ['lib']

PROJECT = 'test-project'  # the fixture catalog: refinement-agent, backend-agent
OTHER_PROJECT = 'other-project'


# ------------------------------------------------------------ work items

def person(username: str = 'alice', **options) -> Client:
    """The shared login helper's client; for a user the ``seeded`` fixture already made (it assigns work items to
    them), the same login steps: change permission, second factor, session, CSRF enforced."""
    existing = get_user_model().objects.filter(username=username).first()
    if existing is None:
        return _new_person(username, **options)
    existing.user_permissions.add(Permission.objects.get(codename='change_artifact', content_type__app_label='artifacts'))
    give_second_factor(existing)
    client = Client(enforce_csrf_checks=True)
    client.force_login(existing)
    return client

def _new(project=PROJECT, *, type='task', status='proposed', name='item', priority=0, parent=None, user=None,
         agent=None) -> str:
    item_id = uuid.uuid4()
    fields = {'id': item_id, 'project': project, 'type': type, 'displayName': name, 'status': status,
              'priority': priority}
    if parent:
        fields['parentId'] = parent
    if user:
        fields['assigneeUser'] = user
    if agent:
        fields['assigneeAgentId'] = agent
    store.create_work_item(fields, actor='tester')
    return str(item_id)


@pytest.fixture
def seeded(lib):
    """One project with a story, tasks with and without a parent in several
    statuses, an item of another type, assigned to two people and an agent;
    and an item of another project. ``alice`` is the person who logs in."""
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    for username in ('alice', 'bob'):
        get_user_model().objects.create_user(username, f'{username}@example.com', 'pw-123456').groups.add(group)
    story = _new(type='story', name='the story', priority=1)
    _new(name='child ready', status='ready', parent=story, user='alice', priority=2)
    _new(name='child in progress', status='in-progress', parent=story, user='bob', priority=3)
    _new(name='loose done', status='done', user='alice')
    _new(name='loose ready by agent', status='ready', agent='backend-agent', priority=4)
    _new(name='a bug', type='bug', status='ready', user='bob')
    _new(OTHER_PROJECT, name='elsewhere', status='ready')
    return story


def _internal(**query) -> list:
    """``GET /work-items`` on the internal port: the answer REQ-04 equals."""
    response = Client().get('/work-items', query)
    assert response.status_code == 200, response.content
    return response.json()


def _library(items: list) -> list:
    """What the library API adds to the internal fields (Work Item Modal REQ-06). The seeded items have no
    specification link, so both are ``null``; ``test_library_work_item_governing`` covers the rule."""
    return [{**item, 'feature': None, 'prd': None, 'parked': None} for item in items]


def _api(client: Client, **query):
    return client.get('/api/work-items', query)


def test_req04_with_no_parameter_the_answer_is_get_work_items_whole(seeded):
    response = _api(person('alice'))
    assert response.status_code == 200
    assert response['Content-Type'].startswith('application/json')
    assert response.json() == _library(_internal())
    assert len(response.json()) == 7


@pytest.mark.parametrize('query, internal, keep', [
    ({'project': PROJECT}, {'project': PROJECT}, None),
    ({'project': OTHER_PROJECT}, {'project': OTHER_PROJECT}, None),
    ({'status': 'ready'}, {'status': 'ready'}, None),
    ({'project': PROJECT, 'status': 'ready'}, {'project': PROJECT, 'status': 'ready'}, None),
    ({'type': 'bug'}, {}, lambda item: item['type'] == 'bug'),
    ({'type': 'story'}, {}, lambda item: item['type'] == 'story'),
    ({'type': 'task'}, {}, lambda item: item['type'] == 'task'),
    ({'project': PROJECT, 'type': 'task'}, {'project': PROJECT}, lambda item: item['type'] == 'task'),
    ({'project': PROJECT, 'type': 'task', 'status': 'ready'}, {'project': PROJECT, 'status': 'ready'},
     lambda item: item['type'] == 'task'),
    ({'type': 'epic'}, {}, lambda item: False),
    ({'assignee': 'me'}, {'assigneeUser': 'alice'}, None),
    ({'assignee': 'me', 'project': PROJECT, 'status': 'ready'},
     {'assigneeUser': 'alice', 'project': PROJECT, 'status': 'ready'}, None),
    ({'assignee': 'me', 'type': 'task'}, {'assigneeUser': 'alice'}, lambda item: item['type'] == 'task'),
])
def test_req04_each_parameter_alone_and_in_combination_returns_exactly_the_matching_items(
        seeded, query, internal, keep):
    expected = _internal(**internal)
    if keep is not None:
        expected = [item for item in expected if keep(item)]
    response = _api(person('alice'), **query)
    assert response.status_code == 200, response.content
    assert response.json() == _library(expected)  # the same items, fields and order


def test_req04_assignee_me_is_the_session_person_not_a_name_in_the_request(seeded):
    bob = person('bob')
    assert _api(bob, assignee='me').json() == _library(_internal(assigneeUser='bob'))
    assert {item['assignee_user'] for item in _api(bob, assignee='me').json()} == {'bob'}


def test_req04_the_selection_is_not_empty_where_the_acceptance_needs_it(seeded):
    """Guards the parametrized checks above against matching nothing."""
    client = person('alice')
    assert len(_api(client, project=PROJECT, type='task').json()) == 4
    assert len(_api(client, assignee='me').json()) == 2
    assert len(_api(client, status='ready').json()) == 4
    assert len(_api(client, type='story').json()) == 1


@pytest.mark.parametrize('query', [
    {'assignee': 'bob'}, {'assignee': 'ME'}, {'assignee': ''}, {'project': ''}, {'type': ''}, {'status': ''},
    {'assigneeUser': 'alice'}, {'assigneeAgentId': 'backend-agent'}, {'parentId': str(uuid.uuid4())},
    {'limit': '5'}, {'project': PROJECT, 'bogus': '1'}, {'project': '\x00'},
])
def test_req04_an_unknown_parameter_an_empty_value_or_an_assignee_other_than_me_is_400(seeded, query):
    response = _api(person('alice'), **query)
    assert response.status_code == 400, response.content
    assert 'error' in response.json()


def test_req04_a_repeated_parameter_is_400_not_a_guess(seeded):
    assert person('alice').get('/api/work-items?type=bug&type=task').status_code == 400


def test_req04_without_a_session_the_answer_is_401_naming_the_login(seeded):
    response = Client().get('/api/work-items')
    assert response.status_code == 401
    assert response.json()['login'] == '/accounts/login/'


def test_req04_an_agent_token_is_refused_403_and_a_user_without_the_permission_too(seeded):
    issued = issue(AGENT)
    response = Client().get('/api/work-items', headers=bearer(issued.token))
    assert response.status_code == 403
    assert person('carol', permitted=False).get('/api/work-items').status_code == 403


def test_req04_a_post_carrying_the_csrf_token_is_405_and_so_is_any_other_method(seeded):
    client = person('alice')
    token = csrf(client)
    response = client.post('/api/work-items', data=json.dumps({}), content_type='application/json',
                           headers={'X-CSRFToken': token})
    assert response.status_code == 405
    assert response['Allow'] == 'GET'
    assert client.delete('/api/work-items', headers={'X-CSRFToken': token}).status_code == 405


def test_req04_authentication_comes_before_the_method(seeded):
    assert Client().post('/api/work-items').status_code == 401


def test_req04_the_read_is_logged_with_the_persons_username_as_actor(seeded):
    AccessLog.objects.all().delete()
    assert _api(person('alice'), project=PROJECT).status_code == 200
    rows = list(AccessLog.objects.all())
    assert [(r.operation, r.project, r.actor) for r in rows] == [('listWorkItems', PROJECT, 'alice')]


def test_req04_get_work_items_on_the_internal_port_neither_gains_nor_passes_the_type_filter(seeded):
    everything = _internal(project=PROJECT)
    assert _internal(project=PROJECT, type='bug') == everything
    assert {item['type'] for item in everything} == {'story', 'task', 'bug'}
    assert Client().get('/work-items', {'type': 'bug'}).json() == _internal()


def test_req04_the_new_route_is_matched_before_the_apis_last_route(seeded):
    """Everything else under /api answers 404 for a person; this path does not."""
    client = person('alice')
    assert client.get('/api/work-items').status_code == 200
    assert client.get('/api/work-items/anything').status_code == 404


# ------------------------------------------------------------- documents

SPEC = b'# Spec\n\nFirst line.\n'
OTHER = b'# Other\n\nSecond.\n'
NOTES = b'Some notes.\n'


def _imported(env):
    import_folder(env, {'spec.md': SPEC, 'other.md': OTHER, 'notes/n.md': NOTES})


def _entries(client: Client) -> dict:
    """The listing's file entries by ref."""
    (repo,) = client.get('/api/documents').json()['git']
    found = {}

    def walk(nodes):
        for node in nodes:
            if node['type'] == 'directory':
                walk(node['children'])
            else:
                found[node['ref']] = node

    walk(repo['tree'])
    return found


def _unmerged(client: Client) -> int:
    (repo,) = client.get('/api/documents').json()['git']
    return repo['unmerged']


def _save(client, ref, content):
    etag = read(client, ref)['ETag']
    response = save(client, ref, content, etag, token=csrf(client))
    assert response.status_code == 200, response.content


def test_req05_a_status_set_in_the_api_shows_on_that_documents_entry(lib):
    _imported(lib)
    spec = record_for('strategy/spec.md')
    Artifact.objects.filter(pk=spec.pk).update(document_type='Feature Specification')
    client = person('dana')
    response = client.post(f'/api/documents/{spec.id}/status', data=json.dumps({'status': 'Draft'}),
                           content_type='application/json', headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 200, response.content

    entries = _entries(client)
    entry = entries[git_ref('strategy/spec.md')]
    assert (entry['id'], entry['documentType'], entry['status']) == (str(spec.id), 'Feature Specification', 'Draft')
    # The values the status read returns for that document.
    read_back = client.get(f'/api/documents/{spec.id}/status').json()
    assert (entry['documentType'], entry['status']) == (read_back['documentType'], read_back['status'])
    # Another registered document, with no type or status, carries both as null.
    other = entries[git_ref('strategy/other.md')]
    assert (other['documentType'], other['status']) == (None, None)


def test_req05_an_unregistered_files_entry_has_no_document_type_and_no_status(lib):
    _imported(lib)
    (lib.tree / 'strategy' / 'fresh.md').write_bytes(b'new\n')
    entry = _entries(person())[git_ref('strategy/fresh.md')]
    assert entry == {'name': 'fresh.md', 'type': 'file', 'ref': git_ref('strategy/fresh.md'), 'id': None}


def test_req05_saving_one_document_raises_unmerged_by_one_and_saving_it_again_does_not(lib):
    _imported(lib)
    client = person()
    assert _unmerged(client) == 0
    _save(client, git_ref('strategy/spec.md'), b'# Spec\n\nEdited.\n')
    assert _unmerged(client) == 1
    _save(client, git_ref('strategy/spec.md'), b'# Spec\n\nEdited twice.\n')
    assert _unmerged(client) == 1
    _save(client, git_ref('strategy/other.md'), b'# Other\n\nEdited.\n')
    assert _unmerged(client) == 2


def test_req05_a_save_back_to_main_content_is_not_unmerged(lib):
    _imported(lib)
    client = person()
    _save(client, git_ref('strategy/spec.md'), b'changed\n')
    assert _unmerged(client) == 1
    _save(client, git_ref('strategy/spec.md'), SPEC)
    assert _unmerged(client) == 0


def test_req05_merge_brings_unmerged_to_zero(lib):
    _imported(lib)
    client = person()
    _save(client, git_ref('strategy/spec.md'), b'edited\n')
    (lib.tree / 'strategy' / 'added.md').write_bytes(b'added\n')
    assert _unmerged(client) == 2
    response = merge(client, {}, token=csrf(client))
    assert response.status_code == 200 and response.json()['result'] == 'merged', response.content
    assert _unmerged(client) == 0


def test_req05_added_changed_and_removed_files_count_registered_or_not(lib):
    _imported(lib)
    client = person()
    strategy = lib.tree / 'strategy'
    (strategy / 'spec.md').write_bytes(b'changed registered\n')       # changed, registered
    (strategy / 'other.md').unlink()                                    # removed, registered
    (strategy / 'brand-new.md').write_bytes(b'added, unregistered\n')   # added, unregistered
    (strategy / 'notes' / 'extra').mkdir()
    (strategy / 'notes' / 'extra' / 'deep.md').write_bytes(b'added in a new folder\n')
    assert _unmerged(client) == 4


def test_req05_a_rename_is_a_removal_and_an_addition(lib):
    _imported(lib)
    (lib.tree / 'strategy' / 'spec.md').rename(lib.tree / 'strategy' / 'renamed.md')
    assert _unmerged(person()) == 2


def test_req05_the_count_comes_from_main_not_from_an_earlier_merge(lib):
    """A commit on main that the working tree has not caught up with is a
    difference too: the working tree differs from main."""
    _imported(lib)
    client = person()
    (lib.main / 'strategy' / 'onmain.md').write_bytes(b'only on main\n')
    git(lib.main, 'add', 'strategy/onmain.md')
    git(lib.main, 'commit', '-q', '-m', 'a commit on main')
    assert _unmerged(client) == 1


def test_req05_listing_stages_nothing_and_leaves_the_working_tree_alone(lib):
    _imported(lib)
    (lib.tree / 'strategy' / 'fresh.md').write_bytes(b'new\n')
    (lib.tree / 'strategy' / 'spec.md').write_bytes(b'edited\n')
    client = person()
    before = git(lib.tree, 'status', '--porcelain')
    assert _unmerged(client) == 2
    assert git(lib.tree, 'diff', '--cached', '--name-only') == ''
    assert git(lib.tree, 'status', '--porcelain') == before
    assert (lib.tree / 'strategy' / 'fresh.md').read_bytes() == b'new\n'


def test_req05_only_the_listed_keys_are_added(lib):
    _imported(lib)
    client = person()
    body = client.get('/api/documents').json()
    (repo,) = body['git']
    assert set(repo) == {'repo', 'tree', 'unmerged'}
    assert set(body) == {'git', 'artifacts'}
    entries = _entries(client)
    assert set(entries[git_ref('strategy/spec.md')]) == {'name', 'type', 'ref', 'id', 'documentType', 'status'}
