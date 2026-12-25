"""
v8.0 Agent Document Access REQ-05 (a file an agent writes becomes an
artifact by registration), REQ-06 (registration refuses what it cannot
safely register), REQ-07 (an in-place edit is not announced) and REQ-08 (an
agent without a credential or scope cannot register), through
``POST /artifacts/register`` with a real bearer token.
"""

from __future__ import annotations

import json
import os
import stat

from django.test import Client

from artifacts.models import Artifact
from tests.artifacts_support import drain_outbox, read_events
from tests.test_library_access_support import (  # noqa: F401 - fixtures
    AGENT, OTHER_AGENT, REGISTER_URL, agent_client, bearer, committed_library_env, issue, library_env, new_prd,
    read_bytes, record, register, write_incoming,
)

NOTE = b'# Refinement note\n\nWritten by an agent.\n'


def _ids():
    return set(Artifact.objects.values_list('id', flat=True))


# --------------------------------------------------------------------- REQ-05

def test_registration_moves_the_file_to_its_id_path_and_records_the_agent(library_env):
    issued = issue(AGENT)
    path = write_incoming(library_env, AGENT, 'x.md', NOTE)

    response = register(issued.token, path, session_id='s-42', original_filename='x.md')

    assert response.status_code == 201
    body = json.loads(response.content)
    artifact = Artifact.objects.get(pk=body['id'])
    assert body == {'id': str(artifact.id), 'path': f'{str(artifact.id)[:2]}/{artifact.id}',
                    'uploadedBy': f'{AGENT}:s-42'}
    assert artifact.source == 'agent' and artifact.original_filename == 'x.md'
    assert (library_env.root / body['path']).read_bytes() == NOTE
    assert not (library_env.root / path).exists()
    assert read_bytes(artifact.id) == NOTE
    rec = record(artifact.id)
    assert (rec['uploadedBy'], rec['source'], rec['documentType']) == (f'{AGENT}:s-42', 'agent', None)


def test_registration_announces_the_artifact_created(committed_library_env):
    issued = issue(AGENT)

    body = json.loads(register(issued.token, write_incoming(committed_library_env, AGENT, 'x.md')).content)

    events = [e['payload'] for e in read_events(committed_library_env)]
    assert [(e['eventType'], e['artifactId'], e['action'], e['actor'], e['path']) for e in events] == [
        ('artifact.uploaded', body['id'], 'created', f'{AGENT}:s1', body['path'])]


def test_a_file_placed_with_no_call_has_no_record(library_env):
    issue(AGENT)
    write_incoming(library_env, AGENT, 'unannounced.md')
    (library_env.root / 'ab').mkdir()
    (library_env.root / 'ab' / 'abcdef').write_bytes(b'by other means')

    assert Artifact.objects.count() == 0


def test_a_valid_document_type_is_recorded(library_env):
    issued = issue(AGENT)

    response = register(issued.token, write_incoming(library_env, AGENT, 'spec.md'),
                        documentType='Feature Specification', governingPrd=new_prd())

    assert response.status_code == 201
    assert record(json.loads(response.content)['id'])['documentType'] == 'Feature Specification'


def test_an_invalid_document_type_is_refused_400_with_no_record_and_no_event(committed_library_env):
    issued = issue(AGENT)
    path = write_incoming(committed_library_env, AGENT, 'memo.md')

    response = register(issued.token, path, documentType='Memo')

    assert response.status_code == 400
    assert Artifact.objects.count() == 0
    assert read_events(committed_library_env) == []
    assert (committed_library_env.root / path).exists()


def test_a_document_registered_without_a_type_is_untyped(library_env):
    issued = issue(AGENT)
    response = register(issued.token, write_incoming(library_env, AGENT, 'x.md'))
    assert record(json.loads(response.content)['id'])['documentType'] is None


def test_a_body_naming_an_actor_is_registered_under_the_credential(library_env):
    """REQ-12: an ``actor`` in a call is ignored."""
    issued = issue(AGENT)

    response = register(issued.token, write_incoming(library_env, AGENT, 'x.md'), actor='alice')

    assert response.status_code == 201
    assert json.loads(response.content)['uploadedBy'] == f'{AGENT}:s1'


def test_the_registered_file_is_group_writable_for_the_pm_agents_user(library_env):
    issued = issue(AGENT)
    old_umask = os.umask(0o077)  # the shard's mode must not depend on the process umask
    try:
        body = json.loads(register(issued.token, write_incoming(library_env, AGENT, 'x.md')).content)
    finally:
        os.umask(old_umask)
    stored = library_env.root / body['path']
    assert stat.S_IMODE(os.stat(stored).st_mode) == 0o664
    assert stat.S_IMODE(os.stat(stored.parent).st_mode) & 0o775 == 0o775


def test_malformed_bodies_are_refused_400(library_env):
    issued = issue(AGENT)
    path = write_incoming(library_env, AGENT, 'x.md')
    client = agent_client()
    for body in ('not json', '[]', json.dumps({'originalFilename': 'x.md', 'sessionId': 's1'}),
                 json.dumps({'incomingPath': path, 'originalFilename': 'x.md'}),
                 json.dumps({'incomingPath': path, 'originalFilename': 'x.md', 'sessionId': ''}),
                 json.dumps({'incomingPath': path, 'originalFilename': 'x.md', 'sessionId': 's1', 'colour': 'red'}),
                 json.dumps({'incomingPath': path, 'originalFilename': 'x.md', 'sessionId': 's1', 'documentType': 3})):
        response = client.post(REGISTER_URL, data=body, content_type='application/json', headers=bearer(issued.token))
        assert response.status_code == 400, body
    assert Artifact.objects.count() == 0
    assert (library_env.root / path).exists()


# --------------------------------------------------------------------- REQ-06

def test_unsafe_paths_are_refused_400_and_create_nothing(library_env):
    issued = issue(AGENT)
    incoming = library_env.root / '_incoming' / AGENT
    write_incoming(library_env, OTHER_AGENT, 'x.md')
    write_incoming(library_env, AGENT, 'real.md')
    (incoming / 'link.md').symlink_to(incoming / 'real.md')
    (incoming / 'escape.md').symlink_to('/etc/passwd')
    (incoming / 'folder').mkdir()
    (library_env.root / '_incoming' / 'linkdir').symlink_to(incoming)

    cases = {
        '../../etc/passwd': 'outside',
        '/etc/passwd': 'must be a path under',
        f'_incoming/{AGENT}/../../etc/passwd': 'outside',
        f'_incoming/{OTHER_AGENT}/x.md': "another agent's",
        f'_incoming/{AGENT}/../{OTHER_AGENT}/x.md': "another agent's",
        f'_incoming/{AGENT}/link.md': 'symbolic link',
        f'_incoming/{AGENT}/escape.md': 'symbolic link',
        f'_incoming/{AGENT}/folder': 'directory',
        f'_incoming/{AGENT}': 'directory',
        '_incoming/linkdir/real.md': "another agent's",
    }
    for path, reason in cases.items():
        response = register(issued.token, path)
        assert response.status_code == 400, path
        assert reason in json.loads(response.content)['error'], (path, response.content)

    assert Artifact.objects.count() == 0
    assert (incoming / 'real.md').exists() and (library_env.root / '_incoming' / OTHER_AGENT / 'x.md').exists()


def test_a_path_naming_no_file_is_404(library_env):
    issued = issue(AGENT)
    response = register(issued.token, f'_incoming/{AGENT}/never-written.md')
    assert response.status_code == 404
    assert json.loads(response.content)['error'] == 'incoming file not found'


def test_a_replayed_registration_is_404_and_creates_no_second_record(library_env):
    issued = issue(AGENT)
    path = write_incoming(library_env, AGENT, 'x.md')
    assert register(issued.token, path).status_code == 201

    replay = register(issued.token, path)

    assert replay.status_code == 404
    assert json.loads(replay.content)['error'] == 'incoming file not found'
    assert Artifact.objects.count() == 1


def test_a_call_without_a_valid_bearer_token_is_401(library_env):
    """REQ-06, and REQ-08's first clause: a project container's agent holds
    no library credential, so its call carries none."""
    issue(AGENT)
    path = write_incoming(library_env, AGENT, 'x.md')
    body = json.dumps({'incomingPath': path, 'originalFilename': 'x.md', 'sessionId': 's1'})

    for headers in ({}, bearer('forged-token'), {'Authorization': 'Basic dXNlcjpwYXNz'}):
        response = Client(enforce_csrf_checks=True).post(REGISTER_URL, data=body, content_type='application/json',
                                                         headers=headers)
        assert response.status_code == 401, headers
    assert Artifact.objects.count() == 0


def test_a_person_session_does_not_register(library_env):
    """The file's directory and the actor are an agent's; a session names no
    agent, so a logged-in person's call is the unauthenticated 401."""
    from tests.artifacts_support import admin_client

    path = write_incoming(library_env, AGENT, 'x.md')
    response = admin_client().post(REGISTER_URL, data=json.dumps(
        {'incomingPath': path, 'originalFilename': 'x.md', 'sessionId': 's1'}), content_type='application/json')

    assert response.status_code == 401
    assert Artifact.objects.count() == 0


# --------------------------------------------------------------------- REQ-07

def test_an_in_place_edit_is_served_at_once_and_announced_never(committed_library_env):
    """Core's half of REQ-07: the edit reaches the bytes Core serves, the
    recorded ``updatedAt`` does not move, and no event is written, so the
    derived record follows only at the sweep."""
    issued = issue(AGENT)
    body = json.loads(register(issued.token, write_incoming(committed_library_env, AGENT, 'x.md', NOTE)).content)
    before = record(body['id'])
    drain_outbox(committed_library_env.redis)
    published = committed_library_env.redis.xlen('vertair:artifacts:events')

    (committed_library_env.root / body['path']).write_bytes(NOTE + b'\nA distinctive heron phrase.\n')

    assert read_bytes(body['id']).endswith(b'A distinctive heron phrase.\n')
    assert record(body['id'])['updatedAt'] == before['updatedAt']
    drain_outbox(committed_library_env.redis)
    assert committed_library_env.redis.xlen('vertair:artifacts:events') == published
