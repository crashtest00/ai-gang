"""
Shovel Ready Audit Story (v8.2), Core's work-item rules: REQ-01 (the scope
task in the story's creating transaction), REQ-03 (kinds by prefix), REQ-04
(the dependency gate on the first pass task), REQ-07 (no pass under a pass),
REQ-14 (``Abandoned`` and the next pass task; ``done`` needs a verdict, the
rollup included), REQ-15 (the story reaches ``done`` only on ``Pass``, the
rollup included) and INV-02 (the database refuses a change to a recorded
outcome).

Items are made through ``store.create_work_item`` and moved through
``store.transition_status``, the functions Core's command consumer and
routes call.
"""

from __future__ import annotations

import pytest
from django.db import DatabaseError, transaction

from artifacts.definition_steps import AUDIT_STEP_IRI
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    ADJUDICATING, BARE_PROJECT, DRAFTING, STEP4, audit_env, audit_story, blockers_of, children, first_pass_task,
    item, make, move, open_pass_task_count, pass_tasks, records, scope_task,
)
from workitems import audit_story as audit_story_rules
from workitems import store
from workitems.models import PassRecord, WorkItem


# --------------------------------------------------------------------- REQ-01

def test_req01_an_audit_story_is_created_with_one_proposed_scope_task_for_pm_drafting_agent(audit_env):
    version = make('version', 'v9')
    story = make(AUDIT_STEP_IRI, '6. Run the Shovel Ready audit', parent=version)

    (scope,) = children(story)
    assert scope.type == 'task'
    assert scope.display_name == 'audit-scope: 6. Run the Shovel Ready audit'
    assert audit_story_rules.kind_of(scope.display_name) == 'audit-scope'
    assert scope.status == 'proposed'
    assert scope.assignee_agent_id == DRAFTING
    assert scope.history.filter(field='status', new_value='proposed').get().actor == 'platform:core'


def test_req01_the_scope_task_is_written_in_the_story_s_own_transaction(audit_env, monkeypatch):
    # The scope task's create fails (an assignee the validator refuses): the
    # story's create fails with it and no story row exists, so there is no
    # moment where the story exists without its scope task.
    monkeypatch.setattr(audit_story_rules, 'responsible_agent_for', lambda project: 'no-such-agent')
    with pytest.raises(store.AssignmentRejectedError):
        make(AUDIT_STEP_IRI, '6. audit')
    assert not WorkItem.objects.filter(type=AUDIT_STEP_IRI).exists()
    assert not WorkItem.objects.filter(display_name__startswith='audit-scope: ').exists()


def test_req01_a_step_item_of_another_step_gets_no_scope_task(audit_env):
    step = make(STEP4, '4. Draft feature docs')
    assert children(step) == []


def test_req01_a_project_whose_agents_list_lacks_pm_drafting_agent_gets_no_scope_task(audit_env):
    # Forced by v8.2 Build Decision 2: no audit-scope task where
    # responsible_agent_for returns None; the story itself is still created.
    story = make(AUDIT_STEP_IRI, '6. audit', project=BARE_PROJECT)
    assert item(story).status == 'proposed'
    assert children(story) == []
    move(story, 'in-progress')
    assert item(story).status == 'in-progress'


# --------------------------------------------------------------------- REQ-03

def test_req03_every_prefixed_kind_is_a_task_accepted_under_the_story_and_ruled_by_its_prefix(audit_env):
    story = audit_story(audit_env)
    kinds = {kind: make('task', f'{kind}: subject', parent=story, agent=DRAFTING, status='ready')
             for kind in ('audit-mechanical', 'audit-code-claims', 'audit-remediation')}
    kinds['audit-fact'] = make('task', 'audit-fact: a question', parent=story, status='ready')
    kinds['audit-pass'] = make('task', 'audit-pass: v9 stage 1', parent=story, agent=DRAFTING, status='ready')
    unnamed = make('task', 'Adjudicate: a finding', parent=story, agent=ADJUDICATING, status='ready')

    for kind, task_id in kinds.items():
        assert item(task_id).type == 'task' and audit_story_rules.kind_of(item(task_id).display_name) == kind
    assert audit_story_rules.kind_of(item(unnamed).display_name) is None

    # The pass kind's rule applies by its prefix: done without a verdict is refused.
    move(kinds['audit-pass'], 'in-progress')
    with pytest.raises(store.ValidationError, match='audit-pass-without-verdict'):
        move(kinds['audit-pass'], 'done')
    # No other kind, and no task naming no kind, has that rule.
    for kind in ('audit-mechanical', 'audit-code-claims', 'audit-remediation', 'audit-fact'):
        move(kinds[kind], 'in-progress', 'done')
    move(unnamed, 'in-progress', 'done')
    assert item(unnamed).status == 'done'


def test_req03_a_pass_prefix_outside_an_audit_story_has_no_kind_rule(audit_env):
    task = make('task', 'audit-pass: not in an audit story', agent=DRAFTING, status='ready')
    move(task, 'in-progress', 'done')
    assert item(task).status == 'done'


# --------------------------------------------------------------------- REQ-04

def test_req04_the_first_pass_waits_on_its_check_tasks_and_core_readies_it(audit_env):
    story = audit_story(audit_env)
    move(scope_task(story).id, 'ready', 'in-progress')
    mechanical = make('task', 'audit-mechanical: v9 stage 1', parent=story, agent=DRAFTING, status='ready')
    claims = make('task', 'audit-code-claims: PRD.md', parent=story, agent=DRAFTING, status='ready')
    first = make('task', 'audit-pass: v9 stage 1', parent=story, agent=DRAFTING, status='waiting-on-dependency')
    for check in (mechanical, claims):
        store.create_link(check, first, 'blocks', actor='pm-drafting-agent:scope-session')

    assert item(first).status == 'waiting-on-dependency'
    move(mechanical, 'in-progress', 'done')
    with pytest.raises(store.DependencyGateError) as refused:
        move(first, 'ready')
    assert refused.value.blockers == [claims]

    move(claims, 'in-progress', 'done')
    assert item(first).status == 'ready'
    assert item(first).history.filter(field='status', new_value='ready').get().actor == 'system:unblock'


# --------------------------------------------------------------------- REQ-07

def test_req07_an_audit_pass_task_cannot_be_the_child_of_an_audit_pass_task(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    with pytest.raises(store.ValidationError, match='audit-pass-under-audit-pass'):
        make('task', 'audit-pass: a subset', parent=task, agent=DRAFTING)
    assert children(task) == []

    # Every other child is accepted, the adjudication task included.
    make('task', 'Adjudicate: SR-1-01', parent=task, agent=ADJUDICATING)
    make('task', 'audit-remediation: PRD.md', parent=task, agent=DRAFTING)
    assert len(children(task)) == 2


# --------------------------------------------------------------------- REQ-14

def test_req14_a_pass_task_cannot_reach_done_without_a_verdict(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    with pytest.raises(store.ValidationError, match='audit-pass-without-verdict'):
        move(task, 'done')
    assert item(task).status == 'in-progress'


def test_req14_the_rollup_does_not_close_a_pass_task_without_a_verdict(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    child = make('task', 'Adjudicate: SR-1-01', parent=task, agent=ADJUDICATING, status='ready')
    move(child, 'in-progress', 'done')
    assert item(task).status == 'in-progress'
    assert not item(task).history.filter(actor='system:rollup').exists()


@pytest.mark.parametrize('end', ['failed', 'cancelled'])
def test_req14_an_unstarted_pass_task_that_ends_gets_an_abandoned_record_and_a_next_pass(audit_env, end):
    story = audit_story(audit_env)
    task = first_pass_task(story, status='ready')
    move(task, end)

    (record,) = records(story)
    assert record.task_id == task and record.outcome == PassRecord.ABANDONED
    assert (record.commit, record.run_by, record.kind, record.model, record.documents) == (None, None, None, None, [])
    assert record.ended_at is not None
    first, following = pass_tasks(story)
    assert first.id == task
    assert following.display_name == 'audit-pass: v9 stage 1 (pass 2)'
    assert following.assignee_agent_id == DRAFTING
    assert following.status == 'ready' and blockers_of(following.id) == set()
    assert open_pass_task_count(story) == 1  # INV-04


def test_req14_the_next_pass_waits_on_every_open_non_pass_task_of_the_story(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    decision = make('task', 'Open decision: retention', parent=task, status='ready')
    remediation = make('task', 'audit-remediation: PRD.md', parent=story, agent=DRAFTING)
    cancelled = make('task', 'audit-mechanical: rerun', parent=story, agent=DRAFTING, status='ready')
    move(cancelled, 'cancelled')
    done_check = make('task', 'audit-code-claims: PRD.md', parent=story, agent=DRAFTING, status='ready')
    move(done_check, 'in-progress', 'done')

    move(task, 'failed')

    following = pass_tasks(story)[-1]
    assert following.status == 'waiting-on-dependency'
    assert blockers_of(following.id) == {decision, remediation, cancelled}
    assert all(h.actor == 'platform:core' for h in following.history.filter(field='work_item_link'))

    move(decision, 'in-progress', 'done')
    move(remediation, 'ready', 'in-progress', 'done')
    assert item(following.id).status == 'waiting-on-dependency'  # the cancelled check holds it
    move(cancelled, 'done')  # a person closes it
    assert item(following.id).status == 'ready'


def test_req14_a_cancelled_story_gets_no_next_pass_task(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story, status='ready')
    move(story, 'cancelled')
    move(task, 'cancelled')
    assert [r.outcome for r in records(story)] == [PassRecord.ABANDONED]
    assert [t.id for t in pass_tasks(story)] == [task]


# --------------------------------------------------------------------- REQ-15

def test_req15_an_audit_story_without_a_pass_cannot_be_moved_to_done(audit_env):
    story = audit_story(audit_env)
    with pytest.raises(store.ValidationError, match='audit-story-without-pass'):
        move(story, 'done')
    assert item(story).status == 'proposed'


def test_req15_the_rollup_does_not_close_an_audit_story_without_a_pass(audit_env):
    # The scope task ended before its step 4: no pass task. Every child is
    # done but one task that is not an `audit-pass` task; moving it to done
    # runs the rollup, which leaves the story open.
    story = audit_story(audit_env)
    move(scope_task(story).id, 'ready', 'in-progress', 'done')
    last = make('task', 'audit-mechanical: v9 stage 1', parent=story, agent=DRAFTING, status='ready')
    move(last, 'in-progress', 'done')
    assert all(c.status == 'done' for c in children(story))
    assert item(story).status == 'proposed'
    assert not item(story).history.filter(actor='system:rollup').exists()


def test_req15_another_step_item_still_closes_by_the_rollup(audit_env):
    step = make(STEP4, '4. Draft feature docs', status='in-progress')
    task = make('task', 'draft', parent=step, agent=DRAFTING, status='ready')
    move(task, 'in-progress', 'done')
    assert item(step).status == 'done'


# --------------------------------------------------------------------- INV-02

def test_inv02_the_database_refuses_any_change_to_a_recorded_outcome(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story, status='ready')
    move(task, 'cancelled')
    (record,) = records(story)

    for write in (lambda: PassRecord.objects.filter(id=record.id).update(outcome=PassRecord.PASS),
                  lambda: PassRecord.objects.filter(id=record.id).update(commit='0' * 40),
                  lambda: PassRecord.objects.filter(id=record.id).delete()):
        with pytest.raises(DatabaseError, match='cannot change'):
            with transaction.atomic():
                write()
    record.refresh_from_db()
    assert record.outcome == PassRecord.ABANDONED and record.commit is None
