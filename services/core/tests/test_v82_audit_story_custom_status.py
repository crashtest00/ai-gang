"""
Shovel Ready Audit Story (v8.2), REQ-13 condition 1 and REQ-14, with a
project's custom status whose baseline is ``done``: such a task is done for
the story's open-task check (``record-pass`` ``Pass``) and for the blockers
of the next pass task (``Fail``). Both go through the real record-pass route.
"""

from __future__ import annotations

from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    PROJECT, audit_env, audit_story, blockers_of, first_pass_task, item, make, move, pass_tasks, run_pass,
)
from workitems import project_config


def _released_task(story, task):
    project_config.declare_custom_status(PROJECT, 'released', 'done')
    released = make('task', 'Shipped work', parent=task, status='ready')
    move(released, 'released')
    assert item(released).status == 'released'
    return released


def test_req13_a_task_in_a_custom_status_with_baseline_done_does_not_refuse_pass(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    _released_task(story, task)
    _, response = run_pass(audit_env, task, 'p', 'Pass')
    assert response.status_code == 200 and response.json()['outcome'] == 'Pass'
    assert item(story).status == 'done'


def test_req14_a_task_in_a_custom_status_with_baseline_done_does_not_block_the_next_pass(audit_env):
    story = audit_story(audit_env)
    task = first_pass_task(story)
    released = _released_task(story, task)
    open_task = make('task', 'Open decision: retention', parent=task, status='ready')
    _, response = run_pass(audit_env, task, 'p', 'Fail')
    assert response.status_code == 200
    following = pass_tasks(story)[-1]
    assert following.id != task
    assert blockers_of(following.id) == {open_task}
    assert released not in blockers_of(following.id)
