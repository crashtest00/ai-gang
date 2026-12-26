"""
Verdict Check and Rework REQ-08, Core's part: the ``park`` and ``unpark``
commands, every way that clears the marker, and the internal read of the
parked items. The commands go through the command consumer's own handler.
"""

from __future__ import annotations

import uuid

import pytest
from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.test import Client
from django.utils import timezone

from tests.test_command_consumer import _running_consumer, publish_command
from tests.test_library_work_item import PROJECT, new_item, status_of
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from tests.wait_support import wait_for
from workitems import parking, project_config, store
from workitems.command_consumer import _handler, handle_command
from workitems.models import AccessLog, OutboxEvent, WorkItem, WorkItemComment, WorkItemHistory, WorkItemParking
from workitems.stream_topology import command_stream_name
from workitems.streams import dead_letter_stream_name
from workitems.write_gate import Origins

PULL_REQUEST = 'https://github.com/acme/app/pull/7'
STORY_FIELDS = {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c', 'edgeCases': 'e', 'outOfScope': 'o'}


def command(name: str, item_id: str, *, message_id: str | None = None, **args) -> dict:
    return {'messageId': message_id or str(uuid.uuid4()), 'project': PROJECT,
            'payload': {'command': name, 'actor': 'scrummaster', 'workItemId': item_id, **args}}


def park(item_id: str, cause: str = 'rework-exhausted', key: str = 'v1', **args):
    return handle_command(command('park', item_id, **{
        'cause': cause, 'causeKey': key, 'reason': 'Two rounds are used.', 'comment': f'Parked: {key}.', **args}))


def unpark(item_id: str, why: str = 'passed', **args):
    return handle_command(command('unpark', item_id, why=why, **args))


def marker(item_id: str) -> WorkItemParking | None:
    return WorkItemParking.objects.filter(work_item_id=item_id, cleared_at__isnull=True).first()


def cleared(item_id: str) -> list[tuple]:
    return list(WorkItemParking.objects.filter(work_item_id=item_id, cleared_at__isnull=False)
                .order_by('cleared_at').values_list('cleared_how', 'cleared_by'))


def comments(item_id: str) -> list[tuple]:
    return list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at')
                .values_list('author', 'body'))


def new_story(status='in-progress', **fields) -> str:
    return new_item(type='story', status=status, storyDetail=STORY_FIELDS, **fields)


def move(item_id: str, status: str, *, origin=Origins.DIRECT, actor='tester') -> None:
    store.transition_status(item_id, status, actor=actor, origin=origin)


# --------------------------------------------------------------- each cause

def test_req08_a_used_up_rework_parks_the_item_and_moves_it_to_needs_clarification_with_one_comment(db):
    item, verification = new_item(status='in-progress'), new_story('done')
    before = timezone.now()

    park(item, verificationId=verification, pullRequest='https://GitHub.com/Acme/App/pull/7/',
         newStatus='needs-clarification')

    row = marker(item)
    assert (row.cause, row.cause_key, row.reason) == ('rework-exhausted', 'v1', 'Two rounds are used.')
    assert str(row.verification_id) == verification
    assert row.pull_request == PULL_REQUEST
    assert before <= row.parked_at <= timezone.now()
    assert status_of(item) == 'needs-clarification'
    assert comments(item) == [('scrummaster', 'Parked: v1.')]


def test_req08_a_verification_without_a_verdict_parks_the_item_and_leaves_its_status(db):
    item, verification = new_item(status='in-review'), new_story('failed')
    park(item, 'no-verdict', verificationId=verification)
    assert str(marker(item).verification_id) == verification
    assert (status_of(item), status_of(verification)) == ('in-review', 'failed')
    assert len(comments(item)) == 1


def test_req08_the_refused_resume_of_a_story_check_tells_a_person_to_move_the_story_to_in_review_then_accept_it(db):
    story = new_story()
    park(story, 'story-check')
    with pytest.raises(parking.ResumeRefusedError) as refused:
        parking.resume(WorkItem.objects.select_for_update().get(pk=story), username='tester')
    assert refused.value.code == 'STORY_CHECK'
    assert ('move the story by hand to in-review, then accept it in the acceptance view on its card. '
            'That overrides the check.') in str(refused.value)
    assert 'or done' not in str(refused.value)
    assert marker(story) is not None


@pytest.mark.parametrize('status, args, after', [
    ('in-progress', {'newStatus': 'needs-clarification'}, 'needs-clarification'),
    ('failed', {}, 'failed'),
])
def test_req08_an_unreported_pull_request_parks_the_item_and_a_failed_one_keeps_its_status(db, status, args, after):
    item = new_item(status=status)
    park(item, 'unreported-pull-request', pullRequest=PULL_REQUEST, **args)
    assert marker(item).cause == 'unreported-pull-request'
    assert marker(item).verification_id is None
    assert status_of(item) == after


def test_req08_a_story_check_parks_the_story_and_leaves_its_status(db):
    story = new_story()
    park(story, 'story-check', verificationId=new_story('done'))
    assert marker(story).cause == 'story-check'
    assert status_of(story) == 'in-progress'


# ----------------------------------------------- repetition and replacement

def test_req08_the_same_cause_delivered_twice_leaves_one_marker_and_one_comment(db):
    item = new_item(status='in-progress')
    envelope = command('park', item, cause='rework-exhausted', causeKey='v1', reason='r', comment='c',
                       newStatus='needs-clarification')
    handle_command(envelope)
    first = marker(item)
    handle_command(envelope)
    handle_command({**envelope, 'messageId': str(uuid.uuid4())})
    assert marker(item).id == first.id and marker(item).parked_at == first.parked_at
    assert WorkItemParking.objects.filter(work_item_id=item).count() == 1
    assert len(comments(item)) == 1
    assert OutboxEvent.objects.filter(event_type='work_item.status_changed').count() == 1


def test_req08_a_cause_key_that_was_cleared_does_not_park_the_item_again_and_a_new_key_does(db):
    item = new_item(status='in-progress')
    park(item, key='v1')
    unpark(item)
    park(item, key='v1')
    assert marker(item) is None and len(comments(item)) == 1
    park(item, key='v1 after the resume')
    assert marker(item) is not None and len(comments(item)) == 2


def test_req08_a_new_cause_key_on_a_parked_item_replaces_the_marker_and_adds_its_comment(db):
    item = new_item(status='in-progress')
    park(item, key='v1', newStatus='needs-clarification')
    park(item, 'no-verdict', 'v2', verificationId=new_story('failed'))
    assert (marker(item).cause, marker(item).cause_key) == ('no-verdict', 'v2')
    assert cleared(item) == [('replaced', 'scrummaster')]
    assert [body for _, body in comments(item)] == ['Parked: v1.', 'Parked: v2.']
    unpark(item, newStatus='in-progress')
    assert status_of(item) == 'in-progress', 'parking put the item in needs-clarification, so unpark takes it out'


@pytest.mark.parametrize('status', ['done', 'cancelled'])
def test_req08_a_finished_item_is_not_parked(db, status):
    item = new_item(status=status)
    park(item, newStatus='needs-clarification')
    assert marker(item) is None and comments(item) == [] and status_of(item) == status


@pytest.mark.parametrize('second', ['the same key', 'another key'])
def test_req08_two_parks_at_one_time_leave_one_open_marker(transactional_db, second):
    item = new_item(status='in-progress')
    with transaction.atomic():
        park(item, key='v1')
        other = in_thread(lambda: park(item, key='v1' if second == 'the same key' else 'v2'))
        wait_for_a_blocked_backend()
    finish(*other)
    assert marker(item).cause_key == ('v1' if second == 'the same key' else 'v2')
    assert len(comments(item)) == (1 if second == 'the same key' else 2)


def test_req08_the_database_allows_one_open_marker_for_an_item_and_one_row_for_a_cause_key(db):
    item = new_item()
    row = {'work_item_id': item, 'cause': 'no-verdict', 'reason': 'r'}
    gone = {'cleared_at': timezone.now(), 'cleared_how': 'passed', 'cleared_by': 'x'}
    WorkItemParking.objects.create(**row, cause_key='open')
    for values, constraint in [
        ({'cause_key': 'second'}, 'uq_work_item_parking_one_open'),
        ({'cause_key': 'open', **gone}, 'uq_work_item_parking_cause_key'),
        ({'cause_key': 'k', 'cause': 'other', **gone}, 'ck_work_item_parking_cause'),
        ({'cause_key': 'k', **gone, 'cleared_how': None}, 'ck_work_item_parking_cleared'),
    ]:
        with pytest.raises(IntegrityError, match=constraint), transaction.atomic():
            WorkItemParking.objects.create(**{**row, **values})


# --------------------------------------------------------------- both or neither

@pytest.mark.parametrize('stop', ['before the comment', 'after the comment'])
def test_req08_core_stopped_during_the_write_leaves_neither_and_the_redelivery_writes_both(
        transactional_db, monkeypatch, stop):
    item = new_item(status='in-progress')
    envelope = command('park', item, cause='rework-exhausted', causeKey='v1', reason='r', comment='c',
                       newStatus='needs-clarification')
    real = store.append_comment

    class Stopped(BaseException):
        pass

    def stopping(*args, **kwargs):
        if stop == 'after the comment':
            real(*args, **kwargs)
        raise Stopped

    with monkeypatch.context() as patched:
        patched.setattr(store, 'append_comment', stopping)
        with pytest.raises(Stopped):
            handle_command(envelope)
    assert marker(item) is None and comments(item) == [] and status_of(item) == 'in-progress'

    handle_command(envelope)
    assert marker(item) is not None and len(comments(item)) == 1 and status_of(item) == 'needs-clarification'


# --------------------------------------------------------------- refusals

@pytest.mark.parametrize('name, change', [
    ('park', {'cause': 'other'}), ('park', {'cause': None}), ('park', {'causeKey': ' '}), ('park', {'reason': None}),
    ('park', {'comment': 7}), ('park', {'verificationId': 'x'}), ('park', {'verificationId': str(uuid.uuid4())}),
    ('park', {'cause': 'no-verdict'}), ('park', {'newStatus': 'no-such-status'}),
    ('unpark', {'why': None}), ('unpark', {'why': 'resumed'}), ('unpark', {'why': 'replaced'}),
])
def test_req08_a_malformed_command_is_a_permanent_rejection_with_one_comment_and_changes_nothing(db, name, change):
    item = new_item(status='in-progress')
    if name == 'unpark':
        park(item)
    before = marker(item), len(comments(item))
    args = {'cause': 'rework-exhausted', 'causeKey': 'k', 'reason': 'r', 'comment': 'c'} if name == 'park' else {}
    with pytest.raises(Exception) as err:
        _handler(command(name, item, **{**args, **change}))
    assert err.value.permanent
    assert marker(item) == before[0] and status_of(item) == 'in-progress'
    assert len(comments(item)) == before[1] + 1
    assert comments(item)[-1][1].startswith(f'[system] {name} rejected: ')


def test_req08_a_verification_of_another_project_is_refused(db):
    item, other = new_item(status='in-progress'), new_story('failed')
    WorkItem.objects.filter(id=other).update(project='another-project')
    with pytest.raises(store.ValidationError):
        park(item, 'no-verdict', verificationId=other)


# --------------------------------------------------------------- each clearing

@pytest.mark.parametrize('why', ['passed', 'late-verdict', 'new-head', 'reported'])
def test_req08_unpark_clears_the_marker_with_its_way_and_takes_back_the_status_that_parking_gave(db, why):
    item = new_item(status='in-progress')
    park(item, newStatus='needs-clarification')
    unpark(item, why, newStatus='in-progress')
    assert marker(item) is None
    assert cleared(item) == [(why, 'scrummaster')]
    assert status_of(item) == 'in-progress'


@pytest.mark.parametrize('case', ['parking changed no status', 'it was there before', 'it moved since'])
def test_req08_unpark_moves_no_item_that_parking_had_not_put_where_it_is(db, case):
    status = {'parking changed no status': 'failed', 'it was there before': 'needs-clarification',
              'it moved since': 'in-progress'}[case]
    item = new_item(status=status)
    park(item, **({} if status == 'failed' else {'newStatus': 'needs-clarification'}))
    if case == 'it moved since':
        move(item, 'in-review')
    held = status_of(item)
    unpark(item, 'reported', newStatus='in-progress')
    assert marker(item) is None
    assert status_of(item) == held


def test_req08_unpark_of_an_item_that_is_not_parked_changes_nothing(db):
    item = new_item(status='needs-clarification')
    unpark(item, newStatus='in-progress')
    assert status_of(item) == 'needs-clarification' and cleared(item) == []


def test_req08_an_unpark_delivered_again_does_not_clear_a_newer_marker(db):
    item = new_item(status='in-progress')
    park(item, key='v1')
    envelope = command('unpark', item, why='passed')
    handle_command(envelope)
    park(item, key='v2')
    handle_command(envelope)
    assert marker(item).cause_key == 'v2'


@pytest.mark.parametrize('status', ['done', 'cancelled'])
@pytest.mark.parametrize('origin', [Origins.DIRECT, Origins.ADMIN_UI])
def test_req08_an_item_that_becomes_done_or_cancelled_is_not_parked_any_more(db, status, origin):
    item = new_item(status='in-review')
    park(item)
    move(item, status, origin=origin)
    assert marker(item) is None and cleared(item) == [(status, 'tester')]


def test_req08_a_custom_status_clears_the_marker_as_the_baseline_that_it_declares(db):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    item = new_item(status='in-review')
    park(item)
    move(item, 'shipped')
    assert cleared(item) == [('done', 'tester')]


def test_req08_a_parent_that_the_rollup_makes_done_is_not_parked_any_more(db):
    parent = new_item(status='in-progress')
    child = new_item(type='subtask', status='in-progress', parentId=parent)
    park(parent)
    move(child, 'done')
    assert status_of(parent) == 'done' and marker(parent) is None


def test_req08_a_person_who_moves_the_item_out_of_needs_clarification_clears_the_marker(db):
    item = new_item(status='in-progress')
    park(item, newStatus='needs-clarification')
    move(item, 'in-progress', origin=Origins.ADMIN_UI, actor='alice')
    assert marker(item) is None and cleared(item) == [('moved', 'alice')]


@pytest.mark.parametrize('start, status, origin', [
    ('needs-clarification', 'in-progress', Origins.DIRECT),  # no person
    ('in-review', 'in-progress', Origins.ADMIN_UI),          # a person, from another status
    ('in-progress', 'needs-clarification', Origins.ADMIN_UI),
])
def test_req08_any_other_status_change_keeps_the_marker(db, start, status, origin):
    item = new_item(status=start)
    park(item)
    move(item, status, origin=origin)
    assert marker(item) is not None


@pytest.mark.parametrize('origin', [Origins.DIRECT, Origins.ADMIN_UI])
def test_req08_a_story_parked_by_its_check_is_cleared_when_it_reaches_in_review_and_another_item_is_not(db, origin):
    story, item = new_story(), new_item(status='in-progress')
    park(story, 'story-check')
    park(item)
    move(story, 'in-review', origin=origin)
    move(item, 'in-review', origin=origin)
    assert marker(story) is None and cleared(story) == [('in-review', 'tester')]
    assert marker(item) is not None


def test_req08_a_marker_and_the_status_change_that_clears_it_are_one_transaction(transactional_db):
    item = new_item(status='in-review')
    park(item)
    with pytest.raises(RuntimeError), transaction.atomic():
        move(item, 'done')
        assert marker(item) is None
        raise RuntimeError
    assert marker(item) is not None and status_of(item) == 'in-review'


def test_req08_a_deleted_work_item_takes_its_markers_with_it_and_a_deleted_verification_leaves_them(db):
    item, verification = new_item(status='in-progress'), new_story('failed')
    park(item, 'no-verdict', verificationId=verification)
    # Deleted as the admin does, in Django; history is append-only, so both items are made without it.
    keep = WorkItem.objects.create(project=PROJECT, type='task', display_name='x', status='failed')
    row = WorkItemParking.objects.get(work_item_id=item)
    row.verification = keep
    row.save()
    keep.delete()
    assert marker(item).verification_id is None
    lone = WorkItem.objects.create(project=PROJECT, type='task', display_name='x', status='ready')
    WorkItemParking.objects.create(work_item=lone, cause='no-verdict', cause_key='k', reason='r')
    lone.delete()
    assert WorkItemParking.objects.count() == 1


# ------------------------------------------------------- the internal read

def parked_items(project: str = PROJECT) -> dict:
    response = Client().get(f'/projects/{project}/parked-items', headers={'X-Actor': 'scrummaster'})
    assert response.status_code == 200
    return {row['workItemId']: row for row in response.json()}


def test_req08_the_internal_read_gives_each_marker_and_the_newest_clearing_with_its_time_and_way(db):
    never, open_, again, gone = (new_item(status='in-progress') for _ in range(4))
    verification = new_story('done')
    park(open_, verificationId=verification, pullRequest=PULL_REQUEST)
    park(again, key='v1')
    unpark(again, 'new-head')
    park(again, key='v2')
    unpark(again, 'passed')
    park(again, key='v3')
    park(again, key='v4')
    park(gone)
    move(gone, 'done')

    rows = parked_items()

    assert set(rows) == {open_, again, gone} and never not in rows
    assert rows[open_] == {
        'workItemId': open_,
        'parked': {'cause': 'rework-exhausted', 'causeKey': 'v1', 'reason': 'Two rounds are used.',
                   'parkedAt': marker(open_).parked_at.isoformat(), 'verificationId': verification,
                   'pullRequest': PULL_REQUEST},
        'lastCleared': None,
    }
    newest = WorkItemParking.objects.get(work_item_id=again, cause_key='v2')
    assert rows[again]['parked']['causeKey'] == 'v4'
    assert rows[again]['lastCleared'] == {
        'at': newest.cleared_at.isoformat(), 'how': 'passed', 'actor': 'scrummaster'}
    assert rows[gone]['parked'] is None and rows[gone]['lastCleared']['how'] == 'done'


def test_req08_the_internal_read_is_for_one_project_and_is_access_logged(db):
    park(new_item(status='in-progress'))
    assert parked_items('another-project') == {}
    assert len(parked_items()) == 1
    assert AccessLog.objects.filter(operation='listParkedItems', project=PROJECT, actor='scrummaster').count() == 1
    assert Client().post(f'/projects/{PROJECT}/parked-items').status_code == 405


def test_req09_the_internal_work_item_reads_gain_no_field(db):
    item = new_item(status='in-progress')
    urls = (f'/work-items/{item}', f'/work-items/{item}?full=true', '/work-items')
    before = [set(row) for url in urls for row in _rows(url)]
    park(item)
    assert [set(row) for url in urls for row in _rows(url)] == before
    assert not any('park' in key for keys in before for key in keys)


def _rows(url: str) -> list:
    answer = Client().get(url).json()
    return answer if isinstance(answer, list) else [answer]


# --------------------------------------------------------------- the migration

def test_req08_the_migration_goes_back_and_forward_on_a_database_with_rows(transactional_db):
    item = new_item(status='in-progress')
    park(item)
    history = list(WorkItemHistory.objects.order_by('id').values())
    executor = MigrationExecutor(connection)
    leaves = executor.loader.graph.leaf_nodes()
    added = executor.loader.get_migration_by_prefix('workitems', '0020')
    try:
        executor.migrate(added.dependencies)
        assert 'work_item_parking' not in connection.introspection.table_names()
        # Only the status, and not through `objects`, which filters on
        # `deleted_at`: a later migration's column is gone here too.
        assert WorkItem._base_manager.values_list('status', flat=True).get(id=item) == 'in-progress'
    finally:
        MigrationExecutor(connection).migrate(leaves)
    assert WorkItemParking.objects.count() == 0
    assert list(WorkItemHistory.objects.order_by('id').values()) == history
    park(item)
    assert marker(item) is not None


# --------------------------------------------------------------- over the real stream

def test_req08_two_deliveries_over_the_real_stream_park_the_item_once_and_a_rejection_is_dead_lettered(
        clean_db, redis_client, redis_factory):
    item = new_item(status='in-progress')
    fields = {'workItemId': item, 'actor': 'scrummaster'}
    parking = {'command': 'park', **fields, 'cause': 'rework-exhausted', 'causeKey': 'v1', 'reason': 'r',
               'comment': 'c', 'newStatus': 'needs-clarification'}
    dead = dead_letter_stream_name(command_stream_name(PROJECT))
    with _running_consumer(redis_factory):
        for payload in (parking, parking, {**parking, 'causeKey': 'v2', 'cause': 'other'}):
            publish_command(redis_client, payload)
        wait_for(lambda: redis_client.xlen(dead) == 1, expected='the malformed park to be dead-lettered',
                 observed=lambda: f'{redis_client.xlen(dead)} dead letters')
        assert WorkItemParking.objects.filter(work_item_id=item).count() == 1
        assert [body for _, body in comments(item)][:1] == ['c'] and len(comments(item)) == 2
        assert status_of(item) == 'needs-clarification'
        publish_command(redis_client, {'command': 'unpark', **fields, 'why': 'passed', 'newStatus': 'in-progress'})
        wait_for(lambda: status_of(item) == 'in-progress', expected='the unpark to be applied',
                 observed=lambda: status_of(item))
    assert marker(item) is None
