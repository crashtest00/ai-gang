"""
decision-records.md REQ-07, REQ-08 and REQ-10 — the one write path, its
idempotency and append-only guarantee, and its outbound event.

The stream tests run the project's real command consumer
(``create_command_consumer``) against the real Redis; the relay tests run the
real ``relay_once``; the append-only tests issue the eight statements against
the real PostgreSQL trigger.
"""

from __future__ import annotations

import ast
import inspect
import json
import re
import uuid
from pathlib import Path

import pytest
from django.db import connection
from django.db.utils import Error as DjangoDbError

from workitems import store
from workitems.command_consumer import PERMANENT_REJECTION_CODES, create_command_consumer
from workitems.models import DecisionOption, DecisionPremise, DecisionRecord, DecisionWorkItem, OutboxEvent
from workitems.relay import relay_once
from workitems.stream_topology import command_stream_name, event_stream_name
from workitems.streams import dead_letter_stream_name

from tests.decision_support import (  # noqa: F401 - decision_db is a pytest fixture, used by name
    PROJECT, decision_db, decision_outbox_rows, decision_payload, decision_rows_total, new_work_item,
    publish_decision, send, stored_ids, without,
)
from tests.wait_support import wait_for

CORE_DIR = Path(__file__).resolve().parent.parent


def _dead_letters(redis_client) -> int:
    return redis_client.xlen(dead_letter_stream_name(command_stream_name(PROJECT)))


@pytest.fixture
def consumer(decision_db, redis_client, redis_factory):
    running = create_command_consumer(redis_factory, PROJECT, consumer_name='decision-test')
    running.start()
    try:
        yield running
    finally:
        running.stop()


# --- REQ-07: the command stream is the write path ----------------------------

def test_req07_a_valid_command_on_the_stream_stores_a_record_readable_through_the_service(consumer, redis_client):
    payload = decision_payload(workItemIds=[new_work_item()])
    publish_decision(redis_client, payload)
    wait_for(lambda: payload['id'] in stored_ids(),
             expected=f'the recordDecision command to be applied — record {payload["id"]} stored',
             observed=lambda: f'stored ids: {sorted(stored_ids())}')
    view = store.get_decision_record(payload['id'], actor='tester')
    assert view['question'] == payload['question']
    assert _dead_letters(redis_client) == 0


def _options(number_one=1, what_happens_one='Rows in Core', cost_one='One migration'):
    return [
        {'number': number_one, 'whatHappens': what_happens_one, 'example': 'decision_option', 'cost': cost_one},
        {'number': 2, 'whatHappens': 'A JSON blob', 'example': 'options column', 'cost': 'Options not addressable'},
        {'number': 3, 'whatHappens': 'A file per record', 'cost': 'A second store'},
        {'number': 4, 'whatHappens': 'Need more info'},
    ]


_FAILURES = [
    ('a blank question', {'question': ' '}),
    ('a blank background', {'background': ''}),
    ('a blank decidedBy', {'decidedBy': ''}),
    ('a decidedAt with no zone', {'decidedAt': '2026-12-10T15:30:00'}),
    ('a blank actor', {'actor': ''}),
    ('one option besides Need more info',
     {'options': [{'number': 1, 'whatHappens': 'a', 'cost': 'c'}, {'number': 2, 'whatHappens': 'Need more info'}],
      'menuPick': 1, 'chosen': 1}),
    ('a duplicate option number',
     {'options': [{'number': 1, 'whatHappens': 'a', 'cost': 'c'}, {'number': 1, 'whatHappens': 'b', 'cost': 'c'}]}),
    ('a premise of kind maybe', {'premises': [{'statement': 's', 'kind': 'maybe'}]}),
    ('a constraint with no binding', {'premises': [{'statement': 's', 'kind': 'constraint'}]}),
    ('choosing Need more info', {'chosen': 4}),
    ('picking Need more info', {'menuPick': 4}),
    ('a chosen number no option has', {'chosen': 9}),
    ('an absent pick', {'menuPick': None}),
    ('an option numbered 0', {'options': _options(number_one=0)}),
    ('an option with a blank whatHappens', {'options': _options(what_happens_one=' ')}),
    ('an option with a blank cost', {'options': _options(cost_one='  ')}),
    ('a premise with a blank statement', {'premises': [{'statement': ' ', 'kind': 'choice'}]}),
    ('a source that is not a string', {'sources': ['strategy/v8.0/PRD.md', 7]}),
    ('a work item linked twice', lambda: {'workItemIds': [(item := new_work_item()), item]}),
    ('a link to no work item', {'workItemIds': [str(uuid.uuid4())]}),
    ('a pointer to no record', {'supersedes': str(uuid.uuid4())}),
]


def test_req07_each_validation_failure_is_dead_lettered_once_without_retry_and_stores_nothing(
        consumer, redis_client):
    assert 'VALIDATION_ERROR' in PERMANENT_REJECTION_CODES
    for count, (label, overrides) in enumerate(_FAILURES, start=1):
        if callable(overrides):  # a failure that needs rows written first (a real work item)
            overrides = overrides()
        payload = decision_payload(**overrides)
        if overrides.get('menuPick', 1) is None:
            payload.pop('menuPick')
        publish_decision(redis_client, payload)
        wait_for(lambda: _dead_letters(redis_client) == count,
                 expected=f'{label} to be dead-lettered — {count} entries on the dead-letter stream',
                 observed=lambda: f'{_dead_letters(redis_client)} dead-letter entries')
    assert decision_rows_total() == 0, 'no refusal stored anything'
    assert not decision_outbox_rows()
    entries = redis_client.xrange(dead_letter_stream_name(command_stream_name(PROJECT)), '-', '+')
    assert {json.loads(fields['data'])['attempts'] for _id, fields in entries} == {1}, 'dead-lettered at once'


def test_req07_the_command_never_consults_the_write_gate(decision_db, monkeypatch):
    """A decision record exists only in Core, so no project mode decides
    whether it is written: the write gate is never asked."""
    from workitems import write_gate

    def refuse(*args, **kwargs):
        raise AssertionError('write_gate.route must not be consulted for a decision record')

    monkeypatch.setattr(write_gate, 'route', refuse)
    monkeypatch.setattr(write_gate, 'assert_gated_write_allowed', refuse, raising=False)
    payload = decision_payload()
    send(payload)
    assert DecisionRecord.objects.filter(id=payload['id']).exists()


def test_req07_search_finds_one_creator_of_a_record_one_caller_of_it_and_no_write_route(decision_db):
    """The search REQ-07's acceptance asks for, over Core's source outside
    ``services/core/tests/`` (I-45) and outside the migrations."""
    sources = {}
    for path in sorted(CORE_DIR.rglob('*.py')):
        relative = path.relative_to(CORE_DIR)
        if relative.parts[0] in ('tests', '.venv', 'staticfiles') or 'migrations' in relative.parts:
            continue
        sources[str(relative)] = path.read_text()

    def hits(pattern):
        return sorted(name for name, text in sources.items() if re.search(pattern, text))

    # The only code that creates a record row: the store function.
    assert hits(r'DecisionRecord\.objects\.(create|bulk_create|get_or_create|update_or_create)\(') == \
        ['workitems/store.py']
    assert hits(r'(?<!class )\bDecisionRecord\(') == []
    assert sources['workitems/store.py'].count('DecisionRecord.objects.create(') == 1
    # The only caller of that function is the command's handler.
    assert hits(r'\brecord_decision\(') == ['workitems/command_consumer.py', 'workitems/store.py']
    assert len(re.findall(r'store\.record_decision\(', sources['workitems/command_consumer.py'])) == 1
    # The three child tables and the outbox event are written in that function alone.
    for model in ('DecisionPremise', 'DecisionOption', 'DecisionWorkItem'):
        assert hits(rf'{model}\.objects\.(create|bulk_create)\(') == ['workitems/store.py']

    # No HTTP route writes a record: every decision view is a GET-only view,
    # and the routes are the two reads.
    from workitems import urls, views
    decision_routes = [str(p.pattern) for p in urls.urlpatterns if 'decision' in str(p.pattern)]
    assert decision_routes == ['decision-records', 'decision-records/<str:decision_id>']
    for view in (views.get_decision_record, views.list_decision_records):
        assert 'GET' in inspect.getsource(view).split('def ')[0]
        assert 'POST' not in inspect.getsource(view).split('def ')[0]
        assert 'store.record_decision' not in inspect.getsource(view)

    # The function takes no origin and neither reads one nor calls write_gate.
    signature = inspect.signature(store.record_decision)
    assert 'origin' not in signature.parameters
    body = ast.parse(inspect.getsource(store.record_decision))
    names = {n.id for n in ast.walk(body) if isinstance(n, ast.Name)} | \
            {n.attr for n in ast.walk(body) if isinstance(n, ast.Attribute)}
    assert 'origin' not in names and 'write_gate' not in names and 'route' not in names

    # The admin offers no write of it.
    from django.contrib import admin
    from workitems.admin import DecisionRecordAdmin
    assert type(admin.site._registry[DecisionRecord]) is DecisionRecordAdmin
    assert not hasattr(DecisionRecordAdmin, 'save_model') or DecisionRecordAdmin.save_model is admin.ModelAdmin.save_model


def test_req07_an_unknown_decision_command_name_is_still_an_unknown_command(decision_db):
    with pytest.raises(ValueError, match='unknown command'):
        send({**decision_payload(), 'command': 'recordDecisions'})


# --- REQ-08: idempotent, and append-only ------------------------------------

def test_req08_the_same_command_twice_is_one_record_one_outbox_row_and_no_error(consumer, redis_client):
    payload = decision_payload()
    publish_decision(redis_client, payload)
    wait_for(lambda: payload['id'] in stored_ids(), expected='the first command applied',
             observed=lambda: f'stored: {sorted(stored_ids())}')
    publish_decision(redis_client, payload)  # a fresh messageId, as publishCommand mints on each relay
    wait_for(lambda: redis_client.xinfo_groups(command_stream_name(PROJECT))[0]['lag'] == 0
             and redis_client.xinfo_groups(command_stream_name(PROJECT))[0]['pending'] == 0,
             expected='both commands acknowledged',
             observed=lambda: str(redis_client.xinfo_groups(command_stream_name(PROJECT))))
    assert DecisionRecord.objects.count() == 1
    assert len(decision_outbox_rows()) == 1
    assert _dead_letters(redis_client) == 0


def test_req08_a_conflicting_redelivery_is_dead_lettered_and_leaves_the_record_byte_for_byte(
        consumer, redis_client):
    payload = decision_payload()
    publish_decision(redis_client, payload)
    wait_for(lambda: payload['id'] in stored_ids(), expected='the first command applied',
             observed=lambda: f'stored: {sorted(stored_ids())}')
    before = _snapshot(payload['id'])

    changed = decision_payload(id=payload['id'])
    changed['options'][1]['whatHappens'] = 'A different second option'
    publish_decision(redis_client, changed)
    wait_for(lambda: _dead_letters(redis_client) == 1, expected='the conflicting command dead-lettered',
             observed=lambda: f'{_dead_letters(redis_client)} dead-letter entries')
    assert _snapshot(payload['id']) == before
    assert len(decision_outbox_rows()) == 1


def _snapshot(record_id):
    view = store.get_decision_record(record_id, actor='tester')
    rows = [(r.id, r.number, r.what_happens, r.example, r.cost) for r in
            DecisionOption.objects.filter(record_id=record_id).order_by('number')]
    return view, rows


def test_req08_a_different_actor_and_a_later_time_is_still_a_retry(decision_db):
    payload = decision_payload()
    first = send(payload)
    second = send({**payload, 'actor': 'another-agent'})
    assert (first['deduped'], second['deduped']) == (False, True)
    assert second['recorded_by'] == 'pm-agent', 'the stored record is returned, not rewritten'
    assert second['recorded_at'] == first['recorded_at']
    assert len(decision_outbox_rows()) == 1


def test_req08_identical_means_every_content_field_the_requirement_lists(decision_db):
    """Each field of REQ-08's list, changed on its own, makes the redelivery
    a conflict; the reason is compared after its default."""
    item, other_item = new_work_item(), new_work_item()
    superseded = decision_payload()
    send(superseded)
    base = decision_payload(reason='because', workItemIds=[item], supersedes=superseded['id'],
                            sources=['a', 'b'])
    send(base)

    def variant(**overrides):
        return {**base, **overrides}

    def options_with(index, key, value):
        options = [dict(o) for o in base['options']]
        options[index][key] = value
        return options

    for label, changed in {
        'question': variant(question='other'), 'background': variant(background='other'),
        'menuPick': variant(menuPick=3), 'chosen': variant(chosen=3), 'reason': variant(reason='other'),
        'decidedBy': variant(decidedBy='other'), 'decidedAt': variant(decidedAt='2026-12-11T15:30:00+00:00'),
        'sources': variant(sources=['b', 'a']), 'supersedes': variant(supersedes=None),
        'premises': variant(premises=base['premises'][:1]),
        'option text': variant(options=options_with(0, 'whatHappens', 'other')),
        'option example': variant(options=options_with(0, 'example', 'other')),
        'option cost': variant(options=options_with(0, 'cost', 'other')),
        'work items': variant(workItemIds=[item, other_item]),
    }.items():
        with pytest.raises(store.ValidationError, match='different content'):
            send(changed)
    assert len(decision_outbox_rows()) == 2, 'the two accepted writes only'

    defaulted = decision_payload(reason='')
    send(defaulted)
    assert send({**defaulted, 'reason': None})['deduped'] is True, "a blank and an absent reason both default"
    send(variant(decidedAt='2026-12-10T10:30:00-05:00', workItemIds=[item]))  # the same instant, another zone


def test_req08_the_same_instant_in_another_zone_is_identical(decision_db):
    payload = decision_payload(decidedAt='2026-12-10T15:30:00+00:00')
    send(payload)
    assert send({**payload, 'decidedAt': '2026-12-10T10:30:00-05:00'})['deduped'] is True


@pytest.fixture
def stored_with_every_row(decision_db):
    item = new_work_item()
    payload = decision_payload(workItemIds=[item])
    send(payload)
    return payload['id']


def _refused_statement(sql, params):
    with pytest.raises(DjangoDbError, match='append-only'):
        with connection.cursor() as cursor:
            cursor.execute(sql, params)


def test_req08_an_update_against_a_record_a_premise_an_option_and_a_link_is_refused(stored_with_every_row):
    rid = stored_with_every_row
    _refused_statement('UPDATE decision_record SET reason = %s WHERE id = %s', ['tampered', rid])
    _refused_statement('UPDATE decision_premise SET statement = %s WHERE record_id = %s', ['tampered', rid])
    _refused_statement('UPDATE decision_option SET what_happens = %s WHERE record_id = %s', ['tampered', rid])
    _refused_statement('UPDATE decision_work_item SET work_item_id = work_item_id WHERE record_id = %s', [rid])
    assert DecisionRecord.objects.get(id=rid).reason == 'no reason given'


def test_req08_a_delete_against_a_record_a_premise_an_option_and_a_link_is_refused(stored_with_every_row):
    rid = stored_with_every_row
    _refused_statement('DELETE FROM decision_work_item WHERE record_id = %s', [rid])
    _refused_statement('DELETE FROM decision_option WHERE record_id = %s', [rid])
    _refused_statement('DELETE FROM decision_premise WHERE record_id = %s', [rid])
    _refused_statement('DELETE FROM decision_record WHERE id = %s', [rid])
    assert (DecisionRecord.objects.count(), DecisionPremise.objects.count(), DecisionOption.objects.count(),
            DecisionWorkItem.objects.count()) == (1, 2, 4, 1)


def test_req08_the_orm_cannot_update_or_delete_either(stored_with_every_row):
    record = DecisionRecord.objects.get(id=stored_with_every_row)
    record.reason = 'tampered'
    with pytest.raises(DjangoDbError, match='append-only'):
        record.save()
    with pytest.raises(DjangoDbError, match='append-only'):
        DecisionOption.objects.filter(record=record).update(cost='tampered')
    assert DecisionRecord.objects.get(id=record.id).reason == 'no reason given'


def test_req08_each_of_the_four_tables_carries_the_trigger(decision_db):
    with connection.cursor() as cursor:
        cursor.execute("SELECT c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid "
                       "WHERE t.tgname LIKE %s AND NOT t.tgisinternal ORDER BY c.relname", ['%_append_only'])
        tables = [row[0] for row in cursor.fetchall()]
    assert {'decision_record', 'decision_premise', 'decision_option', 'decision_work_item'} <= set(tables)


# --- REQ-10: every accepted write publishes one outbound event ----------------

def test_req10_each_accepted_write_writes_one_outbox_row_and_the_relay_publishes_both(decision_db, redis_client):
    linked_item = new_work_item()
    linked, unlinked = decision_payload(workItemIds=[linked_item]), decision_payload()
    send(linked)
    send(unlinked)

    rows = {r.payload['id']: r for r in decision_outbox_rows()}
    assert set(rows) == {linked['id'], unlinked['id']}
    for row in rows.values():
        assert row.work_item_id is None, 'null, not the first link'
        assert row.project == PROJECT
        assert set(row.payload) == {'id', 'project', 'chosenOptionNumber', 'workItemIds'}
        assert row.payload['chosenOptionNumber'] == 2
    assert rows[linked['id']].payload['workItemIds'] == [linked_item]
    assert rows[unlinked['id']].payload['workItemIds'] == []

    relay_once(redis_client, batch_size=50)
    published = [json.loads(fields['data']) for _id, fields in
                 redis_client.xrange(event_stream_name(PROJECT), '-', '+')]
    decisions = [e for e in published if e['payload']['eventType'] == 'decision.recorded']
    assert len(decisions) == 2
    for envelope in decisions:
        assert envelope['kind'] == 'work_item_event'
        assert envelope['payload']['workItemId'] is None
        assert 'workItemIds' in envelope['payload']['data']
    by_id = {e['payload']['data']['id']: e for e in decisions}
    assert by_id[linked['id']]['payload']['data']['workItemIds'] == [linked_item]
    assert all(OutboxEvent.objects.get(id=r.id).published_at is not None for r in rows.values())


def test_req10_an_identical_redelivery_writes_no_second_row(decision_db):
    payload = decision_payload()
    send(payload)
    send(payload)
    assert len(decision_outbox_rows()) == 1


def test_req10_a_failure_after_the_record_insert_leaves_neither_the_record_nor_its_outbox_row(
        decision_db, monkeypatch):
    def fail(*args, **kwargs):
        raise RuntimeError('boom after the insert')

    payload = decision_payload(workItemIds=[new_work_item()])
    monkeypatch.setattr(store, '_write_outbox_event', fail)
    with pytest.raises(RuntimeError, match='boom'):
        send(payload)
    monkeypatch.undo()
    assert decision_rows_total() == 0
    assert not decision_outbox_rows()
    send(payload)  # and the same command applies cleanly afterwards
    assert len(decision_outbox_rows()) == 1


def test_req10_a_refused_write_writes_no_outbox_row(decision_db):
    with pytest.raises(store.ValidationError):
        send(decision_payload(chosen=4))
    assert not decision_outbox_rows()


# --- decision-card.md REQ-14: the record of an own answer -------------------

def test_req14_a_record_of_an_own_answer_is_accepted_with_the_added_option_chosen(decision_db):
    """A menu of three rows, and the owner's own answer added after them as
    option 4: no example, the fixed cost, chosen 4, the menu's pick kept."""
    own = 'Mark items deleted, and keep the rows'
    payload = decision_payload(
        options=[
            {'number': 1, 'whatHappens': 'Rows in Core', 'example': 'decision_option', 'cost': 'One migration'},
            {'number': 2, 'whatHappens': 'A JSON blob', 'example': 'options column', 'cost': 'Options not addressable'},
            {'number': 3, 'whatHappens': 'Need more info'},
            {'number': 4, 'whatHappens': own, 'cost': "Not stated: the owner's own answer"},
        ],
        menuPick=1, chosen=4, reason='no reason given',
    )
    stored = send(payload)
    assert stored['deduped'] is False
    view = store.get_decision_record(payload['id'], actor='tester')
    assert (view['menu_pick_number'], view['chosen_option_number'], view['reason']) == (1, 4, 'no reason given')
    [added] = [option for option in DecisionOption.objects.filter(record_id=payload['id']) if option.number == 4]
    assert (added.what_happens, added.example, added.cost) == (own, None, "Not stated: the owner's own answer")

