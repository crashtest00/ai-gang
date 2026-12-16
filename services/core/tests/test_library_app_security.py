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
