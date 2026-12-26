"""
story-acceptance.md REQ-03, REQ-04 and REQ-05:
``POST /api/work-items/<id>/acceptance``.

A story reaches `in-review` as in the read's tests, and every write sends what
the real read gave, as the acceptance view does. The dispatch after a
rejection and the count of failed checks are ScrumMaster's and are tested with
it: here a rejection is shown to leave alone what they read.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.db import connection, transaction
from django.test import Client

from library import chat
from library.auth import issue_project_token
from tests.a2a_support import wait_for
from tests.test_expected_status import _sessions_waiting_on_a_lock
from tests.test_library_app_support import (
    agent_client, bearer, csrf, issue, person as person_outside_the_group,
)
from tests.test_library_work_item import person
from tests.test_story_acceptance_read import (
    CRITERIA, CRITERIA_FIELD, alice, checked_story, deploy, read, set_criteria, url,  # noqa: F401 - alice is a fixture
)
from tests.test_story_gate import events, finish, gate, start_check  # noqa: F401 - gate is a fixture
from tests.test_subtask_completion import (
    BETA_URL, PROJECT, STORY_DETAIL, comments, history, make, make_story, move, report, status,
)
from workitems import acceptance, project_config, store
from workitems.models import (
    AcceptanceEntry, AcceptanceRecord, AccessLog, BetaDeploymentRecord, OutboxEvent, ThreadValue, WorkItem,
    WorkItemComment, WorkItemHistory, WorkItemParking, WorkItemStoryDetail,
)

SHOWN = ('reviewId', 'checkId', 'verdictAt', 'deploymentId')


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def shown(client, story):
    """The four values as the read gives them."""
    body = read(client, story)
    check, deployment = body['check'] or {}, body['deployment'] or {}
    return {'reviewId': body['reviewId'], 'checkId': check.get('id'), 'verdictAt': check.get('verdictAt'),
            'deploymentId': deployment.get('id')}


def entry(criterion, decision='accepted', **more):
    if decision != 'accepted':
        more.setdefault('note', f'Because of {criterion}')
    return {'criterion': criterion, 'decision': decision, **more}


def entries(*decisions):
    return [entry(text, decision) for text, decision in zip(CRITERIA, decisions or ('accepted',) * 3)]


def send(client, story, body, *, token=None, **headers):
    token = csrf(client) if token is None else token
    return client.post(url(story), body if isinstance(body, (str, bytes)) else json.dumps(body),
                       content_type='application/json', headers={'X-CSRFToken': token, **headers})


def stored():
    """Everything that a write may change."""
    return tuple(list(rows) for rows in (
        AcceptanceRecord.objects.order_by('id').values_list('id', flat=True),
        AcceptanceEntry.objects.order_by('id').values_list('id', flat=True),
        WorkItemComment.objects.order_by('id').values_list('id', flat=True),
        WorkItem.objects.order_by('id').values_list('id', 'status'),
        WorkItemHistory.objects.order_by('id').values_list('id', flat=True),
        OutboxEvent.objects.order_by('id').values_list('id', flat=True)))


def assert_refused(client, story, body, code, error=None, *, says=''):
    before = stored()
    answer = send(client, story, body)
    assert answer.status_code == code, answer.content
    given = answer.json()
    assert set(given) == {'error', 'message'}
    assert error is None or given['error'] == error
    assert says in given['message']
    assert stored() == before
    return given['message']


def refusals():
    return list(AccessLog.objects.filter(operation='recordAcceptance.refused').order_by('id')
                .values_list('work_item_id', 'actor'))


def story_in_review(client, **detail):
    """A checked story and a complete body that accepts it."""
    story, child, check = checked_story()
    if detail:
        WorkItemStoryDetail.objects.filter(work_item_id=story).update(**detail)
    return story, check, {**shown(client, story), 'entries': entries()}


# ---------------------------------------------------------------------------
# REQ-03: accepting
# ---------------------------------------------------------------------------

def test_req03_three_accepted_entries_make_one_record_and_the_story_done_by_the_person(alice):  # noqa: F811
    story, check, body = story_in_review(alice)
    before = len(comments(story))
    body['entries'][1]['acceptedRisk'] = 'The total is rounded'
    body['entries'][2]['acceptedRisk'] = '  '

    answer = send(alice, story, body)

    assert answer.status_code == 201, answer.content
    given = answer.json()
    row = AcceptanceRecord.objects.get()
    deployment = BetaDeploymentRecord.objects.get()
    assert given == acceptance.serialize_record(row)
    assert {key: given[key] for key in SHOWN} == {key: body[key] for key in SHOWN}
    assert (given['outcome'], given['acceptedBy'], given['workItemId'], given['verdict'], given['revision'],
            given['buildIdentifier'], given['betaUrl']) == (
        'accepted', 'alice', str(story), 'pass', deployment.deployed_sha, deployment.build_identifier, BETA_URL)
    assert [(e['position'], e['criterion'], e['decision'], e['acceptedRisk'], e['verifierVerdict'])
            for e in given['entries']] == [
        (1, CRITERIA[0], 'accepted', None, 'pass'), (2, CRITERIA[1], 'accepted', 'The total is rounded', 'ambiguous'),
        (3, CRITERIA[2], 'accepted', None, 'pass')]
    assert status(story) == 'done' and history(story)[-1] == ('in-review', 'done', 'alice')
    assert len(comments(story)) == before
    moved = OutboxEvent.objects.filter(work_item_id=story, event_type='work_item.status_changed').latest('created_at')
    assert (moved.payload['status'], moved.payload['origin']) == ('done', 'admin-ui')
    assert read(alice, story)['records'] == [given]
    assert refusals() == []


def test_req03_a_qualified_entry_still_accepts_and_keeps_its_note(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    body['entries'] = entries('accepted', 'accepted-with-qualification', 'accepted')
    assert send(alice, story, body).status_code == 201
    assert status(story) == 'done'
    assert AcceptanceEntry.objects.get(position=2).note == f'Because of {CRITERIA[1]}'


def test_req03_the_effects_of_done_follow(alice):  # noqa: F811
    epic = make('Epic', type_='epic')
    story, _, body = story_in_review(alice)
    WorkItem.objects.filter(id=story).update(parent_id=epic)
    waiting = make('Waiting', status='waiting-on-dependency')
    store.create_link(story, waiting, 'blocks', actor='tester')

    assert send(alice, story, body).status_code == 201

    assert status(epic) == 'done' and status(waiting) == 'ready'


def test_req03_two_equal_criterion_lines_need_one_entry(alice):  # noqa: F811
    story, _, body = story_in_review(alice, acceptance_criteria=f'- {CRITERIA[0]}\n* {CRITERIA[0]}')
    body['entries'] = [entry(CRITERIA[0])]
    assert send(alice, story, body).status_code == 201
    assert AcceptanceEntry.objects.count() == 1


def test_req03_a_story_with_no_check_and_no_deployment_is_accepted_with_nulls(alice):  # noqa: F811
    story = make_story(status='in-review', storyDetail={**STORY_DETAIL, 'acceptanceCriteria': CRITERIA_FIELD})
    move(story, 'in-progress', 'in-review')
    body = {**shown(alice, story), 'entries': entries()}
    assert [body[key] for key in SHOWN[1:]] == [None] * 3

    answer = send(alice, story, body)

    assert answer.status_code == 201, answer.content
    given = answer.json()
    assert [given[key] for key in ('checkId', 'verdict', 'verdictAt', 'deploymentId', 'revision', 'buildIdentifier',
                                   'betaUrl')] == [None] * 7


# ---------------------------------------------------------------------------
# REQ-03: what the body may be
# ---------------------------------------------------------------------------

def changed(**values):
    return lambda body: {**body, **values}


def first_entry(**values):
    return lambda body: {**body, 'entries': [{**body['entries'][0], **values}, *body['entries'][1:]]}


BAD_BODIES = {
    'no JSON': (lambda body: 'not json', ''),
    'not UTF-8': (lambda body: b'"\xff"', ''),
    'a list': (lambda body: [body], 'must be a JSON object'),
    **{f'no {key}': (lambda body, key=key: {k: v for k, v in body.items() if k != key}, key)
       for key in (*SHOWN, 'entries')},
    'an actor': (changed(actor='bob'), 'actor'),
    **{f'a number as {key}': (changed(**{key: 7}), key) for key in SHOWN},
    'entries null': (changed(entries=None), 'entries'),
    'entry not an object': (changed(entries=['x']), 'entry 1'),
    'entry with another key': (first_entry(verifierVerdict='pass'), 'verifierVerdict'),
    'unknown decision': (first_entry(decision='maybe'), 'decision'),
    'decision of another type': (first_entry(decision=['accepted']), 'decision'),
    'rejected with no note': (first_entry(decision='rejected'), 'note'),
    'rejected with a blank note': (first_entry(decision='rejected', note=' \n'), 'note'),
    'qualified with no note': (first_entry(decision='accepted-with-qualification'), 'note'),
    'accepted with a note': (first_entry(note='Fine'), 'note'),
    'a risk of another type': (first_entry(acceptedRisk=1), 'acceptedRisk'),
    'NUL in a note': (first_entry(decision='rejected', note='a\0b'), 'cannot be stored'),
    'half a surrogate in a note': (first_entry(decision='rejected', note='a\ud800'), 'cannot be stored'),
    'NUL in a risk': (first_entry(acceptedRisk='a\0b'), 'cannot be stored'),
    'NUL in a criterion': (first_entry(criterion='a\0b'), 'cannot be stored'),
    'half a surrogate in an id': (changed(reviewId='\udfff'), 'cannot be stored'),
    'NUL in the deployment': (changed(deploymentId='\0'), 'cannot be stored'),
}


@pytest.mark.parametrize('case', BAD_BODIES)
def test_req03_a_bad_body_answers_400_and_writes_nothing(alice, case):  # noqa: F811
    story, _, body = story_in_review(alice)
    alter, says = BAD_BODIES[case]
    assert_refused(alice, story, alter(body), 400, 'invalid body', says=says)


# ---------------------------------------------------------------------------
# REQ-03: the story as it is now
# ---------------------------------------------------------------------------

def test_req03_an_unknown_id_a_malformed_id_and_another_type_answer_404(alice):  # noqa: F811
    _, _, body = story_in_review(alice)
    for item in (uuid.uuid4(), 'not-an-id', make('Task', status='in-review')):
        assert_refused(alice, item, body, 404, 'no such story')


@pytest.mark.parametrize('at', ['in-progress', 'done', 'proposed', 'cancelled'])
def test_req03_a_story_that_is_not_in_review_answers_409(alice, at):  # noqa: F811
    story, _, body = story_in_review(alice)
    WorkItem.objects.filter(id=story).update(status=at)
    assert_refused(alice, story, body, 409, 'NOT_IN_REVIEW', says=f'`{at}`')


def test_req03_after_the_story_went_back_and_returned_the_earlier_review_answers_409(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    move(story, 'in-progress', 'in-review')
    now = shown(alice, story)
    assert now['reviewId'] != body['reviewId']
    assert_refused(alice, story, body, 409, 'REVIEW_CHANGED')
    assert_refused(alice, story, {**body, 'reviewId': None}, 409, 'REVIEW_CHANGED')
    assert send(alice, story, {**now, 'entries': entries()}).status_code == 201


def test_req03_after_the_check_ran_again_the_earlier_verdict_time_answers_409(alice):  # noqa: F811
    story, check, body = story_in_review(alice)
    move(check, 'ready')
    assert_refused(alice, story, body, 409, 'CHECK_CHANGED')
    move(check, 'in-progress')
    finish(check)
    now = shown(alice, story)
    assert now['checkId'] == body['checkId'] and now['verdictAt'] > body['verdictAt']

    assert_refused(alice, story, body, 409, 'CHECK_CHANGED')
    assert_refused(alice, story, {**body, 'checkId': None, 'verdictAt': None}, 409, 'CHECK_CHANGED')
    assert_refused(alice, story, {**now, 'checkId': str(uuid.uuid4()), 'entries': entries()}, 409, 'CHECK_CHANGED')

    answer = send(alice, story, {**now, 'entries': entries()})
    assert answer.status_code == 201 and answer.json()['verdictAt'] == now['verdictAt']


def test_req03_a_subtask_done_during_the_review_makes_the_earlier_check_409_and_none_201(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    move(make('Late subtask', parent=story), 'done')

    assert_refused(alice, story, body, 409, 'CHECK_CHANGED')

    answer = send(alice, story, {**body, 'checkId': None, 'verdictAt': None})
    assert answer.status_code == 201, answer.content
    assert (answer.json()['checkId'], answer.json()['verdict']) == (None, None)


def test_req03_an_unfinished_subtask_does_not_stop_the_write_and_does_not_move_the_story_later(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    late = make('Late subtask', parent=story)
    assert send(alice, story, body).status_code == 201
    move(late, 'done')
    assert status(story) == 'done'


def test_req03_a_verdict_recorded_after_the_write_changes_nothing(alice):  # noqa: F811
    story, check, body = story_in_review(alice)
    given = send(alice, story, body).json()
    move(check, 'ready', 'in-progress')
    finish(check, 'fail')
    assert status(story) == 'done' and read(alice, story)['records'] == [given]


def test_req03_the_older_deployment_that_the_person_saw_is_stored(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    older = BetaDeploymentRecord.objects.get()
    deploy('newer-sha')
    assert shown(alice, story)['deploymentId'] != body['deploymentId']

    answer = send(alice, story, body)

    assert answer.status_code == 201, answer.content
    assert (answer.json()['deploymentId'], answer.json()['revision']) == (str(older.id), older.deployed_sha)


def test_req03_a_deployment_that_is_not_the_projects_answers_409(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    other = BetaDeploymentRecord.objects.create(
        project='another-project', deployed_sha='sha', build_identifier='b', work_item_ids=[])
    for given in (str(other.id), str(uuid.uuid4()), 'not-an-id', ''):
        assert_refused(alice, story, {**body, 'deploymentId': given}, 409, 'UNKNOWN_DEPLOYMENT')
    assert_refused(alice, story, {**body, 'deploymentId': None}, 409, 'DEPLOYMENT_CHANGED')


def childless_story():
    story = make_story(pr=1, storyDetail={**STORY_DETAIL, 'acceptanceCriteria': CRITERIA_FIELD})
    report(1)
    return story


def test_req03_a_newer_deployment_of_a_childless_story_makes_its_earlier_check_409(alice):  # noqa: F811
    story = childless_story()
    finish(start_check(story))
    assert status(story) == 'in-review'
    body = {**shown(alice, story), 'entries': entries()}
    assert body['checkId'] is not None
    deploy('newer-sha', story)
    assert_refused(alice, story, body, 409, 'CHECK_CHANGED')


def test_req03_a_newer_deployment_of_a_childless_story_with_no_check_answers_201(alice):  # noqa: F811
    story = childless_story()
    move(story, 'in-review')
    body = {**shown(alice, story), 'entries': entries()}
    assert body['checkId'] is None and body['deploymentId'] is not None
    deploy('newer-sha', story)
    answer = send(alice, story, body)
    assert answer.status_code == 201 and answer.json()['deploymentId'] == body['deploymentId']


@pytest.mark.parametrize('field', ['', '- \n\n'])
def test_req03_a_story_with_no_criteria_answers_409_and_says_to_write_them(alice, field):  # noqa: F811
    story, _, body = story_in_review(alice, acceptance_criteria=field)
    for given in (body['entries'], []):
        assert_refused(alice, story, {**body, 'entries': given}, 409, 'NO_CRITERIA', says='Write them')


def test_req03_entries_that_do_not_match_answer_409_and_name_each(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    says = assert_refused(alice, story, {**body, 'entries': [entry(CRITERIA[0]), entry('Another'), entry('One more')]},
                          409, 'CRITERIA_MISMATCH')
    for text in (CRITERIA[1], CRITERIA[2], 'Another', 'One more'):
        assert f'"{text}"' in says
    assert CRITERIA[0] not in says
    assert_refused(alice, story, {**body, 'entries': [*entries(), entry(CRITERIA[0])]}, 409, 'CRITERIA_MISMATCH',
                   says=CRITERIA[0])
    set_criteria(story, CRITERIA_FIELD + '\n- Written while the person read')
    assert_refused(alice, story, body, 409, 'CRITERIA_MISMATCH', says='Written while the person read')


@pytest.mark.parametrize('decision', ['accepted', 'rejected'])
def test_req03_a_gate_that_refuses_answers_409_with_its_reason(alice, decision):  # noqa: F811
    story, _, body = story_in_review(alice)
    project_config.set_mode(PROJECT, 'jira', jira_project_key='TP')
    assert_refused(alice, story, {**body, 'entries': entries(decision, 'accepted', 'accepted')}, 409,
                   'WRITE_GATE_REJECTED', says='project is in Jira mode')


@pytest.mark.parametrize('decision', ['accepted', 'rejected'])
def test_req03_an_empty_required_field_answers_409_and_names_it(alice, decision):  # noqa: F811
    story, _, body = story_in_review(alice, edge_cases='')
    assert_refused(alice, story, {**body, 'entries': entries(decision, 'accepted', 'accepted')}, 409,
                   'VALIDATION_ERROR', says='edgeCases')


def test_req03_the_first_refusal_that_holds_is_given_in_order(gate):  # noqa: F811
    """Every fault at once, taken away one by one."""
    client = person_outside_the_group('bob')
    story, _, check = checked_story()
    right = {**shown(client, story), 'entries': entries()}
    wrong = {'reviewId': '0', 'checkId': None, 'verdictAt': None, 'deploymentId': None, 'entries': [entry('Another')]}
    body = {**wrong, 'extra': 1}
    set_criteria(story, '')
    WorkItemStoryDetail.objects.filter(work_item_id=story).update(edge_cases='')
    WorkItem.objects.filter(id=story).update(status='in-progress')
    project_config.set_mode(PROJECT, 'jira', jira_project_key='TP')
    target = 'not-an-id'

    def refused(code, error):
        assert_refused(client, target, body, code, error)

    refused(403, None)
    get_user_model().objects.get(username='bob').groups.add(Group.objects.get_or_create(name='assignable-users')[0])
    refused(400, 'invalid body')
    del body['extra']
    refused(404, 'no such story')
    target = story
    refused(409, 'NOT_IN_REVIEW')
    WorkItem.objects.filter(id=story).update(status='in-review')
    refused(409, 'REVIEW_CHANGED')
    body['reviewId'] = right['reviewId']
    refused(409, 'CHECK_CHANGED')
    body.update(checkId=right['checkId'], verdictAt=right['verdictAt'])
    refused(409, 'DEPLOYMENT_CHANGED')
    body['deploymentId'] = right['deploymentId']
    refused(409, 'NO_CRITERIA')
    set_criteria(story, CRITERIA_FIELD)
    refused(409, 'CRITERIA_MISMATCH')
    body['entries'] = right['entries']
    refused(409, 'WRITE_GATE_REJECTED')
    project_config.set_mode(PROJECT, 'local')
    refused(409, 'VALIDATION_ERROR')
    WorkItemStoryDetail.objects.filter(work_item_id=story).update(edge_cases='None')
    assert send(client, story, body).status_code == 201


# ---------------------------------------------------------------------------
# REQ-03: one transaction, and one of two writes
# ---------------------------------------------------------------------------

def test_req03_a_repeated_request_answers_409_and_writes_nothing(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    assert send(alice, story, body).status_code == 201
    assert_refused(alice, story, body, 409, 'NOT_IN_REVIEW')
    assert AcceptanceRecord.objects.count() == 1


@pytest.mark.parametrize('decision', ['accepted', 'rejected'])
def test_req03_a_failure_after_the_record_is_written_leaves_nothing(alice, monkeypatch, decision):  # noqa: F811
    story, _, body = story_in_review(alice)
    body['entries'] = entries(decision, 'accepted', 'accepted')
    before, reached = stored(), []

    def fail(*args, **kwargs):
        reached.append((AcceptanceRecord.objects.count(), AcceptanceEntry.objects.count()))
        raise RuntimeError('the service stopped')

    monkeypatch.setattr(store, '_transition_status_core', fail)
    token = csrf(alice)
    with pytest.raises(RuntimeError):
        send(alice, story, body, token=token)

    assert reached == [(1, 3)], 'the record was there when it failed'
    assert stored() == before and status(story) == 'in-review'


def test_req03_of_two_writes_at_once_from_two_people_one_is_stored(alice):  # noqa: F811
    """Two connections and two accounts. Both requests are held at the story's
    row, so only what each reads after the lock can decide between them."""
    bob = person('bob')
    story, _, body = story_in_review(alice)
    bodies = {'alice': (alice, csrf(alice), body),
              'bob': (bob, csrf(bob), {**body, 'entries': entries('accepted', 'rejected', 'accepted')})}
    before, answers = len(comments(story)), {}

    def attempt(name):
        client, token, given = bodies[name]
        try:
            answers[name] = send(client, story, given, token=token)
        finally:
            connection.close()

    threads = [threading.Thread(target=attempt, args=(name,), daemon=True) for name in bodies]
    with transaction.atomic():
        WorkItem.objects.select_for_update().get(id=story)
        for thread in threads:
            thread.start()
        wait_for(lambda: _sessions_waiting_on_a_lock() == 2, timeout_s=20,
                 expected='both writes waiting for the story', observed=_sessions_waiting_on_a_lock)
    for thread in threads:
        thread.join(timeout=30)
        assert not thread.is_alive(), 'a write did not finish'

    row = AcceptanceRecord.objects.get()
    winner, loser = row.accepted_by, {'alice': 'bob', 'bob': 'alice'}[row.accepted_by]
    assert answers[winner].status_code == 201 and answers[winner].json()['id'] == str(row.id)
    assert answers[loser].status_code == 409 and answers[loser].json()['error'] == 'NOT_IN_REVIEW'
    outcome, after = {'alice': ('accepted', 'done'), 'bob': ('rejected', 'in-progress')}[winner]
    assert (row.outcome, status(story)) == (outcome, after)
    assert history(story)[-1] == ('in-review', after, winner)
    assert len(comments(story)) - before == (1 if winner == 'bob' else 0)
    assert read(bodies[loser][0], story)['records'] == [answers[winner].json()]


# ---------------------------------------------------------------------------
# REQ-04: a rejection
# ---------------------------------------------------------------------------

def test_req04_a_rejected_entry_posts_its_reason_and_sends_the_story_back(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    before = len(comments(story))
    body['entries'] = [entry(CRITERIA[0]), entry(CRITERIA[1], 'rejected', note='The total is wrong'),
                       entry(CRITERIA[2])]

    answer = send(alice, story, body)

    assert answer.status_code == 201 and answer.json()['outcome'] == 'rejected'
    row = AcceptanceRecord.objects.get()
    assert row.outcome == 'rejected' and row.entries.count() == 3
    [comment] = comments(story)[before:]
    assert (comment.author, comment.body, comment.source_message_id) == (
        'alice', f'Rejected: {CRITERIA[1]}\n\nThe total is wrong', f'acceptance:{row.id}:2')
    assert history(story)[-1] == ('in-review', 'in-progress', 'alice')
    moved = WorkItemHistory.objects.filter(work_item_id=story, field='status').latest('occurred_at')
    assert comment.created_at < moved.occurred_at, 'the reason is there when the story moves'


def test_req04_two_rejected_entries_post_two_comments_in_the_order_of_the_criteria(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    before = len(comments(story))
    body['entries'] = list(reversed(entries('rejected', 'accepted', 'rejected')))

    assert send(alice, story, body).status_code == 201

    row = AcceptanceRecord.objects.get()
    assert [(c.source_message_id, CRITERIA[0] in c.body, CRITERIA[2] in c.body) for c in comments(story)[before:]] == [
        (f'acceptance:{row.id}:1', True, False), (f'acceptance:{row.id}:3', False, True)]


def test_req04_a_rejection_adds_no_work_and_no_failed_check(alice):  # noqa: F811
    story, _, check = checked_story('fail')
    body = {**shown(alice, story), 'entries': entries('rejected', 'accepted', 'accepted')}
    work = set(WorkItem.objects.values_list('id', flat=True))
    values = list(ThreadValue.objects.order_by('id').values())
    due = [event.id for event in events(story)]

    assert send(alice, story, body).status_code == 201

    assert set(WorkItem.objects.values_list('id', flat=True)) == work
    assert list(ThreadValue.objects.order_by('id').values()) == values and status(check) == 'done'
    assert [event.id for event in events(story)] == due and not WorkItemParking.objects.exists()


def test_req04_a_comment_and_a_move_by_hand_still_send_the_story_back_with_no_record(alice):  # noqa: F811
    story, _, _ = checked_story()
    before = len(comments(story))
    answer = alice.post(f'/api/work-items/{story}/comments', json.dumps({'body': 'Not yet'}),
                        content_type='application/json', headers={'X-CSRFToken': csrf(alice)})
    assert answer.status_code == 201, answer.content
    move(story, 'in-progress', actor='alice')
    assert status(story) == 'in-progress' and len(comments(story)) == before + 1
    assert not AcceptanceRecord.objects.exists()


# ---------------------------------------------------------------------------
# REQ-05: who may write
# ---------------------------------------------------------------------------

def chat_credential(redis_client):
    """A chat's credential with its live session, as the chat's start writes them."""
    credential = issue('library-chat', 'chat')
    session = str(uuid.uuid4())
    redis_client.set(chat.credential_key(credential.id), session)
    redis_client.hset(chat.record_key(session), mapping={
        'sessionId': session, 'credentialId': str(credential.id), 'username': 'alice', 'answered': '1'})
    redis_client.set(chat.live_key(session), '1')
    return credential


@pytest.fixture
def credential(request, redis_client):
    """A live credential of the kind that the test names, and its actor."""
    if request.param == 'project':
        return issue_project_token(PROJECT)[1], f'project:{PROJECT}'
    issued = issue() if request.param == 'agent' else chat_credential(redis_client)
    return issued.token, issued.name


@pytest.mark.parametrize('credential', ['agent', 'chat', 'project'], indirect=True)
def test_req05_a_programs_credential_answers_403_with_one_row(alice, credential):  # noqa: F811
    token, actor = credential
    story, _, body = story_in_review(alice)
    before = stored()

    # With a person's session beside it, the credential still decides.
    for count, client in enumerate((agent_client(), alice), start=1):
        answer = send(client, story, body, token='', **bearer(token))
        assert answer.status_code == 403
        assert 'cannot accept a story' in answer.json()['message'] and answer.json()['error']
        assert refusals() == [(story, actor)] * count
    assert stored() == before


@pytest.mark.parametrize('credential', ['agent', 'chat', 'project'], indirect=True)
def test_req05_a_malformed_id_gives_a_row_with_no_item(gate, credential):  # noqa: F811
    token, actor = credential
    answer = send(agent_client(), 'not-an-id', {}, token='', **bearer(token))
    assert answer.status_code == 403 and refusals() == [(None, actor)]


@pytest.mark.parametrize('username, permitted, lacks', [
    ('managing-session', True, 'group `assignable-users`'),
    ('no-permission', False, 'permission `artifacts.change_artifact`')])
def test_req05_an_account_that_lacks_the_group_or_the_permission_answers_403_with_one_row(
        alice, username, permitted, lacks):  # noqa: F811
    story, _, body = story_in_review(alice)
    client = (person_outside_the_group if permitted else person)(username, permitted=permitted)
    before = stored()

    # No CSRF token: the account is refused before the library's sign-in.
    answer = send(client, story, body, token='')

    assert answer.status_code == 403 and lacks in answer.json()['message']
    assert refusals() == [(story, username)] and stored() == before
    assert send(client, 'not-an-id', body, token='').status_code == 403
    assert refusals()[1:] == [(None, username)]


def test_req05_a_session_without_its_csrf_token_is_refused_as_before(alice):  # noqa: F811
    story, _, body = story_in_review(alice)
    before = stored()
    assert send(alice, story, body, token='').status_code == 403
    assert stored() == before and refusals() == []
    assert send(alice, story, body).status_code == 201


@pytest.mark.parametrize('headers', [{}, bearer('no-such-token')], ids=['no token', 'unknown token'])
def test_req05_no_session_answers_401_and_leaves_no_row(alice, headers):  # noqa: F811
    story, _, body = story_in_review(alice)
    before = stored()
    answer = send(Client(enforce_csrf_checks=True), story, body, token='', **headers)
    assert answer.status_code == 401 and answer.json()['login']
    assert stored() == before and refusals() == []


def test_req05_a_revoked_credential_is_one_that_core_does_not_know(alice):  # noqa: F811
    from artifacts.credentials import revoke
    story, _, body = story_in_review(alice)
    issued = issue()
    revoke(issued.id)
    assert send(agent_client(), story, body, token='', **bearer(issued.token)).status_code == 401
    assert refusals() == []


@pytest.mark.parametrize('method', ['put', 'patch', 'delete'])
def test_req03_another_method_answers_405(alice, method):  # noqa: F811
    story, _, _ = checked_story()
    answer = getattr(alice, method)(url(story), headers={'X-CSRFToken': csrf(alice)})
    assert answer.status_code == 405


def test_req05_the_read_is_open_to_an_account_outside_the_group_and_leaves_no_refusal(gate):  # noqa: F811
    story, _, _ = checked_story()
    assert read(person_outside_the_group('bob'), story)['canAccept'] is False
    assert refusals() == []
