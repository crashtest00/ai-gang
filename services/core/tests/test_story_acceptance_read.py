"""
story-acceptance.md REQ-07: ``GET /api/work-items/<id>/acceptance``, and
§2.1's current check behind it.

A story reaches its check as in Story Gate's tests: a deployment report
delivers its subtask, and the check has the id that the event names. The
verifier's report is recorded by the real ``qe-report`` tool where its form is
the subject.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import uuid
from datetime import datetime, timedelta, timezone

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from library.auth import issue_project_token
from tests.a2a_support import SCRUMMASTER_DIR, SOURCE_DIR, redis_host_port
from tests.test_library_app_support import agent_client, bearer, issue, person as person_outside_the_group
from tests.test_library_work_item import person
from tests.test_story_gate import delivered_story, events, finish, gate, record, start_check  # noqa: F401 - gate is a fixture
from tests.test_subtask_completion import BETA_URL, PROJECT, STORY_DETAIL, make, make_story, move, report, status
from workitems import acceptance, project_config, store
from workitems.models import (
    AccessLog, BetaDeploymentRecord, ThreadValue, WorkItem, WorkItemHistory, WorkItemStoryDetail,
)

QE_REPORT = SOURCE_DIR / 'setup' / 'modules' / 'quality-engineer' / 'tools' / 'qe-report'
CRITERIA = ['The list is sorted', 'The total is shown', 'An empty list says so']
CRITERIA_FIELD = '\n'.join(f'- {text}' for text in CRITERIA)
READINGS = ['The count of the rows', 'The sum of the amounts']
REPORT = [
    {'criterion': CRITERIA[0], 'verdict': 'pass', 'proof': 'test_sorted passed'},
    {'criterion': CRITERIA[1], 'verdict': 'ambiguous', 'readings': READINGS},
    {'criterion': CRITERIA[2], 'verdict': 'pass', 'proof': 'list.py:12'},
]
NOT_CHECKED = {'verdict': None, 'proof': None, 'needs': None, 'readings': None}
MICROSECONDS = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z')


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def url(item_id):
    return f'/api/work-items/{item_id}/acceptance'


def read(client, story):
    answer = client.get(url(story))
    assert answer.status_code == 200, answer.content
    return answer.json()


@pytest.fixture
def alice(gate):  # noqa: F811
    return person()


def set_criteria(item_id, text):
    WorkItemStoryDetail.objects.filter(work_item_id=item_id).update(acceptance_criteria=text)


def story_with_check(**extra):
    """A story of three criteria whose delivered work is being verified."""
    story, child = delivered_story(storyDetail={**STORY_DETAIL, 'acceptanceCriteria': CRITERIA_FIELD}, **extra)
    check = start_check(story)
    set_criteria(check, CRITERIA_FIELD)
    return story, child, check


def checked_story(verdict='pass', qe_report=REPORT):
    """That story at `in-review`, its check finished."""
    story, child, check = story_with_check()
    finish(check, verdict, qe_report)
    if status(story) != 'in-review':
        move(story, 'in-review')
    return story, child, check


def verdicts(body):
    return [row['verdict'] for row in body['criteria']]


def value_time(check, key, at):
    ThreadValue.objects.filter(thread_id=str(check), key=key).update(updated_at=at)


def raw_status_row(item_id, old, new, at):
    WorkItemHistory.objects.create(work_item_id=item_id, field='status', old_value=old, new_value=new,
                                   actor='tester', occurred_at=at)


def deploy(sha, *stories, **fields):
    return BetaDeploymentRecord.objects.create(
        project=PROJECT, deployed_sha=sha, build_identifier=f'build {sha}',
        work_item_ids=[str(story) for story in stories], **fields)


def reads_logged():
    return list(AccessLog.objects.order_by('id').values_list('operation', 'work_item_id', 'actor'))


def accept(story, decisions=('accepted',) * 3, **values):
    entries = [{'criterion': text, 'decision': decision, **({} if decision == 'accepted' else {'note': 'Because'})}
               for text, decision in zip(CRITERIA, decisions)]
    return acceptance.record_acceptance(WorkItem.objects.get(id=story), person='pat', criteria=CRITERIA,
                                        entries=entries, **values)


# ---------------------------------------------------------------------------
# The verdicts, from the real tool
# ---------------------------------------------------------------------------

@pytest.fixture
def qe_report(gate, live_server, redis_client, tmp_path):  # noqa: F811
    """Runs the real tool on a check, as the verifier's session does: it reads
    the check from Core, posts through the real submit tool and records both
    values with the project's token."""
    with connection.cursor() as cursor:
        cursor.execute('TRUNCATE thread_lease, thread_value, thread_step, runtime_thread, project_token CASCADE')
    token = issue_project_token(PROJECT)[1]
    commons = tmp_path / 'session' / 'commons'
    commons.parent.mkdir()
    (commons.parent / 'state').mkdir()
    # The submit tool keeps its chain beside the commons directory.
    commons.symlink_to(SOURCE_DIR / 'setup' / 'commons')
    host, port = redis_host_port()

    def run(check, entries):
        result = subprocess.run(['node', str(QE_REPORT), json.dumps(entries)], capture_output=True, text=True,
                                timeout=60, env={
            'PATH': os.environ['PATH'], 'NODE_PATH': str(SCRUMMASTER_DIR / 'node_modules'),
            'VERTAIR_COMMONS_DIR': str(commons), 'VERTAIR_CORE_URL': live_server.url, 'VERTAIR_CORE_TOKEN': token,
            'VERTAIR_THREAD_ID': str(check), 'PROJECT_NAME': PROJECT, 'REDIS_HOST': host, 'REDIS_PORT': port,
            'A2A_TASK_ID': str(check), 'A2A_CONTEXT_ID': str(check), 'A2A_LAST_MESSAGE_ID': str(uuid.uuid4()),
            'CLAUDE_CODE_SESSION_ID': 'acceptance-read-session',
        })
        assert result.returncode == 0, result.stderr
    return run


def test_req07_each_criterion_has_the_verdict_that_the_real_tool_recorded(alice, qe_report):
    story, _, check = story_with_check()
    qe_report(check, REPORT)
    move(check, 'done', actor='scrummaster')

    body = read(alice, story)

    assert body['criteria'] == [
        {'position': 1, 'criterion': CRITERIA[0], 'verdict': 'pass', 'proof': 'test_sorted passed',
         'needs': None, 'readings': None},
        {'position': 2, 'criterion': CRITERIA[1], 'verdict': 'ambiguous', 'proof': None,
         'needs': None, 'readings': READINGS},
        {'position': 3, 'criterion': CRITERIA[2], 'verdict': 'pass', 'proof': 'list.py:12',
         'needs': None, 'readings': None},
    ]
    assert body['check']['id'] == str(check) and body['check']['verdict'] == 'pass'


def test_req07_an_unverifiable_criterion_says_what_it_needs_from_the_real_tool(alice, qe_report):
    story, _, check = story_with_check()
    qe_report(check, [REPORT[0], {'criterion': CRITERIA[1], 'verdict': 'unverifiable', 'proof': 'A paid account'},
                      {'criterion': f'3. {CRITERIA[2]}', 'verdict': 'fail', 'proof': 'It is blank'}])
    move(check, 'done', actor='scrummaster')

    body = read(alice, story)

    assert body['criteria'][1] == {'position': 2, 'criterion': CRITERIA[1], 'verdict': 'unverifiable',
                                   'proof': None, 'needs': 'A paid account', 'readings': None}
    assert body['criteria'][2]['verdict'] == 'fail', 'the report keeps the list marker that the verifier copied'
    assert body['check']['verdict'] == 'fail'


# ---------------------------------------------------------------------------
# The whole answer
# ---------------------------------------------------------------------------

def test_req07_the_whole_answer_of_a_story_that_can_be_accepted(alice):
    story, _, check = checked_story()
    deployment = BetaDeploymentRecord.objects.get()
    verdict_at = ThreadValue.objects.get(thread_id=str(check), key='qe-verdict').updated_at

    body = read(alice, story)

    assert len(body.pop('criteria')) == 3
    assert body == {
        'status': 'in-review', 'canAccept': True, 'reason': None,
        'reviewId': str(WorkItemHistory.objects.get(work_item_id=story, new_value='in-review').id),
        'deployment': {'id': str(deployment.id), 'revision': 'sha-build-1', 'build': 'build-1',
                       'betaUrl': BETA_URL},
        'check': {'id': str(check), 'verdict': 'pass',
                  'verdictAt': verdict_at.strftime('%Y-%m-%dT%H:%M:%S.%fZ')},
        'records': [],
    }


# ---------------------------------------------------------------------------
# The criteria and the report
# ---------------------------------------------------------------------------

def test_req07_a_criterion_added_after_the_check_has_no_verdict(alice):
    story, _, _ = checked_story()
    set_criteria(story, f'* {CRITERIA[2]}\n\n- A new one\n1. {CRITERIA[0]}\n- {CRITERIA[0]}')

    rows = read(alice, story)['criteria']

    assert [(row['position'], row['criterion'], row['verdict']) for row in rows] == [
        (1, CRITERIA[2], 'pass'), (2, 'A new one', None), (3, CRITERIA[0], 'pass')]
    assert rows[1] == {'position': 2, 'criterion': 'A new one', **NOT_CHECKED}


def test_req07_a_verdict_with_no_report_shows_alone_whatever_the_comments_say(alice):
    story, _, check = story_with_check()
    record(check, 'fail')
    ThreadValue.objects.filter(thread_id=str(check), key='qe-report').delete()
    for item in (check, story):
        store.append_comment(item, 'quality-engineer-agent',
                             'pass\n\nCriteria:\n' + '\n'.join(f'1. pass: {text}' for text in CRITERIA))
    move(check, 'done', actor='scrummaster')

    body = read(alice, story)

    assert body['check']['verdict'] == 'fail'
    assert [{**row, 'position': 0, 'criterion': ''} for row in body['criteria']] == [
        {'position': 0, 'criterion': '', **NOT_CHECKED}] * 3


def test_req07_a_comment_that_claims_a_verdict_makes_no_check(alice):
    story, _, check = story_with_check()
    store.append_comment(check, 'quality-engineer-agent', 'pass\n\nCriteria:\n1. pass: ' + CRITERIA[0])
    move(check, 'done', actor='scrummaster')

    body = read(alice, story)

    assert body['check'] is None and verdicts(body) == [None] * 3


@pytest.mark.parametrize('malformed', [
    'pass', 7, {'criterion': CRITERIA[0], 'verdict': 'pass'}, [None, 'pass', 3, ['x']],
    [{'verdict': 'pass'}, {'criterion': 5, 'verdict': 'pass'}, {'criterion': CRITERIA[0], 'verdict': ['pass']},
     {'criterion': CRITERIA[1]}, {'criterion': CRITERIA[2], 'verdict': ' '}],
])
def test_req07_a_report_that_cannot_be_read_gives_no_verdicts_and_no_error(alice, malformed):
    story, _, _ = checked_story(qe_report=malformed)
    body = read(alice, story)
    assert verdicts(body) == [None] * 3 and body['check']['verdict'] == 'pass'


def test_req07_a_readable_entry_counts_beside_a_malformed_one_and_a_bad_detail_is_null(alice):
    story, _, _ = checked_story(qe_report=[
        'x', {'criterion': CRITERIA[0], 'verdict': 'pass', 'proof': {'file': 'a'}},
        {'criterion': CRITERIA[1], 'verdict': 'ambiguous', 'readings': 'one'},
        {'criterion': CRITERIA[2], 'verdict': 'ambiguous', 'readings': ['one', 2, ' ', 'two']}])

    rows = read(alice, story)['criteria']

    assert [(row['verdict'], row['proof'], row['readings']) for row in rows] == [
        ('pass', None, None), ('ambiguous', None, None), ('ambiguous', None, ['one', 'two'])]


# ---------------------------------------------------------------------------
# §2.1: the current check, and a verdict that counts
# ---------------------------------------------------------------------------

def test_req07_a_story_with_no_check_has_none(alice):
    never_delivered = make_story(status='in-review')
    not_started, _ = delivered_story()
    move(not_started, 'in-review')
    for story in (never_delivered, not_started):
        body = read(alice, story)
        assert body['check'] is None and verdicts(body) == [None]


@pytest.mark.parametrize('at', ['ready', 'in-progress', 'in-review', 'cancelled'])
def test_req07_a_check_that_is_not_done_gives_none_though_it_has_a_verdict(alice, at):
    story, _, check = story_with_check()
    record(check, 'pass', REPORT)
    WorkItem.objects.filter(id=check).update(status=at)
    assert read(alice, story)['check'] is None


def test_req07_a_check_run_again_has_no_verdict_until_the_new_one(alice):
    story, _, check = checked_story()
    first = read(alice, story)
    assert first['check']['verdict'] == 'pass'

    move(check, 'ready')
    assert read(alice, story)['check'] is None
    move(check, 'in-progress', 'done')
    between = read(alice, story)
    assert between['check'] is None and verdicts(between) == [None] * 3, 'the old values do not count'

    record(check, 'fail', [{**REPORT[0], 'verdict': 'fail'}, *REPORT[1:]])
    after = read(alice, story)
    assert after['check']['verdict'] == 'fail' and after['check']['id'] == first['check']['id']
    assert after['check']['verdictAt'] > first['check']['verdictAt']
    assert verdicts(after) == ['fail', 'ambiguous', 'pass']


def test_req07_a_report_from_before_the_newest_ready_gives_no_verdicts(alice):
    story, _, check = checked_story()
    move(check, 'ready', 'in-progress')
    value_time(check, 'qe-verdict', datetime.now(timezone.utc))
    move(check, 'done')

    body = read(alice, story)

    assert body['check']['verdict'] == 'pass' and verdicts(body) == [None] * 3


def test_req07_a_verdict_at_the_very_time_of_the_ready_move_does_not_count(alice):
    story, _, check = checked_story()
    ready_at = WorkItemHistory.objects.get(work_item_id=check, new_value='ready').occurred_at
    value_time(check, 'qe-verdict', ready_at)
    assert read(alice, story)['check'] is None
    value_time(check, 'qe-verdict', ready_at + timedelta(microseconds=1))
    assert read(alice, story)['check'] is not None


def test_req07_the_check_and_its_ready_move_may_use_custom_statuses(alice):
    for name, baseline in (('queued', 'ready'), ('verified', 'done')):
        project_config.declare_custom_status(PROJECT, name, baseline)
    story, _, check = checked_story()
    WorkItem.objects.filter(id=check).update(status='verified')
    recorded = ThreadValue.objects.get(thread_id=str(check), key='qe-verdict').updated_at

    raw_status_row(check, 'ready', 'queued', recorded + timedelta(seconds=1))
    assert read(alice, story)['check'] is not None, 'a move between two names of `ready` is not a new run'
    raw_status_row(check, 'done', 'queued', recorded + timedelta(seconds=2))
    assert read(alice, story)['check'] is None


def test_req07_verdict_at_keeps_microseconds(alice):
    story, _, check = checked_story()
    base = datetime.now(timezone.utc).replace(microsecond=0) + timedelta(seconds=5)
    seen = []
    for microsecond in (0, 123456, 123457):
        value_time(check, 'qe-verdict', base.replace(microsecond=microsecond))
        seen.append(read(alice, story)['check']['verdictAt'])
    assert [at[-8:] for at in seen] == ['.000000Z', '.123456Z', '.123457Z']
    assert all(MICROSECONDS.fullmatch(at) for at in seen)


def test_g1_an_open_subtask_does_not_take_the_check_away(alice):
    story, child, check = checked_story()
    make('Added during the review', parent=story)
    assert read(alice, story)['check']['id'] == str(check)
    move(child, 'in-progress')
    assert read(alice, story)['check']['id'] == str(check), 'a reopened subtask is no new delivery'


def test_s21_a_subtask_done_during_the_review_makes_a_new_delivery_with_no_check(alice):
    story, _, _ = checked_story()
    move(make('Added during the review', parent=story), 'done')
    body = read(alice, story)
    assert body['check'] is None and verdicts(body) == [None] * 3


def test_s21_a_childless_storys_check_belongs_to_the_newest_deployment_that_names_it(alice):
    story = make_story(pr=1)
    report(1)
    check = start_check(story)
    finish(check, 'pass', [{'criterion': 'a', 'verdict': 'pass', 'proof': 'p'}])
    assert read(alice, story)['check']['id'] == str(check)

    deploy('other')
    assert read(alice, story)['check']['id'] == str(check), 'that deployment does not name the story'
    deploy('again', story)
    assert read(alice, story)['check'] is None


def test_g3_after_a_hand_move_back_with_no_new_work_the_same_check_shows(alice):
    story, _, _ = checked_story()
    first = read(alice, story)
    move(story, 'in-progress', 'in-review')
    second = read(alice, story)
    assert second['check'] == first['check'] is not None
    assert second['reviewId'] != first['reviewId']


def test_req07_one_query_reads_the_check_its_ready_move_its_verdict_and_its_report(alice):
    story, _, check = checked_story()
    item = WorkItem.objects.get(id=story)

    with CaptureQueriesContext(connection) as captured:
        found = acceptance.current_check(item)

    about_the_check = [query['sql'] for query in captured if str(check) in query['sql'] or check.hex in query['sql']]
    assert len(about_the_check) == 1
    for part in ('"work_item"."status"', '"work_item_history"', 'qe-verdict', 'qe-report', '"updated_at"'):
        assert part in about_the_check[0]
    assert sum('thread_value' in query['sql'] for query in captured) == 1
    assert (found.id, found.verdict) == (check, 'pass')
    assert found.verifier_verdicts == dict(zip(CRITERIA, ['pass', 'ambiguous', 'pass']))


# ---------------------------------------------------------------------------
# The deployment
# ---------------------------------------------------------------------------

def test_req07_the_deployment_is_the_projects_newest_or_null(alice):
    story = make_story(status='in-review')
    assert read(alice, story)['deployment'] is None

    deploy('one', story, beta_url='https://one.example')
    newest = deploy('two')
    assert read(alice, story)['deployment'] == {
        'id': str(newest.id), 'revision': 'two', 'build': 'build two', 'betaUrl': ''}


# ---------------------------------------------------------------------------
# `canAccept` and its reason
# ---------------------------------------------------------------------------

def test_req07_g9_the_first_reason_that_holds_is_given_in_order(gate):  # noqa: F811
    client = person_outside_the_group('bob')
    story = make_story(status='in-progress', storyDetail={**STORY_DETAIL, 'acceptanceCriteria': '- \n\n'})
    project_config.set_mode(PROJECT, 'jira', jira_project_key='TP')

    def answer():
        body = read(client, story)
        assert body['canAccept'] is (body['reason'] is None)
        return body['reason']

    assert answer() == 'The story is `in-progress`, and only a story at `in-review` can be accepted.'
    WorkItem.objects.filter(id=story).update(status='in-review')
    assert answer() == ('Your account is not in the group `assignable-users`, whose members may accept a story.')
    get_user_model().objects.get(username='bob').groups.add(Group.objects.get_or_create(name='assignable-users')[0])
    assert answer() == 'The story has no acceptance criteria to accept.'
    set_criteria(story, '- One')
    assert answer() == ("The project's statuses are kept in its external tracker, "
                        "so change the story's status there.")
    project_config.revert_to_local(PROJECT)
    assert answer() is None


def test_req07_an_account_outside_the_group_reads_everything_else(alice):
    story, _, _ = checked_story()
    inside, outside = read(alice, story), read(person_outside_the_group('bob'), story)
    assert (outside.pop('canAccept'), inside.pop('canAccept')) == (False, True)
    assert 'assignable-users' in outside.pop('reason') and inside.pop('reason') is None
    assert outside == inside


def test_req07_a_custom_status_that_stands_for_in_review_is_not_in_review(alice):
    project_config.declare_custom_status(PROJECT, 'reviewing', 'in-review')
    story, _, _ = checked_story()
    WorkItem.objects.filter(id=story).update(status='reviewing')
    body = read(alice, story)
    assert body['status'] == 'reviewing' and body['canAccept'] is False and '`reviewing`' in body['reason']


# ---------------------------------------------------------------------------
# The records
# ---------------------------------------------------------------------------

def test_req07_the_records_are_the_storys_own_newest_first_with_their_entries(alice):
    story, _, check = checked_story()
    deployment = BetaDeploymentRecord.objects.get()
    verdict_at = datetime(2026, 12, 20, 15, 30, 1, 123456, tzinfo=timezone.utc)
    old = accept(story, ('accepted', 'rejected', 'accepted-with-qualification'), deployment_id=deployment.id,
                 revision='sha', build_identifier='b', beta_url=BETA_URL, check_id=check, verdict='pass',
                 verdict_at=verdict_at, verifier_verdicts={CRITERIA[0]: 'pass'})
    move(story, 'in-progress', 'in-review')
    new = accept(story)
    other, _ = delivered_story('Other', pr=2, build='build-2',
                               storyDetail={**STORY_DETAIL, 'acceptanceCriteria': CRITERIA_FIELD})
    accept(other)

    newest, oldest = read(alice, story)['records']

    assert newest == {
        'id': str(new.id), 'workItemId': str(story), 'projectId': PROJECT, 'outcome': 'accepted',
        'acceptedBy': 'pat', 'recordedAt': new.recorded_at.strftime('%Y-%m-%dT%H:%M:%S.%fZ'),
        'deploymentId': None, 'revision': None, 'buildIdentifier': None, 'betaUrl': None, 'checkId': None,
        'verdict': None, 'verdictAt': None, 'reviewId': str(new.review_id),
        'entries': [{'position': number, 'criterion': text, 'decision': 'accepted', 'note': None,
                     'acceptedRisk': None, 'verifierVerdict': None} for number, text in enumerate(CRITERIA, 1)],
    }
    assert oldest['id'] == str(old.id) and oldest['outcome'] == 'rejected'
    assert oldest['reviewId'] == str(old.review_id) != newest['reviewId']
    assert [oldest[key] for key in ('deploymentId', 'revision', 'buildIdentifier', 'betaUrl', 'checkId', 'verdict',
                                    'verdictAt')] == [
        str(deployment.id), 'sha', 'b', BETA_URL, str(check), 'pass', '2026-12-20T15:30:01.123456Z']
    assert [(entry['decision'], entry['note'], entry['verifierVerdict']) for entry in oldest['entries']] == [
        ('accepted', None, 'pass'), ('rejected', 'Because', None), ('accepted-with-qualification', 'Because', None)]


# ---------------------------------------------------------------------------
# The route: what it refuses, and the access log
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('of', ['task', 'release', 'unknown', 'malformed'])
def test_req07_anything_but_a_story_answers_404(alice, of):
    item = {'task': lambda: make(), 'release': lambda: make(type_='release'), 'unknown': uuid.uuid4,
            'malformed': lambda: 'not-an-id'}[of]()
    answer = alice.get(url(item))
    assert answer.status_code == 404
    assert answer.json() == {'error': 'no such story', 'message': 'There is no story with this id.'}


def test_req07_one_read_writes_one_access_log_row(alice):
    story, _, _ = checked_story()
    AccessLog.objects.all().delete()
    read(alice, story)
    assert reads_logged() == [('getWorkItem', story, 'alice')]


def test_req07_a_refused_read_writes_no_access_log_row(gate):  # noqa: F811
    story, _, _ = checked_story()
    unpermitted = person_outside_the_group('carol', permitted=False)
    token = issue().token
    AccessLog.objects.all().delete()

    signed_out = Client().get(url(story))
    assert signed_out.status_code == 401 and 'login' in signed_out.json()
    assert unpermitted.get(url(story)).status_code == 403
    assert agent_client().get(url(story), headers=bearer(token)).status_code == 403
    assert reads_logged() == []


def test_req07_a_read_changes_nothing(alice):
    story, _, _ = checked_story()
    before = WorkItem.objects.filter(id=story).values().get(), WorkItemHistory.objects.count(), len(events())
    read(alice, story)
    assert (WorkItem.objects.filter(id=story).values().get(), WorkItemHistory.objects.count(),
            len(events())) == before


def test_req07_another_method_answers_405(alice):
    story, _, _ = checked_story()
    token = alice.get('/api/me').json()['csrfToken']
    assert alice.put(url(story), data='{}', content_type='application/json',
                     headers={'X-CSRFToken': token}).status_code == 405
