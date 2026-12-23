"""
decision-records.md REQ-11 and REQ-12 — the HTTP read, its access log, and the
read-only admin. The reads go through Django's test client against the real
URLconf and views; the admin through a logged-in staff client.
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.test import Client

from tests.artifacts_support import give_second_factor

from workitems.models import (
    AccessLog, DecisionAccessLog, DecisionOption, DecisionPremise, DecisionRecord, DecisionWorkItem, OutboxEvent,
    WorkItem,
)

from tests.decision_support import (  # noqa: F401 - decision_db is a pytest fixture, used by name
    PROJECT, decision_db, decision_payload, new_work_item, send,
)


def _get(path, actor=None, **params):
    headers = {'HTTP_X_ACTOR': actor} if actor else {}
    return Client().get(path, params, **headers)


# --- REQ-11 -----------------------------------------------------------------

def test_req11_the_record_reads_back_whole_with_both_supersession_directions(decision_db):
    asked = new_work_item()
    first = decision_payload(workItemIds=[asked], sources=['s1', 's2'], decidedAt='2026-12-01T00:00:00+00:00')
    second = decision_payload(supersedes=first['id'], decidedAt='2026-12-02T00:00:00+00:00')
    send(first)
    send(second)

    response = _get(f'/decision-records/{first["id"]}', actor='alice')
    assert response.status_code == 200
    body = response.json()
    assert body['id'] == first['id'] and body['project'] == PROJECT
    assert body['menu_pick_number'] == 1 and body['chosen_option_number'] == 2
    assert body['reason'] == 'no reason given'
    assert [o['number'] for o in body['options']] == [1, 2, 3, 4]
    assert [p['kind'] for p in body['premises']] == ['constraint', 'choice']
    assert body['sources'] == ['s1', 's2']
    assert body['work_item_ids'] == [asked]
    assert body['superseded_by'] == [second['id']]
    assert body['supersedes'] is None
    assert _get(f'/decision-records/{second["id"]}').json()['supersedes'] == first['id']


def test_req11_the_list_filters_by_project_and_by_work_item_in_decided_at_order(decision_db):
    item, other_item = new_work_item(), new_work_item()
    late = decision_payload(workItemIds=[item], decidedAt='2026-12-05T00:00:00+00:00')
    early = decision_payload(workItemIds=[item], decidedAt='2026-12-01T00:00:00+00:00')
    elsewhere = decision_payload(workItemIds=[other_item])
    foreign = decision_payload()
    for payload in (late, early, elsewhere):
        send(payload)
    send(foreign, project='another-project')

    everything = _get('/decision-records').json()['decisionRecords']
    assert len(everything) == 4
    assert [r['decided_at'] for r in everything] == sorted(r['decided_at'] for r in everything)

    in_project = _get('/decision-records', project=PROJECT).json()['decisionRecords']
    assert {r['id'] for r in in_project} == {late['id'], early['id'], elsewhere['id']}

    for_item = _get('/decision-records', workItemId=item).json()['decisionRecords']
    assert [r['id'] for r in for_item] == [early['id'], late['id']]
    assert elsewhere['id'] not in {r['id'] for r in for_item}
    assert all(set(r) >= {'premises', 'options', 'sources', 'work_item_ids', 'supersedes', 'superseded_by'}
               for r in for_item), 'the same shape as the by-id read'


def test_req11_a_malformed_work_item_filter_is_a_client_error(decision_db):
    response = _get('/decision-records', workItemId='not-a-uuid')
    assert response.status_code == 400
    assert response.json()['error'] == 'VALIDATION_ERROR'


def test_req11_a_refused_list_read_is_still_recorded_in_decision_access_log(decision_db):
    before = DecisionAccessLog.objects.count()
    assert _get('/decision-records', actor='dave', workItemId='not-a-uuid').status_code == 400
    rows = list(DecisionAccessLog.objects.order_by('occurred_at'))[before:]
    assert [(r.operation, r.decision_id, r.actor) for r in rows] == [('listDecisionRecords', None, 'dave')]


def test_req11_an_unknown_id_is_404(decision_db):
    assert _get(f'/decision-records/{uuid.uuid4()}').status_code == 404
    assert _get('/decision-records/not-a-uuid').status_code == 404


def test_req11_every_read_is_in_decision_access_log_and_none_is_in_access_log_or_streams(
        decision_db, redis_client):
    payload = decision_payload()
    send(payload)
    access_before, outbox_before = AccessLog.objects.count(), OutboxEvent.objects.count()
    streams_before = sorted(redis_client.keys('*'))
    unknown = str(uuid.uuid4())

    assert _get(f'/decision-records/{payload["id"]}', actor='alice').status_code == 200
    assert _get(f'/decision-records/{unknown}', actor='bob').status_code == 404
    assert _get('/decision-records', actor='carol', project=PROJECT).status_code == 200
    assert _get('/decision-records').status_code == 200

    rows = list(DecisionAccessLog.objects.order_by('occurred_at'))
    assert [(r.operation, str(r.decision_id) if r.decision_id else None, r.actor) for r in rows] == [
        ('getDecisionRecord', payload['id'], 'alice'),
        ('getDecisionRecord', None, 'bob'),
        ('listDecisionRecords', None, 'carol'),
        ('listDecisionRecords', None, 'http-client'),
    ]
    assert AccessLog.objects.count() == access_before, "work-item access_log gained no row"
    assert OutboxEvent.objects.count() == outbox_before, 'no outbound event for a read'
    assert sorted(redis_client.keys('*')) == streams_before, 'Streams gained nothing'


def test_req11_there_is_no_synchronous_write_endpoint(decision_db):
    payload = decision_payload()
    client = Client()
    for method in ('post', 'put', 'patch', 'delete'):
        for path in ('/decision-records', f'/decision-records/{payload["id"]}'):
            assert getattr(client, method)(path, data='{}', content_type='application/json').status_code == 405
    assert DecisionRecord.objects.count() == 0


# --- REQ-12 -----------------------------------------------------------------

@pytest.fixture
def staff_with_view(decision_db):
    """A staff user holding only the view permission on the four tables."""
    user = get_user_model().objects.create_user('viewer', 'viewer@example.com', 'password123', is_staff=True)
    user.user_permissions.set(Permission.objects.filter(
        codename__in=['view_decisionrecord', 'view_decisionpremise', 'view_decisionoption',
                      'view_decisionworkitem']))
    give_second_factor(user)
    client = Client()
    assert client.login(username='viewer', password='password123')
    return client


def test_req12_the_record_its_premises_options_and_links_display(staff_with_view):
    item = WorkItem.objects.get(id=new_work_item(display_name='the open decision'))
    payload = decision_payload(workItemIds=[str(item.id)], question='Which store holds the record?')
    send(payload)

    listing = staff_with_view.get('/django-admin/workitems/decisionrecord/')
    assert listing.status_code == 200
    assert 'Which store holds the record?' in listing.content.decode()

    page = staff_with_view.get(f'/django-admin/workitems/decisionrecord/{payload["id"]}/change/')
    assert page.status_code == 200, 'Django serves a read-only page at /change/ with view permission'
    html = page.content.decode()
    for text in ('The record lives in Core', 'Options are rows', 'Rows in Core', 'A JSON blob',
                 'A file per record', 'Need more info', 'the open decision'):
        assert text in html, f'{text!r} not shown'
    assert '<form' in html and 'name="_save"' not in html, 'no save button: the page is read-only'
    assert 'name="question"' not in html and 'name="reason"' not in html, 'no editable field'


def test_req12_no_add_form_no_change_save_and_no_delete_action(staff_with_view):
    payload = decision_payload()
    send(payload)
    assert staff_with_view.get('/django-admin/workitems/decisionrecord/add/').status_code == 403
    assert staff_with_view.get(f'/django-admin/workitems/decisionrecord/{payload["id"]}/delete/').status_code == 403
    listing = staff_with_view.get('/django-admin/workitems/decisionrecord/').content.decode()
    assert 'delete_selected' not in listing, 'no delete action offered'


def test_req12_a_direct_post_to_each_is_refused_and_changes_nothing(decision_db):
    """Even a superuser, who holds every permission, is refused: the
    registration itself denies add, change and delete."""
    give_second_factor(get_user_model().objects.create_superuser('root', 'root@example.com', 'password123'))
    client = Client()
    assert client.login(username='root', password='password123')
    payload = decision_payload()
    send(payload)
    rid = payload['id']

    assert client.post('/django-admin/workitems/decisionrecord/add/', {'question': 'x'}).status_code == 403
    assert client.post(f'/django-admin/workitems/decisionrecord/{rid}/change/', {'reason': 'tampered'}).status_code == 403
    assert client.post(f'/django-admin/workitems/decisionrecord/{rid}/delete/', {'post': 'yes'}).status_code == 403
    bulk = client.post('/django-admin/workitems/decisionrecord/',
                       {'action': 'delete_selected', '_selected_action': [rid], 'post': 'yes'})
    assert bulk.status_code == 200, "the changelist re-renders: delete_selected is not an available action, so nothing runs"
    assert DecisionRecord.objects.filter(id=rid).exists()
    assert DecisionRecord.objects.get(id=rid).reason == 'no reason given'
    assert (DecisionPremise.objects.count(), DecisionOption.objects.count(),
            DecisionWorkItem.objects.count()) == (2, 4, 0)


def test_req12_the_rows_are_not_editable_inline_either(decision_db):
    from django.contrib import admin
    from workitems.admin import DecisionRecordAdmin
    model_admin = DecisionRecordAdmin(DecisionRecord, admin.site)
    assert type(model_admin).__mro__[1] is admin.ModelAdmin, 'a plain admin.ModelAdmin'
    assert not model_admin.has_add_permission(None)
    assert not model_admin.has_change_permission(None)
    assert not model_admin.has_delete_permission(None)
    for inline_class in model_admin.inlines:
        inline = inline_class(DecisionRecord, admin.site)
        assert not inline.has_add_permission(None)
        assert not inline.has_change_permission(None)
        assert not inline.has_delete_permission(None)


def test_req06_the_admin_delete_of_a_linked_work_item_is_refused(decision_db):
    """REQ-06's last Acceptance clause through the admin's own delete (admin.py
    `delete_model`): the work item has no history, so only the PROTECT foreign
    key is in the way."""
    give_second_factor(get_user_model().objects.create_superuser('root', 'root@example.com', 'password123'))
    client = Client()
    assert client.login(username='root', password='password123')
    item = WorkItem.objects.create(id=uuid.uuid4(), project=PROJECT, type='task', display_name='bare',
                                   status='proposed')
    send(decision_payload(workItemIds=[str(item.id)]))

    page = client.get(f'/django-admin/workitems/workitem/{item.id}/delete/')
    assert 'protected' in page.content.decode().lower() or 'cannot delete' in page.content.decode().lower()
    client.post(f'/django-admin/workitems/workitem/{item.id}/delete/', {'post': 'yes'})
    assert WorkItem.objects.filter(id=item.id).exists()
