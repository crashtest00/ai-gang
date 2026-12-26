"""
subtask-completion.md REQ-01 to REQ-09 and REQ-11: a deployment report moves
a story's subtask to `done`, the story then waits at `in-review` for a
person, and a release waits for a story that is delivered in part.

Where Core records status itself, a story reaches `in-review` only after its
check on Beta or by a person's move (Story Gate REQ-01), so there the finished
story keeps its status. `test_story_gate.py` covers the check.

Reports are driven through `command_consumer.handle_command`, the path the
gateway's relay reaches. A person's move goes through
`store.transition_status`, the function every surface calls. In Jira mode the
tests run against `tests/jira_fixture.py`'s stateful `FakeJiraInstance`, and
a change returns to Core as the webhook that Jira would send for it.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.contrib.auth.models import Group
from django.core.management import call_command
from django.test import Client

from artifacts.definition_steps import AUDIT_STEP_IRI, STEP_NAMESPACE
from workitems import jira_writer, project_config, registry, store, write_gate
from workitems.assignment import ASSIGNABLE_USERS_GROUP
from workitems.command_consumer import handle_command
from workitems.envelope import Kind, build_envelope
from workitems.models import (
    BetaDeploymentRecord, OutboxEvent, WebhookFailure, WorkItem, WorkItemArtifact, WorkItemComment,
    WorkItemHistory,
)
from workitems.webhook_consumer import handle_webhook_envelope

from tests.acceptance_support import accept
from tests.jira_fixture import jira_instance, permissive_jira  # noqa: F401 - pytest fixtures, used by name
from tests.jira_fixture import posted_comment_texts, requests_to
from tests.test_human_work_items import make_user
from tests.test_v82_audit_story_support import audit_env  # noqa: F401 - a fixture
from tests.test_v82_delivery_check import delivered_tasks, story as story_with_specification

PROJECT = 'test-project'
STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': 'a', 'constraints': 'c', 'edgeCases': 'e',
                'outOfScope': 'o'}
PR = 'https://github.com/example/project/pull/{}'
BETA_URL = 'https://project.beta.example.com'
OPEN_STATUSES = ['proposed', 'ready', 'waiting-on-dependency', 'assigned', 'in-progress', 'needs-clarification']
SETTLED_STATUSES = ['in-review', 'done', 'cancelled', 'failed']
JIRA_STATUS = {'in-progress': 'In Progress', 'in-review': 'In Review', 'done': 'Done'}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def make(name='Item', *, type_='task', status='in-progress', parent=None, pr=None, key=None, **extra):
    item_id = uuid.uuid4()
    store.create_work_item({
        'id': item_id, 'project': PROJECT, 'type': type_, 'displayName': name, 'status': status,
        'parentId': parent, 'externalKey': key,
        **({'storyDetail': STORY_DETAIL} if type_ == 'story' else {}), **extra,
    }, actor='tester')
    if pr is not None:
        store.attach_artifact(item_id, 'pull_request', PR.format(pr))
    return item_id


def make_story(name='Story', **extra):
    return make(name, type_='story', **extra)


def command(payload):
    return build_envelope(Kind.WORK_ITEM_COMMAND, PROJECT, payload=payload)


def report(*prs, build='build-1', message_id=None):
    """One successful deployment report naming `prs`. The same `build` is the
    same report: the same message, revision and build identifier."""
    handle_command(command({
        'command': 'recordBetaDeployment', 'sourceMessageId': message_id or f'message-{build}',
        'type': 'beta_deployed', 'pull_requests': [PR.format(pr) for pr in prs],
        'deployed_sha': f'sha-{build}', 'build_identifier': build,
        'build_url': f'https://ci.test/{build}/', 'beta_url': BETA_URL,
    }))


def failure_report(*prs, build='failed-1'):
    handle_command(command({
        'command': 'recordPipelineFailure', 'sourceMessageId': f'message-{build}',
        'type': 'pipeline_retry', 'pull_requests': [PR.format(pr) for pr in prs],
        'failure_text': 'The build failed.', 'build_url': f'https://ci.test/{build}/', 'build_number': build,
    }))


def move(item_id, *statuses, actor='a-person'):
    for status in statuses:
        store.transition_status(item_id, status, actor=actor)


def status(item_id):
    return store.get_work_item(item_id).status


def history(item_id):
    """The item's status changes after its creation, as (old, new, actor)."""
    rows = WorkItemHistory.objects.filter(work_item_id=item_id, field='status').order_by('occurred_at', 'id')
    return [(row.old_value, row.new_value, row.actor) for row in rows if row.old_value is not None]


def comments(item_id):
    return list(WorkItemComment.objects.filter(work_item_id=item_id).order_by('created_at'))


def failures(item_id):
    return WebhookFailure.objects.filter(work_item_id=item_id).count()


def written():
    """How many rows each kind of write has left, over every work item."""
    return (WorkItemComment.objects.count(), WorkItemHistory.objects.count(), OutboxEvent.objects.count(),
            WebhookFailure.objects.count(), BetaDeploymentRecord.objects.count())


def jira_mode():
    project_config.set_mode(PROJECT, 'jira')


def webhook(instance, key, event='jira:issue_updated', *, changelog=None):
    body = instance.issue_webhook(key, event, changelog=changelog)
    handle_webhook_envelope(build_envelope(
        Kind.WEBHOOK_EVENT, registry.normalize_project_name(PROJECT),
        payload={'event': event, 'issue': body['issue'], 'body': body},
    ))


def jira_moves(instance, key, to_status):
    """The issue is moved to `to_status` in Jira, and its webhook arrives."""
    previous = instance.status_of(key)
    instance.issues[key]['status'] = to_status
    webhook(instance, key, changelog=[{'field': 'status', 'fromString': previous, 'toString': to_status}])


def echo(instance, key, from_status):
    """The webhook of a move that Core itself pushed to Jira."""
    webhook(instance, key, changelog=[
        {'field': 'status', 'fromString': from_status, 'toString': instance.status_of(key)}])


def jira_pair(instance, *, story_status='in-progress', pr=None):
    """A story TP-1 with its one subtask TP-2, both already in Jira."""
    story = make_story(status=story_status, key='TP-1')
    subtask = make('Subtask', parent=story, pr=pr, key='TP-2')
    instance.add_issue('TP-1', issuetype='Story', status=JIRA_STATUS.get(story_status, 'Backlog'))
    instance.add_issue('TP-2', issuetype='Sub-task', parent='TP-1', status='In Progress')
    jira_mode()
    return story, subtask


# ---------------------------------------------------------------------------
# REQ-01: a delivered subtask moves to `done`
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('assignee', ['agent', 'person', None])
def test_req01_a_delivered_subtask_is_done_whoever_it_is_assigned_to(clean_db, assignee):
    make_user('pat', group=Group.objects.get_or_create(name=ASSIGNABLE_USERS_GROUP)[0])
    extra = {'agent': {'assigneeAgentId': 'backend-agent'}, 'person': {'assigneeUser': 'pat'}, None: {}}[assignee]
    subtask = make('Subtask', parent=make_story(), pr=1, **extra)

    report(1)

    assert status(subtask) == 'done'


@pytest.mark.parametrize('before', OPEN_STATUSES + ['in-review'])
def test_req01_a_delivered_subtask_is_done_from_every_open_status(clean_db, before):
    story = make_story()
    make('Open sibling', parent=story)
    subtask = make('Subtask', parent=story, status=before, pr=1)

    report(1)

    assert status(subtask) == 'done'
    assert status(story) == 'in-progress', 'its sibling is still open'


def test_req01_a_subtask_at_a_custom_status_that_stands_for_in_review_is_done(clean_db):
    project_config.declare_custom_status(PROJECT, 'on-beta', 'in-review')
    subtask = make('Subtask', parent=make_story(), status='on-beta', pr=1)

    report(1)

    assert status(subtask) == 'done'


def test_req01_a_subtask_that_is_a_bug_is_done(clean_db):
    subtask = make('A bug under a story', type_='bug', parent=make_story(), pr=1)

    report(1)

    assert status(subtask) == 'done'


def test_req01_a_story_under_a_story_is_not_completed_by_a_report(clean_db):
    """Only a person's acceptance completes a story (story-acceptance.md
    REQ-06)."""
    subtask = make('A story under a story', type_='story', parent=make_story(), pr=1)

    report(1)

    assert status(subtask) == 'in-progress'


def test_req01_every_other_delivered_item_goes_to_in_review(clean_db):
    alone = make('No parent', pr=1)
    subtask = make('Subtask', parent=make_story())
    child_of_subtask = make('Child of a subtask', parent=subtask, pr=2)
    step = make('4. Draft feature docs', type_=STEP_NAMESPACE + 'lifecycleStep4')
    child_of_step = make('Child of a step', parent=step, pr=3)
    audit_story = make('6. Audit', type_=AUDIT_STEP_IRI)
    child_of_audit = make('Child of an audit story', parent=audit_story, pr=4)
    story = make_story(pr=5)
    make('Open subtask', parent=story)

    report(1, 2, 3, 4, 5)

    for item_id in (alone, child_of_subtask, child_of_step, child_of_audit):
        assert status(item_id) == 'in-review'
    assert status(story) == 'in-progress', 'only its story check moves it (Story Gate REQ-01)'
    assert status(subtask) == 'in-progress', 'its child did not complete, so nothing finished it early'


# ---------------------------------------------------------------------------
# REQ-02: the move is recorded with existing records
# ---------------------------------------------------------------------------

def test_req02_one_comment_one_history_row_and_the_dependent_is_released(clean_db):
    story = make_story()
    first = make('First', parent=story, pr=1)
    second = make('Second', parent=story, status='waiting-on-dependency')
    store.create_link(first, second, 'blocks', actor='tester')

    report(1)

    [comment] = comments(first)
    assert comment.author == 'jenkins'
    assert BETA_URL in comment.body and 'sha-build-1' in comment.body
    assert history(first) == [('in-progress', 'done', 'jenkins')]
    [event] = OutboxEvent.objects.filter(work_item_id=first, event_type='work_item.status_changed')
    assert event.payload['status'] == 'done' and event.payload['previous'] == 'in-progress'
    assert history(second) == [('waiting-on-dependency', 'ready', 'system:unblock')]
    assert comments(second) == []


def test_req02_the_evidence_comment_is_written_before_the_move(clean_db, monkeypatch):
    subtask = make('Subtask', parent=make_story(), pr=1)
    seen = []
    real = store.transition_status

    def watched(work_item_id, new_status, **kwargs):
        seen.append((new_status, len(comments(work_item_id))))
        return real(work_item_id, new_status, **kwargs)

    monkeypatch.setattr(store, 'transition_status', watched)
    report(1)

    assert seen == [('done', 1)]
    assert status(subtask) == 'done'


def test_req02_with_an_external_tracker_the_writer_gets_one_move_to_done(clean_db, jira_instance):  # noqa: F811
    _, subtask = jira_pair(jira_instance, pr=1)

    report(1)

    assert len(requests_to('POST', '/issue/TP-2/transitions')) == 1
    assert jira_instance.status_of('TP-2') == 'Done'
    assert status(subtask) == 'in-progress', 'recorded only from its own webhook'
    assert len(posted_comment_texts()) == 1

    echo(jira_instance, 'TP-2', 'In Progress')

    [(before, after, actor)] = history(subtask)
    assert (before, after) == ('in-progress', 'done')
    assert actor.startswith('jira-webhook:')


# ---------------------------------------------------------------------------
# REQ-03: a story whose children are all `done` keeps its status until its
# story check passes (Story Gate REQ-01), and stops at `in-review` with an
# external tracker
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('before', OPEN_STATUSES)
def test_req03_the_last_delivered_subtask_leaves_the_story_where_it_is(clean_db, before):
    story = make_story(status=before)
    make('Delivered before', parent=story, status='done')
    make('Last', parent=story, pr=1)

    report(1)

    assert status(story) == before and history(story) == []


def test_req03_a_person_finishing_the_last_subtask_leaves_the_story_where_it_is(clean_db):
    story = make_story()
    subtask = make('Subtask', parent=story)

    move(subtask, 'done')

    assert status(subtask) == 'done'
    assert status(story) == 'in-progress' and history(story) == []


@pytest.mark.parametrize('settled', SETTLED_STATUSES)
def test_req03_a_settled_story_is_not_moved(clean_db, settled):
    story = make_story(status=settled)
    make('Subtask', parent=story, pr=1)

    report(1)

    assert status(story) == settled
    assert history(story) == []


@pytest.mark.parametrize('baseline', SETTLED_STATUSES)
def test_req03_a_custom_status_counts_as_the_status_it_stands_for(clean_db, baseline):
    project_config.declare_custom_status(PROJECT, 'own-status', baseline)
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    settled = make_story(status='own-status')
    move(make('Subtask', parent=settled), 'done')
    assert status(settled) == 'own-status' and history(settled) == []

    open_story = make_story('Open story')
    move(make('Subtask', parent=open_story), 'shipped')
    assert status(open_story) == 'in-progress'
    assert 'its story check cannot start' in comments(open_story)[0].body, 'every child counts as done'


def test_req03_a_parent_that_is_not_a_story_still_rolls_up_to_done(clean_db):
    parent = make('Parent task')
    move(make('Child', parent=parent), 'done')

    assert history(parent) == [('in-progress', 'done', 'system:rollup')]


@pytest.mark.parametrize('delivered', [True, False])
def test_req03_with_an_external_tracker_the_story_is_pushed_to_in_review(
        clean_db, jira_instance, delivered):  # noqa: F811
    story, subtask = jira_pair(jira_instance, pr=1)

    if delivered:
        report(1)
        echo(jira_instance, 'TP-2', 'In Progress')
    else:  # a person moves the subtask in Jira
        jira_moves(jira_instance, 'TP-2', 'Done')

    assert status(subtask) == 'done'
    assert jira_instance.status_of('TP-1') == 'In Review'
    assert status(story) == 'in-progress', 'recorded only from its own webhook'

    echo(jira_instance, 'TP-1', 'In Progress')

    [(before, after, actor)] = history(story)
    assert (before, after) == ('in-progress', 'in-review')
    assert actor.startswith('jira-webhook:')


@pytest.mark.parametrize('settled', SETTLED_STATUSES)
def test_req03_with_an_external_tracker_a_settled_story_is_not_pushed(
        clean_db, jira_instance, settled):  # noqa: F811
    story, subtask = jira_pair(jira_instance, story_status=settled)

    jira_moves(jira_instance, 'TP-2', 'Done')

    assert status(subtask) == 'done'
    assert requests_to('POST', '/issue/TP-1/transitions') == []
    assert status(story) == settled and history(story) == []


def test_req03_with_an_external_tracker_a_parent_that_is_not_a_story_is_pushed_to_done(
        clean_db, jira_instance):  # noqa: F811
    parent = make('Parent task', key='TP-1')
    child = make('Child', parent=parent, key='TP-2')
    jira_instance.add_issue('TP-1', status='In Progress')
    jira_mode()

    store.transition_status(child, 'done', actor='jira-webhook:TP-2', origin=write_gate.Origins.JIRA_WEBHOOK)

    assert jira_instance.status_of('TP-1') == 'Done'


# ---------------------------------------------------------------------------
# REQ-04: only a person's move takes a story to `done`
# ---------------------------------------------------------------------------

def test_req04_the_effects_of_done_wait_for_the_persons_move(audit_env):  # noqa: F811
    parent = make('Parent of the story')
    first = story_with_specification(audit_env, status='in-progress', parent=parent)
    second = make_story('Second', status='waiting-on-dependency')
    store.create_link(first, second, 'blocks', actor='tester')
    make('One', parent=first, pr=1)
    make('Two', parent=first, pr=2)

    report(1, 2)

    assert status(first) == 'in-progress'
    assert status(second) == 'waiting-on-dependency'
    assert status(parent) == 'in-progress'
    assert delivered_tasks(first) == []

    accept(first)

    assert status(second) == 'ready'
    assert status(parent) == 'done'
    assert len(delivered_tasks(first)) == 1


# ---------------------------------------------------------------------------
# REQ-05: children that are not delivered code count as they do today
# ---------------------------------------------------------------------------

def test_req05_a_decision_task_counts_like_any_other_child(clean_db):
    story = make_story()
    make('Delivered', parent=story, pr=1)
    decision = make('A decision', parent=story, status='ready')

    report(1)
    assert status(story) == 'in-progress'

    assert comments(story) == []

    move(decision, 'done')
    assert status(story) == 'in-progress'
    assert 'The work of this story is done' in comments(story)[0].body, 'the decision was the last child'


@pytest.mark.parametrize('closed', ['cancelled', 'failed'])
@pytest.mark.parametrize('to', ['in-review', 'done'])
def test_req05_a_cancelled_or_failed_child_holds_the_story_until_a_person_moves_it(clean_db, closed, to):
    story = make_story()
    make('Closed', parent=story, status=closed)
    make('Delivered', parent=story, pr=1)

    report(1)
    assert status(story) == 'in-progress' and history(story) == []

    if to == 'done':
        accept(story)  # its one delivered child makes it a delivered story
    else:
        move(story, to)
    assert status(story) == to


def test_req05_a_story_with_no_children_keeps_its_status_on_its_own_report(clean_db):
    story = make_story(pr=1)

    report(1)

    assert comments(story)[0].author == 'jenkins' and BETA_URL in comments(story)[0].body
    assert status(story) == 'in-progress' and history(story) == []
    assert failures(story) == 0


# ---------------------------------------------------------------------------
# REQ-06: repeated, late and out-of-order reports are harmless
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('message_id', ['message-build-1', 'another-message'])
def test_req06_a_repeated_report_writes_nothing(clean_db, message_id):
    make('Subtask', parent=make_story(), pr=1)
    make('Closed subtask', parent=make_story('Other'), status='cancelled', pr=2)
    report(1, 2)
    before = written()

    report(1, 2, message_id=message_id)

    assert written() == before


def crash(*args, **kwargs):
    raise RuntimeError('Core stopped')


def test_req06_a_report_stopped_before_the_move_is_completed_when_repeated(clean_db, monkeypatch):
    subtask = make('Subtask', parent=make_story(), pr=1)
    with monkeypatch.context() as stopped:
        stopped.setattr(store, 'transition_status', crash)
        with pytest.raises(RuntimeError):
            report(1)
    assert status(subtask) == 'in-progress' and len(comments(subtask)) == 1

    report(1)

    assert history(subtask) == [('in-progress', 'done', 'jenkins')]
    assert len(comments(subtask)) == 1
    assert BetaDeploymentRecord.objects.count() == 1


@pytest.mark.parametrize('before, after', [('in-progress', 'done'), ('cancelled', 'cancelled')])
def test_req06_a_report_stopped_before_it_was_recorded_repeats_no_finished_step(
        clean_db, monkeypatch, before, after):
    story = make_story()
    make('Open sibling', parent=story)
    subtask = make('Subtask', parent=story, status=before, pr=1)
    with monkeypatch.context() as stopped:
        stopped.setattr(store, 'pair_merged_commits', crash)
        with pytest.raises(RuntimeError):
            report(1)
    assert status(subtask) == after and BetaDeploymentRecord.objects.count() == 0
    finished = written()

    report(1)

    assert written() == (*finished[:4], 1), 'only the deployment record is new'


def test_req06_an_older_report_that_arrives_late_adds_its_comment_only(clean_db):
    subtask = make('Subtask', parent=make_story(), pr=1)
    store.attach_artifact(subtask, 'pull_request', PR.format(2))

    report(2, build='build-B')
    assert status(subtask) == 'done'
    before = written()

    report(1, build='build-A')

    assert written() == (before[0] + 1, before[1], before[2] + 1, before[3], before[4] + 1)
    assert OutboxEvent.objects.order_by('created_at').last().event_type.startswith('work_item.comment')
    assert len(comments(subtask)) == 2 and len(history(subtask)) == 1


def test_req06_a_subtask_a_person_finished_first_gets_the_comment_and_no_failure(clean_db):
    subtask = make('Subtask', parent=make_story(), pr=1)
    move(subtask, 'done')

    report(1)

    assert history(subtask) == [('in-progress', 'done', 'a-person')]
    assert len(comments(subtask)) == 1 and failures(subtask) == 0


@pytest.mark.parametrize('closed', ['cancelled', 'failed'])
def test_req06_a_closed_subtask_stays_closed_with_one_comment_and_one_failure(clean_db, closed):
    subtask = make('Subtask', parent=make_story(), status=closed, pr=1)

    report(1)

    assert status(subtask) == closed and history(subtask) == []
    assert len(comments(subtask)) == 1 and failures(subtask) == 1
    assert WebhookFailure.objects.get().payload['step'] == jira_writer.STEP_STATUS


def test_req06_an_item_that_is_not_a_subtask_keeps_todays_failure_at_done(clean_db):
    item_id = make('No parent', status='done', pr=1)

    report(1)

    assert status(item_id) == 'done' and failures(item_id) == 1


# ---------------------------------------------------------------------------
# REQ-07: a failed deployment completes nothing
# ---------------------------------------------------------------------------

def test_req07_only_a_successful_report_completes_the_subtask(clean_db, redis_client):
    subtask = make('Subtask', parent=make_story(), pr=1)

    failure_report(1)
    assert status(subtask) == 'in-progress' and history(subtask) == []

    store.attach_artifact(subtask, 'pull_request', PR.format(2))
    report(2)
    assert status(subtask) == 'done'

    failure_report(1, build='failed-late')
    assert status(subtask) == 'done' and len(history(subtask)) == 1


# ---------------------------------------------------------------------------
# REQ-08: a person can still move and reopen items by hand
# ---------------------------------------------------------------------------

def test_req08_a_person_finishes_an_undelivered_subtask(clean_db):
    story = make_story()
    subtask = make('Subtask', parent=story)
    dependent = make('Dependent', status='waiting-on-dependency')
    store.create_link(subtask, dependent, 'blocks', actor='tester')

    move(subtask, 'done')

    assert status(dependent) == 'ready'
    assert status(story) == 'in-progress'


def test_req08_a_reopened_subtask_moves_nothing_else_and_a_new_report_completes_it(clean_db):
    story = make_story()
    subtask = make('Subtask', parent=story, pr=1)
    dependent = make('Dependent', status='waiting-on-dependency')
    store.create_link(subtask, dependent, 'blocks', actor='tester')
    report(1)
    assert (status(subtask), status(story), status(dependent)) == ('done', 'in-progress', 'ready')
    before = history(story), history(dependent)

    move(subtask, 'in-progress')
    assert (status(story), status(dependent)) == ('in-progress', 'ready')

    report(1, build='build-2')
    assert status(subtask) == 'done'
    assert (history(story), history(dependent)) == before


def test_req08_a_rejected_story_waits_for_a_new_check_after_its_new_subtask(clean_db):
    story = make_story()
    make('Subtask', parent=story, pr=1)
    report(1)
    move(story, 'in-review', 'in-progress')
    assert refused_locally() == refusal(in_part('Story', story))

    make('Rework', parent=story, pr=2)
    report(2, build='build-2')

    assert status(story) == 'in-progress'
    assert refused_locally() == refusal(awaiting_check('Story', story))


# ---------------------------------------------------------------------------
# REQ-09: an upgrade moves nothing by itself
# ---------------------------------------------------------------------------

def test_req09_an_upgrade_changes_no_status_and_a_persons_move_then_applies_the_rule(clean_db):
    accepted = make_story('Accepted', status='done')
    make('Its subtask', parent=accepted, status='done', pr=1)
    story = make_story('Under way')
    make('Done', parent=story, status='done', pr=2)
    waiting = make('At review', parent=story, status='in-review', pr=3)

    def rows():
        return (sorted(WorkItem.objects.values_list('id', 'status', 'updated_at')),
                sorted(WorkItemHistory.objects.values_list('id', 'work_item_id', 'new_value')))

    before = rows()
    call_command('migrate', verbosity=0)
    assert rows() == before

    move(waiting, 'done')
    assert status(story) == 'in-progress'
    assert 'The work of this story is done' in comments(story)[0].body
    assert status(accepted) == 'done'


# ---------------------------------------------------------------------------
# REQ-11: a release waits for a partly delivered story
# ---------------------------------------------------------------------------

def refusal(*lines):
    return (f'[system] release request rejected: {len(lines)} work item(s) are still awaiting acceptance on beta'
            '\n\n' + '\n'.join(lines) + '\n\nResolve this and request the release again.')


CANDIDATE, BASE = 'c' * 40, 'b' * 40


def contained_pull_request(number, *, branch='bugfix/a-repair', breaking=False):
    """A merged pull request, as the release-candidate job sends it."""
    return {'url': PR.format(number), 'commit': f'{number:040x}', 'branch': branch, 'breaking': breaking}


def cut_facts(*pull_requests, **facts):
    """The body of a cut whose candidate holds `pull_requests`, each a number
    or a full entry."""
    return {
        'candidateSha': CANDIDATE, 'baseSha': BASE,
        'pullRequests': [contained_pull_request(each) if isinstance(each, int) else each for each in pull_requests],
        'commits': [], 'versionTags': [], 'declaredVersion': None, 'definitionOfDone': None, **facts,
    }


def post_cut(release, body):
    return Client().post(f'/admin/work-items/{release}/release-cut', data=json.dumps(body),
                         content_type='application/json')


def cut(release, *pull_requests, **facts):
    """The answer that the release-candidate job gets for its cut."""
    response = post_cut(release, cut_facts(*pull_requests, **facts))
    assert response.status_code == 200, response.content
    return response.json()


def refused_locally(*prs):
    """Request a new release and cut a candidate that holds `prs`, or every
    recorded pull request when none is named; its one refusal comment, or None
    when it proceeds."""
    release = make('A release', type_='release', status='proposed')
    move(release, 'in-progress')
    recorded = WorkItemArtifact.objects.filter(artifact_type='pull_request').order_by('created_at')
    entries = prs or [{**contained_pull_request(0), 'url': url}
                      for url in dict.fromkeys(recorded.values_list('reference', flat=True))]
    decision = cut(release, *entries)['decision']
    if decision == 'refused':
        assert status(release) == 'proposed'
        [comment] = comments(release)
        return comment.body
    assert decision == 'cut' and status(release) == 'in-progress' and comments(release) == []
    return None


def in_part(name, ref, at='in-progress'):
    return f'  - {name} ({ref}): delivered in part, status {at}'


def awaiting_check(name, ref, at='in-progress'):
    """The line of a story whose children are all `done` (Story Gate REQ-10)."""
    return f'  - {name} ({ref}): waiting for its story check, status {at}'


def test_req11_a_partly_delivered_story_holds_the_release_until_it_is_accepted(clean_db):
    story = make_story('Checkout')
    make('Delivered', parent=story, pr=1)
    make('Open', parent=story)
    report(1)
    assert refused_locally() == refusal(in_part('Checkout', story))

    move(story, 'in-review')
    assert refused_locally() == refusal(f'  - Checkout ({story})')

    accept(story)
    assert refused_locally() is None


@pytest.mark.parametrize('closed', ['done', 'cancelled', 'failed'])
def test_req11_closing_a_partly_delivered_story_lets_the_release_proceed(clean_db, closed):
    story = make_story()
    make('Delivered', parent=story, status='done', pr=1)
    assert refused_locally() is not None

    if closed == 'done':
        accept(story)
    else:
        move(story, closed)
    assert refused_locally() is None


def test_req11_a_story_with_no_code_in_the_candidate_does_not_hold_the_release(clean_db):
    """Release in Vertair REQ-04: the candidate decides, not the project."""
    make('Not done', parent=make_story('No done subtask'), pr=1)
    no_pull_request = make_story('No pull request')
    store.attach_artifact(make('Done', parent=no_pull_request, status='done'), 'commit', 'a' * 40)
    make('Open', parent=no_pull_request)
    grandparent = make_story('Only a grandchild delivered')
    make('Grandchild', parent=make('Child', parent=grandparent), status='done', pr=2)
    make('Child', parent=make('Not a story'), status='done', pr=3)

    assert refused_locally(9) is None
    assert refused_locally(3) is None, 'no story and nothing at in-review'


@pytest.mark.parametrize('closed', ['done', 'cancelled'])
def test_req11_a_delivered_item_with_no_parent_holds_only_at_in_review(clean_db, closed):
    item_id = make('Alone', pr=1)
    report(1)
    assert refused_locally() == refusal(f'  - Alone ({item_id})')

    move(item_id, closed)
    assert refused_locally() is None


def test_req11_both_rules_are_counted_and_each_item_is_listed_once(clean_db):
    reviewed = make_story('Reviewed', status='in-review')
    partial = make_story('Partial')
    for story, first in ((reviewed, 1), (partial, 3)):
        make('One', parent=story, status='done', pr=first)
        make('Two', parent=story, status='done', pr=first + 1)

    assert refused_locally() == refusal(f'  - Reviewed ({reviewed})', awaiting_check('Partial', partial))


def test_req11_custom_statuses_count_as_the_status_they_stand_for(clean_db):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    project_config.declare_custom_status(PROJECT, 'building', 'in-progress')
    story = make_story('Checkout', status='building')
    make('Delivered', parent=story, status='shipped', pr=1)
    assert refused_locally() == refusal(awaiting_check('Checkout', story, 'building'))

    accept(story)
    move(story, 'shipped')
    assert refused_locally() is None


def test_req11_another_projects_story_does_not_hold_the_release(clean_db):
    story = make_story()
    make('Delivered', parent=story, status='done', pr=1)
    WorkItem.objects.update(project='another-project')

    assert refused_locally(9) is None


def test_req11_with_an_external_tracker_the_same_rules_and_text_apply(
        clean_db, jira_instance, monkeypatch):  # noqa: F811
    monkeypatch.setenv('JIRA_TARGET_PROJECT_FIELD_ID', 'cf_target')
    story = make_story('Checkout', key='TP-1')
    make('Delivered', parent=story, status='done', pr=1, key='TP-2')
    make('Open', parent=story, key='TP-3')
    make_story('Nothing delivered', key='TP-4')
    jira_instance.add_issue('TP-1', issuetype='Story', status='In Progress')
    jira_mode()

    def request_release(key):
        """The comments its creation webhook posted, and its Jira status."""
        jira_instance.add_issue(key, issuetype='Release',
                                fields={'cf_target': {'key': 'TP', 'name': PROJECT}})
        already = len(posted_comment_texts())
        webhook(jira_instance, key, 'jira:issue_created')
        return posted_comment_texts()[already:], jira_instance.status_of(key)

    assert request_release('TP-50') == (['[system] ' + refusal(in_part('Checkout', 'TP-1'))], 'Backlog')

    jira_moves(jira_instance, 'TP-1', 'In Review')
    assert request_release('TP-51') == (['[system] ' + refusal('  - Checkout (TP-1)')], 'Backlog')

    jira_moves(jira_instance, 'TP-1', 'Done')
    assert request_release('TP-52') == ([], 'In Progress')


@pytest.mark.parametrize('closed', ['done', 'cancelled', 'failed'])
def test_req11_with_an_external_tracker_a_closed_story_does_not_hold_the_release(
        clean_db, jira_instance, monkeypatch, closed):  # noqa: F811
    monkeypatch.setenv('JIRA_TARGET_PROJECT_FIELD_ID', 'cf_target')
    story = make_story(status=closed, key='TP-1')
    make('Delivered', parent=story, status='done', pr=1, key='TP-2')
    jira_instance.add_issue('TP-50', issuetype='Release', fields={'cf_target': {'key': 'TP', 'name': PROJECT}})
    jira_mode()

    webhook(jira_instance, 'TP-50', 'jira:issue_created')

    assert posted_comment_texts() == []
    assert jira_instance.status_of('TP-50') == 'In Progress'
