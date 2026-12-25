"""
Definition Work Tracking REQ-15 (v8.2) — Audited is held while no later
commit changes the document.

The operation is ``artifacts.audited.set_audited``; the revert runs on every
registration path that records a new commit. Every revert case runs through a
real path: ``/api/merge``, ``manage.py library_reconcile`` over a commit made
on ``main`` outside Core, ``manage.py library_import``, and the library's
save; the history is read back through Core's record read.
"""

from __future__ import annotations

import json

import pytest
from django.db import transaction

from artifacts import audited
from artifacts.audited import AuditedDocument, set_audited
from artifacts.models import Artifact
from library import announce
from tests.artifacts_support import admin_client
from tests.test_library_access_support import AGENT, issue, record, status_call, typed_as
from tests.test_library_app_git import _host_commit
from tests.test_library_app_support import (  # noqa: F401 - lib is a fixture
    csrf, git_ref, import_folder, lib, merge, person, read, record_for, reconcile, save,
)

PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
BRIEF = 'Build Brief'
CORE = 'platform:core'

FILES = {'prd.md': b'# PRD\n', 'a.md': b'# A\n', 'b.md': b'# B\n', 'brief.md': b'# Brief\n'}


@pytest.fixture
def world(lib):  # noqa: F811
    """A library of a PRD, two feature specifications and a build brief,
    registered and typed through Core's status call."""
    import_folder(lib, FILES)
    admin = admin_client('typist')
    lib.docs = {name: record_for(f'strategy/{name}') for name in FILES}
    for name, type_name in (('prd.md', PRD), ('a.md', FEATURE), ('b.md', FEATURE), ('brief.md', BRIEF)):
        assert status_call(lib.docs[name].id, typed_as(type_name), client=admin).status_code == 200
    return lib


def doc(world, name: str) -> AuditedDocument:
    artifact = Artifact.objects.get(pk=world.docs[name].pk)
    return AuditedDocument(artifact.pk, artifact.latest_commit)


def all_three(world):
    return [doc(world, n) for n in ('prd.md', 'a.md', 'b.md')]


def status_of(world, name: str) -> str | None:
    return record(world.docs[name].id)['status']


def last(world, name: str) -> dict:
    return record(world.docs[name].id)['statusHistory'][-1]


def merge_change(world, name: str) -> dict:
    (world.tree / 'strategy' / name).write_bytes(FILES[name] + b'changed\n')
    client = person(f'merger-{name}')
    body = merge(client, {}, token=csrf(client)).json()
    assert body['result'] == 'merged'
    return body


def set_all_audited(world):
    outcomes = set_audited(all_three(world))
    assert all(o.audited for o in outcomes), outcomes


# -------------------------------------------------- the operation

def test_a_passing_pass_over_three_documents_sets_all_three_audited_as_core(world):
    outcomes = set_audited(all_three(world))

    assert [o.audited for o in outcomes] == [True, True, True]
    assert [o.error for o in outcomes] == [None, None, None]
    for name in ('prd.md', 'a.md', 'b.md'):
        assert status_of(world, name) == 'Audited'
        row = last(world, name)
        assert (row['actor'], row['previousStatus'], row['newStatus']) == (CORE, None, 'Audited')


def test_a_document_read_through_the_record_names_the_status_it_held_before(world):
    client = person('alice')
    assert client.post(f'/api/documents/{world.docs["a.md"].id}/status', data=json.dumps({'status': 'Ready for Audit'}),
                       content_type='application/json', headers={'X-CSRFToken': csrf(client)}).status_code == 200
    assert set_audited([doc(world, 'a.md')])[0].audited
    assert (last(world, 'a.md')['previousStatus'], last(world, 'a.md')['newStatus']) == ('Ready for Audit', 'Audited')


def test_a_stale_commit_is_refused_for_that_document_only(world):
    stale = AuditedDocument(world.docs['a.md'].pk, 'a' * 40)
    outcomes = set_audited([doc(world, 'prd.md'), stale, doc(world, 'b.md')])

    assert [o.audited for o in outcomes] == [True, False, True]
    assert outcomes[1].error == 'document-changed-since-pass'
    assert status_of(world, 'prd.md') == status_of(world, 'b.md') == 'Audited'
    assert status_of(world, 'a.md') is None
    assert record(world.docs['a.md'].id)['statusHistory'] == []


def test_a_change_merged_after_the_pass_read_is_refused_for_that_document(world):
    before = doc(world, 'a.md')
    merge_change(world, 'a.md')
    outcomes = set_audited([before, doc(world, 'b.md')])
    assert [(o.audited, o.error) for o in outcomes] == [(False, 'document-changed-since-pass'), (True, None)]


def test_a_missing_commit_is_refused_as_changed(world):
    for commit in (None, ''):
        outcome = set_audited([AuditedDocument(world.docs['a.md'].pk, commit)])[0]
        assert (outcome.audited, outcome.error) == (False, 'document-changed-since-pass')


def test_a_type_without_statuses_and_an_unknown_document_are_refused_each_on_its_own(world):
    outcomes = set_audited([doc(world, 'brief.md'), doc(world, 'a.md'),
                            AuditedDocument('00000000-0000-0000-0000-000000000000', 'c' * 40)])
    assert [(o.audited, o.error) for o in outcomes] == [
        (False, 'no-statuses-for-type'), (True, None), (False, 'document-not-found')]
    assert status_of(world, 'brief.md') is None


def test_an_untyped_document_is_refused_no_statuses_for_type(world):
    import_folder(world, {'plain.md': b'# plain\n'}, name='source2')
    plain = record_for('strategy/plain.md')
    outcome = set_audited([AuditedDocument(plain.pk, plain.latest_commit)])[0]
    assert (outcome.audited, outcome.error) == (False, 'no-statuses-for-type')


def test_setting_audited_again_records_nothing(world):
    set_all_audited(world)
    count = len(record(world.docs['a.md'].id)['statusHistory'])
    assert set_audited([doc(world, 'a.md')])[0].audited
    assert len(record(world.docs['a.md'].id)['statusHistory']) == count


def test_no_http_caller_can_set_audited_whatever_it_names(world):
    issued = issue(AGENT)
    artifact = world.docs['a.md']
    body = {'status': 'Audited', 'sessionId': 's1'}
    response = status_call(artifact.id, body, token=issued.token)
    assert (response.status_code, response.json()['error']) == (403, 'status-not-settable-by-caller')
    admin = status_call(artifact.id, {'status': 'Audited'}, client=admin_client('p'))
    assert admin.status_code == 403
    assert status_of(world, 'a.md') is None


# -------------------------------------------------- the revert

def test_a_merged_change_returns_that_document_to_ready_for_audit_and_leaves_the_others(world):
    set_all_audited(world)
    audited_rows = len(record(world.docs['b.md'].id)['statusHistory'])

    body = merge_change(world, 'a.md')

    assert status_of(world, 'a.md') == 'Ready for Audit'
    row = last(world, 'a.md')
    assert (row['actor'], row['previousStatus'], row['newStatus']) == (CORE, 'Audited', 'Ready for Audit')
    assert record(world.docs['a.md'].id)['latestCommit'] == body['commit']
    for name in ('prd.md', 'b.md'):
        assert status_of(world, name) == 'Audited'
    assert len(record(world.docs['b.md'].id)['statusHistory']) == audited_rows


def test_a_commit_that_reached_main_outside_core_is_reverted_by_the_reconcile_pass(world):
    set_all_audited(world)
    host = _host_commit(world, 'strategy/b.md', FILES['b.md'] + b'host\n')

    assert '1 announced' in reconcile()

    assert status_of(world, 'b.md') == 'Ready for Audit'
    assert record(world.docs['b.md'].id)['latestCommit'] == host
    assert (last(world, 'b.md')['actor'], last(world, 'b.md')['previousStatus']) == (CORE, 'Audited')
    assert status_of(world, 'a.md') == status_of(world, 'prd.md') == 'Audited'


def test_a_re_import_that_records_a_new_commit_is_reverted(world):
    set_all_audited(world)

    out = import_folder(world, {'a.md': FILES['a.md'] + b'imported\n'}, name='source3')

    assert '1 announced' in out
    assert status_of(world, 'a.md') == 'Ready for Audit'
    assert last(world, 'a.md')['actor'] == CORE
    assert status_of(world, 'b.md') == 'Audited'


def test_a_re_import_of_unchanged_content_leaves_audited(world):
    set_all_audited(world)
    import_folder(world, FILES, name='source4')
    assert [status_of(world, n) for n in ('prd.md', 'a.md', 'b.md')] == ['Audited'] * 3


def test_a_pass_that_changed_nothing_leaves_audited(world):
    set_all_audited(world)
    assert '0 announced' in reconcile()
    assert [status_of(world, n) for n in ('prd.md', 'a.md', 'b.md')] == ['Audited'] * 3


def test_a_save_records_no_commit_and_leaves_audited_until_the_merge_records_one(world):
    set_all_audited(world)
    client = person('editor')
    ref = git_ref('strategy/a.md')
    etag = read(client, ref).headers['ETag']
    saved = save(client, ref, FILES['a.md'] + b'edited\n', etag, token=csrf(client))
    assert saved.status_code == 200, saved.content
    assert status_of(world, 'a.md') == 'Audited'

    assert merge(client, {}, token=csrf(client)).json()['result'] == 'merged'
    assert status_of(world, 'a.md') == 'Ready for Audit'


def test_a_document_not_audited_is_not_moved_by_a_new_commit(world):
    set_audited([doc(world, 'b.md')])
    client = person('alice')
    client.post(f'/api/documents/{world.docs["a.md"].id}/status', data=json.dumps({'status': 'WIP'}),
                content_type='application/json', headers={'X-CSRFToken': csrf(client)})
    merge_change(world, 'a.md')
    assert status_of(world, 'a.md') == 'WIP'
    assert status_of(world, 'prd.md') is None


def test_the_revert_is_in_the_registration_s_transaction(world):
    set_all_audited(world)
    artifact = Artifact.objects.get(pk=world.docs['a.md'].pk)
    before = artifact.latest_commit

    class Abort(Exception):
        pass

    with pytest.raises(Abort):
        with transaction.atomic():
            announce.announce_change(artifact, commit='d' * 40)
            assert Artifact.objects.get(pk=artifact.pk).status == 'Ready for Audit'
            raise Abort

    stored = Artifact.objects.get(pk=artifact.pk)
    assert (stored.status, stored.latest_commit) == ('Audited', before)


def test_the_revert_is_one_function_every_path_reaches(world, monkeypatch):
    """Enforcement-point check: each path above reaches
    ``revert_if_audited`` through ``announce_change``; here it is counted."""
    set_all_audited(world)
    calls = []
    original = audited.revert_if_audited

    def counting(artifact, *, previous_commit):
        calls.append(artifact.pk)
        return original(artifact, previous_commit=previous_commit)

    monkeypatch.setattr(audited, 'revert_if_audited', counting)
    merge_change(world, 'a.md')
    _host_commit(world, 'strategy/b.md', FILES['b.md'] + b'host\n')
    reconcile()
    import_folder(world, {'prd.md': FILES['prd.md'] + b'imp\n'}, name='source5')
    assert sorted(map(str, calls)) == sorted(str(world.docs[n].pk) for n in ('a.md', 'b.md', 'prd.md'))
