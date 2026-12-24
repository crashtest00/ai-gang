"""
Definition Work Tracking (v8.1), the work-item shapes — REQ-01 (a version
carries its source verbatim), REQ-02 (definition items are not stories),
REQ-03 (a step item's parent, type, name and artifact link, and the step
namespace match), REQ-04 (delegated work under the step item), REQ-05 (a step
item closes as work closes) and REQ-06 (a status gates nothing).

These requirements add no Core code but the step-namespace constant, so each
test shows that Core's existing work-item surface holds them as they are:
items are made through ``store.create_work_item`` and moved through
``store.transition_status``, the functions Core's command consumer and routes
call, and read back through Core's real HTTP reads. The steps' IRIs, names
and numbers are what ``GET /lifecycle`` lists; the Open version and Open
feature tasks that create step items are PM Agents' (the campaign's AC-06).
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.test import Client

from artifacts.definition_steps import STEP_NAMESPACE, step_items
from tests.artifacts_support import admin_client
from tests.test_library_access_support import library_env, record, status_call  # noqa: F401 - fixture
from tests.test_definition_work_tracking_hints import new_prd  # noqa: F401
from workitems import assignment, store
from workitems.models import WorkItem, WorkItemSpecificationLink

PROJECT = 'test-project'
STEP2 = STEP_NAMESPACE + 'lifecycleStep2'
STEP4 = STEP_NAMESPACE + 'lifecycleStep4'
STEP6 = STEP_NAMESPACE + 'lifecycleStep6'
STORY_ERROR = "Story is missing required fields and cannot leave 'proposed' status"


def make(type_, name, *, status='proposed', parent=None, description=None, links=(), agent=None, user=None,
         **extra):
    item_id = uuid.uuid4()
    fields = {'id': item_id, 'project': PROJECT, 'type': type_, 'displayName': name, 'status': status,
              'artifactLinks': [str(a.id) for a in links], **extra}
    if description is not None:
        fields['description'] = description
    if parent is not None:
        fields['parentId'] = parent
    if agent:
        fields['assigneeAgentId'] = agent
    if user:
        fields['assigneeUser'] = user
    store.create_work_item(fields, actor='tester')
    return item_id


def read(item_id) -> dict:
    response = Client().get(f'/work-items/{item_id}', {'full': 'true'})
    assert response.status_code == 200
    return response.json()


def children_of(parent) -> list[dict]:
    response = Client().get('/work-items', {'project': PROJECT, 'parentId': str(parent)})
    assert response.status_code == 200
    return response.json()


def move(item_id, *statuses):
    for status in statuses:
        store.transition_status(item_id, status, actor='tester')


@pytest.fixture
def person_user(library_env):  # noqa: F811
    group, _ = Group.objects.get_or_create(name=assignment.ASSIGNABLE_USERS_GROUP)
    user = get_user_model().objects.create_user('dana')
    user.groups.add(group)
    return 'dana'


# --------------------------------------------------------------------- REQ-01

def test_a_version_carries_a_multi_line_prompt_and_a_roadmap_item_byte_for_byte(library_env):
    prompt = 'Build v8.1:\n\n  - tracked work\r\n  - "quoted" and é and trailing space \n\n\tend\n'
    roadmap = ('strategy/roadmap.md\n## v8.1 Tracked work\n'
               'Run the definition steps as tracked work.\n\nSecond paragraph.')
    first = make('version', 'v8.1', description=prompt)
    second = make('version', 'v8.2', description=roadmap)

    for item_id, source, name in ((first, prompt, 'v8.1'), (second, roadmap, 'v8.2')):
        body = read(item_id)
        assert body['description'] == source
        assert body['parent_id'] is None and body['type'] == 'version'
        assert body['storyDetail'] is None
        assert name in body['display_name']
    assert 'strategy/roadmap.md' in read(second)['description'] and '## v8.1 Tracked work' in read(second)['description']


# --------------------------------------------------------------------- REQ-02

def test_a_step_item_needs_no_story_detail_where_a_story_is_refused(library_env):
    step = make('urn:vertair:ontology:lifecycleStep4', '4. Draft feature docs', status='ready')
    move(step, 'in-progress', 'done')
    assert read(step)['status'] == 'done' and read(step)['storyDetail'] is None

    with pytest.raises(store.ValidationError, match=STORY_ERROR):
        make('story', 'the same item as a story', status='ready')
    version = make('version', 'v8.1', status='ready')
    task = make('task', 'a delegated task', status='ready')
    move(version, 'in-progress', 'done')
    move(task, 'in-progress', 'done')


# --------------------------------------------------------------------- REQ-03

def test_a_version_s_step_items_have_the_version_as_parent_their_step_iri_as_type_and_are_found_by_prefix(library_env):
    prd = new_prd()
    version = make('version', 'v8.1', description='source')
    make('task', 'Open version', parent=version, agent='backend-agent')
    step2 = make(STEP2, '2. Draft the PRD', parent=version)
    make(STEP4, '4. Draft feature docs: Definition Work Tracking', parent=version)
    make(STEP6, '6. Run the Shovel Ready audit until it passes', parent=version)
    store.add_artifact_link(step2, prd.id, actor='tester')

    found = [c for c in children_of(version) if c['type'].startswith(STEP_NAMESPACE)]

    assert sorted(c['type'] for c in found) == [STEP2, STEP4, STEP6]
    assert {c['status'] for c in found} == {'proposed'}
    assert all(c['parent_id'] == str(version) for c in found)
    assert read(step2)['display_name'].startswith('2. ')
    assert [a['artifact_id'] for a in read(step2)['artifact_links']] == [str(prd.id)]
    assert sorted(i.type for i in step_items()) == [STEP2, STEP4, STEP6]
    # no other work item's type is in the namespace
    assert [c['type'] for c in children_of(version) if not c['type'].startswith(STEP_NAMESPACE)] == ['task']
    assert all(i.type.startswith(STEP_NAMESPACE) for i in WorkItem.objects.exclude(type__in=['version', 'task'])) 
    # I-3: a definition item carries no specification link
    assert not WorkItemSpecificationLink.objects.exists()


def test_the_list_route_has_no_type_filter_so_a_caller_matches_the_namespace_itself(library_env):
    version = make('version', 'v8.1')
    make(STEP2, 'step', parent=version)
    make('task', 'task', parent=version)
    everything = Client().get('/work-items', {'project': PROJECT, 'parentId': str(version), 'type': STEP2}).json()
    assert len(everything) == 2


# --------------------------------------------------------------------- REQ-04

def test_delegated_work_is_a_task_under_the_step_item_with_its_assignee_and_links(library_env, person_user):
    prd = new_prd()
    version = make('version', 'v8.1')
    step = make(STEP2, '2. Draft the PRD', parent=version)
    drafting = make('task', 'draft', parent=step, agent='backend-agent', links=[prd])
    decision = make('task', 'open decision', parent=step, user=person_user, links=[prd])
    persons_task = make('task', 'review', parent=step, user=person_user)
    subtask = make('task', 'subtask', parent=drafting, agent='backend-agent')

    assert read(drafting)['parent_id'] == str(step) and read(drafting)['assignee_agent_id'] == 'backend-agent'
    assert [a['artifact_id'] for a in read(drafting)['artifact_links']] == [str(prd.id)]
    assert read(decision)['parent_id'] == str(step) and read(decision)['assignee_user'] == person_user
    assert read(persons_task)['assignee_user'] == person_user
    assert read(subtask)['parent_id'] == str(drafting)
    assert {read(i)['type'] for i in (drafting, decision, persons_task, subtask)} == {'task'}


# --------------------------------------------------------------------- REQ-05

def test_a_step_item_with_two_done_tasks_closes_whatever_the_document_status_is(library_env):
    prd = new_prd()
    assert status_call(prd.id, {'status': 'Draft'}, client=admin_client('p1')).status_code == 200
    step = make(STEP2, 'step', links=[prd])
    first = make('task', 'one', parent=step, status='in-progress')
    second = make('task', 'two', parent=step, status='in-progress')

    move(first, 'done')
    assert read(step)['status'] == 'proposed'
    move(second, 'done')

    assert read(step)['status'] == 'done'
    assert record(prd.id)['status'] == 'Draft'


def test_a_step_item_whose_document_is_ready_for_audit_stays_open_while_a_child_is_not_done(library_env):
    prd = new_prd()
    assert status_call(prd.id, {'status': 'Ready for Audit'}, client=admin_client('p1')).status_code == 200
    step = make(STEP2, 'step', links=[prd])
    done = make('task', 'done one', parent=step, status='in-progress')
    make('task', 'open one', parent=step, status='in-progress')
    move(done, 'done')
    assert read(step)['status'] == 'proposed'


def test_a_step_item_whose_document_is_draft_is_moved_to_done_explicitly_and_is_accepted(library_env):
    prd = new_prd()
    assert status_call(prd.id, {'status': 'Draft'}, client=admin_client('p1')).status_code == 200
    step = make(STEP2, 'step', links=[prd], status='in-progress')
    move(step, 'done')
    assert read(step)['status'] == 'done'


# --------------------------------------------------------------------- REQ-06

def test_a_status_gates_nothing_and_no_work_item_exists_to_approve_one(library_env, person_user):
    prd = new_prd()
    assert status_call(prd.id, {'status': 'Draft'}, client=admin_client('p1')).status_code == 200
    version = make('version', 'v8.1')
    step = make(STEP4, '4. Draft feature docs', parent=version, links=[prd])

    move(step, 'ready', 'in-progress', 'done')
    task = make('task', 'work on it', parent=step, links=[prd], agent='backend-agent', status='ready')
    store.assign_work_item(task, 'refinement-agent', actor='tester')
    store.assign_work_item(task, user=person_user, actor='tester')
    move(task, 'in-progress', 'done')

    assert read(step)['status'] == 'done' and read(task)['status'] == 'done'
    assert record(prd.id)['status'] == 'Draft'
    assert not [i for i in WorkItem.objects.all()
                if any(word in (i.display_name + (i.description or '')).lower() for word in ('approve', 'approval'))]
