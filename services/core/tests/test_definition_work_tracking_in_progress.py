"""
Definition Work Tracking (v8.1), REQ-14 — In Progress is set when a build
brief is registered.

The covered set is the other artifacts linked to a step item that links a
document typed Build Brief. Each case runs through Core's real surfaces: a
merge through ``/api/merge`` (the registration trigger, ``announce``), an
agent's ``POST /artifacts/register``, and ``manage.py library_reconcile``
(the periodic pass), over step items made through ``store.create_work_item``
and read back through the record read.
"""

from __future__ import annotations

import io
import json
import logging
import time
import uuid
from types import SimpleNamespace

import pytest
from django.core.management import call_command
from django.db import transaction

from artifacts import in_progress
from artifacts.definition_steps import STEP_NAMESPACE, step_items
from artifacts.models import Artifact, ArtifactSupersession, apply_metadata
from library.management.commands import library_reconcile
from tests.artifacts_support import admin_client
from tests.test_library_access_support import AGENT, issue, record, register, status_call, typed_as, write_incoming
from tests.test_library_app_support import (  # noqa: F401 - lib and committed_lib are fixtures
    committed_lib, csrf, import_folder, lib, merge, person, record_for,
)
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend
from workitems import store

PROJECT = 'test-project'
STEP7 = STEP_NAMESPACE + 'lifecycleStep7'
STEP4 = STEP_NAMESPACE + 'lifecycleStep4'
PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
BRIEF = 'Build Brief'

FILES = {'brief.md': b'# Brief\n', 'a.md': b'# A\n', 'b.md': b'# B\n', 'prd.md': b'# PRD\n', 'plain.md': b'# plain\n'}


@pytest.fixture
def world(lib):  # noqa: F811
    """A library with a brief, two feature specifications, a PRD and an
    untyped file, all registered and typed through Core's status call."""
    return _world(lib)


def _world(lib):  # noqa: F811
    import_folder(lib, FILES)
    admin = admin_client('typist')
    docs = {name: record_for(f'strategy/{name}') for name in ('brief.md', 'a.md', 'b.md', 'prd.md', 'plain.md')}
    for name, type_name in (('brief.md', BRIEF), ('a.md', FEATURE), ('b.md', FEATURE), ('prd.md', PRD)):
        assert status_call(docs[name].id, typed_as(type_name), client=admin).status_code == 200
    lib.docs = docs
    return lib


def set_spec_status(artifact, status: str):
    """A person sets Draft, WIP or Ready for Audit; the other statuses are
    written directly, since no caller class may set them in v8.1."""
    if status in ('Draft', 'WIP', 'Ready for Audit'):
        client = person(f'p-{uuid.uuid4().hex[:6]}')
        response = client.post(f'/api/documents/{artifact.id}/status', data=json.dumps({'status': status}),
                               content_type='application/json', headers={'X-CSRFToken': csrf(client)})
        assert response.status_code == 200, response.content
    else:
        Artifact.objects.filter(pk=artifact.pk).update(status=status)


def make_item(type_, links, *, parent=None, status='ready'):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': PROJECT, 'type': type_, 'displayName': f'item {type_}',
                            'status': status, 'artifactLinks': [str(a.id) for a in links],
                            **({'parentId': parent} if parent else {})}, actor='tester')
    return item_id


def pass_once() -> str:
    out = io.StringIO()
    call_command('library_reconcile', '--once', stdout=out)
    return out.getvalue()


def merge_brief_change(env) -> dict:
    (env.tree / 'strategy' / 'brief.md').write_bytes(FILES['brief.md'] + b'changed\n')
    client = person('merger')
    return merge(client, {}, token=csrf(client)).json()


def last(artifact) -> dict:
    return record(artifact.id)['statusHistory'][-1]


# -------------------------------------------------------- the namespace

def test_the_step_namespace_is_a_constant_and_matches_only_step_items(world):
    assert STEP_NAMESPACE == 'urn:vertair:ontology:'
    for work_type in ('version', 'task', 'story', 'spike'):
        assert not work_type.startswith(STEP_NAMESPACE)
    step = make_item(STEP7, [])
    for work_type in ('version', 'task', 'spike'):
        make_item(work_type, [])
    assert [i.pk for i in step_items()] == [step]


# -------------------------------------------------------- the registration trigger

def test_a_merge_of_the_brief_sets_a_ready_for_audit_specification_in_progress_as_core(world):
    a = world.docs['a.md']
    set_spec_status(a, 'Ready for Audit')
    make_item(STEP7, [world.docs['brief.md'], a])

    body = merge_brief_change(world)

    assert body['result'] == 'merged' and body['coreNotified'] == 'yes'
    assert record(a.id)['status'] == 'In Progress'
    row = last(a)
    assert (row['actor'], row['previousStatus'], row['newStatus']) == ('platform:core', 'Ready for Audit',
                                                                         'In Progress')


def test_a_specification_retyped_while_the_trigger_waits_for_it_is_left_as_it_is(committed_lib):  # noqa: F811
    """Two real transactions: the specification was selected by its type, and
    a retype commits while the trigger waits for its row."""
    a = _world(committed_lib).docs['a.md']

    with transaction.atomic():
        apply_metadata(a.id, actor='one', document_type=PRD, status='Draft')
        thread, outcome = in_thread(lambda: in_progress._set_in_progress(a.pk))
        wait_for_a_blocked_backend()
        assert outcome == {}

    assert finish(thread, outcome) is False
    assert (record(a.id)['documentType'], record(a.id)['status']) == (PRD, 'Draft')


def test_every_unset_or_earlier_status_and_audited_is_set_and_the_other_types_are_ignored(world):
    a, b = world.docs['a.md'], world.docs['b.md']
    set_spec_status(a, 'Draft')
    set_spec_status(b, 'Audited')
    make_item(STEP7, [world.docs['brief.md'], a, b, world.docs['prd.md'], world.docs['plain.md']])

    merge_brief_change(world)

    assert record(a.id)['status'] == 'In Progress' and record(b.id)['status'] == 'In Progress'
    assert record(b.id)['statusHistory'][-1]['previousStatus'] == 'Audited'
    for ignored in ('prd.md', 'plain.md', 'brief.md'):
        assert record(world.docs[ignored].id)['status'] is None
        assert record(world.docs[ignored].id)['statusHistory'] == []


def test_an_unset_status_becomes_in_progress_with_a_null_previous_value(world):
    a = world.docs['a.md']
    make_item(STEP7, [world.docs['brief.md'], a])
    merge_brief_change(world)
    assert (last(a)['previousStatus'], last(a)['newStatus']) == (None, 'In Progress')


def test_a_registration_of_a_brief_that_no_step_item_links_sets_nothing(world):
    a = world.docs['a.md']
    set_spec_status(a, 'Ready for Audit')
    merge_brief_change(world)
    assert record(a.id)['status'] == 'Ready for Audit'


def test_the_trigger_runs_on_an_agent_s_registration_and_a_failing_trigger_cannot_fail_it(world, monkeypatch):
    seen = []
    monkeypatch.setattr(in_progress, 'apply_for_brief', lambda artifact: seen.append(artifact.pk))
    issued = issue(AGENT)
    response = register(issued.token, write_incoming(world, AGENT, 'n.md'), documentType=BRIEF)
    assert response.status_code == 201
    assert seen == [uuid.UUID(response.json()['id'])]

    def explode(artifact):
        raise RuntimeError('the trigger failed')

    monkeypatch.setattr(in_progress, 'apply_for_brief', explode)
    again = register(issued.token, write_incoming(world, AGENT, 'm.md'), documentType=BRIEF)
    assert again.status_code == 201
    assert Artifact.objects.filter(pk=again.json()['id']).exists()


def test_an_agent_s_registration_of_a_brief_sets_a_linked_specification_in_progress_with_the_real_rule(
        world, monkeypatch):
    """REQ-14's registration entry through ``register(...)`` with nothing
    patched in the rule itself (``apply_for_brief`` and ``apply_metadata`` run
    for real). A newly registered artifact has a new id, so no step item can
    link it beforehand: the only seam is the instant the brief's row exists
    inside the registration's transaction, where the step item (linking the
    brief and a Ready for Audit specification) is created, and the real
    trigger then runs."""
    a = world.docs['a.md']
    set_spec_status(a, 'Ready for Audit')
    real_trigger = in_progress.trigger

    def link_then_trigger(artifact):
        make_item(STEP7, [artifact, a])
        real_trigger(artifact)

    monkeypatch.setattr(in_progress, 'trigger', link_then_trigger)
    issued = issue(AGENT)
    response = register(issued.token, write_incoming(world, AGENT, 'brief2.md'), documentType=BRIEF)

    assert response.status_code == 201
    assert record(a.id)['status'] == 'In Progress'
    row = last(a)
    assert (row['actor'], row['previousStatus'], row['newStatus']) == ('platform:core', 'Ready for Audit',
                                                                         'In Progress')


def test_a_failing_trigger_does_not_fail_a_merge(world, monkeypatch):
    make_item(STEP7, [world.docs['brief.md'], world.docs['a.md']])

    def explode(artifact):
        raise RuntimeError('the trigger failed')

    monkeypatch.setattr(in_progress, 'apply_for_brief', explode)
    body = merge_brief_change(world)
    assert (body['result'], body['coreNotified']) == ('merged', 'yes')


# -------------------------------------------------------- the periodic pass

def test_a_link_added_after_the_brief_was_registered_is_picked_up_by_the_next_pass_and_a_second_pass_adds_no_row(world):
    a = world.docs['a.md']
    set_spec_status(a, 'Ready for Audit')
    step = make_item(STEP7, [world.docs['brief.md']])
    assert 'in-progress pass' in pass_once()
    assert record(a.id)['status'] == 'Ready for Audit'     # nothing set early

    store.add_artifact_link(step, a.id, actor='tester')
    output = pass_once()

    assert '1 specification(s) set In Progress' in output
    assert record(a.id)['status'] == 'In Progress'
    rows = len(record(a.id)['statusHistory'])
    assert last(a)['actor'] == 'platform:core' and last(a)['previousStatus'] == 'Ready for Audit'
    assert '0 specification(s) set In Progress' in pass_once()
    assert len(record(a.id)['statusHistory']) == rows


def test_a_delivered_specification_and_a_superseded_one_are_left_as_they_are(world):
    a, b = world.docs['a.md'], world.docs['b.md']
    set_spec_status(a, 'Delivered')
    set_spec_status(b, 'Ready for Audit')
    ArtifactSupersession.objects.create(superseding=world.docs['prd.md'], superseded=b, actor='typist')
    make_item(STEP7, [world.docs['brief.md'], a, b])

    pass_once()

    assert record(a.id)['status'] == 'Delivered' and record(b.id)['status'] == 'Ready for Audit'
    assert record(a.id)['statusHistory'] == [] and len(record(b.id)['statusHistory']) == 1


def test_a_specification_already_in_progress_is_left_alone(world):
    a = world.docs['a.md']
    set_spec_status(a, 'In Progress')
    make_item(STEP7, [world.docs['brief.md'], a])
    pass_once()
    assert record(a.id)['statusHistory'] == []


def test_a_task_under_the_step_that_reads_the_brief_and_a_specification_does_not_cover_it(world):
    a = world.docs['a.md']
    set_spec_status(a, 'Ready for Audit')
    step = make_item(STEP7, [world.docs['brief.md']])
    make_item('task', [world.docs['brief.md'], a], parent=step)

    pass_once()

    assert record(a.id)['status'] == 'Ready for Audit'


def test_a_step_item_linking_a_brief_and_no_specification_writes_one_line_per_pass_and_sets_nothing(world, caplog):
    brief = world.docs['brief.md']
    step = make_item(STEP7, [brief, world.docs['prd.md']])
    with caplog.at_level(logging.INFO, logger='artifacts.in_progress'):
        pass_once()
        pass_once()
    lines = [r.getMessage() for r in caplog.records if r.name == 'artifacts.in_progress']
    assert len(lines) == 2
    assert all(str(brief.pk) in line and str(step) in line and 'no Feature Specification' in line
               for line in lines)
    assert all(record(a.id)['statusHistory'] == [] for a in world.docs.values())


def test_any_step_item_linking_a_brief_covers_its_specifications_without_a_lifecycle_read(world, settings):
    """Any step item that links a Build Brief makes the covered set; Core
    reads no lifecycle (Memory's URLs point nowhere here)."""
    settings.MEMORY_API_URL = 'http://127.0.0.1:1'
    settings.MEMORY_SEMANTICS_URL = 'http://127.0.0.1:1'
    a = world.docs['a.md']
    set_spec_status(a, 'Draft')
    make_item(STEP4, [world.docs['brief.md'], a])
    pass_once()
    assert record(a.id)['status'] == 'In Progress'


def test_one_brief_failing_does_not_stop_the_pass(world, monkeypatch):
    a = world.docs['a.md']
    set_spec_status(a, 'Draft')
    other_brief = world.docs['b.md']
    assert status_call(other_brief.id, {'type': BRIEF}, client=admin_client('retyper')).status_code == 200
    make_item(STEP7, [other_brief])
    make_item(STEP7, [world.docs['brief.md'], a])
    real = in_progress._cover
    calls = []

    def cover(item, brief, result):
        calls.append(brief.pk)
        if brief.pk == other_brief.pk:
            raise RuntimeError('one brief failed')
        real(item, brief, result)

    monkeypatch.setattr(in_progress, '_cover', cover)
    in_progress.reconcile_pass()
    assert sorted(calls) == sorted([other_brief.pk, world.docs['brief.md'].pk])
    assert record(a.id)['status'] == 'In Progress'


# -------------------------------------------------------- the loop's interval

class StopLoop(Exception):
    pass


@pytest.mark.parametrize('configured, expected', [(60, 60), (1800, 1800), (7200, 1800)])
def test_the_loop_never_waits_longer_than_thirty_minutes(settings, configured, expected):
    settings.LIBRARY_RECONCILE_SECONDS = configured
    assert library_reconcile.loop_interval() == expected


def test_the_in_progress_pass_runs_every_iteration_and_the_git_pass_only_when_its_own_interval_has_passed(
        world, settings, monkeypatch):
    settings.LIBRARY_RECONCILE_SECONDS = 7200
    sleeps, git_passes, progress_passes = [], [], []

    def sleep(seconds):
        sleeps.append(seconds)
        if len(sleeps) == 3:
            raise StopLoop

    monkeypatch.setattr(library_reconcile, 'time', SimpleNamespace(monotonic=time.monotonic, sleep=sleep))
    monkeypatch.setattr(library_reconcile, 'reconcile_pass', lambda: git_passes.append(1) or (0, 0))
    real = in_progress.reconcile_pass
    monkeypatch.setattr(in_progress, 'reconcile_pass', lambda: progress_passes.append(1) or real())

    with pytest.raises(StopLoop):
        call_command('library_reconcile', stdout=io.StringIO())

    assert sleeps == [1800, 1800, 1800]
    assert len(progress_passes) == 3 and len(git_passes) == 1
