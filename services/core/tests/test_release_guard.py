"""
Release in Vertair REQ-08: in a project whose statuses Core records, only the
approval completes a release, and an approved or merged release keeps its
status. With an external tracker every path stays as it was.
"""

from __future__ import annotations

import uuid
from pathlib import Path

import pytest
from django.test import Client

from tests.jira_fixture import jira_instance, permissive_jira, requests_to  # noqa: F401 - pytest fixtures, used by name
from tests.test_admin import _EMPTY_FORMSETS, _admin_client
from tests.test_release_approval import MERGE, alice, approve, in_review, merged  # noqa: F401 - alice is a fixture
from tests.test_release_cut import release_kinds
from tests.test_story_acceptance_guard import WAYS, by_api, by_command
from tests.test_subtask_completion import (
    PROJECT, command, history, jira_mode, jira_moves, make, make_story, move, status,
)
from workitems import project_config, store
from workitems.command_consumer import _handler
from workitems.models import AcceptanceRecord, OutboxEvent, WorkItem, WorkItemHistory

NOT_APPROVED = 'completed by its approval in Vertair'


def at_done(name='Before the upgrade'):
    """A release that an older version completed: no approval and no version."""
    release = make(name, type_='release', status='in-review')
    WorkItem.objects.filter(id=release).update(status='done')
    return release


def changed(release):
    """All but the comment that a refused command leaves, with its event."""
    return (status(release), history(release),
            OutboxEvent.objects.filter(work_item_id=release).exclude(event_type__contains='comment').count())


def assert_refused(release, target, way, says, **more):
    before = changed(release)
    said = way(release, target, **more)
    assert says in said, said
    assert changed(release) == before


# ---------------------------------------------------------------------------
# No other move to `done`
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('way', WAYS)
@pytest.mark.parametrize('at', ['proposed', 'in-progress', 'in-review', 'cancelled'])
def test_req08_no_path_but_the_approval_moves_a_release_to_done(clean_db, way, at):
    release = make('A release', type_='release', status=at)
    assert_refused(release, 'done', way, NOT_APPROVED)
    assert AcceptanceRecord.objects.count() == 0


@pytest.mark.parametrize('way', WAYS)
def test_req08_a_custom_status_that_stands_for_done_is_refused_too(clean_db, way):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    assert_refused(make('A release', type_='release', status='in-review'), 'shipped', way, NOT_APPROVED)


def test_req08_a_header_or_a_field_that_names_a_person_changes_nothing(clean_db):
    release = make('A release', type_='release', status='in-review')
    forged = {'accepting': True, 'approving': True, 'origin': 'admin-ui', 'actor': 'alice'}
    assert_refused(release, 'done', by_api, NOT_APPROVED, headers={'X-Actor': 'alice'}, **forged)
    assert_refused(release, 'done', by_command, NOT_APPROVED,
                   **{key: value for key, value in forged.items() if key != 'actor'})


def test_req08_only_the_acceptance_and_the_approval_give_the_guards_argument():
    given = [path.name for path in sorted(Path(store.__file__).parent.rglob('*.py'))
             if 'accepting=True' in path.read_text()]
    assert given == ['acceptance.py', 'release_approval.py']


def test_req08_the_approval_itself_completes_the_release(alice):  # noqa: F811
    release = in_review()
    assert approve(alice, release).status_code == 200
    assert status(release) == 'done'


# ---------------------------------------------------------------------------
# Creation and the rollup
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('at', ['done', 'shipped'])
def test_req08_a_release_is_not_created_at_done(clean_db, at):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    given = {'id': str(uuid.uuid4()), 'project': PROJECT, 'type': 'release', 'displayName': 'x', 'status': at}
    with pytest.raises(store.ValidationError, match='release-not-approved'):
        store.create_work_item(given, actor='tester')
    with pytest.raises(store.ValidationError, match='release-not-approved'):
        _handler(command({'command': 'create', 'actor': 'an-agent', 'input': given}))
    assert not WorkItem.all_objects.exists() and not WorkItemHistory.objects.exists()


def test_req08_the_admin_creates_no_release_at_done(clean_db):
    client = _admin_client(clean_db)
    form = {'project': PROJECT, 'type': 'release', 'description': '', 'assignee_agent_id': '', 'priority': '0',
            'writes_files': '', 'writes_services': '', 'parent': '', 'external_key': '', **_EMPTY_FORMSETS}
    for at in ('done', 'proposed'):
        client.post('/django-admin/workitems/workitem/add/', data={
            **form, 'id': str(uuid.uuid4()), 'display_name': at, 'status': at})
    assert [item.display_name for item in WorkItem.objects.filter(type='release')] == ['proposed']


@pytest.mark.parametrize('at', ['in-progress', 'in-review'])
def test_req08_a_release_whose_only_child_is_done_keeps_its_status(clean_db, at):
    release = make('A release', type_='release', status=at)
    child = make('Only child', parent=release)
    before = changed(release)
    move(child, 'done')
    assert status(child) == 'done' and changed(release) == before


def test_req08_another_parent_still_follows_its_children(clean_db):
    parent = make('A task')
    move(make('Only child', parent=parent), 'done')
    assert status(parent) == 'done'


# ---------------------------------------------------------------------------
# An approved release leaves `done` only for `cancelled`, before its merge
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('way', WAYS)
def test_req08_an_approved_release_moves_only_to_cancelled(alice, way):  # noqa: F811
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    release = in_review()
    approve(alice, release)
    for target in ('proposed', 'in-progress', 'in-review', 'failed', 'shipped'):
        assert_refused(release, target, way, 'release-done')

    way(release, 'cancelled')
    assert status(release) == 'cancelled'
    assert release_kinds(release) == ['requested', 'done', 'abandoned']


@pytest.mark.parametrize('way', WAYS)
@pytest.mark.parametrize('target', ['in-review', 'cancelled'])
def test_req08_a_release_at_done_without_an_approval_keeps_its_status(clean_db, way, target):
    assert_refused(at_done(), target, way, 'release-done')


@pytest.mark.parametrize('way', WAYS)
@pytest.mark.parametrize('at', ['in-progress', 'in-review', 'done', 'cancelled'])
def test_req08_a_merged_release_keeps_its_status_whatever_it_is(alice, way, at):  # noqa: F811
    release = in_review()
    approve(alice, release)
    WorkItem.objects.filter(id=release).update(status=at)
    merged(release)
    for target in {'cancelled', 'in-progress', 'in-review', 'done'} - {at}:
        assert_refused(release, target, way, MERGE)


def test_req08_a_move_to_the_same_status_stays_allowed(alice):  # noqa: F811
    old, release = at_done(), in_review()
    approve(alice, release)
    merged(release)
    for item in (old, release):
        before = changed(item)
        assert by_api(item, 'done') == '' and changed(item) == before


def test_req08_other_items_keep_their_moves(clean_db):
    task = make('A task')
    move(task, 'done', 'in-progress', 'cancelled')
    assert status(task) == 'cancelled'


# ---------------------------------------------------------------------------
# A project with an external tracker
# ---------------------------------------------------------------------------

def test_req08_with_an_external_tracker_every_path_still_works(clean_db, jira_instance):  # noqa: F811
    release = make('A release', type_='release', status='in-review', key='TP-1')
    old = make('Old', type_='release', status='in-review', key='TP-2')
    parent = make('Parent', type_='release', status='in-progress', key='TP-3')
    child = make('Only child', parent=parent, key='TP-4')
    for key, kind, at in (('TP-1', 'Release', 'In Review'), ('TP-2', 'Release', 'Done'),
                          ('TP-3', 'Release', 'In Progress'), ('TP-4', 'Task', 'In Progress')):
        jira_instance.add_issue(key, issuetype=kind, status=at)
    jira_mode()
    WorkItem.objects.filter(id=old).update(status='done')

    # Core pushes a move to the tracker and records it from the tracker.
    move(release, 'done')
    assert jira_instance.status_of('TP-1') == 'Done'
    jira_instance.issues['TP-1']['status'] = 'In Review'
    jira_moves(jira_instance, 'TP-1', 'Done')
    assert status(release) == 'done'
    jira_moves(jira_instance, 'TP-1', 'In Review')
    assert status(release) == 'in-review'
    merged(release)
    jira_moves(jira_instance, 'TP-2', 'In Progress')
    assert status(old) == 'in-progress'

    # The rollup of a finished child goes to the tracker.
    jira_moves(jira_instance, 'TP-4', 'Done')
    assert status(child) == 'done' and requests_to('POST', '/issue/TP-3/transitions')


def test_req08_with_an_external_tracker_a_release_can_be_created_at_done(clean_db):
    jira_mode()
    created = store.create_work_item({'id': uuid.uuid4(), 'project': PROJECT, 'type': 'release', 'displayName': 'x',
                                      'status': 'done', 'externalKey': 'TP-9'}, actor='jira-webhook',
                                     origin=store.write_gate.Origins.JIRA_WEBHOOK)
    assert created.status == 'done'
