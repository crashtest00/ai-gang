"""
Universal Search REQ-05 to REQ-09: ``GET /api/search`` through Core's real
HTTP route, real session middleware, real PostgreSQL and real git
repositories.

``test_library_search_timing`` holds REQ-08's time target.
"""

from __future__ import annotations

import logging
import os
import socket
import time
import uuid
from datetime import timedelta

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, transaction
from django.test import Client
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from artifacts.models import SOURCE_UPLOAD, Artifact
from library import search
from tests.artifacts_support import admin_client, upload
from tests.test_library_app_support import (
    AGENT, bearer, committed_lib, csrf, git_ref, import_folder, issue, lib, read, record_for, save,
)
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, read_item
from workitems import project_config, store
from workitems.models import AccessLog, WorkItem, WorkItemStoryDetail

__all__ = ['lib', 'committed_lib']

URL = '/api/search'
EMPTY = {'total': 0, 'results': []}
STORY_FIELDS = ('behavior', 'acceptance_criteria', 'constraints', 'edge_cases', 'out_of_scope', 'value_hypothesis',
                'test_measurement')


@pytest.fixture
def alice(lib) -> Client:
    return person()


def answer(client: Client, text: str) -> dict:
    response = client.get(URL, {'q': text})
    assert response.status_code == 200, response.content
    body = response.json()
    assert list(body) == ['decisions', 'workItems', 'documents']
    return body


def items_found(client: Client, text: str) -> list[tuple]:
    return [(item['id'], item['matched']) for item in answer(client, text)['workItems']['results']]


def files_found(client: Client, text: str) -> list[tuple]:
    return [(document['name'], document['matched']) for document in answer(client, text)['documents']['results']]


def story(**fields) -> str:
    item_id = new_item(type='story')
    WorkItemStoryDetail.objects.create(work_item_id=item_id, **{
        **{name: 'plain' for name in STORY_FIELDS}, **fields})
    return item_id


def write(env, path: str, content: bytes):
    """A file in the working tree that nothing merged or registered."""
    full = env.tree / path
    full.parent.mkdir(parents=True, exist_ok=True)
    full.write_bytes(content)
    return full


@pytest.fixture
def library(lib):
    import_folder(lib, {'first.md': b'# First\n'})
    return lib


# ------------------------------------------------------- REQ-05: the refusals

def _errors(response, status: int, *more: str) -> None:
    assert response.status_code == status, response.content
    assert set(response.json()) == {'error', *more}


def test_req05_without_a_session_the_answer_is_401_with_login_whatever_the_method_or_the_query(lib):
    _errors(Client().get(URL, {'q': 'backup'}), 401, 'login')
    _errors(Client().get(URL), 401, 'login')
    _errors(Client().post(URL), 401, 'login')


def test_req05_a_person_without_a_second_factor_is_403_with_enrol(lib):
    client = Client()
    client.force_login(get_user_model().objects.create_user('new', 'new@example.com', 'pw-123456'))
    _errors(client.get(URL, {'q': 'backup'}), 403, 'enrol')


def test_req05_another_method_is_405_and_a_post_without_a_csrf_token_is_403_before_that(alice):
    response = alice.post(URL, headers={'X-CSRFToken': csrf(alice)})
    _errors(response, 405)
    assert response['Allow'] == 'GET'
    assert alice.head(URL, {'q': 'backup'}).status_code == 405
    assert alice.post(URL).status_code == 403


@pytest.mark.parametrize('query', [
    '', 'q=', 'q=a', 'q=%20a%20', 'q=%20%20%20', 'q=' + 'a' * 201, 'q=backup&q=backup', 'q=a%00b',
    'q=backup&limit=5', 'project=alpha',
])
def test_req05_a_bad_query_is_400(alice, query):
    _errors(alice.get(f'{URL}?{query}'), 400)


def test_req05_the_length_is_counted_after_the_white_space_at_both_ends_is_removed(alice):
    for text in ('ab', '  ab\t', 'a' * 200, f' {"é" * 200} '):
        assert answer(alice, text) == {'decisions': EMPTY, 'workItems': EMPTY, 'documents': EMPTY}


# -------------------------------------------------------- REQ-05: the answer

def test_req05_one_decision_one_story_and_one_document_each_once_with_every_field(library, alice):
    decision, _ = new_decision()
    WorkItem.objects.filter(pk=decision).update(display_name='Where do marmots go?')
    found = new_item(type='story', displayName='Marmots', externalKey='KEY-7')
    write(library, 'strategy/first.md', b'All about marmots.\n')
    record = record_for('strategy/first.md')
    Artifact.objects.filter(pk=record.pk).update(document_type='Feature Specification', status='Draft')

    assert answer(alice, 'marmots') == {
        'decisions': {'total': 1, 'results': [
            {'id': decision, 'external_key': None, 'display_name': 'Where do marmots go?', 'type': 'task',
             'status': 'ready', 'project': PROJECT, 'matched': 'name'}]},
        'workItems': {'total': 1, 'results': [
            {'id': found, 'external_key': 'KEY-7', 'display_name': 'Marmots', 'type': 'story', 'status': 'proposed',
             'project': PROJECT, 'matched': 'name'}]},
        'documents': {'total': 1, 'results': [
            {'ref': git_ref('strategy/first.md'), 'id': str(record.id), 'name': 'library/strategy/first.md',
             'documentType': 'Feature Specification', 'status': 'Draft', 'matched': 'text'}]},
    }


def test_req05_a_document_without_a_record_has_null_values_and_a_ref_that_the_document_read_accepts(library, alice):
    write(library, 'loose.md', b'marmots\n')
    [found] = answer(alice, 'marmots')['documents']['results']
    assert found == {'ref': git_ref('loose.md'), 'id': None, 'name': 'library/loose.md', 'documentType': None,
                     'status': None, 'matched': 'text'}
    assert read(alice, found['ref']).content == b'marmots\n'


def test_req05_an_uploaded_document_is_named_by_its_file_name_or_else_by_its_id(lib, alice):
    named = upload(admin_client(), content=b'text', filename='Marmots.pdf')
    unnamed = Artifact.objects.create(file='aa/nothing', uploaded_by='tester', original_filename='')
    [by_name] = answer(alice, 'marmots')['documents']['results']
    assert by_name == {'ref': str(named.id), 'id': str(named.id), 'name': 'Marmots.pdf', 'documentType': None,
                       'status': None, 'matched': 'name'}
    assert read(alice, by_name['ref']).content == b'text'
    [by_id] = answer(alice, str(unnamed.id))['documents']['results']
    assert (by_id['ref'], by_id['name'], by_id['matched']) == (str(unnamed.id), str(unnamed.id), 'id')
    assert files_found(alice, str(unnamed.id)[:8]) == []  # a part of the id is not a file name


def test_req05_an_item_is_a_decision_when_the_read_of_one_item_says_so(alice):
    expected = {
        new_decision()[0]: 'decisions',
        new_decision(status='done', task_statuses=('done', 'ready'))[0]: 'decisions',
        new_decision(assignee=None)[0]: 'workItems',
        new_item(assigneeUser='alice'): 'workItems',
    }
    WorkItem.objects.filter(pk__in=expected).update(display_name='marmots')
    body = answer(alice, 'marmots')
    assert {item['id']: group for group in ('decisions', 'workItems') for item in body[group]['results']} == expected
    assert body['decisions']['total'] == body['workItems']['total'] == 2
    for item_id, group in expected.items():
        assert (read_item(alice, item_id).json()['decision'] is not None) == (group == 'decisions')


def test_req05_twenty_five_matches_give_that_total_and_twenty_results(library, alice):
    for n in range(25):
        new_item(type='story', displayName=f'marmots {n}')
        write(library, f'marmots-{n}.md', b'')
    body = answer(alice, 'marmots')
    assert body['workItems']['total'] == body['documents']['total'] == 25
    assert len(body['workItems']['results']) == len(body['documents']['results']) == 20


def test_req05_fifty_matches_take_as_many_queries_as_five(library, alice):
    def seed(numbers):
        for n in numbers:
            new_item(displayName=f'marmots {n}')
            decision, _ = new_decision()
            WorkItem.objects.filter(pk=decision).update(display_name=f'marmots {n}')
            write(library, f'marmots-{n}.md', b'')

    def queries(total: int) -> int:
        with CaptureQueriesContext(connection) as captured:
            body = answer(alice, 'marmots')
        assert [group['total'] for group in body.values()] == [total] * 3
        return len(captured)

    seed(range(5))
    few = queries(5)
    seed(range(5, 50))
    assert queries(50) == few


# ------------------------------------------------------ REQ-06: what matches

def test_req06_a_work_item_is_found_by_its_id_and_by_its_external_key_in_either_case(alice):
    item = new_item(externalKey='Key-12')
    new_item(displayName='about Key-12')
    assert items_found(alice, item.upper()) == [(item, 'id')]
    assert items_found(alice, ' kEY-12 ')[0] == (item, 'id')
    assert items_found(alice, item[:8]) == []
    assert items_found(alice, 'key-1')[0][1] != 'id'


def test_req06_a_decision_is_found_by_id_by_name_and_by_text(alice):
    decision, _ = new_decision()
    WorkItem.objects.filter(pk=decision).update(display_name='Marmots?', description='badgers')
    for text, matched in ((decision, 'id'), ('marmots', 'name'), ('badgers', 'text')):
        [found] = answer(alice, text)['decisions']['results']
        assert (found['id'], found['matched']) == (decision, matched)


@pytest.mark.parametrize('field', STORY_FIELDS)
def test_req06_each_story_field_is_searched(alice, field):
    found = story(**{field: 'All about Marmots.'})
    story()
    assert items_found(alice, 'marmot') == [(found, 'text')]


def test_req06_the_words_match_in_any_order_inside_longer_words_and_in_either_case(alice):
    item = new_item(displayName='one', description='A Search that is UNIVERSALLY liked')
    assert items_found(alice, 'universal search') == [(item, 'text')]
    assert items_found(alice, 'universal \n search') == [(item, 'text')]
    assert items_found(alice, 'universal search missing') == []


def test_req06_two_words_in_two_comments_find_the_item_and_so_do_two_fields(alice):
    item = new_item(displayName='one', externalKey='KEY-31', description='badgers')
    store.append_comment(item, 'bob', 'the marmots')
    store.append_comment(item, 'bob', 'the otters')
    assert items_found(alice, 'otters marmots') == [(item, 'text')]
    assert items_found(alice, 'key-31 badgers') == [(item, 'text')]
    assert items_found(alice, 'one key-31 badgers otters') == [(item, 'text')]


def test_req06_a_word_is_not_put_together_from_two_parts(library, alice):
    item = new_item(displayName='mar', description='mots')
    store.append_comment(item, 'bob', 'bad')
    store.append_comment(item, 'bob', 'gers')
    write(library, 'ott', b'ers')
    assert answer(alice, 'marmots') == answer(alice, 'badgers') == answer(alice, 'gersbad') == answer(
        alice, 'otters') == {'decisions': EMPTY, 'workItems': EMPTY, 'documents': EMPTY}


def test_req06_a_comments_author_is_not_its_text(alice):
    store.append_comment(new_item(), 'marmots', 'hello')
    assert items_found(alice, 'marmots') == []


def test_req06_a_library_document_is_found_by_id_by_path_and_by_text(library, alice):
    write(library, 'strategy/first.md', b'All about Marmots.\n')
    record = record_for('strategy/first.md')
    name = 'library/strategy/first.md'
    assert files_found(alice, str(record.id).upper()) == [(name, 'id')]
    assert files_found(alice, 'FIRST library/strat') == [(name, 'name')]
    assert files_found(alice, 'marmots') == [(name, 'text')]
    assert files_found(alice, 'marmots first.md') == [(name, 'text')]
    assert files_found(alice, 'marmots absent') == []


def test_req06_an_uploaded_document_is_not_found_by_its_text(alice):
    document = upload(admin_client(), content=b'All about otters.', filename='marmots.md')
    assert files_found(alice, 'otters') == []
    assert files_found(alice, 'marmots otters') == []
    assert files_found(alice, 'md marmots') == [('marmots.md', 'name')]
    assert files_found(alice, str(document.id).upper()) == [('marmots.md', 'id')]


@pytest.mark.parametrize('text, held', [
    ('ÉTÉ', 'été'), ('été', 'ETE'), ('ete', 'été'), ('“quoted”', '"quoted"'), ('Kelvin', 'kelvin'),
    ('100%', 'only 1000'), ('a_b', 'axb'), ('a*b', 'aXXb'), ('a\\b', 'ab'), ('"axb"', 'axb'), ('a.b', 'axb'),
])
def test_req06_every_character_but_a_to_z_matches_only_itself(library, alice, text, held):
    """In a name, a comment, a file's text and an uploaded document's name; and the same text finds itself."""
    def seed(value: str):
        store.append_comment(new_item(), 'bob', value)
        new_item(displayName=value)
        write(library, 'held.md', value.encode())
        Artifact.objects.create(file=f'aa/{uuid.uuid4()}', uploaded_by='tester', source=SOURCE_UPLOAD,
                                original_filename=value)

    seed(held)
    assert answer(alice, text) == {'decisions': EMPTY, 'workItems': EMPTY, 'documents': EMPTY}
    seed(f'so {text} is')
    body = answer(alice, text)
    assert (body['workItems']['total'], body['documents']['total']) == (2, 2)
    for group in ('workItems', 'documents'):
        assert [found['matched'] for found in body[group]['results']] == ['name', 'text']


def test_req06_a_search_that_starts_with_a_hyphen_is_text(library, alice):
    write(library, 'options.md', b'run it with --verbose\n')
    assert files_found(alice, '--verbose') == [('library/options.md', 'text')]
    assert files_found(alice, '-e') == []


def test_req06_a_file_that_is_not_utf_8_is_found_by_its_path_only(library, alice):
    write(library, 'marmots.bin', b'otters \xff\xfe')
    write(library, 'late.md', b'otters ' + b'x' * search.BLOCK_BYTES + b'\xff')
    write(library, 'cut.md', 'otters é'.encode()[:-1])
    assert files_found(alice, 'otters') == []
    assert files_found(alice, 'marmots otters') == []
    assert files_found(alice, 'marmots') == [('library/marmots.bin', 'name')]


@pytest.mark.parametrize('block', range(1, 9))
def test_req06_a_word_or_a_character_that_lies_across_two_blocks_is_found(library, alice, monkeypatch, block):
    monkeypatch.setattr(search, 'BLOCK_BYTES', block)
    write(library, 'long.md', 'the été — MARMOTS'.encode())
    for text in ('marmots', 'été', 'marmots the', '— été', 'ma'):
        assert files_found(alice, text) == [('library/long.md', 'text')], text
    assert files_found(alice, 'marmotss') == []


def test_req06_a_file_in_a_folder_with_its_own_git_is_found_and_nothing_in_git_is(library, alice):
    write(library, 'nested/.git/HEAD', b'marmots')
    write(library, 'nested/deeper/note.md', b'marmots')
    assert files_found(alice, 'marmots') == [('library/nested/deeper/note.md', 'text')]


def test_req06_a_saved_edit_that_was_not_merged_is_found(library, alice):
    ref = git_ref('strategy/first.md')
    etag = read(alice, ref)['ETag']
    assert save(alice, ref, b'marmots\n', etag, token=csrf(alice)).status_code == 200
    assert files_found(alice, 'marmots') == [('library/strategy/first.md', 'text')]


def test_req06_a_file_that_gitignore_names_is_found(library, alice):
    write(library, '.gitignore', b'ignored.md\n')
    write(library, 'ignored.md', b'marmots')
    assert files_found(alice, 'marmots') == [('library/ignored.md', 'text')]


def test_req06_a_record_whose_file_is_gone_is_not_found_not_even_by_its_id(library, alice):
    record = record_for('strategy/first.md')
    (library.tree / 'strategy' / 'first.md').unlink()
    assert files_found(alice, str(record.id)) == files_found(alice, 'first') == []


def test_req06_a_file_name_that_is_not_utf_8_is_returned_as_the_document_list_returns_it(library, alice):
    with open(os.fsencode(library.tree) + b'/marmots-\xff.md', 'wb') as file:
        file.write(b'otters')
    [found] = answer(alice, 'otters')['documents']['results']
    [listed] = [entry['ref'] for entry in alice.get('/api/documents').json()['git'][0]['tree']
                if entry['name'].startswith('marmots')]
    assert found['ref'] == listed
    assert files_found(alice, 'marmots') == [(listed.removeprefix('git/'), 'name')]


# ------------------------------------------------------------ REQ-07: order

def test_req07_each_group_is_in_its_whole_order(library, alice):
    project_config.declare_custom_status(PROJECT, 'settled', 'done')
    now = timezone.now()
    ages = {}

    def item(label: str, minutes_old: int, *, decision_status: str | None = None, **fields):
        item_id = new_decision(status=decision_status)[0] if decision_status else new_item()
        WorkItem.objects.filter(pk=item_id).update(updated_at=now - timedelta(minutes=minutes_old), **{
            'display_name': 'plain', **fields})
        ages[item_id] = label

    # Seeded out of order. The searched text is "marmots".
    item('text, old', 40, description='marmots')
    item('name, old', 30, display_name='marmots b')
    item('id', 90, external_key='MARMOTS')
    item('text, new', 1, description='marmots')
    item('name, new', 2, display_name='marmots a')
    item('text, open', 50, decision_status='ready', description='marmots')
    item('name, closed, new', 1, decision_status='done', display_name='marmots')
    item('name, open, old', 60, decision_status='ready', display_name='marmots')
    item('name, closed by a custom status', 5, decision_status='settled', display_name='marmots')
    item('name, open, new', 3, decision_status='in-progress', display_name='marmots')
    for path, content in {'b/marmots.md': b'', 'B/marmots.md': b'', 'z.md': b'marmots', 'é.md': b'marmots',
                          'Z.md': b'marmots', 'a/x.md': b'marmots', 'a.md': b'marmots'}.items():
        write(library, path, content)
    for name in ('marmots.pdf', 'Marmots.pdf'):
        Artifact.objects.create(file=f'aa/{uuid.uuid4()}', uploaded_by='tester', original_filename=name)

    body = answer(alice, 'marmots')

    assert [ages[found['id']] for found in body['decisions']['results']] == [
        'name, open, new', 'name, open, old', 'name, closed, new', 'name, closed by a custom status', 'text, open']
    assert [ages[found['id']] for found in body['workItems']['results']] == [
        'id', 'name, new', 'name, old', 'text, new', 'text, old']
    assert [(found['name'], found['matched']) for found in body['documents']['results']] == [
        ('Marmots.pdf', 'name'), ('library/B/marmots.md', 'name'), ('library/b/marmots.md', 'name'),
        ('marmots.pdf', 'name'), ('library/Z.md', 'text'), ('library/a.md', 'text'), ('library/a/x.md', 'text'),
        ('library/z.md', 'text'), ('library/é.md', 'text')]


def test_req07_a_tie_is_settled_by_the_id(alice):
    items = sorted(new_item(displayName='marmots') for _ in range(6))
    WorkItem.objects.filter(pk__in=items).update(updated_at=timezone.now())
    documents = sorted(str(Artifact.objects.create(file=f'aa/{n}', uploaded_by='tester',
                                                   original_filename='marmots.md').id) for n in range(6))
    body = answer(alice, 'marmots')
    assert [found['id'] for found in body['workItems']['results']] == items
    assert [found['id'] for found in body['documents']['results']] == documents


# ------------------------------------------------- REQ-08: limits and failures

@pytest.fixture
def held(committed_lib):
    """A committed story, decision and document that hold "marmots", a client,
    and a second database connection."""
    client = person()
    new_item(displayName='marmots')
    decision, _ = new_decision()
    WorkItem.objects.filter(pk=decision).update(display_name='marmots')
    import_folder(committed_lib, {'first.md': b'marmots\n'})
    other = connection.copy()
    try:
        yield client, other
    finally:
        other.close()


def _timed(client: Client) -> tuple[dict, float]:
    started = time.monotonic()
    body = answer(client, 'marmots')
    return body, time.monotonic() - started


def _locked_out(other, table: str):
    """Hold ``table`` from the other connection, so that a read of it waits."""
    other.set_autocommit(False)
    with other.cursor() as cursor:
        cursor.execute(f'LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE')


def _active_queries(other) -> list:
    with other.cursor() as cursor:
        cursor.execute("SELECT query FROM pg_stat_activity WHERE datname = current_database() "
                       "AND backend_type = 'client backend' AND state = 'active' AND pid <> pg_backend_pid()")
        return cursor.fetchall()


def _is_error(group: dict) -> bool:
    return set(group) == {'error'} and isinstance(group['error'], str) and group['error'] != ''


def test_req08_work_item_queries_held_past_the_limit_give_both_their_groups_an_error(held):
    client, other = held
    AccessLog.objects.all().delete()
    _locked_out(other, 'work_item_comment')
    body, seconds = _timed(client)
    assert _active_queries(other) == []
    other.rollback()
    assert 4.5 < seconds < 7
    assert _is_error(body['decisions']) and _is_error(body['workItems'])
    assert body['documents']['total'] == 1
    assert [row.operation for row in AccessLog.objects.all()] == ['search']
    with connection.cursor() as cursor:  # the limit did not stay on the connection
        cursor.execute('SHOW statement_timeout')
        assert cursor.fetchone() == ('0',)
    body, _ = _timed(client)
    assert [group['total'] for group in body.values()] == [1, 1, 1]


def test_req08_the_read_of_the_documents_records_is_inside_the_document_limit(held):
    client, other = held
    _locked_out(other, 'artifact')
    body, seconds = _timed(client)
    assert _active_queries(other) == []
    other.rollback()
    assert 4.5 < seconds < 7
    assert _is_error(body['documents'])
    assert body['decisions']['total'] == body['workItems']['total'] == 1


def test_req08_files_that_read_slowly_reach_the_document_limit_and_leave_no_descriptor_open(held, monkeypatch):
    client, _ = held
    tree = search.gitrepo.Repo('library').work_dir
    for n in range(20):
        with open(os.path.join(tree, f'slow-{n}.md'), 'wb') as file:
            file.write(b'marmots')
    real_read, reads = os.read, []

    def slow_read(fd, size):
        if size == search.BLOCK_BYTES:
            reads.append(fd)
            time.sleep(0.5)
        return real_read(fd, size)

    _timed(client)
    before = len(os.listdir('/proc/self/fd'))
    monkeypatch.setattr(os, 'read', slow_read)
    body, seconds = _timed(client)
    assert 4.5 < seconds < 7
    assert _is_error(body['documents'])
    assert body['decisions']['total'] == body['workItems']['total'] == 1
    assert len(os.listdir('/proc/self/fd')) == before
    done = len(reads)
    time.sleep(1)
    assert len(reads) == done  # no work goes on after the answer


def test_req08_one_file_of_many_blocks_that_read_slowly_reaches_the_document_limit(held, monkeypatch):
    """The limit is checked before each block, not only before each file: one
    file of 100 blocks at 0.2 seconds each would take 20 seconds."""
    client, _ = held
    monkeypatch.setattr(search, 'BLOCK_BYTES', 64)
    tree = search.gitrepo.Repo('library').work_dir
    with open(os.path.join(tree, 'slow.md'), 'wb') as file:
        file.write(b'x' * (search.BLOCK_BYTES * 100))
    real_read, reads = os.read, []

    def slow_read(fd, size):
        if size == search.BLOCK_BYTES:
            reads.append(fd)
            time.sleep(0.2)
        return real_read(fd, size)

    _timed(client)
    monkeypatch.setattr(os, 'read', slow_read)
    body, seconds = _timed(client)
    assert 4.5 < seconds < 7
    assert _is_error(body['documents'])
    assert body['decisions']['total'] == body['workItems']['total'] == 1
    done = len(reads)
    time.sleep(1)
    assert len(reads) == done  # no work goes on after the answer


def test_req08_two_statements_of_three_seconds_each_reach_the_work_item_limit(held, monkeypatch):
    client, other = held
    real_rows, finished = search._work_item_rows, []

    def slow_rows(whole, words, limit):
        with transaction.atomic(), connection.cursor() as cursor:
            for _ in range(2):
                search._limit_next_statement(limit)
                cursor.execute('SELECT pg_sleep(3)')
                finished.append(1)
        return real_rows(whole, words, limit)

    monkeypatch.setattr(search, '_work_item_rows', slow_rows)
    body, seconds = _timed(client)
    assert finished == [1]
    assert 4.5 < seconds < 7
    assert _active_queries(other) == []
    assert _is_error(body['decisions']) and _is_error(body['workItems'])
    assert body['documents']['total'] == 1


def test_req08_no_statement_starts_when_no_time_is_left(library, alice, monkeypatch):
    """A limit of 0 would be no limit to PostgreSQL."""
    monkeypatch.setattr(search, 'LIMIT_SECONDS', 0)
    with CaptureQueriesContext(connection) as captured:
        body = answer(alice, 'first')
    assert all(_is_error(group) for group in body.values())
    assert not [query for query in captured if 'FROM work_item' in query['sql'] or 'FROM "artifact"' in query['sql']]


def test_req08_a_file_that_cannot_be_read_gives_the_documents_group_its_error(library, alice, monkeypatch):
    new_item(displayName='first')
    write(library, 'closed.md', b'marmots')
    real_open = os.open

    def refuse(path, *args, **kwargs):
        if path == 'closed.md':
            raise PermissionError(13, 'Permission denied', path)
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(os, 'open', refuse)
    body = answer(alice, 'first')
    assert _is_error(body['documents'])  # though first.md matches by its path
    assert body['workItems']['total'] == 1


def test_req08_a_failed_query_gives_an_error_and_the_log_does_not_hold_the_searched_text(
        library, alice, monkeypatch, caplog):
    monkeypatch.setattr(search, '_WORK_ITEMS', 'SELECT %s, %s nonsense {name_holds_every_word} '
                                               '{body_holds_every_word} {decisions} {open_decisions} %s')
    with caplog.at_level(logging.DEBUG, logger='library.search'):
        body = answer(alice, 'marmots')
    assert _is_error(body['decisions']) and _is_error(body['workItems']) and body['documents'] == EMPTY
    assert 'marmots' not in str(body)
    assert 'ProgrammingError' in caplog.text and '_work_item_rows' in caplog.text
    assert 'marmots' not in caplog.text


def test_req08_the_answer_is_the_same_when_memory_is_down(library, alice, settings):
    new_item(displayName='marmots')
    write(library, 'note.md', b'marmots')
    before = answer(alice, 'marmots')
    settings.MEMORY_API_URL = settings.MEMORY_SEMANTICS_URL = 'http://127.0.0.1:1'
    assert answer(alice, 'marmots') == before
    assert before['documents']['total'] == 1


# --------------------------------------------------- REQ-09: access and logging

def test_req09_a_refused_caller_learns_nothing_of_a_match_and_no_row_is_written(library):
    new_item(displayName='marmots')
    refused = person('carol', permitted=False)
    token = issue(AGENT).token
    permitted = person('alice')
    AccessLog.objects.all().delete()
    answers = set()
    for text in ('marmots', 'nothing-holds-this'):
        for response in (refused.get(URL, {'q': text}), Client().get(URL, {'q': text}, headers=bearer(token))):
            _errors(response, 403)
            answers.add(response.content)
    assert len(answers) == 2  # one for each caller, whatever the text
    assert Client().get(URL, {'q': 'marmots'}).status_code == 401
    assert permitted.get(URL, {'q': 'm'}).status_code == 400
    assert permitted.delete(URL, headers={'X-CSRFToken': csrf(permitted)}).status_code == 405
    assert AccessLog.objects.count() == 0


def test_req09_each_answer_writes_one_row_without_the_searched_text(library, alice, monkeypatch):
    new_item(displayName='marmots')
    AccessLog.objects.all().delete()
    answer(alice, 'marmots')

    def fail(*args):
        raise OSError(5, 'Input/output error')

    monkeypatch.setattr(search, '_search_tree', fail)
    assert _is_error(answer(alice, 'marmots')['documents'])
    rows = list(AccessLog.objects.values())
    assert [(row['operation'], row['actor'], row['project'], row['work_item_id']) for row in rows] == [
        ('search', 'alice', None, None)] * 2
    assert 'marmots' not in str(rows)


def _outside(env, name: str):
    folder = env.tmp / 'outside'
    folder.mkdir(exist_ok=True)
    (folder / name).write_bytes(b'marmots')
    return folder


def test_req09_a_linked_folder_and_a_linked_file_find_nothing(lib, alice):
    import_folder(lib, {'tracked.md': b'plain', 'sub/inner.md': b'plain'}, folder='docs')
    outside = _outside(lib, 'inner.md')
    os.rename(lib.tree / 'docs' / 'sub', lib.tmp / 'sub-moved')
    (lib.tree / 'docs' / 'sub').symlink_to(outside, target_is_directory=True)
    (lib.tree / 'docs' / 'tracked.md').unlink()
    (lib.tree / 'docs' / 'tracked.md').symlink_to(outside / 'inner.md')
    for text in ('marmots', 'tracked', 'inner', str(record_for('docs/sub/inner.md').id)):
        assert files_found(alice, text) == [], text


def test_req09_a_linked_working_tree_finds_nothing(library, alice):
    outside = _outside(library, 'inner.md')
    os.rename(library.tree, library.work / 'moved')
    library.tree.symlink_to(outside, target_is_directory=True)
    assert files_found(alice, 'marmots') == []


@pytest.mark.parametrize('swap', ['link', 'pipe', 'socket', 'directory', 'gone'])
def test_req09_a_file_swapped_after_the_walk_saw_it_is_left_out(library, alice, monkeypatch, swap):
    outside = _outside(library, 'target.md')
    write(library, 'other.md', b'marmots')
    target = write(library, 'target.md', b'marmots')
    real = search._file_holds

    def swap_then_read(directory_fd, name, words, limit):
        if name == 'target.md':
            target.unlink()
            if swap == 'link':
                target.symlink_to(outside / 'target.md')
            elif swap == 'pipe':
                os.mkfifo(target)
            elif swap == 'socket':
                monkeypatch.chdir(target.parent)  # a socket's address has a short limit
                with socket.socket(socket.AF_UNIX) as server:
                    server.bind('target.md')
            elif swap == 'directory':
                target.mkdir()
        return real(directory_fd, name, words, limit)

    monkeypatch.setattr(search, '_file_holds', swap_then_read)
    assert files_found(alice, 'marmots') == [('library/other.md', 'text')]


def test_req09_a_folder_swapped_for_a_link_after_the_walk_saw_it_is_not_followed(library, alice, monkeypatch):
    outside = _outside(library, 'inner.md')
    write(library, 'sub/inner.md', b'plain')
    real = search._open_child_directory

    def swap_then_open(parent_fd, name):
        if name == 'sub':
            os.rename(library.tree / 'sub', library.tmp / 'sub-moved')
            (library.tree / 'sub').symlink_to(outside, target_is_directory=True)
        return real(parent_fd, name)

    monkeypatch.setattr(search, '_open_child_directory', swap_then_open)
    assert files_found(alice, 'marmots') == []
