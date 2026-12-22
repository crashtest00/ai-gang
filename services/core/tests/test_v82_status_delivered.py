"""
Definition Work Tracking REQ-17 and Story Foundry REQ-14 (v8.2) — the
Delivered call's ``taskId`` and ``basis``, and Core's refusals of it.

Every case calls Core's real status routes: ``POST /artifacts/<id>/metadata``
with an agent's credential (and a person's admin session), and the library
API's status set. The delivery-check task is seeded directly through Core's
open link vocabulary (link type ``delivery-check-for``), not through the
trigger that creates one in production.
"""

from __future__ import annotations

import json
import uuid

import pytest

from artifacts.models import Artifact
from tests.artifacts_support import admin_client
from tests.test_library_access_support import AGENT, OTHER_AGENT, issue, library_env, record, status_call  # noqa: F401
from tests.test_definition_work_tracking_status import new_doc, library_set
from tests.test_library_app_support import person
from workitems import project_config, store
from workitems.models import WorkItem

PROJECT = 'test-project'
PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
BRIEF = 'Build Brief'
NOT_SETTABLE = 'status-not-settable-by-caller'
NOT_MET = 'delivered-condition-not-met'


def make_item(type_='task', *, status='ready', assignee=None, spec=None, project=PROJECT) -> uuid.UUID:
    item_id = uuid.uuid4()
    body = {'id': item_id, 'project': project, 'type': type_, 'displayName': f'item {item_id.hex[:6]}',
            'status': status}
    if assignee:
        body['assigneeAgentId'] = assignee
    if spec is not None:
        body['specificationLink'] = {'artifactId': str(spec.pk), 'requirementId': 'REQ-1'}
    store.create_work_item(body, actor='tester')
    return item_id


def done(item_id) -> None:
    store.transition_status(item_id, 'done', actor='tester')


def story(spec, *, finished: bool) -> uuid.UUID:
    item = make_item('task', spec=spec)
    if finished:
        done(item)
    return item


def delivery_task(*, assignee=AGENT, for_story=None) -> uuid.UUID:
    """A delivery-check task as REQ-16 describes it, seeded directly."""
    task = make_item('task', assignee=assignee)
    target = for_story or make_item('task')
    store.create_link(task, target, 'delivery-check-for', actor='tester')
    return task


def deliver(artifact, token, *, task=None, basis=None, session='s1', **extra):
    body = {'status': 'Delivered', 'sessionId': session, **extra}
    if task is not None:
        body['taskId'] = str(task)
    if basis is not None:
        body['basis'] = [str(a.pk if hasattr(a, 'pk') else a) for a in basis]
    return status_call(artifact.id, body, token=token)


@pytest.fixture
def agent(library_env):
    return issue(AGENT)


def history(artifact) -> list[dict]:
    return record(artifact.id)['statusHistory']


# --------------------------------------------------------------- REQ-17

def test_a_feature_with_one_open_story_is_refused_naming_it_and_delivered_once_all_are_done(agent):
    feature = new_doc(type_name=FEATURE)
    finished, open_story = story(feature, finished=True), story(feature, finished=False)
    task = delivery_task()

    refused = deliver(feature, agent.token, task=task, basis=[feature])

    assert (refused.status_code, refused.json()['error']) == (409, NOT_MET)
    assert str(open_story) in refused.json()['message']
    assert str(finished) not in refused.json()['message']
    assert record(feature.id)['status'] is None and history(feature) == []

    done(open_story)
    accepted = deliver(feature, agent.token, task=task, basis=[feature])

    assert accepted.status_code == 200, accepted.content
    assert record(feature.id)['status'] == 'Delivered'
    assert history(feature)[-1]['actor'] == f'{AGENT}:s1'
    assert history(feature)[-1]['newStatus'] == 'Delivered'


def test_a_prd_is_delivered_on_a_basis_of_its_one_feature(agent):
    prd, feature = new_doc(type_name=PRD), new_doc(type_name=FEATURE)
    story(feature, finished=True)
    task = delivery_task()
    accepted = deliver(prd, agent.token, task=task, basis=[feature])
    assert accepted.status_code == 200, accepted.content
    assert record(prd.id)['status'] == 'Delivered'
    assert history(prd)[-1]['actor'] == f'{AGENT}:s1'


def test_a_prd_whose_second_feature_has_an_open_story_is_refused_and_one_with_no_story_is_refused(agent):
    prd = new_doc(type_name=PRD)
    one, two, three = (new_doc(type_name=FEATURE) for _ in range(3))
    story(one, finished=True)
    open_story = story(two, finished=False)
    task = delivery_task()

    open_refusal = deliver(prd, agent.token, task=task, basis=[one, two])
    assert (open_refusal.status_code, open_refusal.json()['error']) == (409, NOT_MET)
    assert str(open_story) in open_refusal.json()['message']

    none_linked = deliver(prd, agent.token, task=task, basis=[one, three])
    assert (none_linked.status_code, none_linked.json()['error']) == (409, NOT_MET)
    assert str(three.pk) in none_linked.json()['message']
    assert record(prd.id)['status'] is None


def test_a_cancelled_story_is_not_done(agent):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    cancelled = story(feature, finished=False)
    store.transition_status(cancelled, 'cancelled', actor='tester')
    refused = deliver(feature, agent.token, task=delivery_task(), basis=[feature])
    assert (refused.status_code, refused.json()['error']) == (409, NOT_MET)
    assert str(cancelled) in refused.json()['message']


def test_a_custom_status_whose_baseline_is_done_counts_as_done(agent):
    feature = new_doc(type_name=FEATURE)
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    item = make_item('task', spec=feature, status='ready')
    store.transition_status(item, 'shipped', actor='tester')
    assert deliver(feature, agent.token, task=delivery_task(), basis=[feature]).status_code == 200


def test_a_call_without_a_task_id_from_an_agent_is_403_and_writes_nothing(agent):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    refused = deliver(feature, agent.token, basis=[feature])
    assert (refused.status_code, refused.json()['error']) == (403, NOT_SETTABLE)
    assert record(feature.id)['status'] is None and history(feature) == []


@pytest.mark.parametrize('case', ['unknown', 'not-a-check-task', 'other-agent', 'unassigned'])
def test_a_task_that_is_not_the_calling_agent_s_delivery_check_is_403(agent, case):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    task = {
        'unknown': uuid.uuid4(),
        'not-a-check-task': make_item('task', assignee=AGENT),
        'other-agent': delivery_task(assignee=OTHER_AGENT),
        'unassigned': delivery_task(assignee=None),
    }[case]
    refused = deliver(feature, agent.token, task=task, basis=[feature])
    assert (refused.status_code, refused.json()['error']) == (403, NOT_SETTABLE)
    assert record(feature.id)['status'] is None


def test_a_link_of_another_type_does_not_make_a_delivery_check_task(agent):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    task = make_item('task', assignee=AGENT)
    store.create_link(task, make_item('task'), 'blocks', actor='tester')
    assert deliver(feature, agent.token, task=task, basis=[feature]).status_code == 403


def test_the_task_check_comes_before_the_condition(agent):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=False)
    assert deliver(feature, agent.token, task=delivery_task(assignee=OTHER_AGENT), basis=[feature]).status_code == 403


def test_a_missing_or_empty_basis_is_a_400_not_a_vacuous_pass(agent):
    feature = new_doc(type_name=FEATURE)
    task = delivery_task()
    for kwargs in ({}, {'basis': []}):
        refused = deliver(feature, agent.token, task=task, **kwargs)
        assert refused.status_code == 400, refused.content
    assert record(feature.id)['status'] is None


@pytest.mark.parametrize('extra', [{'taskId': 'nope'}, {'taskId': 5}, {'basis': 'x'}, {'basis': ['nope']},
                                   {'basis': [3]}])
def test_a_malformed_task_id_or_basis_is_a_400(agent, extra):
    feature = new_doc(type_name=FEATURE)
    body = {'status': 'Delivered', 'sessionId': 's1', **extra}
    assert status_call(feature.id, body, token=agent.token).status_code == 400


def test_delivered_on_a_document_that_is_not_a_specification_type_is_400_no_statuses_for_type(agent):
    brief = new_doc(type_name=BRIEF)
    story(brief, finished=True)
    refused = deliver(brief, agent.token, task=delivery_task(), basis=[brief])
    assert (refused.status_code, refused.json()['error']) == (400, 'no-statuses-for-type')
    untyped = new_doc()
    refused = deliver(untyped, agent.token, task=delivery_task(), basis=[untyped])
    assert (refused.status_code, refused.json()['error']) == (400, 'no-statuses-for-type')


def test_a_person_stays_refused_with_or_without_a_task_and_basis(agent):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    task = delivery_task()
    body = {'status': 'Delivered', 'taskId': str(task), 'basis': [str(feature.pk)]}

    admin = status_call(feature.id, body, client=admin_client('p-admin'))
    library = library_set(person('alice'), feature, body)

    for response in (admin, library):
        assert (response.status_code, response.json()['error']) == (403, NOT_SETTABLE), response.content
    assert record(feature.id)['status'] is None and history(feature) == []


def test_a_person_cannot_use_the_agents_task_to_deliver_by_naming_the_agent(agent):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    body = {'status': 'Delivered', 'taskId': str(delivery_task()), 'basis': [str(feature.pk)], 'actor': AGENT,
            'sessionId': 's1'}
    assert status_call(feature.id, body, client=admin_client('p-admin2')).status_code == 403


def test_an_agent_without_the_status_scope_is_still_refused(agent):
    from artifacts.models import LibraryCredential

    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    LibraryCredential.objects.filter(pk=agent.id).update(scopes=['register', 'merge'])
    assert deliver(feature, agent.token, task=delivery_task(), basis=[feature]).status_code == 403


def test_an_agent_still_sets_the_other_statuses_without_a_task_and_cannot_set_audited_or_in_progress(agent):
    feature = new_doc(type_name=FEATURE)
    assert status_call(feature.id, {'status': 'WIP', 'sessionId': 's1'}, token=agent.token).status_code == 200
    for status in ('Audited', 'In Progress'):
        refused = status_call(feature.id, {'status': status, 'sessionId': 's1'}, token=agent.token)
        assert (refused.status_code, refused.json()['error']) == (403, NOT_SETTABLE)
    assert record(feature.id)['status'] == 'WIP'


def test_the_two_documents_of_one_call_are_not_mixed_a_task_for_one_call_serves_any_document(agent):
    """REQ-17 ties the task to the calling agent and the basis to the work
    items; it does not tie the task to the document (a proposal in the
    report). This pins that reading so a change to it is a decision."""
    feature = new_doc(type_name=FEATURE)
    other = new_doc(type_name=FEATURE)
    story(other, finished=True)
    accepted = deliver(feature, agent.token, task=delivery_task(), basis=[other])
    assert accepted.status_code == 200


def test_delivered_again_records_nothing_but_is_still_checked(agent):
    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    task = delivery_task()
    assert deliver(feature, agent.token, task=task, basis=[feature]).status_code == 200
    rows = len(history(feature))
    assert deliver(feature, agent.token, task=task, basis=[feature]).status_code == 200
    assert len(history(feature)) == rows
    assert deliver(feature, agent.token, basis=[feature]).status_code == 403


def test_the_refusal_is_in_the_status_call_s_transaction_so_a_failed_history_insert_leaves_it_unchanged(agent,
                                                                                                        monkeypatch):
    from artifacts import models

    feature = new_doc(type_name=FEATURE)
    story(feature, finished=True)
    task = delivery_task()

    def boom(*args, **kwargs):
        raise RuntimeError('history insert failed')

    monkeypatch.setattr(models.ArtifactStatusChange.objects, 'create', boom)
    with pytest.raises(RuntimeError):
        deliver(feature, agent.token, task=task, basis=[feature])
    monkeypatch.undo()
    assert Artifact.objects.get(pk=feature.pk).status is None


# ------------------------------------------------ Story Foundry REQ-14

def test_the_foundry_refusals_each_carry_their_code_and_status(agent):
    """The three refusals of Story Foundry REQ-14, as one run of the
    Delivered procedure would meet them."""
    feature = new_doc(type_name=FEATURE)
    open_story = story(feature, finished=False)
    brief = new_doc(type_name=BRIEF)
    task = delivery_task()

    not_met = deliver(feature, agent.token, task=task, basis=[feature])
    no_task = deliver(feature, agent.token, basis=[feature])
    no_status = deliver(brief, agent.token, task=task, basis=[brief])

    assert (not_met.status_code, not_met.json()['error']) == (409, NOT_MET)
    assert str(open_story) in not_met.json()['message']
    assert (no_task.status_code, no_task.json()['error']) == (403, NOT_SETTABLE)
    assert (no_status.status_code, no_status.json()['error']) == (400, 'no-statuses-for-type')
    assert json.loads(not_met.content).keys() >= {'error', 'message'}


def test_the_library_api_carries_task_and_basis_through_to_the_same_refusal(agent):
    feature = new_doc(type_name=FEATURE)
    body = {'status': 'Delivered', 'taskId': 'nope', 'basis': [str(feature.pk)]}
    assert library_set(person('bob'), feature, body).status_code == 400
