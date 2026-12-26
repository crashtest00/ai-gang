"""
Story Gate REQ-01, REQ-02, REQ-04 (Core's read), REQ-05, REQ-09 (Core's four
cases), REQ-10 and REQ-11.

Reports are driven through `command_consumer.handle_command`, the path the
gateway's relay reaches, and moves through `store.transition_status`. The
tests create a check as ScrumMaster will, with the id that the event names.
"""

from __future__ import annotations

import io
import json
import threading
import uuid

import pytest
from django.core.management import call_command
from django.db import IntegrityError, connection, transaction
from django.test import Client
from django.utils import timezone

from workitems import beta_deployment, project_config, registry, store, story_gate
from workitems.models import (
    A2AMessage, A2ATask, AccessLog, BetaDeploymentRecord, OutboxEvent, RuntimeThread, ThreadValue, WorkItem,
    WorkItemHistory, WorkItemStoryDetail,
)

from tests.acceptance_support import accept
from tests.test_subtask_completion import (
    BETA_URL, OPEN_STATUSES, PR, PROJECT, STORY_DETAIL, awaiting_check, comments, crash, failures, history, in_part,
    make, make_story, move, refusal, refused_locally, report, status,
)

QE = 'quality-engineer-agent'


def configure(settings, tmp_path, agents):
    path = tmp_path / 'projects-story-gate.json'
    path.write_text(json.dumps({'projects': [{'name': PROJECT, 'jiraProjectKey': 'TP', 'agents': agents}]}))
    settings.PROJECTS_CONFIG_PATH = str(path)
    registry.load(force=True)


@pytest.fixture
def gate(clean_db, settings, tmp_path):
    """A project with the Quality Engineer enabled. Returns a function that
    enables or removes it."""
    original = settings.PROJECTS_CONFIG_PATH

    def quality_engineer(enabled):
        configure(settings, tmp_path, ['refinement-agent', 'backend-agent', *([QE] if enabled else [])])

    quality_engineer(True)
    yield quality_engineer
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def events(story=None):
    rows = OutboxEvent.objects.filter(event_type='work_item.story_check_due').order_by('created_at')
    return list(rows.filter(work_item_id=story) if story else rows)


def delivered_story(name='Story', *, pr=1, build='build-1', **extra):
    """An open story whose one subtask a report has just delivered."""
    story = make_story(name, **extra)
    child = make(f'{name} subtask', parent=story, pr=pr)
    report(pr, build=build)
    return story, child


def start_check(story, *, at='in-progress'):
    """The check of the story's newest event, as ScrumMaster creates it."""
    check = events(story)[-1].id
    store.create_work_item({
        'id': check, 'project': PROJECT, 'type': 'story', 'displayName': f'Verify story: {story}', 'status': 'ready',
        'assigneeAgentId': QE, 'storyDetail': STORY_DETAIL,
    }, actor='scrummaster')
    if at != 'ready':
        move(check, at, actor='scrummaster')
    return check


def record(check, verdict, qe_report=None, *, pin='sha-build-1'):
    """The verifier's dispatch as the archive holds it, and its two values."""
    thread, _ = RuntimeThread.objects.get_or_create(
        id=str(check), defaults={'project': PROJECT, 'work_item_id': check})
    for key, value in (('qe-report', qe_report or []), ('qe-verdict', verdict)):
        ThreadValue.objects.update_or_create(
            thread=thread, key=key, defaults={'value': value, 'updated_at': timezone.now()})
    if pin:
        dispatched(check, pin)


def dispatched(check, pin):
    task, _ = A2ATask.objects.get_or_create(
        id=str(check), defaults={'project': PROJECT, 'work_item_id': check, 'created_from_message_id': 'm'})
    A2AMessage.objects.create(
        message_id=str(uuid.uuid4()), task=task, direction='dispatch', stream='agent', entry_id='1-0',
        entry_ms=A2AMessage.objects.count() + 1, entry_seq=0, envelope={},
        parts=[{'text': f'## DISPATCH\nAgent id: {QE}\nModel: a-model\nPin: {pin}\n\nVerify.\nPin: not-this-one'}])


def finish(check, verdict='pass', qe_report=None, **extra):
    record(check, verdict, qe_report, **extra)
    move(check, 'done', actor='scrummaster')


def evaluate_command():
    out = io.StringIO()
    call_command('evaluate_story_checks', stdout=out)
    return out.getvalue()


def statuses():
    return (sorted(WorkItem.objects.values_list('id', 'status')),
            sorted(WorkItemHistory.objects.filter(field='status').values_list('id', flat=True)))


# ---------------------------------------------------------------------------
# REQ-01: no automatic move takes a gated story to `in-review`
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('before', OPEN_STATUSES)
def test_req01_the_last_child_done_from_a_report_leaves_the_storys_status(gate, before):
    story, child = delivered_story(status=before)

    assert status(child) == 'done'
    assert status(story) == before and history(story) == []


def test_req01_the_last_child_done_from_a_persons_move_leaves_the_storys_status(gate):
    story = make_story()
    move(make('Subtask', parent=story), 'done')

    assert status(story) == 'in-progress' and history(story) == []


def test_req01_a_report_on_a_childless_story_adds_its_comment_only(gate):
    story = make_story(pr=1)

    report(1)

    [comment] = comments(story)
    assert comment.author == 'jenkins' and BETA_URL in comment.body
    assert status(story) == 'in-progress' and history(story) == [] and failures(story) == 0


def test_req01_a_delivered_task_with_no_parent_goes_to_in_review(gate):
    task = make('Alone', pr=1)
    report(1)
    assert status(task) == 'in-review'


def test_req01_a_person_moves_a_story_to_in_review_by_hand(gate):
    story = make_story()
    make('Open subtask', parent=story)
    move(story, 'in-review')
    assert history(story) == [('in-progress', 'in-review', 'a-person')]


def test_req01_a_story_check_is_not_gated_and_gets_no_check_itself(gate):
    story, _ = delivered_story()
    check = start_check(story)
    store.attach_artifact(check, 'pull_request', PR.format(9))

    report(9, build='build-2')

    assert len(events()) == 1
    assert status(check) == 'in-review', 'it moves as an item that is not gated'


# ---------------------------------------------------------------------------
# REQ-02: a check is due once for each delivery, when Beta runs the work
# ---------------------------------------------------------------------------

def test_req02_one_report_that_delivers_the_last_two_subtasks_gives_one_event_with_the_record(gate, monkeypatch):
    story = make_story()
    make('One', parent=story, pr=1)
    make('Two', parent=story, pr=2)
    seen = []
    real = store.pair_merged_commits

    def watched(*args, **kwargs):
        seen.append((BetaDeploymentRecord.objects.count(), len(events())))
        return real(*args, **kwargs)

    monkeypatch.setattr(store, 'pair_merged_commits', watched)
    report(1, 2)

    assert seen == [(0, 0)], 'both subtasks are done and nothing is recorded yet'
    [event] = events()
    assert BetaDeploymentRecord.objects.count() == 1
    newest = WorkItemHistory.objects.filter(
        work_item__parent_id=story, new_value='done').order_by('-occurred_at').first()
    assert event.work_item_id == story and event.project == PROJECT
    assert event.payload == {
        'workItemId': str(story), 'deliveryId': str(newest.id), 'checkId': str(uuid.uuid5(story, str(newest.id)))}
    assert str(event.id) == event.payload['checkId']


def test_req02_the_event_and_the_deployment_record_are_one_transaction(gate, monkeypatch):
    story = make_story()
    make('One', parent=story, pr=1)
    with monkeypatch.context() as stopped:
        stopped.setattr(story_gate, 'after_deployment', crash)
        with pytest.raises(RuntimeError):
            report(1)
    assert BetaDeploymentRecord.objects.count() == 0 and events() == []

    report(1)
    assert BetaDeploymentRecord.objects.count() == 1 and len(events(story)) == 1


def test_req02_the_same_report_again_gives_no_second_event(gate):
    delivered_story()
    report(1)
    report(1, message_id='another-message')
    assert len(events()) == 1


def test_req02_core_stopped_between_the_moves_and_the_record_gives_one_event_on_redelivery(gate, monkeypatch):
    story = make_story()
    child = make('One', parent=story, pr=1)
    with monkeypatch.context() as stopped:
        stopped.setattr(store, 'pair_merged_commits', crash)
        with pytest.raises(RuntimeError):
            report(1)
    assert status(child) == 'done' and events() == [] and comments(story) == []

    report(1)
    assert len(events(story)) == 1


def test_req02_an_integrity_error_of_the_evaluation_is_not_read_as_a_concurrent_record(gate, monkeypatch):
    story = make_story()
    make('One', parent=story, pr=1)

    def broken(*args):
        raise IntegrityError('another constraint')

    with monkeypatch.context() as failing:
        failing.setattr(story_gate, 'after_deployment', broken)
        with pytest.raises(IntegrityError):
            report(1)

    report(1)
    assert len(events(story)) == 1


def test_req02_a_persons_done_before_the_deployment_waits_for_the_report_that_names_the_child(gate):
    make('Unrelated', pr=8)
    report(8, build='earlier')
    story = make_story()
    child = make('One', parent=story, pr=1)

    move(child, 'done')
    assert events() == []

    report(1)
    assert len(events(story)) == 1


def test_req02_a_child_with_no_pull_request_completes_last_and_the_event_follows_at_once(gate):
    story = make_story()
    make('Code', parent=story, pr=1)
    decision = make('Decision', parent=story, status='ready')
    report(1)
    assert events() == []

    move(decision, 'done')
    assert len(events(story)) == 1


def test_req02_a_late_report_on_a_deployed_child_gives_no_event(gate):
    story, child = delivered_story()
    store.attach_artifact(child, 'pull_request', PR.format(2))
    report(2, build='late')
    assert len(events(story)) == 1


def test_req02_a_rejected_story_needs_a_new_done_child(gate):
    story, child = delivered_story()
    move(story, 'in-review', 'in-progress')
    store.attach_artifact(child, 'pull_request', PR.format(2))
    report(2, build='build-2')
    assert len(events(story)) == 1

    make('Rework', parent=story, pr=3)
    report(3, build='build-3')
    assert len(events(story)) == 2 and len({event.id for event in events(story)}) == 2


@pytest.mark.parametrize('closed', ['cancelled', 'failed'])
def test_req02_one_child_cancelled_or_failed_gives_no_event(gate, closed):
    story = make_story()
    make('Closed', parent=story, status=closed)
    make('Code', parent=story, pr=1)
    report(1)
    assert events() == [] and comments(story) == []


def test_req02_a_childless_story_gets_its_check_from_the_report_that_names_it(gate):
    story = make_story(pr=1)
    report(1)
    [event] = events(story)
    assert event.payload['deliveryId'] == str(BetaDeploymentRecord.objects.get().id)


def test_req02_each_new_deployment_of_a_childless_story_is_a_new_delivery(gate):
    story = make_story(pr=1)
    report(1)
    store.attach_artifact(story, 'pull_request', PR.format(2))
    report(2, build='build-2')
    assert len(events(story)) == 2


def test_req02_custom_statuses_count_as_the_statuses_they_stand_for(gate):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    project_config.declare_custom_status(PROJECT, 'on-beta', 'in-review')
    report(8, build='earlier')
    story = make_story()
    move(make('One', parent=story), 'shipped')
    assert len(events(story)) == 1

    move(story, 'on-beta', 'in-progress')
    assert story_gate.evaluate(story) == story_gate.REJECTED


def test_req02_two_children_that_finish_together_give_one_event(gate):
    report(8, build='earlier')
    story = make_story()
    children = [make(name, parent=story) for name in ('One', 'Two')]
    errors = []

    def finish_child(child):
        try:
            store.transition_status(child, 'done', actor='a-person')
        except Exception as error:  # reported by the assertion below
            errors.append(error)
        finally:
            connection.close()

    threads = [threading.Thread(target=finish_child, args=(child,)) for child in children]
    with transaction.atomic():
        # Both threads queue on the story's row, so their evaluations meet.
        WorkItem.objects.select_for_update().get(id=story)
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=1)
    for thread in threads:
        thread.join(timeout=30)

    assert errors == []
    assert len(events(story)) == 1


# ---------------------------------------------------------------------------
# REQ-05: a pass moves the story to `in-review` once
# ---------------------------------------------------------------------------

def gate_comments(story):
    return [comment.body for comment in comments(story) if comment.author == 'system']


def test_req05_a_pass_moves_the_story_with_one_history_row_and_one_comment(gate):
    story, _ = delivered_story()
    check = start_check(story)

    finish(check)

    assert status(check) == 'done'
    assert history(story) == [('in-progress', 'in-review', 'system:story-gate')]
    [body] = gate_comments(story)
    assert str(check) in body and 'Verdict: pass' in body
    assert 'Revision: sha-build-1' in body and f'Beta: {BETA_URL}' in body


def test_req05_the_comment_names_the_revision_that_the_check_judged(gate):
    story, _ = delivered_story()
    check = start_check(story)
    dispatched(check, 'an-older-dispatch')
    report(77, build='during-the-check')

    finish(check)

    assert 'Revision: sha-build-1' in gate_comments(story)[0]


def test_req05_a_check_with_no_archived_dispatch_still_moves_the_story(gate):
    story, _ = delivered_story()
    finish(start_check(story), pin=None)
    assert status(story) == 'in-review'
    assert 'Revision: (not recorded)' in gate_comments(story)[0]


def test_req05_a_check_moved_to_done_a_second_time_changes_nothing(gate):
    story, _ = delivered_story()
    check = start_check(story)
    finish(check)
    before = history(story), len(comments(story))

    move(check, 'done')
    move(check, 'in-progress', 'done')

    assert (history(story), len(comments(story))) == before


def test_req05_a_fail_moves_nothing(gate):
    story, _ = delivered_story()
    check = start_check(story)
    finish(check, 'fail')
    assert status(check) == 'done' and status(story) == 'in-progress' and gate_comments(story) == []


def test_req05_a_check_that_a_person_closes_with_no_verdict_moves_nothing(gate):
    story, _ = delivered_story()
    check = start_check(story)
    move(check, 'done')
    assert status(check) == 'done' and status(story) == 'in-progress'


def test_req05_a_pass_on_a_superseded_check_moves_nothing(gate):
    story, _ = delivered_story()
    old = start_check(story)
    make('More', parent=story, pr=2)
    report(2, build='build-2')

    finish(old)
    assert status(old) == 'done' and status(story) == 'in-progress'

    finish(start_check(story), pin='sha-build-2')
    assert status(story) == 'in-review'


def test_req05_a_pass_on_a_story_with_a_reopened_child_moves_nothing(gate):
    story, child = delivered_story()
    check = start_check(story)
    move(child, 'in-progress')
    finish(check)
    assert status(check) == 'done' and status(story) == 'in-progress'


@pytest.mark.parametrize('settled', ['done', 'cancelled'])
def test_req05_a_pass_on_a_settled_story_moves_nothing(gate, settled):
    story, _ = delivered_story()
    check = start_check(story)
    if settled == 'done':
        accept(story)
    else:
        move(story, settled)
    finish(check)
    assert status(check) == 'done' and status(story) == settled and gate_comments(story) == []


def test_req05_a_pass_after_the_story_was_rejected_moves_nothing(gate):
    story, _ = delivered_story()
    check = start_check(story)
    move(story, 'in-review', 'in-progress')
    finish(check)
    assert status(story) == 'in-progress'


def test_req05_the_comment_lists_each_criterion_that_the_check_could_not_settle(gate):
    story, _ = delivered_story()
    finish(start_check(story), qe_report=[
        {'criterion': 'It saves', 'verdict': 'pass', 'proof': 'p'},
        {'criterion': 'It is fast', 'verdict': 'unverifiable', 'readings': []},
        {'criterion': 'It is clear', 'verdict': 'ambiguous', 'readings': ['a', 'b']},
    ])
    assert status(story) == 'in-review'
    [body] = gate_comments(story)
    assert '- unverifiable: It is fast' in body and '- ambiguous: It is clear' in body
    assert 'It saves' not in body


@pytest.mark.parametrize('malformed', ['text', {'criterion': 'x'}, [None, 'x', {'verdict': ['pass']}, {}]])
def test_req05_a_report_of_another_shape_does_not_stop_the_move(gate, malformed):
    story, _ = delivered_story()
    check = start_check(story)
    finish(check, qe_report=malformed)
    assert status(check) == 'done' and status(story) == 'in-review'


def test_req05_a_verdict_from_before_the_newest_ready_does_not_count(gate):
    story, _ = delivered_story()
    check = start_check(story)
    record(check, 'pass')
    move(check, 'failed', 'ready', 'in-progress', 'done')
    assert status(check) == 'done' and status(story) == 'in-progress'

    move(check, 'ready', 'in-progress')
    finish(check)
    assert status(story) == 'in-review'


def test_req05_an_ordinary_story_of_the_quality_engineer_has_no_effect(gate):
    delivered_story()
    other = make_story('Verify pull request', assigneeAgentId=QE, status='ready')
    move(other, 'in-progress')
    finish(other)
    assert not WorkItemHistory.objects.filter(actor='system:story-gate').exists()


# ---------------------------------------------------------------------------
# REQ-09: a story that cannot be checked says why, and stays
# ---------------------------------------------------------------------------

TWO_STEPS = 'by hand to `in-review`, then accept it in the acceptance view on its card. That overrides the check.'


def assert_one_comment_and_no_move(story, text, *, two_steps=True):
    """One comment, no event, no move, and an evaluation repeated adds
    nothing. Unless ``two_steps`` is false, the comment names the two steps
    that override the check."""
    for _ in range(2):
        [body] = gate_comments(story)
        assert text in body
        assert (TWO_STEPS in ' '.join(body.split())) == two_steps
        assert events(story) == [] and history(story) == [] and status(story) == 'in-progress'
        story_gate.evaluate(story)


def test_req09_no_deployment_ever_recorded_is_said_once_and_the_first_one_starts_the_check(gate):
    story = make_story()
    move(make('Decision', parent=story), 'done')
    assert_one_comment_and_no_move(story, 'no recorded Beta deployment', two_steps=False)

    make('Unrelated', pr=8)
    report(8)
    assert len(events(story)) == 1


def test_req09_a_done_child_in_no_deployment_is_named_once_and_its_deployment_starts_the_check(gate):
    report(8, build='earlier')
    story = make_story()
    child = make('Undeployed child', parent=story, pr=1)
    move(child, 'done')
    assert_one_comment_and_no_move(story, f'Undeployed child ({child})')

    report(1)
    assert len(events(story)) == 1


@pytest.mark.parametrize('criteria', ['', '  \n', '- [ ] \n'])
def test_req09_no_acceptance_criteria_is_said_once_and_the_command_starts_the_check_later(gate, criteria):
    story = make_story()
    child = make('Subtask', parent=story, pr=1)
    WorkItemStoryDetail.objects.filter(work_item_id=story).update(acceptance_criteria=criteria)
    report(1)
    assert status(child) == 'done'
    assert_one_comment_and_no_move(story, 'no acceptance criteria')

    WorkItemStoryDetail.objects.filter(work_item_id=story).update(acceptance_criteria='It works.')
    evaluate_command()
    assert len(events(story)) == 1


def test_req09_no_quality_engineer_is_said_once_and_the_command_starts_the_check_later(gate):
    gate(False)
    story, _ = delivered_story()
    assert_one_comment_and_no_move(story, 'does not have the Quality Engineer enabled')

    gate(True)
    evaluate_command()
    assert len(events(story)) == 1


def test_req09_a_failed_check_that_runs_again_and_passes_moves_the_story(gate):
    story, _ = delivered_story()
    check = start_check(story)
    move(check, 'failed')
    assert status(story) == 'in-progress' and WorkItem.objects.filter(parent_id=story).count() == 1

    move(check, 'ready', 'in-progress')
    finish(check)
    assert status(story) == 'in-review'


# ---------------------------------------------------------------------------
# REQ-10: a release waits for a story that awaits its check
# ---------------------------------------------------------------------------

def test_req10_a_deployed_childless_story_blocks_in_each_state_of_its_check(gate):
    story = make_story('Checkout', pr=1)
    assert refused_locally(9) is None, 'the candidate does not hold its code'
    report(1)
    expected = refusal(awaiting_check('Checkout', story))
    assert refused_locally() == expected, 'no check yet'

    check = start_check(story)
    assert refused_locally() == expected, 'an open check'

    move(check, 'failed')
    assert refused_locally() == expected, 'a failed check'

    move(check, 'ready', 'in-progress')
    finish(check, 'fail')
    assert refused_locally() == expected, 'a failed verdict'


def test_req10_a_story_whose_children_have_no_pull_request_does_not_block(gate):
    """Release in Vertair REQ-04: it has no code in the candidate."""
    move(make('Decision', parent=make_story('Decisions')), 'done')
    assert refused_locally(9) is None


def test_req10_a_story_is_listed_once_until_a_person_accepts_it(gate):
    story, _ = delivered_story('Checkout')
    check = start_check(story)
    assert refused_locally() == refusal(awaiting_check('Checkout', story))

    finish(check)
    assert refused_locally() == refusal(f'  - Checkout ({story})')

    accept(story)
    assert refused_locally() is None


def test_req10_a_partly_delivered_story_keeps_its_line_and_the_order_is_the_candidates(gate):
    partial = make_story('Partial')
    make('Open', parent=partial)
    make('Code', parent=partial, pr=1)
    waiting = make_story('Waiting', pr=2)
    reviewed = make_story('Reviewed', status='in-review', pr=3)
    report(1, 2)
    assert refused_locally(3, 1, 2) == refusal(
        f'  - Reviewed ({reviewed})', in_part('Partial', partial), awaiting_check('Waiting', waiting))


def test_req10_a_rejected_self_delivered_story_blocks_a_candidate_that_holds_its_code(gate):
    """Release in Vertair REQ-04, rule 2: the story is open."""
    story = make_story('Checkout', pr=1)
    report(1)
    move(story, 'in-review', 'in-progress')
    assert refused_locally() == refusal(in_part('Checkout', story))
    assert refused_locally(9) is None


def test_req10_an_open_story_check_alone_does_not_block(gate):
    story, _ = delivered_story()
    start_check(story)
    move(story, 'cancelled')
    assert refused_locally() is None


# ---------------------------------------------------------------------------
# REQ-11: one migration step starts the checks that no event will start
# ---------------------------------------------------------------------------

def test_req11_the_command_starts_the_first_kind_only_and_prints_each_open_story(gate):
    def before_upgrade(name, *, at='in-progress', children=()):
        story = make_story(name, status=at)
        for child_status, pr in children:
            make(f'{name}: child', parent=story, status=child_status, pr=pr)
        return story

    BetaDeploymentRecord.objects.create(
        project=PROJECT, deployed_sha='a' * 40, build_identifier='old', recorded_at=timezone.now(), work_item_ids=[])
    finished = before_upgrade('Finished', children=[('done', None)])
    reviewed = before_upgrade('Reviewed', at='in-review', children=[('done', None)])
    rejected = before_upgrade('Rejected', children=[('done', None)])
    move(rejected, 'in-review', 'in-progress')
    unfinished = before_upgrade('Unfinished', children=[('done', None), ('ready', None)])
    childless = before_upgrade('Childless')
    undeployed = before_upgrade('Undeployed', children=[('done', 5)])
    before = statuses()
    call_command('migrate', verbosity=0)
    assert statuses() == before and events() == []

    printed = evaluate_command()

    [event] = events()
    assert event.work_item_id == finished
    lines = {story: next((line for line in printed.splitlines() if f'({story})' in line), None)
             for story in (finished, reviewed, rejected, unfinished, childless, undeployed)}
    assert lines[reviewed] is None, 'it is not open'
    assert lines[finished].endswith(f': check started: {event.id}')
    assert lines[rejected].endswith(story_gate.REJECTED)
    assert lines[unfinished].endswith(story_gate.UNFINISHED)
    assert lines[childless].endswith(story_gate.NOT_DEPLOYED)
    assert 'Undeployed: child' in lines[undeployed]
    assert '5 open stories evaluated.' in printed

    again = evaluate_command()
    assert len(events()) == 1 and story_gate.NO_CHECK in again
    assert statuses() == before


def test_req11_an_event_with_no_check_says_so_and_is_not_written_again(gate):
    story, _ = delivered_story()
    [event] = events(story)

    result = story_gate.evaluate(story)

    assert result == story_gate.NO_CHECK
    assert 'replay the event with services/scrummaster/scripts/redis-streams-replay.js' in result
    assert events(story) == [event]


def test_req11_an_event_whose_check_exists_was_started_before(gate):
    story, _ = delivered_story()
    start_check(story)

    assert story_gate.evaluate(story) == story_gate.STARTED
    assert len(events(story)) == 1


def test_req11_an_event_whose_check_the_admin_marked_deleted_was_started_before(gate):
    story, _ = delivered_story()
    store.mark_work_item_deleted(start_check(story), actor='admin')

    assert story_gate.evaluate(story) == story_gate.STARTED
    assert len(events(story)) == 1


def test_req11_the_command_skips_a_project_with_an_external_tracker(gate):
    make_story('Open')
    project_config.set_mode(PROJECT, 'jira')
    assert evaluate_command() == '0 open stories evaluated.\n'


# ---------------------------------------------------------------------------
# REQ-04: Core gives ScrumMaster the newest deployment record
# ---------------------------------------------------------------------------

def newest(project=PROJECT, method='get'):
    return getattr(Client(), method)(f'/projects/{project}/newest-beta-deployment',
                                     headers={'X-Actor': 'scrummaster'})


def test_req04_the_read_gives_the_newest_record_of_the_project_and_is_access_logged(gate):
    report(1, build='build-1')
    report(2, build='build-2')
    beta_deployment.record_beta_deployment(
        {'deployed_sha': 'other', 'build_identifier': 'other'}, 'another-project', source_message_id='m')

    answer = newest()

    recorded = BetaDeploymentRecord.objects.get(build_identifier='build-2').recorded_at
    assert answer.status_code == 200
    assert answer.json() == {'deployedSha': 'sha-build-2', 'buildIdentifier': 'build-2', 'betaUrl': BETA_URL,
                             'recordedAt': recorded.isoformat()}
    assert AccessLog.objects.filter(
        operation='newestBetaDeployment', project=PROJECT, actor='scrummaster').count() == 1
    assert newest('another-project').json()['betaUrl'] is None


def test_req04_the_read_answers_null_for_a_project_with_no_record_and_refuses_a_write(gate):
    answer = newest()
    assert answer.status_code == 200 and answer.json() is None
    assert newest(method='post').status_code == 405
