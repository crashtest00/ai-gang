"""
v8.0 Agent Document Access, piece B — the library API's people and agents:
REQ-09 (list, read, save with If-Match), REQ-11 (Core's session names the
person; CSRF follows the authentication), REQ-12's session half, REQ-04's
save check (an agent token refused with 403), REQ-23 (``GET /api/me``) and
REQ-24 (a person's status read and set), each through Core's real HTTP
routes and its real session middleware.
"""

from __future__ import annotations

import json
import uuid

from django.conf import settings as django_settings
from django.test import Client

from artifacts.models import Artifact, DocumentType
from artifacts.storage import artifact_relative_path
from tests.test_library_app_support import (
    AGENT, bearer, csrf, doc_url, git, git_ref, head, import_folder, issue, lib, merge, outbox_events, person,
    read, record_for, save,
)

__all__ = ['lib']

SPEC = b'# Spec\n\nFirst line.\n'
NOTES = b'Some notes.\n'


def _imported(env):
    import_folder(env, {'spec.md': SPEC, 'notes/n.md': NOTES})


def _stored_artifact(env, content: bytes, name: str = 'upload.txt', type_name: str | None = None) -> Artifact:
    """An uploaded artifact outside the git portion, at its id path."""
    artifact_id = uuid.uuid4()
    relative = artifact_relative_path(artifact_id)
    path = env.root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return Artifact.objects.create(id=artifact_id, file=relative, original_filename=name, uploaded_by='someone',
                                   document_type=DocumentType.objects.filter(pk=type_name).first())


# --------------------------------------------------------------------- REQ-11

def test_logged_out_the_api_is_401_naming_core_login_page(lib):
    for url in ('/api/documents', '/api/me', doc_url(git_ref('strategy/spec.md'))):
        response = Client().get(url)
        assert response.status_code == 401, url
        assert response.json()['login'] == '/django-admin/login/'


def test_a_user_without_change_artifact_gets_403(lib):
    assert person('bob', permitted=False).get('/api/documents').status_code == 403


def test_a_deactivated_account_is_refused_at_its_next_request(lib):
    client = person('carol')
    assert client.get('/api/documents').status_code == 200
    from django.contrib.auth import get_user_model
    get_user_model().objects.filter(username='carol').update(is_active=False)
    assert client.get('/api/documents').status_code == 401


def test_a_session_save_without_the_csrf_token_is_403_and_changes_nothing(lib):
    _imported(lib)
    client = person()
    etag = read(client, git_ref('strategy/spec.md'))['ETag']
    response = save(client, git_ref('strategy/spec.md'), b'changed\n', etag)
    assert response.status_code == 403
    assert (lib.tree / 'strategy' / 'spec.md').read_bytes() == SPEC


def test_a_bearer_header_does_not_spare_a_session_call_its_csrf_check(lib):
    """CSRF follows the authentication: a session call carrying an invalid
    bearer header is still checked."""
    _imported(lib)
    client = person()
    etag = read(client, git_ref('strategy/spec.md'))['ETag']
    response = save(client, git_ref('strategy/spec.md'), b'changed\n', etag, Authorization='Bearer not-a-token')
    assert response.status_code == 403
    assert (lib.tree / 'strategy' / 'spec.md').read_bytes() == SPEC


def test_a_session_cookie_altered_by_one_byte_is_401(lib):
    client = person()
    assert client.get('/api/documents').status_code == 200
    value = client.cookies[django_settings.SESSION_COOKIE_NAME].value
    client.cookies[django_settings.SESSION_COOKIE_NAME] = value[:-1] + ('a' if value[-1] != 'a' else 'b')
    assert client.get('/api/documents').status_code == 401


def test_save_and_merge_name_the_session_user_whatever_the_request_claims(lib):
    """REQ-11: user A's session, a body and a header claiming B; the merge
    commit's ``Actor:`` trailer names A."""
    _imported(lib)
    client = person('alice')
    token = csrf(client)
    etag = read(client, git_ref('strategy/spec.md'))['ETag']
    assert save(client, git_ref('strategy/spec.md'), b'actor: bob\n', etag, token=token, **{'X-Actor': 'bob'}).status_code == 200
    response = merge(client, {'actor': 'bob'}, token=token, headers={'X-Actor': 'bob'})
    assert response.status_code == 200, response.content
    assert response.json()['actor'] == 'alice'
    assert git(lib.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)', 'main').strip() == 'alice'


# --------------------------------------------------------------- REQ-04, -09

def test_an_agent_token_presented_to_the_save_is_refused_403(lib):
    _imported(lib)
    issued = issue(AGENT)
    agent = Client(enforce_csrf_checks=True)
    etag = read(person(), git_ref('strategy/spec.md'))['ETag']
    response = agent.put(doc_url(git_ref('strategy/spec.md')), data=b'agent\n', content_type='application/octet-stream',
                         headers={**bearer(issued.token), 'If-Match': etag})
    assert response.status_code == 403
    assert (lib.tree / 'strategy' / 'spec.md').read_bytes() == SPEC
    assert agent.get('/api/documents', headers=bearer(issued.token)).status_code == 403


def test_list_shows_the_git_portion_as_a_tree_and_other_artifacts_by_filename(lib):
    _imported(lib)
    uploaded = _stored_artifact(lib, b'bytes', name='diagram.png')
    body = person().get('/api/documents').json()
    (repo,) = body['git']
    assert repo['repo'] == 'library'
    (strategy,) = repo['tree']
    assert strategy['name'] == 'strategy' and strategy['type'] == 'directory'
    names = {c['name']: c for c in strategy['children']}
    assert names['notes']['type'] == 'directory'
    assert names['notes']['children'][0]['ref'] == git_ref('strategy/notes/n.md')
    assert names['spec.md']['ref'] == git_ref('strategy/spec.md')
    assert names['spec.md']['id'] == str(record_for('strategy/spec.md').id)
    assert body['artifacts'] == [{'id': str(uploaded.id), 'originalFilename': 'diagram.png', 'source': 'upload'}]


def test_a_save_writes_the_bytes_and_a_stale_etag_is_409_leaving_the_disk(lib):
    _imported(lib)
    client = person()
    token = csrf(client)
    ref = git_ref('strategy/spec.md')
    first = read(client, ref)
    assert first.content == SPEC
    response = save(client, ref, b'# Spec\n\nEdited.\n', first['ETag'], token=token)
    assert response.status_code == 200
    on_disk = lib.tree / 'strategy' / 'spec.md'
    assert on_disk.read_bytes() == b'# Spec\n\nEdited.\n'
    assert response['ETag'] == read(client, ref)['ETag']

    kept = read(client, ref)['ETag']
    on_disk.write_bytes(b'changed on disk\n')
    response = save(client, ref, b'mine\n', kept, token=token)
    assert response.status_code == 409
    assert on_disk.read_bytes() == b'changed on disk\n'


def test_two_people_save_the_same_read_the_second_gets_409(lib):
    _imported(lib)
    ref = git_ref('strategy/spec.md')
    alice, bob = person('alice'), person('bob')
    etag = read(alice, ref)['ETag']
    assert save(alice, ref, b'alice\n', etag, token=csrf(alice)).status_code == 200
    assert save(bob, ref, b'bob\n', etag, token=csrf(bob)).status_code == 409
    assert (lib.tree / 'strategy' / 'spec.md').read_bytes() == b'alice\n'


def test_a_save_of_a_gone_file_is_409_and_one_without_if_match_is_428(lib):
    _imported(lib)
    client = person()
    token = csrf(client)
    ref = git_ref('strategy/spec.md')
    etag = read(client, ref)['ETag']
    assert save(client, ref, b'x\n', None, token=token).status_code == 428
    (lib.tree / 'strategy' / 'spec.md').unlink()
    assert save(client, ref, b'x\n', etag, token=token).status_code == 409
    assert not (lib.tree / 'strategy' / 'spec.md').exists()


def test_a_registered_git_document_is_read_by_its_id_from_the_working_tree(lib):
    _imported(lib)
    client = person()
    record = record_for('strategy/spec.md')
    (lib.tree / 'strategy' / 'spec.md').write_bytes(b'working tree\n')
    assert read(client, str(record.id)).content == b'working tree\n'


def test_paths_outside_the_working_tree_or_through_a_link_are_not_served(lib, tmp_path):
    _imported(lib)
    client = person()
    secret = tmp_path / 'secret.txt'
    secret.write_bytes(b'secret')
    (lib.tree / 'strategy' / 'link.md').symlink_to(secret)
    for ref in (git_ref('strategy/link.md'), git_ref('strategy/../../secret.txt'), git_ref('.git'),
                'git/nosuchrepo/a.md', 'git/library'):
        assert read(client, ref).status_code == 404, ref
    etag = '"' + '0' * 64 + '"'
    assert save(client, git_ref('strategy/link.md'), b'x', etag, token=csrf(client)).status_code == 404
    assert secret.read_bytes() == b'secret'


# ----------------------------------------------------- REQ-18 (outside git)

def test_a_save_outside_the_git_portion_is_announced_at_once_with_no_commit(lib):
    artifact = _stored_artifact(lib, b'v1\n')
    before = artifact.updated_at
    client = person()
    etag = read(client, str(artifact.id))['ETag']
    response = save(client, str(artifact.id), b'v2\n', etag, token=csrf(client))
    assert response.status_code == 200
    assert (lib.root / artifact.path).read_bytes() == b'v2\n'
    artifact.refresh_from_db()
    assert artifact.updated_at > before
    assert artifact.latest_commit is None
    assert artifact.uploaded_by == 'someone'
    (event,) = outbox_events(artifact.id)
    assert event['action'] == 'replaced'


# --------------------------------------------------------------------- REQ-23

def test_me_names_the_session_user_and_returns_a_working_csrf_token(lib):
    _imported(lib)
    client = person('alice')
    first = client.get('/api/me').json()
    assert first['username'] == 'alice'
    ref = git_ref('strategy/spec.md')
    etag = read(client, ref)['ETag']
    assert save(client, ref, b'one\n', etag, token=first['csrfToken']).status_code == 200

    # A request whose body names another person changes nothing.
    artifact = record_for('strategy/spec.md')
    client.post(f'/api/documents/{artifact.id}/status', data='{"status": "Draft", "actor": "bob"}',
                content_type='application/json', headers={'X-CSRFToken': first['csrfToken']})
    again = client.get('/api/me').json()
    assert again['username'] == 'alice'
    # The token read before that request still works (its secret is unchanged).
    etag = read(client, ref)['ETag']
    assert save(client, ref, b'two\n', etag, token=first['csrfToken']).status_code == 200


# --------------------------------------------------------------- REQ-12, -24

def _status(client, artifact_id, body, token=None):
    headers = {'X-CSRFToken': token} if token else {}
    return client.post(f'/api/documents/{artifact_id}/status', data=json.dumps(body),
                       content_type='application/json', headers=headers)


def test_a_person_sets_and_reads_a_status_recorded_as_the_session_user(lib):
    _imported(lib)
    artifact = record_for('strategy/spec.md')
    Artifact.objects.filter(pk=artifact.pk).update(document_type='Feature Specification')
    client = person('dana')
    response = _status(client, artifact.id, {'status': 'Draft', 'actor': 'alice'}, csrf(client))
    assert response.status_code == 200, response.content
    body = client.get(f'/api/documents/{artifact.id}/status').json()
    assert body['status'] == 'Draft' and body['documentType'] == 'Feature Specification'
    assert body['statusHistory'][-1]['actor'] == 'dana'
    assert body['statusHistory'][-1]['previousStatus'] is None


def test_a_status_set_without_a_session_or_token_is_401_and_changes_nothing(lib):
    _imported(lib)
    artifact = record_for('strategy/spec.md')
    Artifact.objects.filter(pk=artifact.pk).update(document_type='Feature Specification')
    response = _status(Client(enforce_csrf_checks=True), artifact.id, {'status': 'Draft', 'actor': 'alice'})
    assert response.status_code == 401
    artifact.refresh_from_db()
    assert artifact.status is None and not artifact.status_changes.exists()


def test_a_session_status_set_without_csrf_is_403(lib):
    _imported(lib)
    artifact = record_for('strategy/spec.md')
    Artifact.objects.filter(pk=artifact.pk).update(document_type='Feature Specification')
    assert _status(person(), artifact.id, {'status': 'Draft'}).status_code == 403
    artifact.refresh_from_db()
    assert artifact.status is None


def test_core_refuses_a_status_on_a_build_brief_or_an_untyped_document(lib):
    _imported(lib)
    brief = record_for('strategy/spec.md')
    Artifact.objects.filter(pk=brief.pk).update(document_type='Build Brief')
    untyped = record_for('strategy/notes/n.md')
    client = person()
    token = csrf(client)
    for artifact in (brief, untyped):
        response = _status(client, artifact.id, {'status': 'Draft'}, token)
        assert response.status_code == 400
        # Definition Work Tracking REQ-09: `error` is the code; the reason is `message`.
        assert response.json()['error'] == 'no-statuses-for-type'
        assert 'specification type' in response.json()['message']
        artifact.refresh_from_db()
        assert artifact.status is None
    assert _status(client, brief.id, {'status': 'Ready for Audti'}, token).status_code == 400


def test_editing_and_merging_a_document_never_changes_its_status(lib):
    _imported(lib)
    artifact = record_for('strategy/spec.md')
    Artifact.objects.filter(pk=artifact.pk).update(document_type='Feature Specification')
    client = person()
    token = csrf(client)
    assert _status(client, artifact.id, {'status': 'Ready for Audit'}, token).status_code == 200
    ref = git_ref('strategy/spec.md')
    assert save(client, ref, b'# Spec\n\nRewritten.\n', read(client, ref)['ETag'], token=token).status_code == 200
    assert merge(client, token=token).json()['result'] == 'merged'
    body = client.get(f'/api/documents/{artifact.id}/status').json()
    assert body['status'] == 'Ready for Audit'
    artifact.refresh_from_db()
    assert artifact.latest_commit == head(lib)
