"""
Story Foundry REQ-10 and REQ-11 (v8.2): Definition Work Tracking REQ-16's
Delivered task. A work item with a specification link that reaches ``done``
by any path, a caller's transition or Core's parent rollup (which stops a
story at ``in-review`` until a person accepts it), gets one task for
``pm-drafting-agent``, linked to it by ``delivery-check-for``; none in a
project whose agents list does not name ``pm-drafting-agent`` (Decision 4);
none while one is open.

Items are made through ``store.create_work_item`` and moved through
``store.transition_status``, the functions Core's command consumer and
routes call.
"""

from __future__ import annotations

from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    BARE_PROJECT, DRAFTING, HELLO_WORLD, audit_env, item, make, move, shipped_project,
)
from workitems.models import WorkItem, WorkItemArtifactLink, WorkItemLink

STORY_DETAIL = {'behavior': 'b', 'acceptanceCriteria': 'a', 'constraints': 'c', 'edgeCases': 'e',
                'outOfScope': 'o'}


def story(env, name='Story one', *, project=None, spec=True, status='ready', parent=None):
    extra = {'storyDetail': STORY_DETAIL}
    if spec:
        extra['specificationLink'] = {'artifactId': str(env.feature.id), 'requirementId': 'REQ-01'}
    if project:
        extra['project'] = project
    return make('story', name, status=status, parent=parent, **extra)


def delivered_tasks(story_id) -> list[WorkItem]:
    ids = WorkItemLink.objects.filter(to_work_item_id=story_id, link_type='delivery-check-for') \
        .values_list('from_work_item_id', flat=True)
    return list(WorkItem.objects.filter(id__in=ids).order_by('created_at', 'id'))


def test_req10_a_story_moved_to_done_gets_one_delivered_task(audit_env):
    story_id = story(audit_env)
    move(story_id, 'in-progress', 'done')

    (task,) = delivered_tasks(story_id)
    assert task.type == 'task' and task.status == 'ready' and task.parent_id is None
    assert task.assignee_agent_id == DRAFTING
    assert task.project == item(story_id).project
    assert list(WorkItemArtifactLink.objects.filter(work_item=task).values_list('artifact_id', flat=True)) == [
        audit_env.feature.id]
    assert 'Story one' in task.description and str(story_id) in task.description
    assert str(audit_env.feature.id) in task.description and 'REQ-01' in task.description
    assert 'delivered-condition-not-met' in task.description
    assert task.history.filter(field='status').get().actor == 'platform:core'
    assert not WorkItem.objects.filter(parent_id=story_id).exists()


def test_req10_a_story_the_rollup_brought_to_review_gets_one_when_a_person_accepts_it(audit_env):
    story_id = story(audit_env, status='in-progress')
    child = make('task', 'implement', parent=story_id, agent='backend-agent', status='ready')
    move(child, 'in-progress', 'done')

    assert item(story_id).status == 'in-review'
    assert item(story_id).history.filter(field='status', new_value='in-review').get().actor == 'system:rollup'
    assert delivered_tasks(story_id) == []

    move(story_id, 'done')
    (task,) = delivered_tasks(story_id)
    assert task.parent_id is None and task.assignee_agent_id == DRAFTING


def test_req10_no_task_for_a_status_other_than_done_or_without_a_specification_link(audit_env):
    with_spec = story(audit_env)
    move(with_spec, 'in-progress', 'in-review')
    move(with_spec, 'cancelled')
    assert delivered_tasks(with_spec) == []

    without = story(audit_env, 'No spec', spec=False)
    move(without, 'in-progress', 'done')
    assert item(without).status == 'done'
    assert not WorkItemLink.objects.filter(link_type='delivery-check-for').exists()


def test_req10_a_project_without_pm_drafting_agent_moves_the_story_and_creates_no_task(audit_env):
    story_id = story(audit_env, project=BARE_PROJECT)
    move(story_id, 'in-progress', 'done')
    assert item(story_id).status == 'done'
    assert delivered_tasks(story_id) == []
    assert not WorkItem.objects.filter(display_name__startswith='Delivered check: ').exists()


def test_req10_hello_world_as_shipped_moves_the_story_and_creates_no_task(audit_env):
    assert DRAFTING not in shipped_project(HELLO_WORLD)['agents']
    story_id = story(audit_env, project=HELLO_WORLD)
    move(story_id, 'in-progress', 'done')
    assert item(story_id).status == 'done'
    assert delivered_tasks(story_id) == []


def test_req11_no_second_task_while_one_is_open_and_a_new_one_after_it_closed(audit_env):
    story_id = story(audit_env)
    move(story_id, 'in-progress', 'done')
    (first,) = delivered_tasks(story_id)

    move(story_id, 'in-progress', 'done')
    assert delivered_tasks(story_id) == [first]

    move(first.id, 'in-progress', 'done')
    move(story_id, 'in-progress', 'done')
    tasks = delivered_tasks(story_id)
    assert len(tasks) == 2 and tasks[0].id == first.id and tasks[1].status == 'ready'
