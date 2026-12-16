"""
decision-records.md REQ-01 to REQ-06 and REQ-09 — what a record holds and what
the write refuses. Every write is a real ``recordDecision`` command dispatched
through ``command_consumer.handle_command``; every refusal is checked for the
field it names and for storing nothing.
"""

from __future__ import annotations

import uuid
from datetime import datetime

import pytest
from django.db import IntegrityError, connection, transaction
from django.db.models import ProtectedError

from workitems import store
from workitems.models import (
    DecisionOption, DecisionPremise, DecisionRecord, DecisionWorkItem, WorkItem, WorkItemHistory,
)

from tests.decision_support import (  # noqa: F401 - decision_db is a pytest fixture, used by name
    PROJECT, decision_db, decision_payload, decision_rows_total, new_work_item, send, without,
)


def _read(record_id):
    return store.get_decision_record(record_id, actor='tester')


def _refused(payload, *names):
    """The write is refused with a ValidationError naming every field in
    `names`, and nothing is stored."""
    with pytest.raises(store.ValidationError) as caught:
        send(payload)
    for name in names:
        assert name in str(caught.value), f'{name!r} not named in: {caught.value}'
    assert decision_rows_total() == 0
    return caught.value


# --- REQ-01 ----------------------------------------------------------------

def test_req01_a_record_with_every_field_set_reads_back_each_field(decision_db):
    first, second = new_work_item(), new_work_item()
    payload = decision_payload(reason='1.1, with option 2 identified as tech debt', workItemIds=[first, second],
                               decidedAt='2026-12-10T15:30:00-05:00')
    send(payload)

    view = _read(payload['id'])
    assert view['id'] == payload['id']
    assert view['project'] == PROJECT, "the envelope's project"
    assert view['question'] == payload['question']
    assert view['background'] == payload['background']
    assert view['menu_pick_number'] == 1
    assert view['chosen_option_number'] == 2
    assert view['reason'] == '1.1, with option 2 identified as tech debt'
    assert view['decided_by'] == 'jack@example.com'
    # The instant is kept; the zone it was written in is not (stored as UTC).
    assert datetime.fromisoformat(view['decided_at']) == datetime.fromisoformat('2026-12-10T15:30:00-05:00')
    assert view['decided_at'] == '2026-12-10T20:30:00+00:00'
    assert view['recorded_by'] == 'pm-agent', "the command's actor"
    assert view['recorded_at'], 'set by the service'
    assert view['sources'] == ['strategy/v8.0/PRD.md section 7.2']
    assert view['supersedes'] is None
    assert view['superseded_by'] == []
    assert sorted(view['work_item_ids']) == sorted([first, second])


def test_req01_recorded_at_is_set_by_the_service_not_the_caller(decision_db):
    payload = decision_payload(recordedAt='1999-01-01T00:00:00+00:00')
    send(payload)
    assert not _read(payload['id'])['recorded_at'].startswith('1999')


def test_req01_the_id_is_supplied_by_the_caller_never_minted(decision_db):
    _refused(without(decision_payload(), 'id'), 'id')
    _refused(decision_payload(id='not-a-uuid'), 'id')


@pytest.mark.parametrize('field,value', [
    ('question', None), ('question', ''), ('question', '   '),
    ('background', None), ('background', ''), ('background', '  \n'),
    ('decidedBy', None), ('decidedBy', ''), ('decidedBy', ' '),
    ('actor', None), ('actor', ''), ('actor', '  '),
    ('decidedAt', None), ('decidedAt', ''),
    ('decidedAt', '2026-12-10T15:30:00'),
    ('decidedAt', '2026-12-10'),
    ('decidedAt', 'yesterday'),
])
def test_req01_a_blank_or_absent_required_field_is_refused_naming_it(decision_db, field, value):
    payload = decision_payload()
    payload.pop(field, None)
    if value is not None:
        payload[field] = value
    _refused(payload, field)


def test_req01_decided_at_and_recorded_at_are_separate_dates(decision_db):
    payload = decision_payload(decidedAt='2026-12-01T09:00:00+00:00')
    send(payload)
    view = _read(payload['id'])
    assert view['decided_at'] != view['recorded_at']


def test_req01_a_record_has_no_status_owner_priority_or_due_date(decision_db):
    columns = {f.name for f in DecisionRecord._meta.get_fields()}
    for forbidden in ('status', 'owner', 'priority', 'due_date', 'assignee'):
        assert forbidden not in columns


# --- REQ-02 ----------------------------------------------------------------

def test_req02_three_options_and_need_more_info_read_back_as_four_rows(decision_db):
    payload = decision_payload()
    send(payload)
    options = _read(payload['id'])['options']
    assert options == [
        {'number': 1, 'what_happens': 'Rows in Core', 'example': 'decision_option', 'cost': 'One migration'},
        {'number': 2, 'what_happens': 'A JSON blob', 'example': 'options column', 'cost': 'Options not addressable'},
        {'number': 3, 'what_happens': 'A file per record', 'example': None, 'cost': 'A second store'},
        {'number': 4, 'what_happens': 'Need more info', 'example': None, 'cost': None},
    ]


def test_req02_a_menu_with_no_need_more_info_row_is_stored(decision_db):
    payload = decision_payload(options=decision_payload()['options'][:3])
    send(payload)
    assert [o['number'] for o in _read(payload['id'])['options']] == [1, 2, 3]


def test_req02_need_more_info_is_recognised_trimmed_collapsed_and_case_folded(decision_db):
    options = decision_payload()['options'][:2] + [{'number': 3, 'whatHappens': '  NEED   more\tInfo '}]
    payload = decision_payload(options=options)
    send(payload)  # no cost on that row: it is the Need more info option
    assert _read(payload['id'])['options'][2]['cost'] is None
    with pytest.raises(store.ValidationError):
        send(decision_payload(options=options, chosen=3))


def test_req02_one_option_besides_need_more_info_is_refused(decision_db):
    options = [decision_payload()['options'][0], {'number': 2, 'whatHappens': 'Need more info'}]
    _refused(decision_payload(options=options, chosen=1), 'at least two options')


def test_req02_a_duplicate_number_is_refused(decision_db):
    options = decision_payload()['options']
    options[2]['number'] = 1
    _refused(decision_payload(options=options), 'options[2].number', 'duplicate')


@pytest.mark.parametrize('number', [0, -1, 1.5, '1', None, True])
def test_req02_a_number_that_is_not_a_positive_integer_is_refused(decision_db, number):
    options = decision_payload()['options']
    options[2]['number'] = number
    _refused(decision_payload(options=options), 'options[2].number')


@pytest.mark.parametrize('what_happens', [None, '', '   '])
def test_req02_a_blank_what_happens_is_refused(decision_db, what_happens):
    options = decision_payload()['options']
    options[1]['whatHappens'] = what_happens
    _refused(decision_payload(options=options), 'options[1].whatHappens')


@pytest.mark.parametrize('cost', [None, '', '  '])
def test_req02_a_blank_cost_is_refused_on_a_row_that_is_not_need_more_info(decision_db, cost):
    options = decision_payload()['options']
    options[0]['cost'] = cost
    _refused(decision_payload(options=options), 'options[0].cost')


def test_req02_no_options_is_refused(decision_db):
    _refused(without(decision_payload(), 'options'), 'options')
    _refused(decision_payload(options=[]), 'options')


def test_req02_option_number_uniqueness_is_enforced_by_the_database(decision_db):
    payload = decision_payload()
    send(payload)
    with pytest.raises(IntegrityError):
        DecisionOption.objects.create(record_id=payload['id'], number=1, what_happens='again', cost='x')


# --- REQ-03 ----------------------------------------------------------------

def test_req03_premises_read_back_in_the_order_given(decision_db):
    payload = decision_payload()
    send(payload)
    assert _read(payload['id'])['premises'] == [
        {'position': 0, 'statement': 'The record lives in Core', 'kind': 'constraint', 'binding': 'PRD 7.2'},
        {'position': 1, 'statement': 'Options are rows', 'kind': 'choice', 'binding': None},
    ]


def test_req03_the_order_given_is_the_order_read_even_when_the_kinds_alternate(decision_db):
    premises = [{'statement': f'p{i}', 'kind': 'choice'} for i in (3, 1, 2)]
    payload = decision_payload(premises=premises)
    send(payload)
    assert [p['statement'] for p in _read(payload['id'])['premises']] == ['p3', 'p1', 'p2']


def test_req03_an_empty_or_absent_premise_list_is_accepted_and_reads_empty(decision_db):
    for payload in (decision_payload(premises=[]), without(decision_payload(), 'premises')):
        send(payload)
        assert _read(payload['id'])['premises'] == []


def test_req03_a_premise_of_kind_maybe_is_refused(decision_db):
    _refused(decision_payload(premises=[{'statement': 's', 'kind': 'maybe'}]), 'premises[0].kind')


def test_req03_a_constraint_with_no_binding_is_refused(decision_db):
    _refused(decision_payload(premises=[{'statement': 's', 'kind': 'constraint'}]), 'premises[0].binding')
    _refused(decision_payload(premises=[{'statement': 's', 'kind': 'constraint', 'binding': '  '}]),
             'premises[0].binding')


def test_req03_a_blank_statement_is_refused(decision_db):
    _refused(decision_payload(premises=[{'statement': ' ', 'kind': 'choice'}]), 'premises[0].statement')


def test_req03_the_kind_check_is_enforced_by_the_database(decision_db):
    payload = decision_payload()
    send(payload)
    with pytest.raises(IntegrityError):
        DecisionPremise.objects.create(record_id=payload['id'], position=9, statement='s', kind='maybe')


def test_req03_a_constraint_with_no_binding_is_refused_by_the_database(decision_db):
    payload = decision_payload()
    send(payload)
    with pytest.raises(IntegrityError):
        DecisionPremise.objects.create(record_id=payload['id'], position=9, statement='s', kind='constraint')


# --- REQ-04 ----------------------------------------------------------------

def test_req04_the_pick_and_the_choice_are_stored_apart_with_the_reason_verbatim(decision_db):
    reason = '1.1, with option 2 identified as tech debt'
    payload = decision_payload(menuPick=1, chosen=2, reason=reason)
    send(payload)
    view = _read(payload['id'])
    assert (view['menu_pick_number'], view['chosen_option_number'], view['reason']) == (1, 2, reason)


def test_req04_the_reason_is_not_trimmed(decision_db):
    payload = decision_payload(reason='  because  ')
    send(payload)
    assert _read(payload['id'])['reason'] == '  because  '


@pytest.mark.parametrize('reason', ['absent', None, '', '   ', '\n\t'])
def test_req04_no_reason_is_stored_as_no_reason_given(decision_db, reason):
    payload = without(decision_payload(), 'reason') if reason == 'absent' else decision_payload(reason=reason)
    send(payload)
    assert _read(payload['id'])['reason'] == 'no reason given'


def test_req04_the_pick_may_equal_the_choice_and_both_are_stored(decision_db):
    payload = decision_payload(menuPick=2, chosen=2)
    send(payload)
    view = _read(payload['id'])
    assert (view['menu_pick_number'], view['chosen_option_number']) == (2, 2)


def test_req04_choosing_the_need_more_info_row_is_refused(decision_db):
    _refused(decision_payload(chosen=4), 'chosen', 'Need more info')


def test_req04_picking_the_need_more_info_row_is_refused(decision_db):
    _refused(decision_payload(menuPick=4), 'menuPick', 'Need more info')


def test_req04_a_number_no_option_has_is_refused(decision_db):
    _refused(decision_payload(chosen=9), 'chosen')
    _refused(decision_payload(menuPick=9), 'menuPick')


def test_req04_an_absent_pick_is_refused_and_is_not_derived_from_the_choice(decision_db):
    _refused(without(decision_payload(), 'menuPick'), 'menuPick')
    _refused(without(decision_payload(), 'chosen'), 'chosen')


def test_ac02_the_answer_option_2_with_no_reason_is_the_whole_record(decision_db):
    """The AC-02 clause: the record holds the question, all three options,
    the menu's pick, option 2 as chosen and the reason as `no reason given`."""
    payload = without(decision_payload(), 'reason')
    send(payload)
    view = _read(payload['id'])
    assert view['question'] == payload['question']
    assert [o['number'] for o in view['options'] if o['what_happens'] != 'Need more info'] == [1, 2, 3]
    assert (view['menu_pick_number'], view['chosen_option_number'], view['reason']) == (1, 2, 'no reason given')


# --- REQ-05 ----------------------------------------------------------------

def test_req05_sources_are_opaque_strings_returned_verbatim_in_order(decision_db):
    sources = ['strategy/v8.0/PRD.md section 7.2', 'does/not/resolve.md', 'a1b2c3d Source commit']
    payload = decision_payload(sources=sources)
    send(payload)
    assert _read(payload['id'])['sources'] == sources


def test_req05_absent_sources_read_empty_and_a_non_string_source_is_refused(decision_db):
    payload = without(decision_payload(), 'sources')
    send(payload)
    assert _read(payload['id'])['sources'] == []
    stored = decision_rows_total()
    for bad in (['ok', 3], 'one string'):
        with pytest.raises(store.ValidationError, match='sources'):
            send(decision_payload(sources=bad))
    assert decision_rows_total() == stored


# --- REQ-06 ----------------------------------------------------------------

def test_req06_a_record_linked_to_two_work_items_resolves_both(decision_db):
    first, second = new_work_item(display_name='asked here'), new_work_item(display_name='also this')
    payload = decision_payload(workItemIds=[first, second])
    send(payload)
    ids = _read(payload['id'])['work_item_ids']
    assert ids == [first, second] or sorted(ids) == sorted([first, second])
    for work_item_id in ids:
        assert WorkItem.objects.get(id=work_item_id).display_name in ('asked here', 'also this')


def test_req06_an_unlinked_record_is_accepted_and_reads_an_empty_list(decision_db):
    for payload in (decision_payload(workItemIds=[]), without(decision_payload(), 'workItemIds')):
        send(payload)
        assert _read(payload['id'])['work_item_ids'] == []


def test_req06_a_link_to_an_id_that_is_no_work_item_is_refused_and_nothing_is_stored(decision_db):
    _refused(decision_payload(workItemIds=[str(uuid.uuid4())]), 'workItemIds')
    _refused(decision_payload(workItemIds=['nope']), 'workItemIds')
    _refused(decision_payload(workItemIds=new_work_item_twice()), 'workItemIds', 'more than once')


def new_work_item_twice():
    item = new_work_item()
    return [item, item]


def test_req06_the_database_refuses_a_link_to_an_id_that_is_no_work_item(decision_db):
    """The foreign key itself, with the application's own check out of the
    way. Autocommit: Django's PostgreSQL foreign keys are deferred, so the
    statement is its own transaction and the constraint is checked when it
    ends."""
    payload = decision_payload()
    send(payload)
    with pytest.raises(IntegrityError):
        with connection.cursor() as cursor:
            cursor.execute(
                'INSERT INTO decision_work_item (id, record_id, work_item_id) VALUES (%s, %s, %s)',
                [str(uuid.uuid4()), payload['id'], str(uuid.uuid4())],
            )
    assert DecisionWorkItem.objects.count() == 0


def test_req06_the_foreign_key_is_checked_at_commit_inside_a_wrapping_transaction(decision_db):
    """The deferred-constraint case (I-31): inside a transaction the bad link
    inserts without error, and refuses only when the constraints are checked."""
    payload = decision_payload()
    send(payload)
    with pytest.raises(IntegrityError):
        with transaction.atomic():
            DecisionWorkItem.objects.create(record_id=payload['id'], work_item_id=uuid.uuid4())
            connection.check_constraints()
    assert DecisionWorkItem.objects.count() == 0


def test_req06_writing_a_record_changes_no_linked_work_item(decision_db):
    item_id = new_work_item()
    before = _work_item_snapshot(item_id)
    send(decision_payload(workItemIds=[item_id]))
    assert _work_item_snapshot(item_id) == before


def _work_item_snapshot(item_id):
    item = WorkItem.objects.get(id=item_id)
    return (item.status, item.assignee_agent_id, item.assignee_user_id, item.updated_at,
            list(item.comments.values_list('id', flat=True)),
            list(WorkItemHistory.objects.filter(work_item_id=item_id).values_list('id', flat=True)))


def test_req06_a_linked_work_item_cannot_be_deleted_the_database_refuses(decision_db):
    """The item is made with no history row, so the work-item history rule
    cannot be what refuses the delete: only the PROTECT foreign key can."""
    item = WorkItem.objects.create(id=uuid.uuid4(), project=PROJECT, type='task', display_name='bare',
                                   status='proposed')
    assert not WorkItemHistory.objects.filter(work_item=item).exists()
    send(decision_payload(workItemIds=[str(item.id)]))

    with pytest.raises(ProtectedError):
        item.delete()
    with pytest.raises(IntegrityError):  # the foreign key, below the ORM
        with connection.cursor() as cursor:
            cursor.execute('DELETE FROM work_item WHERE id = %s', [str(item.id)])
    assert WorkItem.objects.filter(id=item.id).exists()


def test_req06_an_unlinked_work_item_with_no_history_does_delete(decision_db):
    """The control for the test above: with no link, the same bare item is
    deletable, so the refusal there is the link's."""
    item = WorkItem.objects.create(id=uuid.uuid4(), project=PROJECT, type='task', display_name='bare',
                                   status='proposed')
    send(decision_payload())
    item.delete()
    assert not WorkItem.objects.filter(id=item.id).exists()


# --- REQ-09 ----------------------------------------------------------------

def test_req09_supersession_reads_both_ways_and_changes_the_superseded_record_not_at_all(decision_db):
    a = decision_payload()
    send(a)
    before = _full_state(a['id'])

    b = decision_payload(supersedes=a['id'])
    send(b)
    assert _read(b['id'])['supersedes'] == a['id']
    assert _read(a['id'])['superseded_by'] == [b['id']]

    c = decision_payload(supersedes=a['id'], decidedAt='2026-12-12T00:00:00+00:00')
    send(c)
    assert _read(a['id'])['superseded_by'] == [b['id'], c['id']]
    assert _full_state(a['id']) == before, 'no stored field of A, its rows included, changed'


def _full_state(record_id):
    view = _read(record_id)
    view.pop('superseded_by')  # the reverse read is a lookup, not a field of A
    return view


def test_req09_a_pointer_to_an_id_that_is_no_record_is_refused(decision_db):
    _refused(decision_payload(supersedes=str(uuid.uuid4())), 'supersedes')
    _refused(decision_payload(supersedes='nope'), 'supersedes')


def test_req09_a_record_cannot_supersede_itself(decision_db):
    record_id = str(uuid.uuid4())
    _refused(decision_payload(id=record_id, supersedes=record_id), 'supersedes')


def test_req09_nothing_interprets_the_pointer(decision_db):
    """No derived status: the view carries the pointer and the reverse list
    and nothing named current, obsolete or status."""
    a = decision_payload()
    send(a)
    send(decision_payload(supersedes=a['id']))
    assert not {k for k in _read(a['id']) if k in ('status', 'current', 'obsolete', 'superseded')}
