"""
Work Item Modal REQ-06: ``feature`` and ``prd`` on every item that
``GET /api/work-items`` and ``GET /api/work-items/<id>`` return, through
Core's real HTTP routes and real session middleware, and that the list's
database queries do not grow with the number of items.
"""

from __future__ import annotations

import uuid

import pytest
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from artifacts.models import SOURCE_AGENT, SOURCE_GIT, Artifact
from tests.test_library_app_support import lib, person
from tests.test_library_work_item import PROJECT, new_item
from tests.test_parking import PULL_REQUEST, marker, park, unpark
from workitems import store

__all__ = ['lib']

PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'


def document(name: str, document_type: str | None = None, *, prd=None, source=SOURCE_GIT, path=None) -> Artifact:
    """A document's record: a library file named ``git/<name>``, or with
    another source an upload whose filename is ``name``."""
    return Artifact.objects.create(
        file=path or (f'git/main/{name}' if source == SOURCE_GIT else f'{uuid.uuid4()}'), original_filename=name,
        uploaded_by='tester', document_type_id=document_type, governing_prd=prd, source=source)


def link(item_id: str, artifact: Artifact) -> None:
    store.record_specification_link(item_id, artifact.id, 'REQ-01', actor='tester')


def shown(artifact: Artifact | None, name: str | None = None):
    if artifact is None:
        return None
    return {'id': str(artifact.id), 'name': name or artifact.path.removeprefix('git/')}


@pytest.fixture
def board(lib):
    """Every row of REQ-06's table, a subtask under each kind of story, a
    subtask with its own link, a subtask of a subtask, and an item whose
    linked parent is not a story."""
    prd1 = document('p1/PRD.md', PRD)
    prd2 = document('p2/PRD.md', PRD)
    spec = document('p1/spec.md', FEATURE, prd=prd1)
    unset = document('p1/unset.md', FEATURE)
    other = document('p2/other.md', FEATURE, prd=prd2)
    brief = document('p1/brief.md', 'Build Brief')
    untyped = document('p1/untyped.md')
    b = {'prd1': prd1, 'prd2': prd2, 'spec': spec, 'unset': unset, 'other': other}
    ids = {}

    def make(key, document=None, **fields):
        ids[key] = new_item(**fields)
        if document is not None:
            link(ids[key], document)
        return ids[key]

    for key, doc in [('s_spec', spec), ('s_unset', unset), ('s_prd', prd1), ('s_brief', brief),
                     ('s_untyped', untyped), ('s_none', None)]:
        story = make(key, doc, type='story')
        make('sub_' + key, parentId=story)
    make('own', other, parentId=ids['s_spec'])
    make('deep', parentId=ids['sub_s_spec'])
    task = make('task_spec', spec)
    make('under_task', parentId=task, type='subtask')
    return b, ids


EXPECTED = {
    's_spec': ('spec', 'prd1'), 's_unset': ('unset', None), 's_prd': (None, 'prd1'), 's_brief': (None, None),
    's_untyped': (None, None), 's_none': (None, None),
    'own': ('other', 'prd2'), 'deep': (None, None), 'task_spec': ('spec', 'prd1'), 'under_task': (None, None),
}
for _story in ('s_spec', 's_unset', 's_prd', 's_brief', 's_untyped', 's_none'):
    EXPECTED['sub_' + _story] = EXPECTED[_story]


def _expected(documents, key):
    feature, prd = EXPECTED[key]
    return (shown(documents[feature]) if feature else None, shown(documents[prd]) if prd else None)


def test_req06_each_item_names_its_feature_and_prd_by_the_governing_link_rule_in_the_list_and_the_single_read(board):
    documents, ids = board
    client = person('alice')
    listed = {item['id']: item for item in client.get('/api/work-items', {'project': PROJECT}).json()}
    assert len(listed) == len(ids)
    for key, item_id in ids.items():
        expected = _expected(documents, key)
        assert (listed[item_id]['feature'], listed[item_id]['prd']) == expected, key
        single = client.get(f'/api/work-items/{item_id}').json()
        assert (single['feature'], single['prd']) == expected, key
    assert listed[ids['sub_s_spec']]['feature']['name'] == 'main/p1/spec.md'
    assert listed[ids['s_prd']]['prd']['name'] == 'main/p1/PRD.md'
    assert listed[ids['s_prd']]['feature'] is None


def test_req06_a_subtask_of_a_subtask_and_a_subtask_of_a_linked_non_story_have_no_governing_link(board):
    _, ids = board
    listed = {item['id']: item for item in person('alice').get('/api/work-items').json()}
    for key in ('deep', 'under_task'):
        assert listed[ids[key]]['feature'] is None and listed[ids[key]]['prd'] is None


def test_req06_a_label_is_the_path_for_a_library_file_else_the_filename_else_the_id(lib):
    prd = document('PRD.md', PRD, path='git/strategy/v1/PRD.md')
    upload = document('uploaded PRD.pdf', PRD, source=SOURCE_AGENT)
    nameless = document('', PRD, source=SOURCE_AGENT)
    for artifact in (prd, upload, nameless):
        link(new_item(), artifact)
    names = {item['prd']['id']: item['prd']['name'] for item in person('alice').get('/api/work-items').json()}
    assert names == {str(prd.id): 'strategy/v1/PRD.md', str(upload.id): 'uploaded PRD.pdf',
                     str(nameless.id): str(nameless.id)}


def test_req06_changing_a_specifications_governing_prd_changes_prd_on_the_next_read(board):
    documents, ids = board
    client = person('alice')
    item_id = ids['s_spec']
    assert client.get(f'/api/work-items/{item_id}').json()['prd'] == shown(documents['prd1'])
    Artifact.objects.filter(pk=documents['spec'].pk).update(governing_prd=documents['prd2'])
    assert client.get(f'/api/work-items/{item_id}').json()['prd'] == shown(documents['prd2'])
    assert client.get('/api/work-items').json()
    assert {i['id']: i['prd'] for i in client.get('/api/work-items').json()}[item_id] == shown(documents['prd2'])


def test_req06_the_internal_list_does_not_carry_the_two_fields(board):
    answer = Client().get('/work-items').json()
    assert answer and all('feature' not in item and 'prd' not in item for item in answer)


def _queries(client: Client, **query) -> int:
    with CaptureQueriesContext(connection) as captured:
        assert client.get('/api/work-items', {'project': PROJECT, **query}).status_code == 200
    return len(captured)


def test_req06_the_list_read_makes_the_same_number_of_queries_for_5_items_and_for_50(lib):
    prd = document('p/PRD.md', PRD)
    spec = document('p/spec.md', FEATURE, prd=prd)
    client = person('alice')

    def add(count):
        for _ in range(count):
            story = new_item(type='story')
            link(story, spec)
            new_item(parentId=story)

    add(2)
    small_items = len(client.get('/api/work-items').json())
    small, small_without_parents = _queries(client), _queries(client, type='task')
    add(23)
    large_items = len(client.get('/api/work-items').json())
    large, large_without_parents = _queries(client), _queries(client, type='task')
    assert (small_items, large_items) == (4, 50)
    print(f'list read queries: {small} for {small_items} items, {large} for {large_items} items')
    print(f'list read queries, parents not listed: {small_without_parents} and {large_without_parents}')
    assert small == large
    assert small_without_parents == large_without_parents


# --------------------------------------------------- Verdict Check and Rework REQ-09

def test_req09_the_list_and_the_single_read_carry_the_marker_with_its_verification_and_pull_request(lib):
    client, item = person('alice'), new_item(status='in-progress')
    verification = new_item(status='done', displayName='Verify the change')

    def parked():
        [entry] = [row for row in client.get('/api/work-items').json() if row['id'] == item]
        assert client.get(f'/api/work-items/{item}').json()['parked'] == entry['parked']
        return entry['parked']

    assert parked() is None
    park(item, verificationId=verification, pullRequest=PULL_REQUEST)
    assert parked() == {
        'cause': 'rework-exhausted', 'reason': 'Two rounds are used.', 'parkedAt': marker(item).parked_at.isoformat(),
        'verification': {'id': verification, 'name': 'Verify the change'}, 'pullRequest': PULL_REQUEST}
    unpark(item)
    assert parked() is None
    park(item, key='v2')
    assert (parked()['verification'], parked()['pullRequest']) == (None, None)


def test_req09_parked_items_add_no_query_and_an_item_that_is_not_parked_is_null(lib):
    client, verification = person('alice'), new_item(status='failed')

    def add(count):
        for _ in range(count):
            park(new_item(status='in-review'), 'no-verdict', verificationId=verification)

    add(1)
    small = _queries(client)
    add(48)
    assert _queries(client) == small
    rows = client.get('/api/work-items').json()
    assert len(rows) == 50
    assert [row['id'] for row in rows if row['parked'] is None] == [verification]
