"""
Governing PRD Link — the stored link and its history (REQ-01, REQ-02), the
merge and the registration that name the PRD (REQ-03, REQ-04), the two routes
that change the link (REQ-05), what a retype does to it, by the metadata call
and in the admin (REQ-06), the reads that return it (REQ-07), and the refusal
that looks only at the call (REQ-09).

Every case runs through a real surface: ``/api/merge``, ``/artifacts/register``,
``/artifacts/<id>/metadata``, ``/api/documents/<id>/status``, the admin's
change form, or the database itself where a test says the DATABASE refuses.
"""

from __future__ import annotations

import json
import threading
import time
import uuid

import pytest
from django.db import IntegrityError, connection, transaction
from django.db.migrations.executor import MigrationExecutor
from django.db.models import ProtectedError
from django.test.utils import CaptureQueriesContext

from artifacts import models
from artifacts.audited import AuditedDocument, set_audited
from artifacts.models import Artifact, ArtifactGoverningPrdChange, LibraryCredential, MetadataRefused, apply_metadata
from library import merge as library_merge
from tests.artifacts_support import MARKDOWN_BYTES, admin_client, change_url, read_events, upload
from tests.test_library_access_support import (
    AGENT, issue, record, register, status_call, write_incoming,
)
from tests.test_library_app_support import (  # noqa: F401 - lib and committed_lib are fixtures
    committed_lib, csrf, git, head, import_folder, lib, merge, person, record_for,
)
from tests.test_library_work_item_comment import finish, in_thread, wait_for_a_blocked_backend

PRD = 'Major-version PRD'
FEATURE = 'Feature Specification'
BRIEF = 'Build Brief'
PRD_PATH = 'strategy/x/PRD.md'
SPEC_PATH = 'strategy/x/features/spec.md'


# ------------------------------------------------------------------ helpers

@pytest.fixture
def world(lib):  # noqa: F811
    """A library with two PRDs, a build brief and an untyped note, and the
    session of a person who may merge and set a status."""
    return _world(lib)


def _world(env):
    import_folder(env, {'x/PRD.md': b'# PRD X\n', 'y/PRD.md': b'# PRD Y\n', 'x/brief.md': b'# Brief\n',
                        'x/note.md': b'# Note\n'})
    env.prd, env.other_prd = record_for(PRD_PATH), record_for('strategy/y/PRD.md')
    env.brief, env.note = record_for('strategy/x/brief.md'), record_for('strategy/x/note.md')
    typist = admin_client('typist')
    for artifact, name in ((env.prd, PRD), (env.other_prd, PRD), (env.brief, BRIEF)):
        assert status_call(artifact.id, {'type': name}, client=typist).status_code == 200
    env.admin = typist
    env.client = person('alice')
    env.token = csrf(env.client)
    return env


def add(env, path: str, content: bytes = b'# Spec\n'):
    (env.tree / path).parent.mkdir(parents=True, exist_ok=True)
    (env.tree / path).write_bytes(content)


def merge_specs(env, prds: dict, **types):
    """A merge that types each path of ``prds`` a Feature Specification with
    that PRD."""
    return merge(env.client, {'documentTypes': {**{path: FEATURE for path in prds}, **types}, 'governingPrds': prds},
                 token=env.token)


def added_spec(env, path: str = SPEC_PATH, prd=None) -> Artifact:
    add(env, path)
    response = merge_specs(env, {path: str((prd or env.prd).id)})
    assert response.status_code == 200, response.content
    return record_for(path)


def library_set(env, artifact, body: dict):
    return env.client.post(f'/api/documents/{artifact.id}/status', data=json.dumps(body),
                           content_type='application/json', headers={'X-CSRFToken': env.token})


def link(artifact) -> str | None:
    return record(artifact.id)['governingPrd']


def history(artifact) -> list[tuple]:
    return [(h['previousPrd'], h['newPrd'], h['actor']) for h in record(artifact.id)['governingPrdHistory']]


def row_state() -> list:
    """Every record's type, status and link, and how many history rows."""
    return [sorted(Artifact.objects.values_list('file', 'document_type', 'status', 'governing_prd')),
            ArtifactGoverningPrdChange.objects.count()]


# ------------------------------------------------------------------- REQ-01

@pytest.mark.parametrize('type_name', [None, BRIEF, PRD])
def test_req01_the_database_refuses_a_link_on_a_record_that_is_not_a_feature_specification(world, type_name):
    """ck_artifact_governing_prd — not the code's check: a raw UPDATE."""
    Artifact.objects.filter(pk=world.note.pk).update(document_type=type_name)
    with pytest.raises(IntegrityError, match='ck_artifact_governing_prd'), transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute('UPDATE artifact SET governing_prd_id = %s WHERE id = %s',
                           [str(world.prd.pk), str(world.note.pk)])


def test_req01_the_database_accepts_an_empty_link_on_a_specification_and_protects_a_linked_prd(world):
    Artifact.objects.filter(pk=world.note.pk).update(document_type=FEATURE)
    spec = added_spec(world)
    assert Artifact.objects.get(pk=world.note.pk).governing_prd is None
    with pytest.raises(ProtectedError):
        world.prd.delete()
    assert link(spec) == str(world.prd.id)


def test_req01_the_migration_leaves_every_link_empty_and_changes_no_type_status_or_updated_at(committed_lib):  # noqa: F811
    """0007 run on a database at 0006 that holds Feature Specifications."""
    before, after = [('artifacts', '0006_seed_more_document_types')], [('artifacts', '0007_governing_prd')]
    try:
        old = MigrationExecutor(connection)
        old.migrate(before)
        old_artifact = old.loader.project_state(before).apps.get_model('artifacts', 'Artifact')
        assert 'governing_prd' not in {f.name for f in old_artifact._meta.get_fields()}
        for path, name, status in (('a.md', FEATURE, 'WIP'), ('b.md', FEATURE, None), ('c.md', PRD, 'Audited'),
                                   ('d.md', None, None)):
            old_artifact.objects.create(file=path, original_filename=path, document_type_id=name, status=status)
        columns = ('id', 'file', 'document_type', 'status', 'updated_at')
        rows = sorted(old_artifact.objects.values_list(*columns))

        MigrationExecutor(connection).migrate(after)

        assert sorted(Artifact.objects.values_list(*columns)) == rows
        assert not Artifact.objects.filter(governing_prd__isnull=False).exists()
        assert not ArtifactGoverningPrdChange.objects.exists()
    finally:
        MigrationExecutor(connection).migrate(after)


# ------------------------------------------------------------------- REQ-02

def test_req02_each_change_of_the_link_is_one_history_row_with_its_actor_and_time(world):
    a, b = str(world.prd.id), str(world.other_prd.id)
    spec = added_spec(world)
    issued = issue(AGENT)
    assert status_call(spec.id, {'governingPrd': b, 'sessionId': 's-9'}, token=issued.token).status_code == 200

    assert history(spec) == [(None, a, 'alice'), (a, b, f'{AGENT}:s-9')]
    times = [h['changedAt'] for h in record(spec.id)['governingPrdHistory']]
    assert all(times) and times == sorted(times)

    assert library_set(world, spec, {'governingPrd': b}).status_code == 200
    assert len(history(spec)) == 2  # the PRD it already has


def test_req02_a_change_that_fails_leaves_no_history_row(world, monkeypatch):
    spec = added_spec(world)
    before = row_state()

    def broken(*args, **kwargs):
        raise RuntimeError('the outbox write failed')

    monkeypatch.setattr('artifacts.events.record_metadata_change', broken)
    with pytest.raises(RuntimeError):
        apply_metadata(spec.id, actor='alice', governing_prd=world.other_prd.id)
    assert row_state() == before


# ------------------------------------------------------------------- REQ-03

@pytest.mark.parametrize('named_by', ['path', 'id'])
def test_req03_a_merge_stores_the_link_to_an_existing_prd_named_by_path_or_id(world, named_by):
    add(world, SPEC_PATH)
    response = merge_specs(world, {SPEC_PATH: PRD_PATH if named_by == 'path' else str(world.prd.id)})

    assert response.status_code == 200, response.content
    body = response.json()
    assert (body['result'], body['failed']) == ('merged', [])
    spec = record_for(SPEC_PATH)
    assert (spec.document_type_id, spec.governing_prd_id) == (FEATURE, world.prd.id)
    assert history(spec) == [(None, str(world.prd.id), 'alice')]


@pytest.mark.parametrize('prd_path, spec_path', [
    ('strategy/n/a-prd.md', 'strategy/n/b-spec.md'), ('strategy/n/b-prd.md', 'strategy/n/a-spec.md')])
def test_req03_a_merge_that_adds_both_documents_stores_the_link_whichever_path_sorts_first(world, prd_path, spec_path):
    add(world, prd_path)
    add(world, spec_path)
    response = merge_specs(world, {spec_path: prd_path}, **{prd_path: PRD})

    assert response.status_code == 200, response.content
    assert response.json()['failed'] == []
    assert record_for(spec_path).governing_prd_id == record_for(prd_path).id


REFUSALS = {
    'no PRD named': ({'documentTypes': {SPEC_PATH: FEATURE}},
                     'a Feature Specification must name its governing PRD in governingPrds'),
    'not typed a specification': ({'documentTypes': {SPEC_PATH: BRIEF}, 'governingPrds': {SPEC_PATH: PRD_PATH}},
                                  'only a Feature Specification has a governing PRD'),
    'not typed at all': ({'governingPrds': {SPEC_PATH: PRD_PATH}},
                         'only a Feature Specification has a governing PRD'),
    'an unknown path': ({'documentTypes': {SPEC_PATH: FEATURE}, 'governingPrds': {SPEC_PATH: 'strategy/none.md'}},
                        'the PRD named is not a document in the library'),
    'an unknown id': ({'documentTypes': {SPEC_PATH: FEATURE}, 'governingPrds': {SPEC_PATH: str(uuid.uuid4())}},
                      'the PRD named is not a document in the library'),
    'a build brief': ({'documentTypes': {SPEC_PATH: FEATURE}, 'governingPrds': {SPEC_PATH: 'strategy/x/brief.md'}},
                      'the document named is not a Major-version PRD'),
    'an added file not typed a PRD': (
        {'documentTypes': {SPEC_PATH: FEATURE}, 'governingPrds': {SPEC_PATH: 'strategy/new-prd.md'}},
        'the document named is not a Major-version PRD'),
}


@pytest.mark.parametrize('case', REFUSALS)
def test_req03_a_refused_merge_names_the_paths_and_changes_nothing_and_can_be_repeated(world, case):
    body, error = REFUSALS[case]
    add(world, SPEC_PATH, b'# The spec\n')
    add(world, 'strategy/new-prd.md', b'# New PRD\n')
    add(world, 'strategy/x/note.md', b'# Note, edited\n')
    main_before, state_before = head(world), row_state()

    response = merge(world.client, body, token=world.token)

    assert response.status_code == 400
    assert response.json() == {'error': error, 'paths': [SPEC_PATH]}
    assert head(world) == main_before
    assert row_state() == state_before
    assert git(world.tree, 'diff', '--cached', '--name-only') == ''
    assert (world.tree / SPEC_PATH).read_bytes() == b'# The spec\n'
    assert (world.tree / 'strategy/x/note.md').read_bytes() == b'# Note, edited\n'

    # REQ-09: repeated at once with the PRD named, it commits everything saved.
    repeated = merge_specs(world, {SPEC_PATH: PRD_PATH})
    assert repeated.status_code == 200, repeated.content
    assert repeated.json()['result'] == 'merged'
    assert record_for(SPEC_PATH).governing_prd_id == world.prd.id
    for path in (SPEC_PATH, 'strategy/new-prd.md', 'strategy/x/note.md'):
        assert git(world.main, 'show', f'main:{path}') == (world.tree / path).read_text().strip()


def test_req03_a_refusal_lists_every_specification_concerned(world):
    paths = [f'strategy/x/features/{name}.md' for name in 'cab']
    for path in paths:
        add(world, path)
    response = merge(world.client, {'documentTypes': {path: FEATURE for path in paths},
                                    'governingPrds': {paths[0]: PRD_PATH}}, token=world.token)
    assert response.status_code == 400
    assert response.json()['paths'] == sorted(paths[1:])


@pytest.mark.parametrize('value', [['a'], 'a', {SPEC_PATH: 3}, {SPEC_PATH: None}])
def test_req03_a_malformed_governing_prds_is_refused_400(world, value):
    add(world, SPEC_PATH)
    main_before = head(world)
    response = merge(world.client, {'documentTypes': {SPEC_PATH: FEATURE}, 'governingPrds': value}, token=world.token)
    assert response.status_code == 400
    assert head(world) == main_before


def test_req03_a_prd_retyped_between_the_check_and_the_registration_leaves_the_specification_untyped(world, monkeypatch):
    add(world, SPEC_PATH)
    catch_up = library_merge._catch_up

    def retyped_meanwhile(*args, **kwargs):
        assert status_call(world.prd.id, {'type': BRIEF}, client=world.admin).status_code == 200
        return catch_up(*args, **kwargs)

    monkeypatch.setattr(library_merge, '_catch_up', retyped_meanwhile)
    response = merge_specs(world, {SPEC_PATH: PRD_PATH})

    assert response.status_code == 200, response.content
    body = response.json()
    assert (body['result'], body['coreNotified']) == ('merged', 'yes')
    [failure] = body['failed']
    assert failure['path'] == SPEC_PATH
    assert 'registered with no type and no governing PRD' in failure['reason']
    assert 'not a Major-version PRD' in failure['reason']
    spec = record_for(SPEC_PATH)
    assert (spec.document_type_id, spec.governing_prd_id) == (None, None)
    assert history(spec) == []


@pytest.mark.parametrize('named, listed', [('strategy/y/PRD.md', True), (PRD_PATH, False)])
def test_req03_a_removed_specification_added_back_keeps_its_link(world, named, listed):
    """The path is in ``failed`` only when the call and the record differ."""
    spec = added_spec(world)
    (world.tree / SPEC_PATH).unlink()
    assert merge(world.client, token=world.token).json()['result'] == 'merged'
    add(world, SPEC_PATH, b'# Back\n')

    response = merge_specs(world, {SPEC_PATH: named})

    assert response.status_code == 200, response.content
    failed = response.json()['failed']
    assert [f['path'] for f in failed] == ([SPEC_PATH] if listed else [])
    if listed:
        assert 'the type and the governing PRD were not applied' in failed[0]['reason']
        assert 'metadata call' in failed[0]['reason']
    assert record_for(SPEC_PATH).id == spec.id
    assert link(spec) == str(world.prd.id)
    assert len(history(spec)) == 1


def test_req03_a_file_added_back_to_an_untyped_record_keeps_it_untyped_and_is_listed(world):
    (world.tree / 'strategy/x/note.md').unlink()
    assert merge(world.client, token=world.token).json()['result'] == 'merged'
    add(world, 'strategy/x/note.md', b'# Back\n')
    failed = merge_specs(world, {'strategy/x/note.md': PRD_PATH}).json()['failed']
    assert [f['path'] for f in failed] == ['strategy/x/note.md']
    assert record(world.note.id)['documentType'] is None


# ------------------------------------------------------------------- REQ-04

def test_req04_a_registration_that_names_its_prd_stores_the_link(world):
    issued = issue(AGENT)
    response = register(issued.token, write_incoming(world, AGENT, 'spec.md'), documentType=FEATURE,
                        governingPrd=str(world.prd.id))

    assert response.status_code == 201, response.content
    artifact_id = json.loads(response.content)['id']
    stored = record(artifact_id)
    assert (stored['documentType'], stored['governingPrd']) == (FEATURE, str(world.prd.id))
    assert [(h['previousPrd'], h['newPrd'], h['actor']) for h in stored['governingPrdHistory']] == [
        (None, str(world.prd.id), f'{AGENT}:s1')]


@pytest.mark.parametrize('body, error', [
    ({'documentType': FEATURE}, models.PRD_REQUIRED),
    ({'documentType': FEATURE, 'governingPrd': 'BRIEF'}, models.PRD_WRONG_TYPE),
    ({'documentType': FEATURE, 'governingPrd': str(uuid.uuid4())}, models.PRD_NO_RECORD),
    ({'documentType': FEATURE, 'governingPrd': None}, models.PRD_REQUIRED),
    ({'documentType': FEATURE, 'governingPrd': 'strategy/x/PRD.md'}, None),
    ({'documentType': BRIEF, 'governingPrd': 'PRD'}, models.PRD_ONLY_FOR_FEATURE),
    ({'governingPrd': 'PRD'}, models.PRD_ONLY_FOR_FEATURE),
])
def test_req04_a_refused_registration_leaves_the_file_where_it_was_and_no_record(world, body, error):
    ids = {'BRIEF': str(world.brief.id), 'PRD': str(world.prd.id)}
    if body.get('governingPrd') in ids:
        body = {**body, 'governingPrd': ids[body['governingPrd']]}
    issued = issue(AGENT)
    incoming = write_incoming(world, AGENT, 'spec.md', b'# Mine\n')
    count = Artifact.objects.count()

    response = register(issued.token, incoming, **body)

    assert response.status_code == 400
    message = json.loads(response.content)['error']
    assert message == error if error else ' ' in message
    assert Artifact.objects.count() == count
    assert (world.root / incoming).read_bytes() == b'# Mine\n'
    # and the call can be repeated
    assert register(issued.token, incoming, documentType=FEATURE, governingPrd=str(world.prd.id)).status_code == 201


def test_req04_a_prd_retyped_after_the_first_check_refuses_the_registration_and_puts_the_file_back(world, monkeypatch):
    from artifacts import registration

    check, calls = registration._governing_prd, []

    def retyped_before_the_second(*args):
        calls.append(args)
        if len(calls) == 2:
            Artifact.objects.filter(pk=world.prd.pk).update(document_type=BRIEF)
        return check(*args)

    monkeypatch.setattr(registration, '_governing_prd', retyped_before_the_second)
    incoming = write_incoming(world, AGENT, 'spec.md', b'# Mine\n')
    count = Artifact.objects.count()

    response = register(issue(AGENT).token, incoming, documentType=FEATURE, governingPrd=str(world.prd.id))

    assert len(calls) == 2
    assert response.status_code == 400
    assert json.loads(response.content)['error'] == models.PRD_WRONG_TYPE
    assert Artifact.objects.count() == count
    assert (world.root / incoming).read_bytes() == b'# Mine\n'


# ------------------------------------------------------------------- REQ-05

def test_req05_a_person_changes_the_link_through_the_library_route_without_a_status(world):
    spec = added_spec(world)
    response = library_set(world, spec, {'governingPrd': str(world.other_prd.id)})

    assert response.status_code == 200, response.content
    body = response.json()
    assert body['governingPrd'] == str(world.other_prd.id)
    assert body['status'] is None
    last = body['governingPrdHistory'][-1]
    assert (last['previousPrd'], last['newPrd'], last['actor']) == (
        str(world.prd.id), str(world.other_prd.id), 'alice')


def test_req05_the_library_route_sets_a_status_and_a_link_together_and_still_needs_one_of_them(world):
    spec = added_spec(world)
    assert library_set(world, spec, {'governingPrd': str(world.other_prd.id), 'status': 'Draft'}).status_code == 200
    assert (record(spec.id)['status'], link(spec)) == ('Draft', str(world.other_prd.id))
    assert library_set(world, spec, {}).status_code == 400
    assert library_set(world, spec, {'governingPrd': str(world.prd.id), 'status': None}).status_code == 400
    assert link(spec) == str(world.other_prd.id)


def test_req05_an_agent_with_the_status_scope_changes_the_link_and_one_without_it_is_403(world):
    spec = added_spec(world)
    issued = issue(AGENT)
    body = {'governingPrd': str(world.other_prd.id), 'sessionId': 's1'}
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['register', 'merge'])
    assert status_call(spec.id, body, token=issued.token).status_code == 403
    assert (link(spec), len(history(spec))) == (str(world.prd.id), 1)

    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['status'])
    assert status_call(spec.id, body, token=issued.token).status_code == 200
    assert history(spec)[-1] == (str(world.prd.id), str(world.other_prd.id), f'{AGENT}:s1')


@pytest.mark.parametrize('route', ['library', 'metadata'])
@pytest.mark.parametrize('document, value, error', [
    ('brief', 'prd', models.PRD_ONLY_FOR_FEATURE),
    ('spec', 'missing', models.PRD_NO_RECORD),
    ('spec', 'brief', models.PRD_WRONG_TYPE),
    ('spec', 'spec', models.PRD_WRONG_TYPE),
    ('spec', None, models.PRD_NOT_EMPTIED),
])
def test_req05_each_refusal_is_400_in_words_and_leaves_the_link_and_its_history(world, route, document, value, error):
    spec = added_spec(world)
    ids = {'prd': str(world.prd.id), 'brief': str(world.brief.id), 'spec': str(spec.id), 'missing': str(uuid.uuid4())}
    target = spec if document == 'spec' else world.brief
    body = {'governingPrd': ids.get(value)}
    before = row_state()

    response = library_set(world, target, body) if route == 'library' else status_call(target.id, body, client=world.admin)

    assert response.status_code == 400
    assert response.json()['error'] == error
    assert row_state() == before


@pytest.mark.parametrize('route', ['library', 'metadata'])
def test_req05_a_status_is_set_on_a_specification_with_an_empty_link(world, route):
    Artifact.objects.filter(pk=world.note.pk).update(document_type=FEATURE)
    body = {'status': 'WIP'}
    response = (library_set(world, world.note, body) if route == 'library'
                else status_call(world.note.id, body, client=world.admin))
    assert response.status_code == 200, response.content
    assert (record(world.note.id)['status'], link(world.note)) == ('WIP', None)


def test_req05_a_change_of_the_link_is_announced_with_governing_prd_in_changed(committed_lib):  # noqa: F811
    world = _world(committed_lib)
    spec = added_spec(world)
    read_events(world)
    assert library_set(world, spec, {'governingPrd': str(world.other_prd.id)}).status_code == 200
    last = [e['payload'] for e in read_events(world) if e['payload']['eventType'] == 'artifact.metadata_changed'][-1]
    assert (last['artifactId'], last['changed'], last['actor']) == (str(spec.id), ['governingPrd'], 'alice')


# ------------------------------------------------------------------- REQ-06

def _retype(world, route: str, artifact, type_name: str | None, prd=None):
    """Retype by the metadata call or in the admin's change form. Returns
    ``(refused, text)``."""
    if route == 'metadata':
        body = {'type': type_name, **({'governingPrd': str(prd.id)} if prd is not None else {})}
        response = status_call(artifact.id, body, client=world.admin)
        assert response.status_code in (200, 400, 409)
        return response.status_code != 200, response.content.decode()
    stored = Artifact.objects.get(pk=artifact.pk)
    # As a browser posts the form: the stored link is in it unless changed.
    posted = str(prd.id) if prd is not None else str(stored.governing_prd_id or '')
    response = world.admin.post(change_url(artifact.id), {
        'original_filename': stored.original_filename, 'document_type': type_name or '', 'governing_prd': posted})
    if response.status_code == 302:
        return False, ''
    assert response.status_code == 200  # the form, redisplayed with its errors
    return True, response.context['adminform'].form.errors.as_text()


ROUTES = pytest.mark.parametrize('route', ['metadata', 'admin'])


@ROUTES
def test_req06_a_retype_into_a_specification_needs_its_prd_and_stores_both(world, route):
    for artifact in (world.note, world.brief):
        before = row_state()
        refused, text = _retype(world, route, artifact, FEATURE)
        assert refused and models.PRD_REQUIRED in text
        assert row_state() == before
        named_null = status_call(artifact.id, {'type': FEATURE, 'governingPrd': None}, client=world.admin)
        assert (named_null.status_code, named_null.json()['error']) == (400, models.PRD_REQUIRED)
        assert row_state() == before

        refused, text = _retype(world, route, artifact, FEATURE, world.prd)
        assert not refused, text
        stored = record(artifact.id)
        assert (stored['documentType'], stored['governingPrd']) == (FEATURE, str(world.prd.id))
        assert history(artifact) == [(None, str(world.prd.id), 'typist')]


@ROUTES
@pytest.mark.parametrize('type_name', [BRIEF, None])
def test_req06_a_retype_out_of_a_specification_clears_the_link_and_the_status_with_history(world, route, type_name):
    spec = added_spec(world)
    assert library_set(world, spec, {'status': 'Draft'}).status_code == 200
    refused, text = _retype(world, route, spec, type_name)

    assert not refused, text
    stored = record(spec.id)
    assert (stored['documentType'], stored['status'], stored['governingPrd']) == (type_name, None, None)
    assert history(spec)[-1] == (str(world.prd.id), None, 'typist')


@ROUTES
@pytest.mark.parametrize('type_name', [BRIEF, FEATURE, None])
def test_req06_a_prd_that_governs_a_specification_keeps_its_type(world, route, type_name):
    one = added_spec(world)
    two = added_spec(world, 'strategy/x/features/two.md')
    before = row_state()

    refused, text = _retype(world, route, world.prd, type_name, world.other_prd if type_name == FEATURE else None)

    assert refused
    assert 'this PRD governs 2 Feature Specifications; change their governing PRD first' in text
    assert row_state() == before
    if route == 'metadata':
        assert status_call(world.prd.id, {'type': BRIEF}, client=world.admin).status_code == 409

    for spec in (one, two):
        assert library_set(world, spec, {'governingPrd': str(world.other_prd.id)}).status_code == 200
    refused, text = _retype(world, route, world.prd, BRIEF)
    assert not refused, text


def test_req06_the_admin_offers_the_prds_by_path_and_changes_the_link(world):
    spec = added_spec(world)
    form = world.admin.get(change_url(spec.id)).context['adminform'].form
    choices = [(str(value), label) for value, label in form.fields['governing_prd'].choices if value]
    assert choices == [(str(world.prd.id), f'git/library/{PRD_PATH}'),
                       (str(world.other_prd.id), 'git/library/strategy/y/PRD.md')]

    refused, text = _retype(world, 'admin', spec, FEATURE, world.other_prd)
    assert not refused, text
    assert history(spec)[-1] == (str(world.prd.id), str(world.other_prd.id), 'typist')


def test_req06_an_admin_form_that_does_not_post_the_link_leaves_it_and_one_that_empties_it_is_an_error(world):
    spec = added_spec(world)
    fields = {'original_filename': 'renamed.md', 'document_type': FEATURE}
    assert world.admin.post(change_url(spec.id), fields).status_code == 302
    assert (link(spec), record(spec.id)['originalFilename']) == (str(world.prd.id), 'renamed.md')

    response = world.admin.post(change_url(spec.id), {**fields, 'original_filename': 'again.md', 'governing_prd': ''})
    assert response.status_code == 200
    assert models.PRD_NOT_EMPTIED in response.context['adminform'].form.errors['governing_prd']
    assert (link(spec), record(spec.id)['originalFilename']) == (str(world.prd.id), 'renamed.md')


def test_req06_an_admin_form_posting_a_document_that_is_not_a_prd_is_an_error(world):
    spec = added_spec(world)
    response = world.admin.post(change_url(spec.id), {'original_filename': 'spec.md', 'document_type': FEATURE,
                                                      'governing_prd': str(world.brief.id)})
    assert response.status_code == 200
    assert 'governing_prd' in response.context['adminform'].form.errors
    assert link(spec) == str(world.prd.id)


@pytest.mark.parametrize('first', ['link', 'retype'])
def test_req06_a_link_and_a_retype_of_its_prd_that_meet_never_leave_a_link_to_a_document_that_is_not_a_prd(
        committed_lib, first):  # noqa: F811
    """Two real transactions: the first call is made and held open, the second
    waits on the PRD's row and is then refused."""
    world = _world(committed_lib)
    Artifact.objects.filter(pk=world.note.pk).update(document_type=FEATURE)
    calls = {'link': lambda: apply_metadata(world.note.id, actor='one', governing_prd=world.prd.id),
             'retype': lambda: apply_metadata(world.prd.id, actor='two', document_type=BRIEF)}
    second = 'retype' if first == 'link' else 'link'
    held, release, finished = threading.Event(), threading.Event(), threading.Event()
    results = {}

    def run(name, hold):
        try:
            with transaction.atomic():
                calls[name]()
                if hold:
                    held.set()
                    release.wait(10)
            results[name] = 'done'
        except MetadataRefused as err:
            results[name] = err.http_status
        finally:
            if not hold:
                finished.set()
            connection.close()

    threads = [threading.Thread(target=run, args=(first, True)), threading.Thread(target=run, args=(second, False))]
    threads[0].start()
    assert held.wait(10)
    threads[1].start()
    time.sleep(0.5)
    assert not finished.is_set(), 'the second call waits for the first'
    release.set()
    for thread in threads:
        thread.join(10)

    assert results == {first: 'done', second: 409 if second == 'retype' else 400}
    assert not Artifact.objects.filter(governing_prd__isnull=False).exclude(governing_prd__document_type=PRD).exists()
    assert (link(world.note) == str(world.prd.id)) == (first == 'link')


@pytest.mark.parametrize('retyped', ['note', 'brief'])
@pytest.mark.parametrize('waiting', ['supersedes', 'governingPrd', 'audited'])
def test_req06_a_call_that_waited_for_a_retype_reads_the_new_type_and_keeps_it(
        committed_lib, waiting, retyped):  # noqa: F811
    """Two real transactions: a retype is held open, and a call that names no
    type waits on the record's row until the retype commits."""
    world = _world(committed_lib)
    document = getattr(world, retyped)
    commit = Artifact.objects.get(pk=document.pk).latest_commit
    calls = {
        'supersedes': lambda: apply_metadata(document.id, actor='two', supersedes=[world.other_prd.id]),
        'governingPrd': lambda: apply_metadata(document.id, actor='two', governing_prd=world.other_prd.id),
        'audited': lambda: set_audited([AuditedDocument(document.pk, commit)])[0].audited,
    }

    with transaction.atomic():
        apply_metadata(document.id, actor='one', document_type=FEATURE, status='Draft', governing_prd=world.prd.id)
        thread, outcome = in_thread(calls[waiting])
        wait_for_a_blocked_backend()
        assert outcome == {}

    assert finish(thread, outcome) is True
    stored = record(document.id)
    assert (stored['documentType'], stored['status'], stored['governingPrd']) == (
        FEATURE, 'Audited' if waiting == 'audited' else 'Draft',
        str(world.other_prd.id if waiting == 'governingPrd' else world.prd.id))


def test_req06_an_admin_save_that_waited_keeps_what_was_set_meanwhile(committed_lib):  # noqa: F811
    """Two real transactions: the admin form is loaded with the old status and
    commit, and waits on the record's row until a change of both commits. The
    form names neither, so its save changes neither."""
    world = _world(committed_lib)
    spec = added_spec(world)
    fields = {'original_filename': 'renamed.md', 'document_type': FEATURE, 'governing_prd': str(world.prd.id)}

    with transaction.atomic():
        apply_metadata(spec.id, actor='one', status='Ready for Audit')
        Artifact.objects.filter(pk=spec.pk).update(latest_commit='f' * 40)
        thread, outcome = in_thread(lambda: world.admin.post(change_url(spec.id), fields).status_code)
        wait_for_a_blocked_backend()
        assert outcome == {}

    assert finish(thread, outcome) == 302
    stored = record(spec.id)
    assert (stored['originalFilename'], stored['status'], stored['latestCommit']) == (
        'renamed.md', 'Ready for Audit', 'f' * 40)
    assert stored['statusHistory'][-1]['newStatus'] == stored['status']


# ------------------------------------------------------------------- REQ-07

def _entries(listing: dict) -> dict[str, dict]:
    found = {a['id']: a for a in listing['artifacts']}

    def walk(entries):
        for entry in entries:
            if entry['type'] == 'directory':
                walk(entry['children'])
            elif entry['id'] is not None:
                found[entry['id']] = entry

    for repo in listing['git']:
        walk(repo['tree'])
    return found


def test_req07_the_list_carries_the_link_of_every_specification_and_of_no_other_document(world):
    spec = added_spec(world)
    Artifact.objects.filter(pk=world.note.pk).update(document_type=FEATURE)
    response = register(issue(AGENT).token, write_incoming(world, AGENT, 'spec.md'), documentType=FEATURE,
                        governingPrd=str(world.other_prd.id))
    registered = json.loads(response.content)['id']
    uploaded = upload(world.admin, content=MARKDOWN_BYTES, filename='plain.md')

    entries = _entries(world.client.get('/api/documents').json())

    assert entries[str(spec.id)]['governingPrd'] == str(world.prd.id)
    assert entries[registered]['governingPrd'] == str(world.other_prd.id)
    assert entries[str(world.note.id)]['governingPrd'] is None
    assert {i for i, e in entries.items() if 'governingPrd' in e} == {str(spec.id), registered, str(world.note.id)}
    assert {str(world.brief.id), str(world.prd.id), str(uploaded.id)} <= set(entries)


def test_req07_the_list_runs_no_query_for_each_document(world):
    def queries() -> int:
        with CaptureQueriesContext(connection) as captured:
            assert world.client.get('/api/documents').status_code == 200
        return len(captured)

    added_spec(world)
    one = queries()
    for n in range(5):
        added_spec(world, f'strategy/x/features/more-{n}.md')
    assert queries() == one


def test_req07_the_record_read_and_the_status_answer_carry_the_link_and_its_history(world):
    spec = added_spec(world)
    assert library_set(world, spec, {'governingPrd': str(world.other_prd.id)}).status_code == 200
    status = world.client.get(f'/api/documents/{spec.id}/status').json()
    stored = record(spec.id)
    for answer in (stored, status):
        assert answer['governingPrd'] == str(world.other_prd.id)
        assert [(h['previousPrd'], h['newPrd']) for h in answer['governingPrdHistory']] == [
            (None, str(world.prd.id)), (str(world.prd.id), str(world.other_prd.id))]
        assert all(set(h) == {'previousPrd', 'newPrd', 'actor', 'changedAt'} for h in answer['governingPrdHistory'])
    for answer in (record(world.brief.id), world.client.get(f'/api/documents/{world.brief.id}/status').json()):
        assert (answer['governingPrd'], answer['governingPrdHistory']) == (None, [])


# ------------------------------------------------------------------- REQ-09

def test_req09_another_callers_merge_carries_an_untyped_specification_and_its_author_types_it_in_one_call(world):
    add(world, SPEC_PATH)  # saved by one caller, whose merge has not run
    other = person('bob')

    response = merge(other, token=csrf(other))

    assert response.status_code == 200, response.content
    assert (response.json()['result'], response.json()['failed']) == ('merged', [])
    spec = record_for(SPEC_PATH)
    assert spec.document_type_id is None
    typed = status_call(spec.id, {'type': FEATURE, 'governingPrd': str(world.prd.id), 'sessionId': 's1'},
                        token=issue(AGENT).token)
    assert typed.status_code == 200
    assert link(spec) == str(world.prd.id)
