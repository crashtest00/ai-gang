"""
Dispatch Admission REQ-12 — in-flight and held work can be listed.

The admin page at /django-admin/workitems/workitem/admission/?project=<p>
reads ScrumMaster's flight and hold records from Redis and the items from
Core. These tests never reach a Redis server: `redis_client.get_client` is
replaced with a stand-in that answers MGET from a dict (or fails as an
unreachable Redis does), and records every call so the tests can show that
the page only reads.
"""

from __future__ import annotations

import json
import uuid

import pytest
import redis
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from tests.artifacts_support import give_second_factor

from workitems import admin as admin_module, redis_client
from workitems.models import WorkItem

PROJECT = 'Admission-Page-Project'
NORMALIZED = 'admission-page-project'
PAGE = '/django-admin/workitems/workitem/admission/'
FLIGHTS_KEY = f'vertair:dispatch:flights:{NORMALIZED}'
HOLDS_KEY = f'vertair:dispatch:holds:{NORMALIZED}'


class StandInRedis:
    """Answers the page's MGET from `values`, a key -> JSON-string dict. Any
    command other than MGET would be an attribute error, so a write the page
    made would fail the test rather than pass unseen."""

    def __init__(self, values=None):
        self.values = dict(values or {})
        self.calls = []

    def set_records(self, key, records):
        self.values[key] = json.dumps(records)

    def mget(self, keys):
        self.calls.append(('mget', list(keys)))
        return [self.values.get(k) for k in keys]


class UnreachableRedis:
    def mget(self, keys):
        raise redis.ConnectionError('Error 111 connecting to redis:6379. Connection refused.')


@pytest.fixture
def stand_in(monkeypatch):
    fake = StandInRedis()
    monkeypatch.setattr(redis_client, 'get_client', lambda: fake)
    return fake


def _client_for(username, *, superuser=False, staff=True, perms=()):
    User = get_user_model()
    if superuser:
        user = User.objects.create_superuser(username, f'{username}@example.com', 'password123')
    else:
        user = User.objects.create_user(username, f'{username}@example.com', 'password123', is_staff=staff)
        for codename in perms:
            user.user_permissions.add(Permission.objects.get(codename=codename, content_type__app_label='workitems'))
    give_second_factor(user)
    client = Client()
    assert client.login(username=username, password='password123')
    return client


def _item(display_name, *, status='ready', agent=None, priority=2, files=None, services=None):
    return WorkItem.objects.create(
        id=uuid.uuid4(), project=NORMALIZED, type='task', display_name=display_name, status=status,
        assignee_agent_id=agent, priority=priority, writes_files=files, writes_services=services,
    )


def _flight(item_id, admitted_at='2026-12-25T01:00:00.000Z'):
    return {
        'workItemId': str(item_id), 'dispatchId': f'dispatch-{item_id}', 'admittedAt': admitted_at,
        'publishedAt': admitted_at, 'writer': True, 'fromReview': False, 'statusRowId': None,
    }


def _hold(item_id, reasons, first_held_at='2026-12-25T01:05:00.000Z'):
    return {
        'workItemId': str(item_id), 'status': 'ready', 'path': 'arrival', 'dispatchId': f'dispatch-{item_id}',
        'evidence': None, 'firstHeldAt': first_held_at, 'reasons': reasons, 'commentedFor': [],
        'repairBuildUrl': None,
    }


def _overlap(waits_for, files=(), services=(), text='it overlaps the item in flight'):
    return {
        'kind': 'overlap', 'workItemId': str(waits_for), 'text': text,
        'files': [{'held': h, 'inFlight': f} for h, f in files], 'services': list(services), 'undeclared': [],
    }


def _page(client, project=PROJECT):
    return client.get(PAGE, {'project': project})


# ---------------------------------------------------------------------------
# Acceptance: A in flight, B and E held; then B released.
# ---------------------------------------------------------------------------

def test_page_lists_a_in_flight_and_b_and_e_held_with_what_they_wait_for(clean_db, stand_in):
    a = _item('Item A', status='in-progress', agent='backend-agent', files=['src/a.js', 'src/shared/*.js'],
              services=['api'])
    b = _item('Item B', priority=1, files=['src/a.js'])
    e = _item('Item E', priority=3, services=['api'])
    stand_in.set_records(FLIGHTS_KEY, {str(a.id): _flight(a.id, '2026-12-25T01:00:00.000Z')})
    stand_in.set_records(HOLDS_KEY, {
        str(b.id): _hold(b.id, [_overlap(a.id, files=[('src/a.js', 'src/a.js')])], '2026-12-25T01:02:00.000Z'),
        str(e.id): _hold(e.id, [_overlap(a.id, services=['api'], text='it shares the service api')],
                         '2026-12-25T01:03:00.000Z'),
    })

    resp = _page(_client_for('owner', superuser=True))
    assert resp.status_code == 200
    ctx = resp.context

    assert ctx['project'] == NORMALIZED
    assert ctx['unreadable'] is False
    [flight] = ctx['flights']
    assert flight['id'] == str(a.id)
    assert flight['item'].status == 'in-progress'
    assert flight['item'].assignee_agent_id == 'backend-agent'
    assert flight['admitted_at'] == '2026-12-25T01:00:00.000Z'
    assert flight['writes_files'] == ['src/a.js', 'src/shared/*.js']
    assert flight['writes_services'] == ['api']

    held = {row['id']: row for row in ctx['holds']}
    assert set(held) == {str(b.id), str(e.id)}
    assert held[str(b.id)]['priority'] == 1
    assert held[str(b.id)]['first_held_at'] == '2026-12-25T01:02:00.000Z'
    [b_reason] = held[str(b.id)]['reasons']
    assert b_reason['kind'] == 'overlap'
    assert b_reason['waits_for']['id'] == str(a.id)
    assert b_reason['files'] == [{'held': 'src/a.js', 'in_flight': 'src/a.js'}]
    [e_reason] = held[str(e.id)]['reasons']
    assert e_reason['waits_for']['item'].display_name == 'Item A'
    assert e_reason['services'] == ['api']
    assert held[str(e.id)]['priority'] == 3

    html = resp.content.decode()
    for text in ('Item A', 'Item B', 'Item E', 'backend-agent', 'src/shared/*.js', '2026-12-25T01:02:00.000Z',
                 'it shares the service api', str(a.id), str(b.id), str(e.id)):
        assert text in html

    # The page read the two keys, in the normalized project's name, and nothing else.
    assert stand_in.calls == [('mget', [FLIGHTS_KEY, HOLDS_KEY])]


def test_after_b_is_released_the_next_load_shows_b_in_flight(clean_db, stand_in):
    a = _item('Item A', status='in-progress', files=['src/a.js'])
    b = _item('Item B', files=['src/a.js'])
    stand_in.set_records(FLIGHTS_KEY, {str(a.id): _flight(a.id)})
    stand_in.set_records(HOLDS_KEY, {str(b.id): _hold(b.id, [_overlap(a.id, files=[('src/a.js', 'src/a.js')])])})
    client = _client_for('operator', superuser=True)

    first = _page(client).context
    assert [r['id'] for r in first['holds']] == [str(b.id)]

    # A finishes, ScrumMaster releases B: A's flight is gone, B's is new.
    a.status = 'done'
    a.save(update_fields=['status'])
    stand_in.set_records(FLIGHTS_KEY, {str(b.id): _flight(b.id, '2026-12-25T02:00:00.000Z')})
    stand_in.set_records(HOLDS_KEY, {})

    second = _page(client).context
    assert [r['id'] for r in second['flights']] == [str(b.id)]
    assert second['holds'] == []


# ---------------------------------------------------------------------------
# Access: the admin site's login and the work item view permission.
# ---------------------------------------------------------------------------

def test_a_person_not_logged_in_is_refused(clean_db, stand_in):
    resp = Client().get(PAGE, {'project': PROJECT})
    assert resp.status_code == 302
    assert '/login/' in resp['Location']
    assert stand_in.calls == []


def test_a_staff_member_without_the_view_permission_is_refused(clean_db, stand_in):
    resp = _page(_client_for('no-view', perms=()))
    assert resp.status_code == 403
    assert stand_in.calls == []


def test_a_logged_in_person_who_is_not_staff_is_refused(clean_db, stand_in):
    resp = _page(_client_for('not-staff', staff=False, perms=('view_workitem',)))
    assert resp.status_code == 302
    assert '/login/' in resp['Location']
    assert stand_in.calls == []


def test_a_staff_member_with_the_view_permission_sees_the_page(clean_db, stand_in):
    resp = _page(_client_for('viewer', perms=('view_workitem',)))
    assert resp.status_code == 200


# ---------------------------------------------------------------------------
# Points to get right
# ---------------------------------------------------------------------------

def test_an_item_with_no_declared_files_says_so(clean_db, stand_in):
    a = _item('Empty set', status='in-progress', files=[])
    n = _item('Null set', status='in-progress', files=None)
    stand_in.set_records(FLIGHTS_KEY, {str(a.id): _flight(a.id), str(n.id): _flight(n.id)})

    resp = _page(_client_for('owner', superuser=True))
    assert [r['writes_files'] for r in resp.context['flights']] == [[], []]
    assert resp.content.decode().count('It declares no files.') == 2


def test_records_naming_a_missing_or_finished_item_show_the_id_and_say_so(clean_db, stand_in):
    gone = uuid.uuid4()
    finished = _item('Finished one', status='done')
    stand_in.set_records(FLIGHTS_KEY, {
        str(gone): _flight(gone, '2026-12-25T01:00:00.000Z'),
        str(finished.id): _flight(finished.id, '2026-12-25T01:01:00.000Z'),
    })
    held = uuid.uuid4()
    stand_in.set_records(HOLDS_KEY, {str(held): _hold(held, [
        {'kind': 'blocker', 'workItemId': str(gone), 'status': None, 'text': 'it is blocked by a missing item'},
    ])})

    resp = _page(_client_for('owner', superuser=True))
    assert resp.status_code == 200
    gone_row, finished_row = resp.context['flights']
    assert gone_row['id'] == str(gone) and gone_row['missing'] is True
    assert finished_row['finished'] is True and finished_row['missing'] is False
    [hold] = resp.context['holds']
    assert hold['missing'] is True and hold['priority'] is None
    assert hold['reasons'][0]['waits_for']['missing'] is True

    html = resp.content.decode()
    assert str(gone) in html and str(held) in html
    assert 'Core has no such item.' in html
    assert 'It has finished (done); the record stays until the next offer of held work, within five minutes, removes it.' in html


def test_a_record_id_that_is_not_a_uuid_does_not_fail_the_page(clean_db, stand_in):
    stand_in.set_records(FLIGHTS_KEY, {'not-a-uuid': _flight('not-a-uuid')})
    resp = _page(_client_for('owner', superuser=True))
    assert resp.status_code == 200
    assert resp.context['flights'][0]['missing'] is True
    assert 'not-a-uuid' in resp.content.decode()


def test_missing_keys_are_empty_lists(clean_db, stand_in):
    resp = _page(_client_for('owner', superuser=True))
    assert resp.status_code == 200
    assert resp.context['unreadable'] is False
    assert resp.context['flights'] == [] and resp.context['holds'] == []
    html = resp.content.decode()
    assert 'Nothing is in flight.' in html and 'Nothing is held.' in html


def test_when_redis_does_not_answer_the_page_says_the_records_cannot_be_read(clean_db, monkeypatch):
    monkeypatch.setattr(redis_client, 'get_client', lambda: UnreachableRedis())
    resp = _page(_client_for('owner', superuser=True))
    assert resp.status_code == 200
    assert resp.context['unreadable'] is True
    html = resp.content.decode()
    assert 'cannot be read' in html
    assert 'Nothing is in flight.' not in html and 'Nothing is held.' not in html


def test_a_value_that_is_not_the_record_format_is_unreadable_not_empty(clean_db, stand_in):
    stand_in.values[FLIGHTS_KEY] = '{not json'
    resp = _page(_client_for('owner', superuser=True))
    assert resp.context['unreadable'] is True
    assert 'Nothing is in flight.' not in resp.content.decode()


def test_items_load_in_one_query_however_many_records(clean_db, stand_in):
    flights = [_item(f'Flight {i}', status='in-progress') for i in range(4)]
    holds = [_item(f'Hold {i}') for i in range(3)]
    stand_in.set_records(FLIGHTS_KEY, {str(i.id): _flight(i.id) for i in flights})
    stand_in.set_records(HOLDS_KEY, {
        str(h.id): _hold(h.id, [_overlap(flights[n].id)]) for n, h in enumerate(holds)
    })
    client = _client_for('owner', superuser=True)

    with CaptureQueriesContext(connection) as captured:
        resp = _page(client)
    assert resp.status_code == 200
    by_id = [q['sql'] for q in captured.captured_queries if '"work_item"."id" IN' in q['sql']]
    assert len(by_id) == 1, by_id
    assert len(resp.context['flights']) == 4 and len(resp.context['holds']) == 3


def test_every_text_from_a_record_is_escaped(clean_db, stand_in):
    a = _item('Item A', status='in-progress', files=['<b>src</b>.js'])
    held = _item('Held')
    payload = '<script>alert(1)</script>'
    stand_in.set_records(FLIGHTS_KEY, {str(a.id): _flight(a.id, payload)})
    stand_in.set_records(HOLDS_KEY, {str(held.id): _hold(held.id, [
        {**_overlap(a.id, files=[(payload, payload)], services=[payload], text=payload), 'undeclared': [payload]},
        {'kind': 'repair', 'workItemId': str(a.id), 'text': payload, 'buildUrl': 'javascript:alert(1)'},
    ], first_held_at=payload)})

    html = _page(_client_for('owner', superuser=True)).content.decode()
    assert payload not in html
    assert '&lt;script&gt;alert(1)&lt;/script&gt;' in html
    assert '<b>src</b>' not in html
    assert 'href="javascript:' not in html


def test_the_project_name_is_normalized_as_stream_names_are(clean_db, stand_in):
    resp = _page(_client_for('owner', superuser=True), project='  Admission-PAGE-Project ')
    assert resp.context['project'] == NORMALIZED
    assert stand_in.calls == [('mget', [FLIGHTS_KEY, HOLDS_KEY])]
    assert admin_module.admission_flights_key(PROJECT) == FLIGHTS_KEY
    assert admin_module.admission_holds_key(PROJECT) == HOLDS_KEY


def test_the_page_changes_nothing_in_core(clean_db, stand_in):
    a = _item('Item A', status='in-progress')
    stand_in.set_records(FLIGHTS_KEY, {str(a.id): _flight(a.id)})
    before = list(WorkItem.objects.order_by('id').values())
    with CaptureQueriesContext(connection) as captured:
        _page(_client_for('owner', superuser=True))
    assert list(WorkItem.objects.order_by('id').values()) == before
    writes = [q['sql'] for q in captured.captured_queries
              if q['sql'].lstrip().upper().startswith(('INSERT', 'UPDATE', 'DELETE'))
              and 'work_item' in q['sql']]
    assert writes == []


def test_without_a_project_the_page_offers_a_choice_and_reads_nothing(clean_db, stand_in):
    _item('Some item')
    resp = _client_for('owner', superuser=True).get(PAGE)
    assert resp.status_code == 200
    assert resp.context['project'] is None
    assert NORMALIZED in resp.context['projects']
    assert stand_in.calls == []


def test_the_work_item_list_links_to_the_page_for_each_project(clean_db, stand_in):
    _item('Some item')
    resp = _client_for('owner', superuser=True).get('/django-admin/workitems/workitem/')
    assert resp.status_code == 200
    html = resp.content.decode()
    assert f'{PAGE}?project={NORMALIZED}' in html
    assert stand_in.calls == []
