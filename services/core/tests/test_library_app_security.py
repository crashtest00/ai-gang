"""
v8.0 Agent Document Access, the library's privileged boundary: Core's ``api``
runs as root, and the PM Agents container writes the library's working tree
(``library-work``) and the artifact volume (``artifact-data``). Each test
plays the agent's part on the filesystem and drives Core through its real
path: the merge and the person's save and read through Core's ``/api``,
``GET /artifacts/<id>`` through Core's URLconf, the librarian through its
running subscriber, and ``prepare_library_volumes`` through its command.

- Core's git never reads the working tree's ``.git`` and runs no fsmonitor
  (REQ-02, REQ-16; doc-vs-code audit row 25).
- The merge refuses to turn a file or directory on ``main`` into a link
  (REQ-17, REQ-18; row 26).
- A person's save and read follow no link at any directory, even one
  swapped in after ``resolve``'s check (REQ-09; row 30).
- Every ``/api`` request with neither a session nor a token is 401 (REQ-11;
  row 31).
- Core's reads of the artifact volume refuse links, and
  ``prepare_library_volumes`` never changes a link's target (REQ-01, REQ-07,
  §4 Security; row 16's decision).
"""

from __future__ import annotations

import io
import os
import stat
import uuid

import pytest
from django.core.management import call_command
from django.test import Client

from artifacts.management.commands import prepare_library_volumes
from library import documents
from tests.artifacts_support import MARKDOWN_BYTES, admin_client, stored_path, upload
from tests.librarian_support import files_in, librarian_env, make_repo, request_delivery, seed_artifact
from tests.test_library_app_support import (
    csrf, git, git_ref, head, import_folder, lib, merge, outbox_events, person, read, record_for, save,
)

__all__ = ['lib', 'librarian_env']

A = b'# A\n\nline one\n'
B = b'# B\n'
C = b'# C\n'
SECRET = b'SECRET-outside-the-library\n'


def _three(env):
    return import_folder(env, {'a.md': A, 'b.md': B, 'sub/c.md': C})


def _merge_as(client):
    return merge(client, token=csrf(client))


def _hook(env, name: str = 'hook.sh'):
    """An fsmonitor program that leaves a marker when anything runs it."""
    marker = env.tmp / f'{name}.ran'
    hook = env.tmp / name
    hook.write_text(f'#!/bin/sh\nid > {marker}\nexit 1\n')
    hook.chmod(0o755)
    return hook, marker


# ------------------------------------------------------------------ row 25

def test_the_merge_never_reads_the_working_trees_git_file(lib, monkeypatch):
    """An agent rewrites the working tree's ``.git`` file to point at a git
    directory of its own whose config names an fsmonitor program. Git's own
    switch makes every repository look foreign, as the agent's is to root."""
    _three(lib)
    hook, marker = _hook(lib)
    agent_repo = lib.tmp / 'agent-repo'
    git(lib.tmp, 'init', '-q', str(agent_repo))
    git(agent_repo, 'config', 'core.fsmonitor', str(hook))
    (lib.tree / '.git').write_text(f'gitdir: {agent_repo / ".git"}\n')
    monkeypatch.setenv('GIT_TEST_ASSUME_DIFFERENT_OWNER', '1')
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'edited\n')
    (lib.tree / 'strategy' / 'new.md').write_bytes(b'# New\n')

    body = _merge_as(person()).json()
    again = _merge_as(person('bob')).json()
    monkeypatch.delenv('GIT_TEST_ASSUME_DIFFERENT_OWNER')  # for this test's own git calls below

    assert body['result'] == 'merged', body
    assert again['result'] == 'nothing to merge', again
    assert not marker.exists()
    assert git(lib.main, 'show', 'main:strategy/a.md') == (A + b'edited\n').decode().strip()
    assert git(lib.main, 'show', 'main:strategy/new.md') == '# New'
    assert git(lib.main, 'rev-parse', 'work') == head(lib) == body['commit']
    assert record_for('strategy/new.md') is not None


def test_the_merge_runs_no_fsmonitor_of_a_repository_nested_in_the_working_tree(lib):
    """The same program, named by a repository the agent nests in the
    working tree: the second merge's ``git add`` looks inside it."""
    _three(lib)
    hook, marker = _hook(lib)
    nested = lib.tree / 'strategy' / 'nested'
    git(lib.tree / 'strategy', 'init', '-q', 'nested')
    (nested / 'n.md').write_bytes(b'n\n')
    git(nested, 'add', 'n.md')
    git(nested, 'commit', '-q', '-m', 'n')
    git(nested, 'config', 'core.fsmonitor', str(hook))
    assert _merge_as(person()).json()['result'] == 'merged'
    (nested / 'n.md').write_bytes(b'n changed\n')
    (lib.tree / 'strategy' / 'b.md').write_bytes(B + b'edited\n')

    body = _merge_as(person('bob')).json()

    assert body['result'] == 'merged', body
    assert not marker.exists()
    assert git(lib.main, 'show', 'main:strategy/b.md') == (B + b'edited\n').decode().strip()


# ------------------------------------------------------------------ row 26

def _refused_and_unchanged(env, response, paths, records):
    assert response.status_code == 400, response.content
    assert response.json()['paths'] == paths
    for record, events, commit in records:
        record.refresh_from_db()
        assert outbox_events(record.id) == events
        assert record.latest_commit == commit


def test_a_registered_file_replaced_by_a_link_is_refused_by_the_merge(lib):
    _three(lib)
    secret = lib.tmp / 'secret.txt'
    secret.write_bytes(SECRET)
    record = record_for('strategy/a.md')
    events = outbox_events(record.id)
    main_before = head(lib)
    (lib.tree / 'strategy' / 'a.md').unlink()
    (lib.tree / 'strategy' / 'a.md').symlink_to(secret)

    response = _merge_as(person())

    _refused_and_unchanged(lib, response, ['strategy/a.md'], [(record, events, main_before)])
    assert head(lib) == main_before
    assert not os.path.islink(lib.main / 'strategy' / 'a.md')
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A
    served = Client().get(f'/artifacts/{record.id}')
    assert served.status_code == 200 and b''.join(served.streaming_content) == A


def test_a_directory_replaced_by_a_link_is_refused_by_the_merge(lib):
    _three(lib)
    outside = lib.tmp / 'outside'
    outside.mkdir()
    (outside / 'c.md').write_bytes(SECRET)
    record = record_for('strategy/sub/c.md')
    events = outbox_events(record.id)
    main_before = head(lib)
    (lib.tree / 'strategy' / 'sub' / 'c.md').unlink()
    (lib.tree / 'strategy' / 'sub').rmdir()
    (lib.tree / 'strategy' / 'sub').symlink_to(outside, target_is_directory=True)

    response = _merge_as(person())

    _refused_and_unchanged(lib, response, ['strategy/sub'], [(record, events, main_before)])
    assert head(lib) == main_before
    assert (lib.main / 'strategy' / 'sub' / 'c.md').read_bytes() == C


# ------------------------------------------------------------------ row 30

def _swap_parent_after_resolve(monkeypatch, directory, outside):
    """The seam between ``resolve``'s real-path check and the open: as soon
    as ``resolve`` returns, ``directory`` is moved aside and a link to
    ``outside`` put in its place, as an agent racing the request would."""
    real_resolve = documents.resolve

    def resolve_then_swap(ref):
        document = real_resolve(ref)
        os.rename(directory, f'{directory}-moved')
        os.symlink(outside, directory, target_is_directory=True)
        return document

    monkeypatch.setattr(documents, 'resolve', resolve_then_swap)


def _undo_swap(directory):
    os.unlink(directory)
    os.rename(f'{directory}-moved', directory)


def _outside_with(env, name: str, content: bytes):
    outside = env.tmp / 'outside'
    outside.mkdir(exist_ok=True)
    (outside / name).write_bytes(content)
    return outside


def test_a_git_portion_parent_swapped_for_a_link_after_resolve_is_not_followed(lib, monkeypatch):
    _three(lib)
    client = person()
    token = csrf(client)
    ref = git_ref('strategy/a.md')
    etag = read(client, ref)['ETag']
    outside = _outside_with(lib, 'a.md', SECRET)
    directory = str(lib.tree / 'strategy')

    _swap_parent_after_resolve(monkeypatch, directory, outside)
    response = read(client, ref)
    assert response.status_code == 404
    assert SECRET not in response.content
    _undo_swap(directory)

    (outside / 'a.md').write_bytes(A)  # the same bytes, so the If-Match check would pass there
    response = save(client, ref, b'written through the link\n', etag, token=token)
    assert response.status_code == 409
    assert (outside / 'a.md').read_bytes() == A
    _undo_swap(directory)
    assert (lib.tree / 'strategy' / 'a.md').read_bytes() == A


def test_an_artifact_shard_swapped_for_a_link_after_resolve_is_not_followed(lib, monkeypatch):
    artifact = upload(admin_client(), content=MARKDOWN_BYTES, filename='spec.md')
    client = person()
    token = csrf(client)
    etag = read(client, str(artifact.id))['ETag']
    stored = stored_path(lib, artifact)
    outside = _outside_with(lib, stored.name, SECRET)
    directory = str(stored.parent)

    _swap_parent_after_resolve(monkeypatch, directory, outside)
    response = read(client, str(artifact.id))
    assert response.status_code == 404
    assert SECRET not in response.content
    _undo_swap(directory)

    (outside / stored.name).write_bytes(MARKDOWN_BYTES)
    response = save(client, str(artifact.id), b'written through the link\n', etag, token=token)
    assert response.status_code == 409
    assert (outside / stored.name).read_bytes() == MARKDOWN_BYTES
    _undo_swap(directory)
    assert stored.read_bytes() == MARKDOWN_BYTES


# ------------------------------------------------------------------ row 31

@pytest.mark.parametrize('method, path', [
    ('delete', '/api/me'),
    ('post', '/api/me'),
    ('post', '/api/documents'),
    ('delete', '/api/merge'),
    ('get', '/api/merge'),
    ('patch', f'/api/documents/{uuid.uuid4()}/status'),
    ('get', '/api/x'),
    ('post', '/api/no/such/route'),
    ('get', '/api'),
    ('get', '/api/'),
])
def test_every_api_request_with_neither_credential_is_401(lib, method, path):
    response = getattr(Client(), method)(path)
    assert response.status_code == 401, (method, path, response.status_code)
    assert response.json()['login']


def test_an_unknown_api_path_or_method_is_answered_only_after_authentication(lib):
    client = person()
    token = csrf(client)
    assert client.get('/api/x').status_code == 404
    assert client.delete('/api/me', headers={'X-CSRFToken': token}).status_code == 405
    assert client.delete('/api/me').status_code == 403  # a session's state-changing call carries the CSRF token
    assert person('nobody', permitted=False).get('/api/x').status_code == 403


# ------------------------------------------------------------------ row 16

def test_get_artifact_refuses_a_stored_file_swapped_for_a_link(lib):
    artifact = upload(admin_client(), content=MARKDOWN_BYTES, filename='spec.md')
    stored = stored_path(lib, artifact)
    secret = lib.tmp / 'secret.txt'
    secret.write_bytes(SECRET)
    assert b''.join(Client().get(f'/artifacts/{artifact.id}').streaming_content) == MARKDOWN_BYTES

    stored.unlink()
    stored.symlink_to(secret)
    response = Client().get(f'/artifacts/{artifact.id}')

    assert response.status_code == 404
    assert SECRET not in response.content


def test_get_artifact_refuses_a_shard_directory_swapped_for_a_link(lib):
    artifact = upload(admin_client(), content=MARKDOWN_BYTES, filename='spec.md')
    stored = stored_path(lib, artifact)
    outside = _outside_with(lib, stored.name, SECRET)
    os.rename(stored.parent, lib.tmp / 'shard-moved')
    stored.parent.symlink_to(outside, target_is_directory=True)

    response = Client().get(f'/artifacts/{artifact.id}')

    assert response.status_code == 404
    assert SECRET not in response.content


def test_the_librarian_does_not_deliver_a_stored_file_swapped_for_a_link(librarian_env):
    from librarian.failures import COPY_FAILED

    artifact = seed_artifact(b'-a mockup-')
    repo = make_repo(librarian_env, 'hello-web')
    secret = librarian_env.artifact_root.parent / 'secret.txt'
    secret.write_bytes(SECRET)
    stored = librarian_env.artifact_root / str(artifact.id)[:2] / str(artifact.id)
    stored.unlink()
    stored.symlink_to(secret)
    before = files_in(repo)

    response = request_delivery(librarian_env, artifact_id=artifact.id, destination_repo='hello-web',
                                requested_path='mockup.png')

    assert response['payload']['reason'] == COPY_FAILED, response['payload']
    assert files_in(repo) == before


def _prepare(monkeypatch, work_root):
    monkeypatch.setenv('LIBRARY_GID', str(os.getgid()))
    monkeypatch.setenv('LIBRARY_WORK_ROOT', str(work_root))
    call_command('prepare_library_volumes', stdout=io.StringIO())


def _mode(path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)


def test_prepare_library_volumes_never_changes_a_links_target(lib, monkeypatch):
    outside_file = lib.tmp / 'outside-file'
    outside_file.write_bytes(SECRET)
    outside_file.chmod(0o600)
    outside_dir = lib.tmp / 'outside-dir'
    outside_dir.mkdir()
    outside_dir.chmod(0o700)
    shard = lib.root / 'ab'
    shard.mkdir()
    (shard / 'file-link').symlink_to(outside_file)
    (shard / 'dir-link').symlink_to(outside_dir, target_is_directory=True)
    (lib.root / 'cd').symlink_to(outside_dir, target_is_directory=True)

    _prepare(monkeypatch, lib.work)

    assert _mode(outside_file) == 0o600 and _mode(outside_dir) == 0o700
    assert _mode(shard) == 0o2775


def test_prepare_library_volumes_never_changes_the_target_of_a_link_swapped_in_mid_walk(lib, monkeypatch):
    """The race ``lstat`` then ``chmod`` loses: the entry is a regular file
    when the walk lists it and a link by the time it is opened."""
    outside_file = lib.tmp / 'outside-file'
    outside_file.write_bytes(SECRET)
    outside_file.chmod(0o600)
    shard = lib.root / 'ef'
    shard.mkdir()
    victim = shard / 'ef000000-0000-0000-0000-000000000000'
    victim.write_bytes(b'stored')
    victim.chmod(0o644)
    real_open = os.open
    swapped = []

    def open_after_swap(path, flags, mode=0o777, *, dir_fd=None):
        if dir_fd is not None and path == victim.name and not swapped:
            victim.unlink()
            victim.symlink_to(outside_file)
            swapped.append(path)
        return real_open(path, flags, mode, dir_fd=dir_fd)

    monkeypatch.setattr(prepare_library_volumes.os, 'open', open_after_swap)
    _prepare(monkeypatch, lib.work)

    assert swapped
    assert _mode(outside_file) == 0o600
    assert os.path.islink(victim)
