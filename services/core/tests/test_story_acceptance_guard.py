"""
story-acceptance.md REQ-06: only the acceptance write completes a delivered
story.

A refusal is asked for in the three ways that a status change can arrive: the
admin's form, the internal route and a Streams command. Each story is
delivered as Core delivers it, by a deployment report or by a move, so the
history that the guard reads is Core's own.
"""

from __future__ import annotations

import inspect
import json
import uuid
from pathlib import Path

import pytest
from django.contrib.auth import get_user_model
from django.contrib.messages import get_messages
from django.test import Client

from tests.artifacts_support import give_second_factor
from tests.jira_fixture import jira_instance, permissive_jira  # noqa: F401 - pytest fixtures, used by name
from tests.test_admin import _work_item_form
from tests.test_command_consumer import _dead, _running_consumer
from tests.test_story_acceptance_read import CRITERIA_FIELD, alice, deploy, set_criteria  # noqa: F401 - alice is a fixture
from tests.test_story_acceptance_write import entries, send, shown
from tests.test_story_gate import QE, delivered_story, finish, gate, start_check  # noqa: F401 - gate is a fixture
from tests.test_subtask_completion import (
    PROJECT, STORY_DETAIL, command, comments, history, jira_moves, jira_pair, make, make_story, move, report, status,
)
from tests.test_v82_audit_story_support import audit_env, audit_story, first_pass_task, run_pass  # noqa: F401 - audit_env is a fixture
from tests.wait_support import wait_for
from workitems import acceptance, parking, project_config, store
from workitems.command_consumer import _handler, handle_command
from workitems.models import (
    AcceptanceRecord, BetaDeploymentRecord, WebhookFailure, WorkItem, WorkItemHistory, WorkItemParking,
)
from workitems.stream_topology import command_stream_name
from workitems.streams import publish

MESSAGE = 'accepted from its acceptance view in Vertair'
FIRST = 'not yet in-review is moved to in-review first'
# Every name by which a caller might try to hand the guard's argument on.
FORGED = {'accepting': True, 'accepted': True, 'acceptance': True, 'expected_status': 'in-review',
          'origin': 'admin-ui', 'deploying': True}


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def by_admin(story, target, **more):
    """The admin's form, saved by a superuser. Returns what it says."""
    users = get_user_model().objects
    if not users.filter(username='root').exists():
        give_second_factor(users.create_superuser('root', 'root@example.com', 'password123'))
    client = Client()
    assert client.login(username='root', password='password123')
    answer = client.post(f'/django-admin/workitems/workitem/{story}/change/',
                         data=_work_item_form(story, {'status': target, **more}))
    assert answer.status_code == 302, answer.content
    return ' '.join(str(message) for message in get_messages(answer.wsgi_request))


def by_api(story, target, *, headers=None, **more):
    answer = Client().post(f'/admin/work-items/{story}/transition', data=json.dumps({'status': target, **more}),
                           content_type='application/json', headers=headers or {})
    if answer.status_code == 200:
        return ''
    assert answer.status_code == 400, answer.content
    return answer.json()['message']


def by_command(story, target, **more):
    """A Streams command. A refused one says so in its one comment."""
    before = len(comments(story))
    try:
        _handler(command({'command': 'transitionStatus', 'actor': 'an-agent', 'workItemId': str(story),
                          'status': target, **more}))
    except store.ValidationError as err:
        assert err.permanent
        [comment] = comments(story)[before:]
        return comment.body
    assert len(comments(story)) == before
    return ''


WAYS = [by_admin, by_api, by_command]


def assert_refused(story, target='done', ways=(by_command,), **more):
    before, rows = status(story), history(story)
    for way in ways:
        said = way(story, target, **more)
        assert MESSAGE in said and FIRST in said and str(story) in said, (way.__name__, said)
        assert status(story) == before and history(story) == rows
    assert AcceptanceRecord.objects.count() == 0


def assert_done(story, way=by_command, target='done'):
    assert way(story, target) == ''
    assert status(story) == target


# ---------------------------------------------------------------------------
# The refusal, in each way that a move arrives
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('way', WAYS)
def test_req06_a_story_in_review_is_not_moved_to_done(clean_db, way):
    story = make_story()
    move(story, 'in-review')
    assert_refused(story, ways=[way])


@pytest.mark.parametrize('way', WAYS)
def test_req06_an_open_story_with_a_done_subtask_is_not_moved_to_done(clean_db, way):
    story = make_story()
    move(make('Finished', parent=story), 'done')
    make('Open', parent=story)
    assert status(story) == 'in-progress'
    assert_refused(story, ways=[way])


@pytest.mark.parametrize('way', WAYS)
def test_req06_a_story_that_a_deployment_names_is_not_moved_to_done(clean_db, way):
    story = make_story()
    deploy('sha-1', story)
    assert_refused(story, ways=[way])


@pytest.mark.parametrize('way', WAYS)
def test_req06_a_custom_status_that_stands_for_done_is_refused_too(clean_db, way):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    story = make_story()
    move(story, 'in-review')
    assert_refused(story, 'shipped', ways=[way])


def test_req06_a_refused_command_that_arrives_twice_leaves_one_comment(
        clean_db, redis_client, redis_factory):
    story = make_story()
    move(story, 'in-review')
    envelope = command({'command': 'transitionStatus', 'actor': 'an-agent', 'workItemId': str(story),
                        'status': 'done'})
    with _running_consumer(redis_factory):
        for count in (1, 2):
            publish(redis_client, command_stream_name(PROJECT), envelope)
            wait_for(lambda: len(_dead(redis_client)) == count, expected=f'{count} dead letters')
    [comment] = comments(story)
    assert MESSAGE in comment.body
    assert status(story) == 'in-review'


def test_req06_a_park_command_that_names_done_is_refused(clean_db):
    story = make_story()
    move(story, 'in-review')
    with pytest.raises(store.ValidationError, match=MESSAGE):
        handle_command(command({
            'command': 'park', 'workItemId': str(story), 'cause': WorkItemParking.STORY_CHECK, 'causeKey': 'key',
            'reason': 'r', 'comment': 'c', 'newStatus': 'done'}))
    assert status(story) == 'in-review' and not WorkItemParking.objects.exists() and comments(story) == []


# ---------------------------------------------------------------------------
# §2.1: what makes a story delivered
# ---------------------------------------------------------------------------

def test_req06_each_condition_alone_makes_a_story_delivered(clean_db):
    def delivered(story):
        return acceptance.is_delivered(store.get_work_item(story))

    untouched, reviewed, finished, named, child_named = [make_story(name) for name in 'abcde']
    make('Open', parent=untouched)
    move(reviewed, 'in-review')
    move(make('Finished', parent=finished), 'done')
    deploy('sha-1', named)
    deploy('sha-2', make('Open but deployed', parent=child_named))

    assert not delivered(untouched)
    assert [delivered(story) for story in (reviewed, finished, named, child_named)] == [True] * 4


@pytest.mark.parametrize('away', ['in-progress', 'ready', 'cancelled'])
def test_req06_a_story_that_left_review_stays_delivered(clean_db, away):
    story = make_story()
    move(story, 'in-review', away)
    assert_refused(story)


def test_req06_a_status_once_held_counts_by_what_it_stands_for(clean_db):
    project_config.declare_custom_status(PROJECT, 'on-beta', 'in-review')
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    reviewed, finished = make_story('Reviewed'), make_story('Finished')
    move(reviewed, 'on-beta')
    assert_refused(reviewed)
    move(reviewed, 'in-progress')
    assert_refused(reviewed)
    move(make('Subtask', parent=finished), 'shipped', 'in-progress')
    assert_refused(finished)


@pytest.mark.parametrize('row, delivered', [
    (('status', 'in-review', 'in-progress'), True),
    (('status', 'in-progress', 'in-review'), True),
    (('assignee_agent_id', 'in-review', 'in-review'), False),
])
def test_req06_either_side_of_one_status_row_is_enough_and_no_other_field_counts(clean_db, row, delivered):
    story = make_story()
    store._append_history(story, *row, 'tester')
    assert acceptance.is_delivered(store.get_work_item(story)) is delivered


def test_req06_a_custom_status_that_stands_for_another_status_does_not_count(clean_db):
    project_config.declare_custom_status(PROJECT, 'building', 'in-progress')
    story = make_story()
    make('Subtask', parent=story, status='building')
    move(story, 'building')
    assert not acceptance.is_delivered(store.get_work_item(story))


@pytest.mark.parametrize('to', ['cancelled', 'in-progress'])
def test_req06_moving_the_only_done_subtask_away_does_not_help(clean_db, to):
    story = make_story()
    subtask = make('Subtask', parent=story)
    assert_done(subtask)
    by_command(subtask, to)
    assert status(subtask) == to and 'in-review' not in [row[1] for row in history(story)]
    assert_refused(story)


def test_req06_a_subtask_cancelled_before_the_report_that_names_it_counts(clean_db):
    story = make_story()
    subtask = make('Subtask', parent=story, pr=1)
    move(subtask, 'cancelled')
    report(1)
    assert BetaDeploymentRecord.objects.get().work_item_ids == [str(subtask)]
    assert status(subtask) == 'cancelled'
    assert_refused(story)


def test_req06_a_subtask_that_the_live_items_leave_out_still_counts(clean_db, monkeypatch):
    """A subtask marked as deleted keeps its row and its history, and
    `WorkItem.objects` will not return it."""
    finished, named, created, unrecorded = [make_story(name) for name in ('Finished', 'Named', 'Created', 'Unrecorded')]
    hidden = [make('One', parent=finished), make('Two', parent=named), make('Three', parent=created, status='done'),
              make('Four', parent=unrecorded)]
    move(hidden[0], 'done', 'in-progress')
    deploy('sha-1', hidden[1])
    WorkItem.objects.filter(id=hidden[3]).update(status='done')  # its row alone says so, and no history
    everything = type(WorkItem.objects).get_queryset
    monkeypatch.setattr(type(WorkItem.objects), 'get_queryset', lambda self: (
        everything(self) if self.model is not WorkItem or self is WorkItem._base_manager
        else everything(self).exclude(id__in=hidden)))
    assert not WorkItem.objects.filter(id__in=hidden).exists()
    for story in (finished, named, created, unrecorded):
        assert_refused(story)


@pytest.mark.parametrize('with_subtasks', [True, False])
def test_req06_another_assignee_does_not_help(gate, with_subtasks):  # noqa: F811
    if with_subtasks:
        story, _ = delivered_story()
    else:
        story = make_story(pr=1)
        report(1)
    _handler(command({'command': 'assign', 'workItemId': str(story), 'agentId': QE}))
    assert store.get_work_item(story).assignee_agent_id == QE
    assert_refused(story, ways=WAYS)


def test_req06_a_story_named_like_a_verification_is_guarded_once_reviewed(gate):  # noqa: F811
    story = uuid.uuid4()
    _handler(command({'command': 'create', 'actor': 'an-agent', 'input': {
        'id': str(story), 'project': PROJECT, 'type': 'story', 'displayName': 'Verify story: x',
        'status': 'in-progress', 'storyDetail': STORY_DETAIL}}))
    move(story, 'in-review', 'in-progress')
    _handler(command({'command': 'assign', 'workItemId': str(story), 'agentId': QE}))
    assert not BetaDeploymentRecord.objects.exists()
    assert_refused(story)


def test_req06_a_story_created_in_review_is_guarded_and_one_created_done_keeps_its_status(clean_db):
    assert_refused(make_story(status='in-review'))
    assert status(make_story(status='done')) == 'done'


# ---------------------------------------------------------------------------
# Only through this write
# ---------------------------------------------------------------------------

def test_req06_an_accepted_story_that_was_reopened_needs_a_new_record(alice):  # noqa: F811
    story = make_story()
    set_criteria(story, CRITERIA_FIELD)
    move(story, 'in-review')
    assert send(alice, story, {**shown(alice, story), 'entries': entries()}).status_code == 201
    assert_done(story, target='in-progress')

    for before in ('in-progress', 'in-review'):
        if status(story) != before:
            move(story, before)
        assert MESSAGE in by_command(story, 'done')
        assert status(story) == before and AcceptanceRecord.objects.count() == 1

    assert send(alice, story, {**shown(alice, story), 'entries': entries()}).status_code == 201
    assert status(story) == 'done' and AcceptanceRecord.objects.count() == 2


def test_req06_a_parked_story_is_moved_to_in_review_and_then_accepted(alice):  # noqa: F811
    story, _ = delivered_story()
    set_criteria(story, CRITERIA_FIELD)
    handle_command(command({
        'command': 'park', 'workItemId': str(story), 'cause': WorkItemParking.STORY_CHECK, 'causeKey': 'key',
        'reason': 'r', 'comment': 'c', 'newStatus': 'needs-clarification'}))
    assert store.get_work_item(story).id in parking.open_markers([store.get_work_item(story)])
    assert_refused(story, ways=WAYS)

    assert by_admin(story, 'in-review') and status(story) == 'in-review'
    assert send(alice, story, {**shown(alice, story), 'entries': entries()}).status_code == 201
    assert status(story) == 'done' and history(story)[-1] == ('in-review', 'done', 'alice')


def test_req06_the_internal_route_takes_no_argument_and_reads_no_actor(alice):  # noqa: F811
    story, _ = delivered_story()
    for actor in ('alice', 'system', 'system:rollup', 'scrummaster', 'accept_story'):
        assert_refused(story, ways=[by_api], headers={'X-Actor': actor, 'X-Accepting': 'true'})
    for name, value in FORGED.items():
        assert_refused(story, ways=[by_api], **{name: value})
    answer = Client().post(f'/admin/work-items/{story}/transition?accepting=true', data=json.dumps({'status': 'done'}),
                           content_type='application/json')
    assert answer.status_code == 400 and status(story) == 'in-progress'


def test_req06_a_command_takes_no_argument_and_reads_no_actor(clean_db):
    story = make_story()
    move(story, 'in-review')
    for actor in ('alice', 'system', 'system:rollup', 'scrummaster', 'accept_story'):
        assert_refused(story, actor=actor)
    for name, value in FORGED.items():
        assert_refused(story, **{name: value})


def test_req06_the_admin_form_takes_no_argument(clean_db):
    story = make_story()
    move(story, 'in-review')
    for name in FORGED:
        assert_refused(story, ways=[by_admin], **{name: 'true'})


def test_req06_only_the_acceptance_write_can_give_the_argument(clean_db):
    """`transition_status` is what every route, command and form calls."""
    parameters = inspect.signature(store.transition_status).parameters
    assert 'accepting' not in parameters
    assert not [p for p in parameters.values() if p.kind is inspect.Parameter.VAR_KEYWORD]
    given = [path.name for path in sorted(Path(store.__file__).parent.rglob('*.py'))
             if 'accepting=True' in path.read_text()]
    assert given == ['acceptance.py']


# ---------------------------------------------------------------------------
# Core's own moves
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('assignee', [None, QE])
def test_req06_a_report_does_not_complete_a_story_under_a_story(gate, assignee):  # noqa: F811
    story = make_story('Inner', parent=make_story('Outer'), pr=1,
                       **({'assigneeAgentId': assignee} if assignee else {}))
    report(1)
    assert status(story) == ('in-review' if assignee else 'in-progress')
    assert_refused(story)


def test_req06_finishing_the_last_child_leaves_the_parent_in_review(clean_db):
    parent = make_story('Parent')
    child = make('Child', parent=parent)
    move(parent, 'in-review')
    assert_done(child)
    assert status(parent) == 'in-review'
    assert_refused(parent)


# ---------------------------------------------------------------------------
# What stays possible
# ---------------------------------------------------------------------------

def test_req06_an_external_trackers_event_still_completes_its_story(clean_db, jira_instance):  # noqa: F811
    story, _ = jira_pair(jira_instance, story_status='in-review')
    jira_moves(jira_instance, 'TP-1', 'Done')
    assert status(story) == 'done' and not WebhookFailure.objects.exists()


def test_req06_a_push_to_an_external_tracker_is_not_refused(clean_db, jira_instance):  # noqa: F811
    story, _ = jira_pair(jira_instance, story_status='in-review')
    assert by_command(story, 'done') == ''
    assert jira_instance.status_of('TP-1') == 'Done'


def test_req06_a_verification_reaches_done_and_one_moved_to_review_does_not(gate):  # noqa: F811
    first, _ = delivered_story('First')
    check = start_check(first)
    finish(check)
    assert status(check) == 'done'

    second, _ = delivered_story('Second', pr=2, build='build-2')
    moved = start_check(second)
    move(moved, 'in-review')
    assert_refused(moved)


def test_req06_an_audit_story_completes_under_its_own_guard(audit_env):  # noqa: F811
    story = audit_story(audit_env)
    task = first_pass_task(story)
    move(story, 'in-review')
    with pytest.raises(store.ValidationError, match='audit-story-without-pass'):
        move(story, 'done')
    _, answer = run_pass(audit_env, task, 'session', 'Pass')
    assert answer.status_code == 200, answer.content
    assert status(story) == 'done' and not AcceptanceRecord.objects.exists()


@pytest.mark.parametrize('way', WAYS)
def test_req06_a_story_never_delivered_is_moved_to_done_by_hand(clean_db, way):
    story = make_story()
    make('Open', parent=story)
    assert way(story, 'done') == '' or way is by_admin
    assert status(story) == 'done' and not AcceptanceRecord.objects.exists()


def test_req06_a_done_story_changes_to_another_done_status_and_is_reopened(alice):  # noqa: F811
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    story = make_story()
    set_criteria(story, CRITERIA_FIELD)
    move(story, 'in-review')
    assert send(alice, story, {**shown(alice, story), 'entries': entries()}).status_code == 201
    for target in ('shipped', 'done', 'in-progress'):
        assert_done(story, target=target)


@pytest.mark.parametrize('target', ['in-review', 'cancelled', 'ready', 'failed', 'needs-clarification'])
def test_req06_every_other_move_of_a_delivered_story_stays(clean_db, target):
    story = make_story()
    deploy('sha-1', story)
    assert_done(story, target=target)


def test_req06_another_type_is_not_guarded(clean_db):
    task = make('Task')
    deploy('sha-1', task)
    move(task, 'in-review')
    assert_done(task)
    assert WorkItemHistory.objects.filter(work_item_id=task, new_value='done').count() == 1
