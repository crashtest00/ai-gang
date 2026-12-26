"""
story-acceptance.md REQ-01, REQ-02 and the person rule of REQ-05: what an
acceptance record holds, what the database refuses, and the functions that
other features write and read it with.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import AnonymousUser, Group, Permission
from django.db import DatabaseError, IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.db.models import ProtectedError

from workitems import acceptance, assignment, store, write_gate
from workitems.models import (
    AcceptanceEntry, AcceptanceRecord, BetaDeploymentRecord, WorkItem, WorkItemHistory, WorkItemReleaseDetail,
    WorkItemStoryDetail,
)

PROJECT = 'test-project'
CRITERIA = ['The list is sorted', 'The total is shown', 'An empty list says so']
VERDICT_AT = datetime(2026, 12, 20, 15, 30, 1, 123456, tzinfo=timezone.utc)
TABLES = ('acceptance_record', 'acceptance_entry')


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def new_item(item_type='story', *, status='in-review', criteria='\n'.join(f'- {text}' for text in CRITERIA)):
    item_id = str(uuid.uuid4())
    payload = {'id': item_id, 'project': PROJECT, 'type': item_type, 'displayName': f'A {item_type}',
               'status': status}
    if item_type == 'story':
        payload['storyDetail'] = {'behavior': 'b', 'acceptanceCriteria': criteria, 'constraints': 'c',
                                  'edgeCases': 'e', 'outOfScope': 'o'}
    return store.create_work_item(payload, actor='tester')


def move(item, status):
    """A status change with its history row, below the transition check: what
    completes a story is not this file's subject."""
    store._apply_status_change(WorkItem.objects.get(id=item.id), status, 'tester', write_gate.Origins.DIRECT)


def accept_all(criteria=CRITERIA):
    return [{'criterion': text, 'decision': 'accepted'} for text in criteria]


def record(item, entries=None, *, criteria=CRITERIA, **values):
    return acceptance.record_acceptance(
        item, person='pat', criteria=criteria, entries=accept_all(criteria) if entries is None else entries,
        **values)


def reject(item):
    entries = accept_all()
    entries[1] = {'criterion': CRITERIA[1], 'decision': 'rejected', 'note': 'It shows zero'}
    return record(item, entries)


def raw_entry(stored, **values):
    """An entry written straight to the table, past `record_acceptance`."""
    return AcceptanceEntry.objects.create(
        **{'record': stored, 'position': 9, 'criterion': 'c', 'decision': 'accepted', **values})


def counts():
    return AcceptanceRecord.objects.count(), AcceptanceEntry.objects.count()


def rows():
    return list(AcceptanceRecord.objects.order_by('id').values()), list(AcceptanceEntry.objects.order_by('id').values())


# ---------------------------------------------------------------------------
# §2.1: the criteria
# ---------------------------------------------------------------------------

def test_s21_criteria_are_split_and_cleaned_as_the_report_tool_does_it():
    field = '- one\r\n  * two \n\n3. three\n   \n-\nfour - five\n-six'
    assert acceptance.split_criteria(field) == ['one', 'two', 'three', 'four - five', '-six']


def test_s21_equal_lines_are_one_criterion_and_no_text_is_none():
    assert acceptance.split_criteria('- one\n1. two\n* one') == ['one', 'two']
    assert acceptance.split_criteria('') == acceptance.split_criteria(None) == []


# ---------------------------------------------------------------------------
# REQ-01: the fields
# ---------------------------------------------------------------------------

def test_req01_every_field_of_both_tables_reads_back(clean_db):
    story, check = new_item(), new_item(status='done')
    deployment = BetaDeploymentRecord.objects.create(
        project=PROJECT, deployed_sha='abc123', build_identifier='41', beta_url='https://beta.example')
    entries = [
        {'criterion': CRITERIA[2], 'decision': 'rejected', 'note': 'It is blank', 'acceptedRisk': None},
        {'criterion': CRITERIA[0], 'decision': 'accepted', 'acceptedRisk': 'Slow above 1000 rows'},
        {'criterion': CRITERIA[1], 'decision': 'accepted-with-qualification', 'note': 'Only in one currency'},
    ]
    before = datetime.now(timezone.utc)
    stored = record(story, entries, deployment_id=deployment.id, revision='abc123', build_identifier='41',
                    beta_url='https://beta.example', check_id=check.id, verdict='fail', verdict_at=VERDICT_AT,
                    verifier_verdicts={CRITERIA[0]: 'pass', CRITERIA[2]: 'fail'})
    after = datetime.now(timezone.utc)

    values = AcceptanceRecord.objects.filter(id=stored.id).values().get()
    assert before <= values.pop('recorded_at') <= after
    assert values == {
        'id': stored.id, 'work_item_id': uuid.UUID(str(story.id)), 'project': PROJECT, 'outcome': 'rejected',
        'accepted_by': 'pat', 'deployment_id': deployment.id, 'revision': 'abc123', 'build_identifier': '41',
        'beta_url': 'https://beta.example', 'check_item_id': uuid.UUID(str(check.id)), 'verdict': 'fail',
        'verdict_at': VERDICT_AT, 'review_id': WorkItemHistory.objects.get(work_item=story, field='status').id,
    }
    fields = ('position', 'criterion', 'decision', 'note', 'accepted_risk', 'verifier_verdict')
    assert list(AcceptanceRecord.objects.get(id=stored.id).entries.values_list(*fields)) == [
        (1, CRITERIA[0], 'accepted', None, 'Slow above 1000 rows', 'pass'),
        (2, CRITERIA[1], 'accepted-with-qualification', 'Only in one currency', None, None),
        (3, CRITERIA[2], 'rejected', 'It is blank', None, 'fail'),
    ]


def test_req01_with_no_deployment_and_no_check_their_fields_are_null(clean_db):
    stored = AcceptanceRecord.objects.get(id=record(new_item()).id)
    assert [getattr(stored, name) for name in (
        'deployment_id', 'revision', 'build_identifier', 'beta_url', 'check_item_id', 'verdict', 'verdict_at',
    )] == [None] * 7
    assert {entry.verifier_verdict for entry in stored.entries.all()} == {None}


@pytest.mark.parametrize('decisions,outcome', [
    (['accepted', 'accepted', 'accepted'], 'accepted'),
    (['accepted', 'accepted-with-qualification', 'accepted'], 'accepted'),
    (['accepted', 'accepted-with-qualification', 'rejected'], 'rejected'),
])
def test_req01_the_outcome_is_derived_from_the_entries(clean_db, decisions, outcome):
    entries = [{'criterion': text, 'decision': decision, **({} if decision == 'accepted' else {'note': 'n'})}
               for text, decision in zip(CRITERIA, decisions)]
    assert record(new_item(), entries).outcome == outcome


def test_req01_the_review_is_the_newest_status_row_by_time_and_then_by_id(clean_db):
    story = new_item()
    created = WorkItemHistory.objects.get(work_item=story, field='status')
    at = created.occurred_at + timedelta(minutes=1)
    low, high = uuid.UUID(int=1), uuid.UUID(int=2)
    for row_id, field, when in ((high, 'status', at), (low, 'status', at),
                                (uuid.uuid4(), 'priority', at + timedelta(minutes=1))):
        WorkItemHistory.objects.create(id=row_id, work_item=story, field=field, new_value='x', actor='tester',
                                       occurred_at=when)
    assert record(story).review_id == high


def test_req01_the_record_keeps_the_accepted_text_after_the_criteria_change(clean_db):
    story = new_item()
    stored = record(story)
    WorkItemStoryDetail.objects.filter(work_item=story).update(acceptance_criteria='- Something else')
    assert [entry.criterion for entry in AcceptanceRecord.objects.get(id=stored.id).entries.all()] == CRITERIA


# ---------------------------------------------------------------------------
# REQ-01: what the database refuses
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('change', [
    lambda stored: AcceptanceRecord.objects.filter(id=stored.id).update(accepted_by='someone else'),
    lambda stored: AcceptanceRecord.objects.get(id=stored.id).save(),
    lambda stored: AcceptanceEntry.objects.filter(record=stored).update(decision='accepted'),
    lambda stored: stored.entries.first().save(),
    lambda stored: AcceptanceEntry.objects.filter(record=stored).delete(),
    lambda stored: stored.entries.first().delete(),
], ids=['record-update', 'record-save', 'entry-update', 'entry-save', 'entry-delete', 'entry-instance-delete'])
def test_req01_django_cannot_change_or_delete_a_row(clean_db, change):
    stored = record(new_item())
    before = rows()
    with pytest.raises(DatabaseError, match='is append-only'):
        with transaction.atomic():
            change(stored)
    assert rows() == before


def test_req01_django_cannot_delete_a_record(clean_db):
    """With entries, PROTECT refuses first. Without them, only the trigger
    is left to refuse."""
    with_entries, without = record(new_item()), record(new_item('release'), criteria=[])
    before = rows()
    with pytest.raises(ProtectedError):
        with_entries.delete()
    with pytest.raises(DatabaseError, match='acceptance_record is append-only: DELETE'):
        with transaction.atomic():
            without.delete()
    assert rows() == before


@pytest.mark.parametrize('table', TABLES)
@pytest.mark.parametrize('statement,operation', [
    ('UPDATE {table} SET id = id', 'UPDATE'), ('DELETE FROM {table}', 'DELETE')])
def test_req01_plain_sql_cannot_change_or_delete_a_row(clean_db, table, statement, operation):
    record(new_item())
    before = rows()
    with pytest.raises(DatabaseError, match=f'{table} is append-only: {operation}'):
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute(statement.format(table=table))
    assert rows() == before


@pytest.mark.parametrize('values,constraint', [
    ({'decision': 'rejected'}, 'ck_acceptance_entry_note'),
    ({'decision': 'rejected', 'note': ''}, 'ck_acceptance_entry_note'),
    ({'decision': 'rejected', 'note': ' \n\t'}, 'ck_acceptance_entry_note'),
    ({'decision': 'accepted-with-qualification'}, 'ck_acceptance_entry_note'),
    ({'decision': 'accepted-with-qualification', 'note': '  '}, 'ck_acceptance_entry_note'),
    ({'decision': 'accepted', 'note': 'why'}, 'ck_acceptance_entry_note'),
    ({'decision': 'maybe', 'note': 'why'}, 'ck_acceptance_entry_decision'),
    ({'accepted_risk': ''}, 'ck_acceptance_entry_risk'),
    ({'accepted_risk': ' \n'}, 'ck_acceptance_entry_risk'),
    ({'position': 1}, 'uq_acceptance_entry_position'),
    ({'position': 0}, 'ck_acceptance_entry_position'),
])
def test_req01_the_database_refuses_a_bad_entry(clean_db, values, constraint):
    stored = record(new_item())
    with pytest.raises(IntegrityError, match=constraint):
        with transaction.atomic():
            raw_entry(stored, **values)
    assert counts() == (1, 3)


def test_req01_the_database_accepts_the_same_entry_when_it_is_sound(clean_db):
    """The control for the test above."""
    stored = record(new_item())
    raw_entry(stored, position=4)
    raw_entry(stored, position=5, decision='rejected', note='why', accepted_risk='a risk')
    raw_entry(record(new_item()), position=4)
    assert counts() == (2, 9)


def test_req01_the_database_refuses_an_unknown_outcome_and_a_record_with_no_review(clean_db):
    story = new_item()
    review = acceptance.newest_status_row(story.id)
    for values, name in (({'outcome': 'maybe', 'review': review}, 'ck_acceptance_record_outcome'),
                         ({'outcome': 'accepted', 'review': None}, 'review_id')):
        with pytest.raises(IntegrityError, match=name):
            with transaction.atomic():
                AcceptanceRecord.objects.create(work_item=story, project=PROJECT, accepted_by='pat', **values)
    assert counts() == (0, 0)


def test_req01_a_work_item_with_a_record_cannot_be_deleted(clean_db):
    story = new_item()
    record(story)
    with pytest.raises(ProtectedError) as caught:
        WorkItem.objects.get(id=story.id).delete()
    assert any(isinstance(item, AcceptanceRecord) for item in caught.value.protected_objects)
    assert WorkItem.objects.filter(id=story.id).exists()


# ---------------------------------------------------------------------------
# REQ-02: the write
# ---------------------------------------------------------------------------

def entry(**values):
    return {'criterion': 'one', 'decision': 'accepted', **values}


@pytest.mark.parametrize('entries,named', [
    ('one', 'list'),
    (['one'], 'object'),
    ([{'decision': 'accepted'}], 'criterion'),
    ([{'criterion': 'one'}], 'decision'),
    ([entry(notes='n')], 'notes'),
    ([entry(criterion=1)], 'criterion'),
    ([entry(decision='maybe')], 'decision'),
    ([entry(decision=['accepted'])], 'decision'),
    ([entry(note=1)], 'note'),
    ([entry(acceptedRisk=1)], 'acceptedRisk'),
    ([entry(note='why')], 'note'),
    ([entry(note='')], 'note'),
    ([entry(decision='rejected')], 'note'),
    ([entry(decision='rejected', note=' \n')], 'note'),
    ([entry(decision='accepted-with-qualification', note=None)], 'note'),
])
def test_req02_a_malformed_entry_is_refused_and_stores_nothing(clean_db, entries, named):
    with pytest.raises(acceptance.AcceptanceEntriesInvalidError, match=named):
        record(new_item(), entries, criteria=['one'])
    assert counts() == (0, 0)


def test_req02_entries_that_do_not_match_the_criteria_name_each_difference(clean_db):
    entries = accept_all([CRITERIA[0], CRITERIA[0], 'Invented', 'the total is shown'])
    with pytest.raises(acceptance.CriteriaMismatchError) as caught:
        record(new_item(), entries)
    assert caught.value.missing == CRITERIA[1:]
    assert caught.value.unknown == ['Invented', 'the total is shown']
    assert caught.value.repeated == [CRITERIA[0]]
    for text in (*CRITERIA, 'Invented', 'the total is shown'):
        assert f'"{text}"' in str(caught.value)
    assert counts() == (0, 0)


def test_req02_two_equal_criteria_need_one_entry(clean_db):
    stored = record(new_item(), accept_all(['one', 'two']), criteria=['one', 'two', 'one'])
    assert [(e.position, e.criterion) for e in stored.entries.all()] == [(1, 'one'), (2, 'two')]


def test_req02_a_blank_risk_is_no_risk(clean_db):
    stored = record(new_item(), [entry(acceptedRisk=' \n')], criteria=['one'])
    assert stored.entries.get().accepted_risk is None


def test_req02_the_write_is_part_of_the_callers_transaction_and_changes_no_status(clean_db):
    story = new_item()
    history = list(WorkItemHistory.objects.filter(work_item=story).values())
    with pytest.raises(RuntimeError):
        with transaction.atomic():
            record(story)
            assert counts() == (1, 3)
            raise RuntimeError('the caller fails later')
    assert counts() == (0, 0)

    record(story)
    reject(story)
    assert WorkItem.objects.get(id=story.id).status == 'in-review'
    assert list(WorkItemHistory.objects.filter(work_item=story).values()) == history
    assert not WorkItem.objects.get(id=story.id).comments.exists()


def test_req02_a_release_is_recorded_with_an_accepted_risk_and_keeps_its_status(clean_db):
    release, check = new_item('release', status='in-progress'), new_item(status='done')
    WorkItemReleaseDetail.objects.update_or_create(work_item=release, defaults={
        'candidate_sha': 'def456', 'build_identifier': '42', 'preview_url': 'https://preview.example'})
    detail = WorkItemReleaseDetail.objects.get(work_item=release)
    stored = record(
        release, [entry(criterion='It installs', acceptedRisk='Not tried on ARM'), entry(criterion='It upgrades')],
        criteria=['It installs', 'It upgrades'], revision=detail.candidate_sha,
        build_identifier=detail.build_identifier, beta_url=detail.preview_url, check_id=check.id, verdict='pass',
        verdict_at=VERDICT_AT)

    stored = AcceptanceRecord.objects.get(id=stored.id)
    assert (stored.outcome, stored.deployment_id, stored.revision, stored.build_identifier, stored.beta_url) == (
        'accepted', None, 'def456', '42', 'https://preview.example')
    assert str(stored.check_item_id) == str(check.id)
    assert [e.accepted_risk for e in stored.entries.all()] == ['Not tried on ARM', None]
    assert WorkItem.objects.get(id=release.id).status == 'in-progress'


def test_req02_a_release_with_no_criteria_gets_an_accepting_record_with_no_entries(clean_db):
    release = new_item('release', status='in-progress')
    stored = record(release, [], criteria=[])
    assert (stored.outcome, counts()) == ('accepted', (1, 0))
    found = acceptance.newest_accepting(release.id)
    assert (found.id, list(found.entries.all())) == (stored.id, [])


# ---------------------------------------------------------------------------
# REQ-02: the read
# ---------------------------------------------------------------------------

def test_req02_nothing_is_returned_without_an_accepting_record(clean_db):
    story, other = new_item(), new_item()
    record(other)
    assert acceptance.newest_accepting(story.id) is None
    reject(story)
    assert acceptance.newest_accepting(story.id) is None


def test_req02_a_story_sent_back_and_later_accepted_returns_the_accepting_record(clean_db):
    story = new_item()
    rejected = reject(story)
    move(story, 'in-progress')
    move(story, 'in-review')
    accepted = record(story, [entry(criterion=CRITERIA[0], acceptedRisk='a risk'), *accept_all(CRITERIA[1:])])
    found = acceptance.newest_accepting(story.id)
    assert found.id == accepted.id
    assert found.review_id != rejected.review_id
    assert [(e.criterion, e.accepted_risk) for e in found.entries.all()] == [
        (CRITERIA[0], 'a risk'), (CRITERIA[1], None), (CRITERIA[2], None)]

    # A later rejection does not hide it: this function returns accepting records only.
    reject(story)
    assert acceptance.newest_accepting(story.id).id == accepted.id


def test_req02_a_story_reopened_and_accepted_again_returns_the_newer_record(clean_db):
    story = new_item()
    first = record(story)
    move(story, 'done')
    move(story, 'in-progress')
    assert acceptance.newest_accepting(story.id).id == first.id
    move(story, 'in-review')
    second = record(story)
    assert acceptance.newest_accepting(story.id).id == second.id


# ---------------------------------------------------------------------------
# REQ-05: the person rule
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('permission,group,active,superuser,allowed', [
    (True, True, True, False, True),
    (True, False, True, False, False),
    (False, True, True, False, False),
    (True, True, False, False, False),
    (False, False, True, True, False),  # an administrator outside the group
], ids=['person', 'no-group', 'no-permission', 'inactive', 'superuser-no-group'])
def test_req05_only_an_active_member_with_the_permission_may_accept(
        clean_db, permission, group, active, superuser, allowed):
    user = get_user_model().objects.create_user('pat', is_active=active, is_superuser=superuser)
    if permission:
        user.user_permissions.add(Permission.objects.get(
            content_type__app_label='artifacts', codename='change_artifact'))
    if group:
        user.groups.add(Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)[0])
    assert acceptance.may_accept(get_user_model().objects.get(pk=user.pk)) is allowed


def test_req05_a_request_with_no_account_may_not_accept():
    assert acceptance.may_accept(AnonymousUser()) is False


# ---------------------------------------------------------------------------
# The migration
# ---------------------------------------------------------------------------

def _objects():
    """The feature's tables, triggers and function that the database has."""
    with connection.cursor() as cursor:
        cursor.execute("SELECT tgname FROM pg_trigger WHERE tgname LIKE 'acceptance%%' AND NOT tgisinternal")
        triggers = {name for (name,) in cursor.fetchall()}
        cursor.execute("SELECT count(*) FROM pg_proc WHERE proname = 'reject_acceptance_record_mutation'")
        functions = cursor.fetchone()[0]
        return set(TABLES) & set(connection.introspection.table_names(cursor)), triggers, functions


def test_req01_the_migration_goes_back_and_forward(clean_db):
    everything = (set(TABLES), {f'{table}_append_only' for table in TABLES}, 1)
    assert _objects() == everything
    story = new_item()
    record(story)

    old = MigrationExecutor(connection)
    migration = old.loader.get_migration('workitems', '0023_acceptance_records')
    forward = old.loader.graph.leaf_nodes('workitems')
    try:
        old.migrate(migration.dependencies)
        assert _objects() == (set(), set(), 0)
        # Not `objects`: it filters on `deleted_at`, which is gone here too.
        assert WorkItem._base_manager.filter(id=story.id, status='in-review').exists()
    finally:
        MigrationExecutor(connection).migrate(forward)

    assert _objects() == everything
    assert counts() == (0, 0)
    record(story)
    with pytest.raises(DatabaseError, match='is append-only'):
        with transaction.atomic(), connection.cursor() as cursor:
            cursor.execute('DELETE FROM acceptance_entry')
