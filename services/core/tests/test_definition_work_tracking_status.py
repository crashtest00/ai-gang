"""
Definition Work Tracking (v8.1), Core's status path — REQ-07 (V7's record,
used and not duplicated), REQ-08 (Core's status call and record read),
REQ-09 (values and types, with their refusal codes), REQ-10 (who may set which
status), REQ-11 (who, when and the previous value, in one transaction) and
REQ-12 (editing a file never changes its status).

Every case runs through a real surface: ``POST /artifacts/<id>/metadata`` as
a person's admin session and as an agent's credential, the library API's
``POST /api/documents/<id>/status`` as a person's Core session, the record
read, ``/api/merge``, the admin's change view and ``library_reconcile``.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.apps import apps
from django.test import Client
from django.urls import get_resolver

from artifacts.models import Artifact, ArtifactStatusChange, LibraryCredential, apply_metadata
from tests.artifacts_support import MARKDOWN_BYTES, admin_client, change_url, post_upload, upload
from tests.test_library_access_support import AGENT, issue, library_env, record, status_call, typed_as  # noqa: F401
from tests.test_library_app_support import (  # noqa: F401 - lib is a fixture
    csrf, git_ref, import_folder, lib, merge, person, read, reconcile, record_for, save,
)

PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
BRIEF = 'Build Brief'
NOT_SETTABLE = 'status-not-settable-by-caller'


# ------------------------------------------------------------------ helpers

def new_doc(*, type_name=None, content=MARKDOWN_BYTES, filename='doc.md') -> Artifact:
    """An artifact uploaded through the admin (``source`` upload), typed
    through Core's status call when ``type_name`` is given."""
    admin = admin_client(f'uploader-{uuid.uuid4().hex[:8]}')
    artifact = upload(admin, content=content, filename=filename)
    if type_name is not None:
        assert status_call(artifact.id, typed_as(type_name), client=admin).status_code == 200
    return artifact


def admin_call(artifact, body: dict, client: Client | None = None):
    """Core's status call as a person's admin session."""
    return status_call(artifact.id, body, client=client or admin_client(f'p-{uuid.uuid4().hex[:8]}'))


def library_set(client: Client, artifact, body: dict):
    """The library API's status set as a person's Core session."""
    return client.post(f'/api/documents/{artifact.id}/status', data=json.dumps(body),
                       content_type='application/json', headers={'X-CSRFToken': csrf(client)})


def agent_set(artifact, token: str, status: str, session: str = 's1', **extra):
    return status_call(artifact.id, {'status': status, 'sessionId': session, **extra}, token=token)


def history(artifact) -> list[tuple]:
    return [(h['previousStatus'], h['newStatus'], h['actor']) for h in record(artifact.id)['statusHistory']]


# ----------------------------------------------------------------- REQ-09

def test_a_status_on_the_ladder_is_accepted_on_a_specification_type_and_the_refusals_carry_their_codes(library_env):
    admin = admin_client('typist')
    prd = new_doc(type_name=PRD)
    assert admin_call(prd, {'status': 'Ready for Audit'}, admin).status_code == 200

    misspelled = admin_call(prd, {'status': 'Ready for Reviewww'}, admin)
    assert misspelled.status_code == 400
    assert misspelled.json()['error'] == 'status-not-on-ladder'

    brief = new_doc(type_name=BRIEF)
    untyped = new_doc()
    for artifact in (brief, untyped):
        refused = admin_call(artifact, {'status': 'Draft'}, admin)
        assert refused.status_code == 400
        assert refused.json()['error'] == 'no-statuses-for-type'
        assert record(artifact.id)['status'] is None
        assert record(artifact.id)['statusHistory'] == []

    assert record(prd.id)['status'] == 'Ready for Audit'
    assert len(record(prd.id)['statusHistory']) == 1


def test_the_library_api_returns_the_same_codes_as_core_s_status_call(library_env):
    client = person('alice')
    prd, brief = new_doc(type_name=PRD), new_doc(type_name=BRIEF)
    off_ladder = library_set(client, prd, {'status': 'Ready for Reviewww'})
    assert (off_ladder.status_code, off_ladder.json()['error']) == (400, 'status-not-on-ladder')
    no_status = library_set(client, brief, {'status': 'Draft'})
    assert (no_status.status_code, no_status.json()['error']) == (400, 'no-statuses-for-type')
    assert library_set(client, prd, {'status': 'Ready for Audit'}).status_code == 200


def test_a_retype_to_a_type_without_a_status_clears_it_as_a_status_change(library_env):
    admin = admin_client('retyper')
    prd = new_doc(type_name=PRD)
    assert admin_call(prd, {'status': 'WIP'}, admin).status_code == 200

    assert admin_call(prd, {'type': BRIEF}, admin).status_code == 200

    rec = record(prd.id)
    assert rec['status'] is None
    last = rec['statusHistory'][-1]
    assert (last['previousStatus'], last['newStatus'], last['actor']) == ('WIP', None, 'retyper')
    assert last['changedAt']


def test_a_prd_uploaded_without_a_type_is_refused_until_a_person_types_it(library_env):
    admin = admin_client('typist')
    prd = new_doc()
    assert admin_call(prd, {'status': 'Draft'}, admin).json()['error'] == 'no-statuses-for-type'
    assert admin_call(prd, {'type': PRD}, admin).status_code == 200
    assert admin_call(prd, {'status': 'Draft'}, admin).status_code == 200


# ----------------------------------------------------------------- REQ-10

@pytest.mark.parametrize('status', ['In Progress', 'Audited', 'Delivered'])
def test_no_caller_class_sets_a_status_outside_its_row_and_nothing_is_written(library_env, status):
    prd = new_doc(type_name=PRD)
    issued = issue(AGENT)

    through_library = library_set(person('alice'), prd, {'status': status})
    through_admin = admin_call(prd, {'status': status})
    through_agent = agent_set(prd, issued.token, status)

    for response in (through_library, through_admin, through_agent):
        assert response.status_code == 403, response.content
        assert response.json()['error'] == NOT_SETTABLE
    assert record(prd.id)['status'] is None
    assert record(prd.id)['statusHistory'] == []


def test_a_person_s_admin_session_cannot_set_audited_even_after_another_status(library_env):
    prd = new_doc(type_name=PRD)
    admin = admin_client('typist')
    assert admin_call(prd, {'status': 'Ready for Audit'}, admin).status_code == 200
    refused = admin_call(prd, {'status': 'Audited'}, admin)
    assert (refused.status_code, refused.json()['error']) == (403, NOT_SETTABLE)
    assert record(prd.id)['status'] == 'Ready for Audit'


def test_an_agent_with_the_status_scope_sets_wip_on_a_document_whose_required_section_is_empty(library_env):
    """REQ-10: no condition on the document's content is checked before
    Draft, WIP or Ready for Audit (the mismatch is REQ-13's hint)."""
    empty_sections = b'# Spec\n\n## Objective\n\n## Scope\n\n## Requirements\n\n## Implementation Status\n'
    prd = new_doc(type_name=FEATURE, content=empty_sections)
    issued = issue(AGENT)
    for status in ('Draft', 'WIP', 'Ready for Audit'):
        assert agent_set(prd, issued.token, status).status_code == 200
    assert record(prd.id)['status'] == 'Ready for Audit'


def test_an_agent_credential_without_the_status_scope_is_refused(library_env):
    prd = new_doc(type_name=PRD)
    issued = issue(AGENT)
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['register', 'merge'])
    assert agent_set(prd, issued.token, 'WIP').status_code == 403
    assert record(prd.id)['status'] is None


def test_the_caller_row_is_checked_after_the_ladder_and_before_the_type(library_env):
    """A value off the ladder is 400 whatever the caller; Delivered on an
    untyped document is 403 for a caller outside its row, not 400."""
    untyped = new_doc()
    client = person('alice')
    assert library_set(client, untyped, {'status': 'Nonsense'}).json()['error'] == 'status-not-on-ladder'
    assert library_set(client, untyped, {'status': 'Delivered'}).status_code == 403


def test_apply_metadata_never_guesses_the_caller_class_from_the_actor(library_env):
    prd = new_doc(type_name=PRD)
    with pytest.raises(ValueError):
        apply_metadata(prd.pk, actor='platform:core', caller='system', status='In Progress')
    # a name that looks like Core's is a person's all the same
    from artifacts.models import MetadataRefused
    with pytest.raises(MetadataRefused) as refusal:
        apply_metadata(prd.pk, actor='platform:core', caller='person', status='In Progress')
    assert (refusal.value.code, refusal.value.http_status) == (NOT_SETTABLE, 403)


# ----------------------------------------------------------------- REQ-11

def test_each_change_keeps_who_when_and_the_previous_value_and_a_repeat_records_nothing(library_env):
    prd = new_doc(type_name=PRD)
    alice = person('alice')
    issued = issue(AGENT)

    assert library_set(alice, prd, {'status': 'Draft'}).status_code == 200
    assert library_set(alice, prd, {'status': 'WIP'}).status_code == 200
    assert agent_set(prd, issued.token, 'Ready for Audit', session='sess-9').status_code == 200

    rows = record(prd.id)['statusHistory']
    assert [(r['previousStatus'], r['newStatus'], r['actor']) for r in rows] == [
        (None, 'Draft', 'alice'), ('Draft', 'WIP', 'alice'), ('WIP', 'Ready for Audit', f'{AGENT}:sess-9')]
    assert all(r['changedAt'] for r in rows)

    again = agent_set(prd, issued.token, 'Ready for Audit', session='sess-9')
    assert again.status_code == 200
    assert len(record(prd.id)['statusHistory']) == 3

    # I-1 and I-2
    assert record(prd.id)['status'] == rows[-1]['newStatus']
    assert all(rows[i]['previousStatus'] == rows[i - 1]['newStatus'] for i in range(1, len(rows)))


def test_a_failed_history_insert_fails_the_call_and_leaves_the_status_unchanged(library_env, monkeypatch):
    prd = new_doc(type_name=PRD)
    alice = person('alice')
    assert library_set(alice, prd, {'status': 'Draft'}).status_code == 200

    def fail(*args, **kwargs):
        raise RuntimeError('the history insert failed')

    monkeypatch.setattr(ArtifactStatusChange.objects, 'create', fail)
    alice.raise_request_exception = False
    response = library_set(alice, prd, {'status': 'WIP'})
    assert response.status_code == 500
    monkeypatch.undo()

    assert record(prd.id)['status'] == 'Draft'
    assert len(record(prd.id)['statusHistory']) == 1


def test_the_actor_is_the_session_user_or_the_credential_and_never_the_body_or_a_header(library_env):
    prd = new_doc(type_name=PRD)
    alice = person('alice')
    response = alice.post(f'/api/documents/{prd.id}/status', data=json.dumps({'status': 'Draft', 'actor': 'bob'}),
                          content_type='application/json',
                          headers={'X-CSRFToken': csrf(alice), 'X-Actor': 'someone'})
    assert response.status_code == 200
    issued = issue(AGENT)
    assert agent_set(prd, issued.token, 'WIP', session='s7', actor='bob').status_code == 200
    assert [actor for _p, _n, actor in history(prd)] == ['alice', f'{AGENT}:s7']


# ----------------------------------------------------------------- REQ-08

def test_core_s_status_call_with_no_credential_is_refused_and_writes_nothing(library_env):
    prd = new_doc(type_name=PRD)
    anonymous = status_call(prd.id, {'status': 'Draft'}, client=Client(enforce_csrf_checks=True))
    assert anonymous.status_code == 401
    assert record(prd.id)['status'] is None and record(prd.id)['statusHistory'] == []


def test_only_core_s_status_call_and_the_library_api_set_a_status(library_env):
    """A search of Core's URL configuration for views that call
    ``apply_metadata`` finds only the two routes REQ-08 names. (The admin's
    change view calls it to retype, which sets no status.)"""
    def callbacks(patterns, prefix=''):
        for pattern in patterns:
            text = prefix + str(pattern.pattern)
            if hasattr(pattern, 'url_patterns'):
                yield from callbacks(pattern.url_patterns, text)
            else:
                yield text, pattern.callback

    def calls_apply_metadata(function) -> bool:
        while function is not None:
            if 'apply_metadata' in getattr(function, '__code__', None).co_names if hasattr(function, '__code__') else False:
                return True
            function = getattr(function, '__wrapped__', None)
        return False

    found = sorted(path for path, callback in callbacks(get_resolver().url_patterns)
                   if calls_apply_metadata(callback))
    assert found == ['api/documents/<uuid:artifact_id>/status', 'artifacts/<uuid:artifact_id>/metadata']


# ----------------------------------------------------------------- REQ-07

def test_the_status_history_and_commit_live_on_the_artifact_record_and_nowhere_else(library_env):
    prd = new_doc(type_name=PRD)
    assert record(prd.id)['status'] is None and record(prd.id)['statusHistory'] == []

    assert library_set(person('alice'), prd, {'status': 'Draft'}).status_code == 200

    rec = record(prd.id)
    assert rec['status'] == 'Draft' and len(rec['statusHistory']) == 1
    holders = {
        name: sorted(m._meta.label for m in apps.get_models() if name in {f.name for f in m._meta.get_fields()})
        for name in ('latest_commit', 'new_status', 'previous_status')}
    assert holders == {'latest_commit': ['artifacts.Artifact'],
                       'new_status': ['artifacts.ArtifactStatusChange'],
                       'previous_status': ['artifacts.ArtifactStatusChange']}
    # The one other holder of the status is the outbox row that announces the
    # change: an event, not a record.
    from workitems.models import OutboxEvent
    changes = [r.envelope['payload'] for r in OutboxEvent.objects.all()
               if r.envelope['payload'].get('eventType') == 'artifact.metadata_changed']
    assert changes and all(p['artifactId'] == str(prd.id) for p in changes)
    assert not [m for m in apps.get_models()
                if m._meta.app_label in ('artifacts', 'library') and 'status' in {f.name for f in m._meta.get_fields()}
                and m is not Artifact]


# ----------------------------------------------------------------- REQ-12

A = b'# A\n\nline one\n'


def test_registering_a_changed_file_moves_the_commit_and_nothing_else(lib):
    import_folder(lib, {'spec.md': A})
    spec = record_for('strategy/spec.md')
    admin = admin_client('typist')
    assert status_call(spec.id, {'type': PRD}, client=admin).status_code == 200
    alice = person('alice')
    assert library_set(alice, spec, {'status': 'Ready for Audit'}).status_code == 200
    before = record(spec.id)

    (lib.tree / 'strategy' / 'spec.md').write_bytes(A + b'changed\n')
    body = merge(alice, {}, token=csrf(alice)).json()
    assert body['result'] == 'merged'

    after = record(spec.id)
    assert after['status'] == 'Ready for Audit'
    assert after['statusHistory'] == before['statusHistory']
    assert after['statusHistory'][-1]['changedAt'] == before['statusHistory'][-1]['changedAt']
    assert after['latestCommit'] == body['commit'] != before['latestCommit']


def test_a_commit_that_reached_main_without_the_merge_changes_no_status(lib):
    import_folder(lib, {'spec.md': A})
    spec = record_for('strategy/spec.md')
    assert status_call(spec.id, typed_as(FEATURE), client=admin_client('typist')).status_code == 200
    assert library_set(person('alice'), spec, {'status': 'WIP'}).status_code == 200
    before = record(spec.id)

    from tests.test_library_app_git import _host_commit
    commit = _host_commit(lib, 'strategy/spec.md', A + b'host\n')
    reconcile()

    after = record(spec.id)
    assert after['latestCommit'] == commit
    assert (after['status'], after['statusHistory']) == (before['status'], before['statusHistory'])


def test_a_reupload_through_the_admin_changes_no_status(library_env):
    admin = admin_client('typist')
    prd = new_doc(type_name=PRD)
    assert admin_call(prd, {'status': 'Draft'}, admin).status_code == 200
    before = record(prd.id)

    response = post_upload(admin, content=MARKDOWN_BYTES + b'again\n', filename='doc.md',
                           url=change_url(prd.id))
    assert response.status_code == 302

    after = record(prd.id)
    assert after['updatedAt'] != before['updatedAt']
    assert (after['status'], after['statusHistory']) == (before['status'], before['statusHistory'])


def test_an_agent_registration_leaves_every_other_document_s_status_alone(library_env):
    from tests.test_library_access_support import register, write_incoming
    prd = new_doc(type_name=PRD)
    assert admin_call(prd, {'status': 'Draft'}).status_code == 200
    issued = issue(AGENT)
    response = register(issued.token, write_incoming(library_env, AGENT, 'n.md'), documentType=PRD)
    assert response.status_code == 201
    assert record(prd.id)['status'] == 'Draft'
    assert record(response.json()['id'])['status'] is None
