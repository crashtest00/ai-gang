"""
projection-integrity.md REQ-08 and REQ-09: a transition may name the status
it expects, and a repeated status is reported as no change.

Driven through the two surfaces a caller reaches from outside, the HTTP
transition and the `transitionStatus` command. No test here calls a function
or passes an argument that only the new code has, so against older code each
one fails on the behaviour it names.
"""

from __future__ import annotations

import json
import logging
import threading
import uuid

import pytest
from django.db import connection, transaction
from django.test import Client

from workitems import command_consumer, project_config, store
from workitems.envelope import Kind, build_envelope
from workitems.models import OutboxEvent, WorkItem, WorkItemComment, WorkItemHistory
from workitems.stream_topology import COMMAND_GROUP, command_stream_name
from workitems.streams import attempts_key, dead_letter_stream_name, publish

from tests.jira_fixture import permissive_jira, posted_comment_texts  # noqa: F401 - a pytest fixture, used by name
from tests.wait_support import wait_for

PROJECT = 'test-project'
STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': 'ac', 'constraints': 'c',
                 'edgeCases': 'e', 'outOfScope': 'oos'}
MISMATCH = 'EXPECTED_STATUS_MISMATCH'


def make(status='in-review', **fields):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': 'task', 'displayName': 'X',
                             'status': status, **fields})
    return item_id


def transition(item_id, status, **body):
    return Client().post(f'/admin/work-items/{item_id}/transition', data=json.dumps({'status': status, **body}),
                         content_type='application/json')


def command(item_id, status, **payload):
    return build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload={
        'command': 'transitionStatus', 'actor': 'tester', 'workItemId': str(item_id), 'status': status, **payload,
    })


def status_of(item_id):
    return WorkItem.objects.get(id=item_id).status


def moves(item_id):
    """The item's recorded status changes, as (from, to)."""
    return list(WorkItemHistory.objects.filter(work_item_id=item_id, field='status')
                 .exclude(old_value=None).order_by('id').values_list('old_value', 'new_value'))


def status_events(item_id):
    return OutboxEvent.objects.filter(work_item_id=item_id, event_type='work_item.status_changed').count()


def bodies(item_id):
    return list(WorkItemComment.objects.filter(work_item_id=item_id).values_list('body', flat=True))


def recorded(item_id):
    """Everything a refused or repeated transition must leave as it was."""
    return (WorkItemHistory.objects.filter(work_item_id=item_id).count(),
            OutboxEvent.objects.filter(work_item_id=item_id).count(),
            WorkItemComment.objects.filter(work_item_id=item_id).count(),
            WorkItem.objects.values_list('status', 'updated_at').get(id=item_id))


def no_change_lines(caplog):
    return [r.getMessage() for r in caplog.records if 'no change' in r.getMessage()]


def _sessions_waiting_on_a_lock():
    with connection.cursor() as cursor:
        # Inside a transaction the activity view is otherwise read once.
        cursor.execute('SELECT pg_stat_clear_snapshot()')
        cursor.execute("SELECT count(*) FROM pg_stat_activity "
                       "WHERE datname = current_database() AND wait_event_type = 'Lock'")
        return cursor.fetchone()[0]


# ---------------------------------------------------------------------------
# REQ-08 — the expected status
# ---------------------------------------------------------------------------

def test_req08_of_two_concurrent_transitions_that_expect_the_same_status_one_is_refused(clean_db):
    """Both requests are held at the row lock, past the first comparison, so
    only the second comparison can decide between them."""
    item_id = make('in-review')
    answers = {}

    def attempt(status):
        try:
            answers[status] = transition(item_id, status, expectedStatus='in-review')
        finally:
            connection.close()

    threads = [threading.Thread(target=attempt, args=(status,), daemon=True) for status in ('done', 'in-progress')]
    with transaction.atomic():
        WorkItem.objects.select_for_update().get(id=item_id)
        for thread in threads:
            thread.start()
        wait_for(lambda: _sessions_waiting_on_a_lock() == 2, timeout_s=20,
                 expected='both transitions waiting for the row', observed=_sessions_waiting_on_a_lock)
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive(), 'a transition did not finish'

    winner = status_of(item_id)
    loser = {'done': 'in-progress', 'in-progress': 'done'}[winner]
    assert moves(item_id) == [('in-review', winner)]
    assert status_events(item_id) == 1
    assert answers[winner].status_code == 200 and answers[winner].json()['statusChanged'] is True
    assert answers[loser].status_code == 409
    refusal = answers[loser].json()
    assert refusal['error'] == MISMATCH
    assert f'its status is "{winner}"' in refusal['message'] and 'expected "in-review"' in refusal['message']


def test_req08_a_command_delivered_twice_succeeds_once_with_no_comment(clean_db):
    item_id = make('in-review')
    envelope = command(item_id, 'done', expectedStatus='in-review')

    command_consumer._handler(envelope)
    command_consumer._handler(envelope)

    assert moves(item_id) == [('in-review', 'done')]
    assert status_events(item_id) == 1
    assert bodies(item_id) == []


def test_req08_a_command_with_a_wrong_expectation_is_refused_for_good_with_one_comment(
        clean_db, redis_client, redis_factory):
    """Over the real stream: each delivery is dead-lettered on its first
    attempt, and the two leave one comment between them."""
    item_id = make('in-review')
    before = recorded(item_id)
    envelope = command(item_id, 'done', expectedStatus='in-progress')
    stream = command_stream_name(PROJECT)
    dead = dead_letter_stream_name(stream)

    consumer = command_consumer.create_command_consumer(redis_factory, PROJECT, consumer_name='test-expected')
    consumer.start()
    try:
        for deliveries in (1, 2):
            publish(redis_client, stream, envelope)
            wait_for(lambda: redis_client.xlen(dead) == deliveries,
                     expected=f'{deliveries} dead-letter entries after {deliveries} deliveries',
                     observed=lambda: (redis_client.xlen(dead),
                                       redis_client.hgetall(attempts_key(stream, COMMAND_GROUP))))
    finally:
        consumer.stop()

    comments = bodies(item_id)
    assert len(comments) == 1, comments
    assert comments[0].startswith('[system] transitionStatus rejected: ')
    assert 'its status is "in-review"' in comments[0] and 'expected "in-progress"' in comments[0]
    history, events, _comments, row = recorded(item_id)
    assert (history, row) == (before[0], before[3])
    assert status_events(item_id) == 0


def test_req08_a_wrong_expectation_over_http_is_answered_409_and_leaves_nothing(clean_db):
    item_id = make('in-review')
    before = recorded(item_id)

    res = transition(item_id, 'done', expectedStatus='in-progress')

    assert res.status_code == 409
    assert res.json()['error'] == MISMATCH
    assert 'its status is "in-review"' in res.json()['message']
    assert 'expected "in-progress"' in res.json()['message']
    assert recorded(item_id) == before


@pytest.mark.parametrize('surface', ['http', 'command'])
def test_req08_a_release_request_with_a_wrong_expectation_gets_no_comment_from_the_release_gate(
        clean_db, permissive_jira, surface):  # noqa: F811
    """The beta queue is not clear, so the gate would refuse and comment if
    it were reached. The gate at the request is the one of a project with an
    external tracker (Release in Vertair REQ-03)."""
    release_id = make('proposed', type='release', externalKey='TP-1')
    make('in-review', type='story', storyDetail=STORY_DETAIL, externalKey='TP-2')
    project_config.set_mode(PROJECT, 'jira')

    if surface == 'http':
        res = transition(release_id, 'in-progress', expectedStatus='in-review')
        assert posted_comment_texts() == []
        assert (res.status_code, res.json()['error']) == (409, MISMATCH)
    else:
        with pytest.raises(Exception) as refused:
            command_consumer._handler(command(release_id, 'in-progress', expectedStatus='in-review'))
        [comment] = posted_comment_texts()
        assert 'transitionStatus rejected: ' in comment, 'the refusal, not the gate'
        assert refused.value.code == MISMATCH
    assert status_of(release_id) == 'proposed'


def test_req08_a_release_request_with_the_right_expectation_still_meets_the_release_gate(
        clean_db, permissive_jira):  # noqa: F811
    """The gate at the request is the one of a project with an external
    tracker (Release in Vertair REQ-03)."""
    release_id = make('proposed', type='release', externalKey='TP-1')
    make('in-review', type='story', storyDetail=STORY_DETAIL, externalKey='TP-2')
    project_config.set_mode(PROJECT, 'jira')

    res = transition(release_id, 'in-progress', expectedStatus='proposed')

    assert (res.status_code, res.json()['error']) == (400, 'RELEASE_GATE_REJECTED')
    assert status_of(release_id) == 'proposed'


@pytest.mark.parametrize('body', [{}, {'expectedStatus': None}], ids=['left out', 'null'])
def test_req08_a_request_with_no_expected_status_is_not_compared(clean_db, body):
    over_http, by_command = make('in-review'), make('in-review')

    assert transition(over_http, 'done', **body).status_code == 200
    command_consumer._handler(command(by_command, 'done', **body))

    assert (status_of(over_http), status_of(by_command)) == ('done', 'done')


def test_req08_the_requested_status_already_reached_is_no_change_whatever_was_expected(clean_db):
    item_id = make('done')
    before = recorded(item_id)

    res = transition(item_id, 'done', expectedStatus='in-review')

    assert res.status_code == 200, res.content
    assert res.json()['statusChanged'] is False
    assert recorded(item_id) == before


def test_req08_a_met_expectation_skips_no_validation(clean_db):
    blocker = make('proposed')
    dependent = make('waiting-on-dependency')
    store.create_link(blocker, dependent, 'blocks', actor='tester')

    res = transition(dependent, 'ready', expectedStatus='waiting-on-dependency')

    assert (res.status_code, res.json()['error']) == (400, 'DEPENDENCY_GATE_REJECTED')


def test_req08_statuses_are_compared_as_stored_custom_ones_included(clean_db):
    project_config.declare_custom_status(PROJECT, 'qa-review', 'in-review')
    item_id = make('qa-review')

    for expected in ('in-review', 'no-such-status', ''):
        refused = transition(item_id, 'done', expectedStatus=expected)
        assert (refused.status_code, refused.json()['error']) == (409, MISMATCH), expected
    assert status_of(item_id) == 'qa-review'
    assert transition(item_id, 'done', expectedStatus='qa-review').status_code == 200


def test_req08_an_externally_tracked_item_is_compared_once_and_a_present_status_is_still_pushed(
        clean_db, permissive_jira, caplog):  # noqa: F811
    item_id = make('in-review', externalKey='TP-950')
    project_config.set_mode(PROJECT, 'jira')
    path = '/rest/api/3/issue/TP-950/transitions'
    pushed = []
    permissive_jira.routes[('GET', path)] = lambda query, body: (200, {'transitions': [
        {'id': '31', 'to': {'name': 'In Progress'}}, {'id': '41', 'to': {'name': 'In Review'}}]})
    permissive_jira.routes[('POST', path)] = lambda query, body: (pushed.append(body), (200, None))[1]

    refused = transition(item_id, 'in-progress', expectedStatus='ready')
    assert (refused.status_code, refused.json()['error']) == (409, MISMATCH)
    assert pushed == []

    met = transition(item_id, 'in-progress', expectedStatus='in-review')
    present = transition(item_id, 'in-review', expectedStatus='ready')
    for answer in (met, present):
        assert answer.status_code == 202, answer.content
        assert answer.json() == {'posted': True, 'workItemId': str(item_id), 'deferred': False}
    assert pushed == [{'transition': {'id': '31'}}, {'transition': {'id': '41'}}]

    with caplog.at_level(logging.INFO):
        command_consumer._handler(command(item_id, 'in-review'))
    assert len(pushed) == 3
    assert no_change_lines(caplog) == []


# ---------------------------------------------------------------------------
# REQ-09 — a repeated status
# ---------------------------------------------------------------------------

def test_req09_the_same_http_transition_twice_answers_status_changed_true_then_false(clean_db):
    item_id = make('in-review')

    first, second = transition(item_id, 'done'), transition(item_id, 'done')

    assert (first.status_code, second.status_code) == (200, 200)
    assert (first.json()['statusChanged'], second.json()['statusChanged']) == (True, False)
    assert moves(item_id) == [('in-review', 'done')]
    assert status_events(item_id) == 1
    detail_only = {'artifact_links', 'baseline', 'specification_link'}
    row = {k: v for k, v in Client().get(f'/work-items/{item_id}').json().items() if k not in detail_only}
    for answer in (first, second):
        assert {k: v for k, v in answer.json().items() if k != 'statusChanged'} == row, 'the other fields are as before'


def test_req09_a_command_for_the_present_status_leaves_one_log_line_and_nothing_else(clean_db, caplog):
    item_id = make('in-review')
    before = recorded(item_id)

    with caplog.at_level(logging.INFO):
        command_consumer._handler(command(item_id, 'in-review'))

    [line] = no_change_lines(caplog)
    assert str(item_id) in line
    assert recorded(item_id) == before


def test_req09_a_command_that_changes_the_status_logs_no_such_line(clean_db, caplog):
    item_id = make('in-review')

    with caplog.at_level(logging.INFO):
        command_consumer._handler(command(item_id, 'done'))

    assert status_of(item_id) == 'done'
    assert no_change_lines(caplog) == []


@pytest.mark.parametrize('body', [{}, {'expectedStatus': 'ready'}, {'expectedStatus': 'proposed'}],
                         ids=['none', 'met', 'wrong'])
def test_req09_the_validations_still_run_for_a_repeated_status(clean_db, body):
    blocker, dependent = make('proposed'), make('ready')
    store.create_link(blocker, dependent, 'blocks', actor='tester')
    WorkItem.objects.filter(id=dependent).update(status='ready')

    res = transition(dependent, 'ready', **body)

    assert (res.status_code, res.json()['error']) == (400, 'DEPENDENCY_GATE_REJECTED')
