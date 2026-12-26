"""
PM Agents (v8.1) — Core's two parts, and Pull Request Verification REQ-10's
refusal of the other agents the Refinement Agent may not assign.

REQ-03: Core's materializer rejects a decomposition whose actor is the
Refinement Agent and which names a PM Agent. Driven through
`command_consumer._handler`, the function the Streams consumer calls, so the
rejection and its one comment are what the real command path produces.

REQ-17: `store.append_comment` readies a `proposed` record task, linked to the
commented item by a `records` link, when the comment's author is that item's
User Assignee's username.

The core module (the installed module the suite points at) offers both PM
Agents, so each test works from a temporary project list that enables them.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group

from workitems import assignment, command_consumer, registry, store
from workitems.envelope import Kind, build_envelope
from workitems.materialize import MaterializationValidationError
from workitems.models import WorkItem, WorkItemComment

PROJECT = 'test-project'
BARE_PROJECT = 'bare-project'
DRAFTING = 'pm-drafting-agent'
ADJUDICATING = 'pm-adjudicating-agent'
QUALITY = 'quality-engineer-agent'
ARCHIVIST = 'archivist-agent'


@pytest.fixture(autouse=True)
def pm_agents_configured(settings, tmp_path):
    # The core module (the default installed module) offers both PM Agents.
    projects_path = tmp_path / 'projects.json'
    projects_path.write_text(json.dumps({'projects': [
        {'name': PROJECT, 'jiraProjectKey': 'TP',
         'agents': ['refinement-agent', 'backend-agent', DRAFTING, ADJUDICATING]},
        {'name': BARE_PROJECT, 'jiraProjectKey': 'BP', 'agents': ['refinement-agent', 'backend-agent']},
    ]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(projects_path)
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


def command(payload, project=PROJECT, message_id=None):
    envelope = build_envelope(Kind.WORK_ITEM_COMMAND, project, payload=payload)
    if message_id:
        envelope['messageId'] = message_id
    return envelope


def bodies_for(work_item_id):
    return list(WorkItemComment.objects.filter(work_item_id=work_item_id)
                .order_by('created_at').values_list('body', flat=True))


def new_item(project=PROJECT, **fields):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'task', 'displayName': 'X', **fields},
                           actor='tester')
    return item_id


def subtask(agent, name='Sub'):
    return {'id': str(uuid.uuid4()), 'displayName': name, 'description': 'd', 'agent': agent, 'Blocked By': []}


def decomposition(parent_id, subtasks, actor='__absent__', project=PROJECT):
    payload = {'command': 'materializeDecomposition',
               'message': {'parentWorkItemId': str(parent_id), 'subtasks': subtasks}}
    if actor != '__absent__':
        payload['actor'] = actor
    return command(payload, project=project)


def children_of(parent_id):
    return WorkItem.objects.filter(parent_id=parent_id).count()


# ---------------------------------------------------------------------------
# REQ-03 — Core's materializer rejects the Refinement Agent naming a PM Agent
# ---------------------------------------------------------------------------

def test_req03_a_refinement_batch_naming_a_pm_agent_is_rejected_with_one_comment(clean_db):
    parent_id = new_item()
    pm_task = subtask(DRAFTING, 'Draft it')
    envelope = decomposition(parent_id, [subtask('backend-agent', 'Fine'), pm_task], actor='refinement-agent')

    with pytest.raises(MaterializationValidationError):
        command_consumer._handler(envelope)

    assert children_of(parent_id) == 0, 'the whole batch is refused: nothing is written'
    bodies = bodies_for(parent_id)
    assert len(bodies) == 1
    body = bodies[0]
    assert body.startswith('[system] materializeDecomposition rejected: ')
    assert f'Rejected subtasks: {pm_task["id"]} ("Draft it", requested agent "{DRAFTING}")' in body
    assert 'Reason:' in body and 'the Refinement Agent may not assign a PM Agent' in body
    assert 'Permitted agents for this project: refinement-agent, backend-agent' in body
    assert 'Recovery:' in body
    assert 'Fine' not in body.split('Rejected subtasks:')[1].split('\n')[0]
    comment = WorkItemComment.objects.get(work_item_id=parent_id)
    assert comment.source_message_id == f'{envelope["messageId"]}:rejection'


def test_req03_a_redelivered_rejected_command_adds_no_second_comment(clean_db):
    parent_id = new_item()
    envelope = decomposition(parent_id, [subtask(ADJUDICATING)], actor='refinement-agent')

    for _ in range(2):
        with pytest.raises(MaterializationValidationError):
            command_consumer._handler(envelope)

    assert len(bodies_for(parent_id)) == 1
    assert children_of(parent_id) == 0


def test_req03_a_command_with_no_actor_is_a_refinement_batch_and_is_rejected(clean_db):
    parent_id = new_item()
    envelope = decomposition(parent_id, [subtask(DRAFTING)])
    assert 'actor' not in envelope['payload']

    with pytest.raises(MaterializationValidationError):
        command_consumer._handler(envelope)

    assert children_of(parent_id) == 0
    assert 'the Refinement Agent may not assign a PM Agent' in bodies_for(parent_id)[0]


def test_req03_the_agent_id_is_the_actors_part_before_a_colon(clean_db):
    parent_id = new_item()
    with pytest.raises(MaterializationValidationError):
        command_consumer._handler(
            decomposition(parent_id, [subtask(DRAFTING)], actor='refinement-agent:session-1'))
    assert children_of(parent_id) == 0


def test_req03_a_pm_agent_actor_may_name_a_pm_agent(clean_db):
    parent_id = new_item()
    command_consumer._handler(
        decomposition(parent_id, [subtask(ADJUDICATING)], actor=f'{DRAFTING}:session-1'))
    assert children_of(parent_id) == 1
    assert bodies_for(parent_id) == []


def test_req03_a_refinement_batch_naming_no_pm_agent_is_unchanged(clean_db):
    parent_id = new_item()
    command_consumer._handler(
        decomposition(parent_id, [subtask('backend-agent')], actor='refinement-agent:session-1'))
    assert children_of(parent_id) == 1


def test_req03_a_project_not_listing_the_pm_agents_keeps_the_existing_reason(clean_db):
    parent_id = new_item(project=BARE_PROJECT)
    with pytest.raises(MaterializationValidationError):
        command_consumer._handler(
            decomposition(parent_id, [subtask(DRAFTING)], actor='refinement-agent', project=BARE_PROJECT))
    body = bodies_for(parent_id)[0]
    assert 'is a registered agent but is not enabled for this project' in body
    assert 'the Refinement Agent may not assign a PM Agent' not in body
    assert 'Permitted agents for this project: refinement-agent, backend-agent' in body


# ---------------------------------------------------------------------------
# Pull Request Verification REQ-10 — nor any other agent it may not assign
# ---------------------------------------------------------------------------

@pytest.fixture
def quality_engineer_listed(pm_agents_configured, settings, tmp_path):
    """The checkout's own modules, and a project that lists the Quality
    Engineer and the Archivist, as project setup or an operator writes it."""
    projects_path = tmp_path / 'listed.json'
    projects_path.write_text(json.dumps({'projects': [
        {'name': PROJECT, 'jiraProjectKey': 'TP',
         'agents': ['refinement-agent', 'backend-agent', QUALITY, ARCHIVIST]}]}))
    settings.PROJECTS_CONFIG_PATH = str(projects_path)
    registry.load(force=True)
    assert {QUALITY, ARCHIVIST} <= set(registry.get_installed_project_agents(PROJECT))


@pytest.mark.parametrize('agent', [QUALITY, ARCHIVIST])
def test_prv_req10_a_refinement_batch_naming_a_listed_agent_marked_not_assignable_is_refused_for_good(
        clean_db, quality_engineer_listed, agent):
    parent_id = new_item()
    with pytest.raises(MaterializationValidationError) as refused:
        command_consumer._handler(decomposition(
            parent_id, [subtask('backend-agent'), subtask(agent, 'Check it')], actor='refinement-agent:session-1'))
    assert command_consumer.is_permanent_rejection(refused.value), 'it is not retried'
    assert children_of(parent_id) == 0
    [body] = bodies_for(parent_id)
    assert f'the Refinement Agent may not assign "{agent}"' in body
    assert 'Permitted agents for this project: refinement-agent, backend-agent\n' in body


def test_prv_req10_a_refinement_batch_without_the_quality_engineer_passes_in_a_project_that_lists_it(
        clean_db, quality_engineer_listed):
    parent_id = new_item()
    command_consumer._handler(decomposition(parent_id, [subtask('backend-agent')], actor='refinement-agent'))
    assert children_of(parent_id) == 1
    assert bodies_for(parent_id) == []


@pytest.mark.parametrize('agent', [QUALITY, DRAFTING])
def test_prv_req10_the_quality_engineer_and_a_pm_agent_are_refused_when_their_entry_lacks_the_marker(
        clean_db, pm_agents_configured, quality_engineer_listed, monkeypatch, agent):
    entry = {k: v for k, v in registry.get_agent(agent).items() if k != 'assignableByRefinement'}
    monkeypatch.setitem(registry._catalog['by_id'], agent, entry)
    monkeypatch.setitem(registry._projects[PROJECT], 'agents', ['backend-agent', agent])
    parent_id = new_item()
    with pytest.raises(MaterializationValidationError):
        command_consumer._handler(decomposition(parent_id, [subtask(agent)], actor='refinement-agent'))
    assert 'the Refinement Agent may not assign' in bodies_for(parent_id)[0]
    assert children_of(parent_id) == 0


# ---------------------------------------------------------------------------
# REQ-17 — the User Assignee's comment readies the `proposed` record task
# ---------------------------------------------------------------------------

@pytest.fixture
def people(clean_db):
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    users = {}
    for name in ('alice', 'bob'):
        user = get_user_model().objects.create_user(name)
        user.groups.add(group)
        users[name] = user
    return users


def open_decision_with_record_task(task_status='proposed'):
    decision_id = new_item(assigneeUser='alice', displayName='Open decision')
    task_id = new_item(assigneeAgentId=ADJUDICATING, displayName='Record task', status=task_status)
    store.create_link(task_id, decision_id, 'records', actor='tester')
    return decision_id, task_id


def status_of(item_id):
    return WorkItem.objects.get(id=item_id).status


def test_req17_the_user_assignees_comment_readies_the_proposed_record_task(people):
    decision_id, task_id = open_decision_with_record_task()
    assert status_of(task_id) == 'proposed'

    store.append_comment(decision_id, 'alice', '2 - the cheaper one')

    assert status_of(task_id) == 'ready'
    assert status_of(decision_id) != 'done'


def test_req17_another_authors_comment_moves_nothing(people):
    decision_id, task_id = open_decision_with_record_task()

    store.append_comment(decision_id, 'bob', '2')
    store.append_comment(decision_id, 'pm-adjudicating-agent:s1', '2')

    assert status_of(task_id) == 'proposed'


def test_req17_a_second_comment_from_the_user_assignee_moves_nothing_more(people):
    decision_id, task_id = open_decision_with_record_task()
    store.append_comment(decision_id, 'alice', '2')
    # A later move by the record task's own work is not undone by a later comment.
    store.transition_status(task_id, 'in-progress', actor='pm-adjudicating-agent')

    store.append_comment(decision_id, 'alice', 'also, one more thing')

    assert status_of(task_id) == 'in-progress'


def test_req17_only_a_records_link_readies_not_a_blocks_dependency(people):
    decision_id = new_item(assigneeUser='alice')
    dependent_id = new_item(status='proposed')
    store.create_link(dependent_id, decision_id, 'blocks', actor='tester')
    store.create_link(decision_id, dependent_id, 'records', actor='tester')  # wrong direction

    store.append_comment(decision_id, 'alice', '1')

    assert status_of(dependent_id) == 'proposed'


def test_req17_a_waiting_on_dependency_dependent_is_not_readied_by_a_comment(people):
    decision_id = new_item(assigneeUser='alice')
    dependent_id = new_item(status='waiting-on-dependency')
    store.create_link(decision_id, dependent_id, 'blocks', actor='tester')

    store.append_comment(decision_id, 'alice', '1')

    assert status_of(dependent_id) == 'waiting-on-dependency'


def test_req17_an_item_with_no_user_assignee_readies_nothing(people):
    decision_id = new_item()
    task_id = new_item(assigneeAgentId=ADJUDICATING, status='proposed')
    store.create_link(task_id, decision_id, 'records', actor='tester')

    store.append_comment(decision_id, 'alice', '2')

    assert status_of(task_id) == 'proposed'


def test_req17_a_record_task_not_proposed_is_left_alone(people):
    decision_id, task_id = open_decision_with_record_task(task_status='in-progress')

    store.append_comment(decision_id, 'alice', '2')

    assert status_of(task_id) == 'in-progress'


def test_req17_readying_by_the_appendcomment_command_path(people):
    decision_id, task_id = open_decision_with_record_task()

    command_consumer._handler(command({'command': 'appendComment', 'actor': 'alice',
                                       'workItemId': str(decision_id), 'author': 'alice', 'body': '3 because'}))

    assert status_of(task_id) == 'ready'


def test_req17_a_redelivered_comment_command_readies_once_and_adds_one_comment(people):
    decision_id, task_id = open_decision_with_record_task()
    envelope = command({'command': 'appendComment', 'actor': 'alice',
                        'workItemId': str(decision_id), 'author': 'alice', 'body': '2'})

    command_consumer._handler(envelope)
    store.transition_status(task_id, 'in-progress', actor='pm-adjudicating-agent')
    command_consumer._handler(envelope)

    assert len(bodies_for(decision_id)) == 1
    assert status_of(task_id) == 'in-progress'
