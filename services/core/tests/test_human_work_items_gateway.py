"""
human-work-items.md REQ-12 — core is the only assignment validator.

End to end, with the three real parties: the agent's own submit tool
(`setup/commons/tools/a2a-submit.js`), ScrumMaster's gateway run from its own
source (`tests/a2a_scrummaster_driver.js`), and core's real command consumer
(`command_consumer._handler`) on the project's command stream.

The gateway checks no agent: it forwards `reassign` and `create_subtask`
unchanged. Core validates them, and a refusal leaves exactly one rejection
comment — on the item for `reassign`, on the parent for `create_subtask` —
and no second comment from the gateway.
"""

from __future__ import annotations

import pytest

from workitems.models import WorkItem, WorkItemComment

from tests.a2a_support import (  # noqa: F401 - a2a_db and core are pytest fixtures, used by name
    a2a_db, core, new_work_item, scrummaster, submit_tool, submitted,
)
from tests.wait_support import wait_for

WAIT = {'timeout_s': 20, 'interval_s': 0.1}


def comments_on(work_item_id) -> list[str]:
    return list(WorkItemComment.objects.filter(work_item_id=work_item_id)
                .order_by('created_at').values_list('body', flat=True))


def rejection_comments(work_item_id) -> list[str]:
    return [body for body in comments_on(work_item_id) if 'rejected: ' in body]


@pytest.mark.parametrize('agent', ['ghost-agent', 'frontend-agent'])
def test_req12_reassign_to_an_invalid_agent_is_forwarded_and_core_leaves_one_rejection_comment(
        a2a_db, redis_client, core, agent):
    work_item_id = new_work_item()
    core.start_command()
    with scrummaster() as sm:
        sm.start_gateway()
        dispatched = sm.dispatch(work_item_id)
        submitted(redis_client, submit_tool(dispatched, ['reassign', '--text', 'hand over', '--agent', agent]))
        wait_for(lambda: rejection_comments(work_item_id), expected='a rejection comment on the item',
                 observed=lambda: comments_on(work_item_id), **WAIT)
        log = sm.log()

    [body] = rejection_comments(work_item_id)
    assert body.startswith('[system] assign rejected: ')
    assert f'"{agent}"' in body
    assert 'Permitted agents for this project: refinement-agent, backend-agent' in body
    assert any(line.startswith('Recovery: ') for line in body.split('\n'))
    assert WorkItem.objects.get(id=work_item_id).assignee_agent_id is None
    assert 'assignment rejected' not in log, 'the gateway reported nothing of its own'
    assert not any(body.startswith('[system] Cannot assign') for body in comments_on(work_item_id))


def test_req12_create_subtask_with_an_invalid_agent_leaves_one_rejection_comment_on_the_parent(
        a2a_db, redis_client, core):
    parent_id = new_work_item()
    core.start_command()
    with scrummaster() as sm:
        sm.start_gateway()
        dispatched = sm.dispatch(parent_id)
        submitted(redis_client, submit_tool(dispatched, [
            'create-subtask', '--summary', 'Haunt the form', '--description', 'd', '--agent', 'ghost-agent']))
        wait_for(lambda: rejection_comments(parent_id), expected='a rejection comment on the parent',
                 observed=lambda: comments_on(parent_id), **WAIT)

    [body] = rejection_comments(parent_id)
    assert body.startswith('[system] materializeDecomposition rejected: ')
    assert '"ghost-agent" is not an agent provided by any installed module' in body
    assert 'Permitted agents for this project: refinement-agent, backend-agent' in body
    assert any(line.startswith('Recovery: ') for line in body.split('\n'))
    assert not WorkItem.objects.filter(parent_id=parent_id).exists(), 'no subtask was created'


def test_req12_a_valid_reassign_and_a_valid_create_subtask_take_effect(a2a_db, redis_client, core):
    work_item_id = new_work_item()
    core.start_command()
    with scrummaster() as sm:
        sm.start_gateway()
        dispatched = sm.dispatch(work_item_id)
        submitted(redis_client, submit_tool(dispatched, [
            'reassign', '--text', 'hand over', '--agent', 'refinement-agent']))
        wait_for(lambda: WorkItem.objects.get(id=work_item_id).assignee_agent_id == 'refinement-agent',
                 expected='the item reassigned to refinement-agent',
                 observed=lambda: WorkItem.objects.get(id=work_item_id).assignee_agent_id, **WAIT)

        submitted(redis_client, submit_tool(dispatched, [
            'create-subtask', '--summary', 'Wire the form', '--description', 'd', '--agent', 'backend-agent']))
        wait_for(lambda: WorkItem.objects.filter(parent_id=work_item_id).exists(),
                 expected='a subtask under the item',
                 observed=lambda: comments_on(work_item_id), **WAIT)

    child = WorkItem.objects.get(parent_id=work_item_id)
    assert child.assignee_agent_id == 'backend-agent'
    assert child.display_name == 'Wire the form'
    assert rejection_comments(work_item_id) == []
