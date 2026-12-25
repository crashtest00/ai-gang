"""
v8.0 Agent Document Access, piece B — the library's git portion against a
real git repository in a temporary directory: REQ-13 (one repository,
``main`` and ``work``), REQ-14 (``library_import``), REQ-15 (a save never
touches ``main``), REQ-16 (Merge to ``main``, its lock, its conflicts),
REQ-17 (a merge registers what it added), REQ-18 (a change is announced),
REQ-19 (``library_reconcile``, and a merge whose database write failed).

Every merge and save goes through Core's real ``/api`` routes; the import
and the reconcile pass through their real management commands.
"""

from __future__ import annotations

import json
import os
import stat
import threading
import time

import pytest
from django.db import DatabaseError, connection
from django.test import Client

from artifacts.models import Artifact, LibraryCredential
from library import announce, gitrepo
from tests.artifacts_support import read_events
from tests.test_library_access_support import new_prd, read_bytes, record
from tests.test_library_app_support import (
    AGENT, bearer, committed_lib, csrf, git, git_ref, head, import_folder, issue, lib, merge, outbox_events,
    person, read, reconcile, record_for, save,
)

__all__ = ['committed_lib', 'lib']

A = b'# A\n\nline one\nline two\n'
B = b'# B\n\nbody\n'
C = b'# C\n'


def _three(env):
    return import_folder(env, {'a.md': A, 'b.md': B, 'sub/c.md': C})


def _merge_as(client, body=None):
    response = merge(client, body, token=csrf(client))
    assert response.status_code in (200, 400, 409), response.content
    return response


def _host_commit(env, path: str, content: bytes, message: str = 'host edit') -> str:
    """A commit made directly on ``main``, by other means than Core's
    merge (``git commit`` on the host)."""
    target = env.main / path
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(content)
    git(env.main, 'add', path)
    git(env.main, 'commit', '-q', '-m', message)
    return head(env)


# --------------------------------------------------------------------- REQ-14

def test_import_commits_the_folder_once_and_registers_each_file(lib):
    output = _three(lib)
    listing_at = output.index('will register 3 file(s)')
    assert all(output.index(f'  git/library/strategy/{p}') > listing_at for p in ('a.md', 'b.md', 'sub/c.md'))
    assert git(lib.main, 'rev-list', '--count', 'main') == '1'
    commit = head(lib)
    assert git(lib.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)').strip() == 'library-import'
    assert sorted(git(lib.main, 'ls-tree', '-r', '--name-only', 'main').split()) == [
        'strategy/a.md', 'strategy/b.md', 'strategy/sub/c.md']
    for path, content in (('strategy/a.md', A), ('strategy/b.md', B), ('strategy/sub/c.md', C)):
        artifact = record_for(path)
        assert artifact.source == 'git' and artifact.latest_commit == commit
        assert artifact.uploaded_by == 'library-import'
        assert read_bytes(artifact.id) == content
        assert [e['action'] for e in outbox_events(artifact.id)] == ['created']

    _three(lib)
    assert git(lib.main, 'rev-list', '--count', 'main') == '1'
    assert Artifact.objects.filter(source='git').count() == 3


@pytest.fixture
def one_project(settings, tmp_path):
    """The registry names one project, ``acme``; none is named ``library``."""
    from workitems import registry
    (tmp_path / 'projects.json').write_text(json.dumps({'projects': [
        {'name': 'acme', 'jiraProjectKey': 'AC', 'agents': []}]}))
    original = settings.PROJECTS_CONFIG_PATH
    settings.PROJECTS_CONFIG_PATH = str(tmp_path / 'projects.json')
    registry.load(force=True)
    yield
    settings.PROJECTS_CONFIG_PATH = original
    registry.load(force=True)


NO_PROJECT = 'will belong to no project'


def test_import_into_a_repository_no_project_is_named_says_so_first_and_goes_on(lib, one_project):
    output = _three(lib)
    line = next(line for line in output.splitlines() if NO_PROJECT in line)
    assert 'library' in line and '--repo' in line
    assert output.index(NO_PROJECT) < output.index('will register 3 file(s)')
    assert record_for('strategy/a.md') is not None


def test_import_into_a_registered_project_s_repository_does_not_say_so(lib, one_project):
    from django.core.management import call_command
    import io
    source = lib.tmp / 'acme-source'
    source.mkdir()
    (source / 'a.md').write_bytes(A)
    out = io.StringIO()
    call_command('library_import', '--folder', 'strategy/', '--from', str(source), '--repo', 'acme', stdout=out)
    output = out.getvalue()
    assert 'will register 1 file(s) in acme' in output
    assert NO_PROJECT not in output


# --------------------------------------------------------------------- REQ-13

def test_the_repository_has_main_and_work_and_nothing_else(lib):
    _three(lib)
    assert gitrepo.Repo('library').branches() == ['main', 'work']
    assert git(lib.tree, 'rev-parse', '--abbrev-ref', 'HEAD') == 'work'
    assert git(lib.tree, 'rev-parse', 'HEAD') == head(lib)
    assert (lib.tree / 'strategy' / 'a.md').read_bytes() == A


def test_an_unmerged_save_is_not_what_core_serves(lib):
    """A saved, unmerged file has no record; a registered one reads
    ``main``'s bytes."""
    _three(lib)
    client = person()
    token = csrf(client)
    artifact = record_for('strategy/a.md')
    assert save(client, git_ref('strategy/a.md'), b'saved\n', read(client, git_ref('strategy/a.md'))['ETag'],
                token=token).status_code == 200
    assert read_bytes(artifact.id) == A
    (lib.tree / 'strategy' / 'new.md').write_bytes(b'new\n')
    assert record_for('strategy/new.md') is None


# --------------------------------------------------------------------- REQ-15

def test_a_save_changes_the_working_tree_and_never_main(lib):
    _three(lib)
    artifact = record_for('strategy/a.md')
    before = record(artifact.id)
    main_before = head(lib)
    events_before = len(outbox_events())
    client = person()
    ref = git_ref('strategy/a.md')
    assert save(client, ref, b'# A\n\nsaved\n', read(client, ref)['ETag'], token=csrf(client)).status_code == 200
    assert (lib.tree / 'strategy' / 'a.md').read_bytes() == b'# A\n\nsaved\n'
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A
    assert read_bytes(artifact.id) == A
    assert record(artifact.id)['updatedAt'] == before['updatedAt']
    assert head(lib) == main_before
    assert len(outbox_events()) == events_before


# --------------------------------------------------------------- REQ-16, -17

def test_one_merge_squashes_two_edits_and_an_addition(lib):
    _three(lib)
    client = person('alice')
    token = csrf(client)
    for path in ('strategy/a.md', 'strategy/b.md'):
        ref = git_ref(path)
        assert save(client, ref, read(client, ref).content + b'edited\n', read(client, ref)['ETag'],
                    token=token).status_code == 200
    (lib.tree / 'strategy' / 'new.md').write_bytes(b'# New\n')  # an agent writes through its mount
    main_before = head(lib)

    response = merge(client, token=token)
    body = response.json()
    assert response.status_code == 200 and body['result'] == 'merged' and body['coreNotified'] == 'yes'
    assert git(lib.main, 'rev-list', '--count', f'{main_before}..main') == '1'
    assert git(lib.main, 'rev-list', '--parents', '-1', 'main').split()[1:] == [main_before]
    assert git(lib.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)').strip() == 'alice'
    assert head(lib) == body['commit']
    assert head(lib, 'work') == head(lib)
    assert git(lib.tree, 'status', '--porcelain') == ''
    assert (lib.main / 'strategy' / 'new.md').read_bytes() == b'# New\n'

    (registered,) = body['registered']
    assert registered['path'] == 'strategy/new.md'
    new = Artifact.objects.get(pk=registered['id'])
    assert new.path == 'git/library/strategy/new.md'
    assert new.source == 'git' and new.latest_commit == body['commit'] and new.uploaded_by == 'alice'
    assert new.document_type_id is None
    assert read_bytes(new.id) == b'# New\n'
    assert registered['id'] in [a['id'] for a in json.loads(Client().get('/artifacts').content)['artifacts']]
    assert sorted(a['path'] for a in body['announced']) == ['strategy/a.md', 'strategy/b.md']

    second = merge(client, token=token)
    assert second.status_code == 200 and second.json() == {'result': 'nothing to merge'}
    assert head(lib) == body['commit']


def test_a_conflict_with_a_commit_on_main_is_409_and_changes_neither_branch(lib):
    _three(lib)
    _host_commit(lib, 'strategy/a.md', b'# A\n\nline one, from the host\nline two\n')
    main_before, work_before = head(lib), head(lib, 'work')
    (lib.tree / 'strategy' / 'a.md').write_bytes(b'# A\n\nline one, from the tree\nline two\n')

    response = _merge_as(person())
    assert response.status_code == 409
    assert response.json()['paths'] == ['strategy/a.md']
    assert head(lib) == main_before and head(lib, 'work') == work_before
    assert (lib.tree / 'strategy' / 'a.md').read_bytes() == b'# A\n\nline one, from the tree\nline two\n'
    assert git(lib.main, 'status', '--porcelain') == ''


def test_a_merge_applies_on_top_of_a_commit_on_main_and_brings_it_to_the_tree(lib):
    _three(lib)
    host = _host_commit(lib, 'strategy/b.md', b'# B\n\nfrom the host\n')
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'tree edit\n')
    body = _merge_as(person()).json()
    assert body['result'] == 'merged'
    assert git(lib.main, 'rev-list', '--parents', '-1', 'main').split()[1:] == [host]
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A + b'tree edit\n'
    assert (lib.main / 'strategy' / 'b.md').read_bytes() == b'# B\n\nfrom the host\n'
    assert (lib.tree / 'strategy' / 'b.md').read_bytes() == b'# B\n\nfrom the host\n'
    assert head(lib, 'work') == head(lib)


def test_an_agent_with_merge_merges_and_registers_as_itself(lib):
    _three(lib)
    issued = issue(AGENT)
    (lib.tree / 'strategy' / 'agent.md').write_bytes(b'# By an agent\n')
    agent = Client(enforce_csrf_checks=True)
    response = agent.post('/api/merge', data=json.dumps({'sessionId': 's-42', 'actor': 'alice'}),
                          content_type='application/json', headers=bearer(issued.token))
    assert response.status_code == 200, response.content
    actor = f'{AGENT}:s-42'
    assert git(lib.main, 'log', '-1', '--format=%(trailers:key=Actor,valueonly)').strip() == actor
    assert record_for('strategy/agent.md').uploaded_by == actor


def test_an_agent_merge_needs_a_session_id_and_the_merge_scope(lib):
    _three(lib)
    issued = issue(AGENT)
    (lib.tree / 'strategy' / 'agent.md').write_bytes(b'x\n')
    agent = Client(enforce_csrf_checks=True)
    post = lambda body: agent.post('/api/merge', data=json.dumps(body), content_type='application/json',  # noqa: E731
                                   headers=bearer(issued.token))
    assert post({}).status_code == 400
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['register', 'status'])
    assert post({'sessionId': 's'}).status_code == 403
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['register', 'status', 'merge'])
    from django.utils import timezone
    LibraryCredential.objects.filter(pk=issued.id).update(revoked_at=timezone.now())
    assert post({'sessionId': 's'}).status_code == 401
    assert record_for('strategy/agent.md') is None


def test_a_merge_types_an_added_file_and_refuses_an_invalid_type_before_committing(lib):
    _three(lib)
    client = person()
    (lib.tree / 'strategy' / 'new.md').write_bytes(b'# New\n')
    main_before = head(lib)

    for types in ({'strategy/new.md': 'Memo'}, {'strategy/a.md': 'Build Brief'}):
        response = _merge_as(client, {'documentTypes': types})
        assert response.status_code == 400
        assert head(lib) == main_before and record_for('strategy/new.md') is None
    assert git(lib.tree, 'diff', '--cached', '--name-only') == ''

    body = _merge_as(client, {'documentTypes': {'strategy/new.md': 'Feature Specification'},
                              'governingPrds': {'strategy/new.md': new_prd()}}).json()
    assert body['result'] == 'merged'
    assert record_for('strategy/new.md').document_type_id == 'Feature Specification'


def test_a_file_whose_record_path_is_too_long_is_refused_before_the_commit(lib):
    _three(lib)
    long_name = 'x' * (255 - len('git/library/strategy/') - 2) + '.md'  # one character over
    assert len(f'git/library/strategy/{long_name}') == 256
    (lib.tree / 'strategy' / long_name).write_bytes(b'long\n')
    main_before = head(lib)
    response = _merge_as(person())
    assert response.status_code == 400
    assert response.json()['paths'] == [f'strategy/{long_name}']
    assert head(lib) == main_before

    (lib.tree / 'strategy' / long_name).rename(lib.tree / 'strategy' / long_name[1:])  # exactly 255
    assert _merge_as(person('frank')).json()['result'] == 'merged'
    assert record_for(f'strategy/{long_name[1:]}') is not None


def test_a_merged_link_is_not_registered_and_the_merge_names_the_failure(lib):
    _three(lib)
    (lib.tree / 'strategy' / 'link.md').symlink_to('/etc/hostname')
    body = _merge_as(person()).json()
    assert body['result'] == 'merged'
    assert body['failed'][0]['path'] == 'strategy/link.md'
    assert record_for('strategy/link.md') is None


# --------------------------------------------------------------------- REQ-18

def test_a_merge_announces_a_changed_registered_document_with_its_commit(lib):
    _three(lib)
    artifact = record_for('strategy/a.md')
    before = artifact.updated_at
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'changed\n')
    body = _merge_as(person('erin')).json()
    artifact.refresh_from_db()
    assert artifact.latest_commit == body['commit']
    assert artifact.updated_at > before
    assert artifact.uploaded_by == 'library-import'  # the announcement keeps no actor
    assert [e['action'] for e in outbox_events(artifact.id)] == ['created', 'replaced']
    assert read_bytes(artifact.id) == A + b'changed\n'


def test_the_merge_announcement_reaches_the_artifact_stream(committed_lib):
    _three(committed_lib)
    artifact = record_for('strategy/b.md')
    (committed_lib.tree / 'strategy' / 'b.md').write_bytes(B + b'more\n')
    _merge_as(person())
    replaced = [e['payload'] for e in read_events(committed_lib)
                if e['payload'].get('artifactId') == str(artifact.id)]
    assert [p['action'] for p in replaced] == ['created', 'replaced']


# --------------------------------------------------------------------- REQ-19

def test_reconcile_records_a_commit_made_on_main_and_registers_no_new_file(lib):
    _three(lib)
    artifact = record_for('strategy/a.md')
    host = _host_commit(lib, 'strategy/a.md', A + b'host\n')
    _host_commit(lib, 'strategy/stray.md', b'stray\n')
    output = reconcile()
    assert '3 document(s) checked, 1 announced' in output
    artifact.refresh_from_db()
    assert artifact.latest_commit == host
    assert outbox_events(artifact.id)[-1]['action'] == 'replaced'
    assert record_for('strategy/stray.md') is None
    assert '0 announced' in reconcile()


def test_a_failed_database_write_after_the_commit_keeps_the_merge_and_the_next_pass_records_it(lib, monkeypatch):
    _three(lib)
    artifact = record_for('strategy/a.md')
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'merged\n')
    (lib.tree / 'strategy' / 'added.md').write_bytes(b'added\n')

    def fail(*args, **kwargs):
        raise DatabaseError('the database went away')

    monkeypatch.setattr(announce, 'announce_change', fail)
    body = _merge_as(person()).json()
    assert body['result'] == 'merged' and body['coreNotified'] == 'no'
    assert head(lib) == body['commit']
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A + b'merged\n'
    artifact.refresh_from_db()
    assert artifact.latest_commit != body['commit']
    assert record_for('strategy/added.md') is None

    monkeypatch.undo()
    reconcile()
    artifact.refresh_from_db()
    assert artifact.latest_commit == body['commit']
    assert record_for('strategy/added.md') is None  # until an operator re-runs library_import


# --------------------------------------------------------------- the lock

def test_a_save_waits_for_the_lock_another_thread_holds(committed_lib):
    """REQ-16: one lock across threads, as gunicorn's threads share a
    process."""
    _three(committed_lib)
    client = person()
    token = csrf(client)
    ref = git_ref('strategy/a.md')
    etag = read(client, ref)['ETag']
    held, release, finished = threading.Event(), threading.Event(), threading.Event()
    results = {}

    def holder():
        try:
            with gitrepo.git_lock():
                held.set()
                release.wait(10)
        finally:
            connection.close()

    def saver():
        try:
            results['status'] = save(client, ref, b'after the lock\n', etag, token=token).status_code
        finally:
            finished.set()
            connection.close()

    threads = [threading.Thread(target=holder)]
    threads[0].start()
    assert held.wait(10)
    threads.append(threading.Thread(target=saver))
    threads[1].start()
    time.sleep(0.5)
    assert not finished.is_set()
    assert (committed_lib.tree / 'strategy' / 'a.md').read_bytes() == A
    release.set()
    for thread in threads:
        thread.join(10)
    assert results['status'] == 200


# ------------------------------------------------------- modes and ownership

def test_files_and_directories_the_library_writes_in_the_working_tree_are_group_writable(lib):
    os.chmod(lib.work, 0o2775)
    _three(lib)
    assert stat.S_IMODE(os.stat(lib.tree).st_mode) == 0o2775
    _host_commit(lib, 'strategy/deep/new.md', b'from main\n')
    client = person()
    ref = git_ref('strategy/a.md')
    os.chmod(lib.tree / 'strategy' / 'a.md', 0o644)
    assert save(client, ref, b'saved\n', read(client, ref)['ETag'], token=csrf(client)).status_code == 200
    _merge_as(client)
    assert stat.S_IMODE(os.stat(lib.tree / 'strategy' / 'a.md').st_mode) == 0o664
    assert stat.S_IMODE(os.stat(lib.tree / 'strategy' / 'deep' / 'new.md').st_mode) == 0o664
    assert stat.S_IMODE(os.stat(lib.tree / 'strategy' / 'deep').st_mode) == 0o2775


def test_git_works_in_a_repository_another_user_owns(lib, monkeypatch):
    """The library names its two paths as ``safe.directory`` on each call;
    git's own test switch makes every repository look foreign."""
    _three(lib)
    monkeypatch.setenv('GIT_TEST_ASSUME_DIFFERENT_OWNER', '1')
    import subprocess
    plain = subprocess.run(['git', 'status'], cwd=lib.tree, capture_output=True, text=True)
    assert plain.returncode != 0 and 'dubious ownership' in plain.stderr
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'foreign\n')
    assert _merge_as(person()).json()['result'] == 'merged'
    assert reconcile()


@pytest.mark.parametrize('folder', ['../x', '/abs', 'a/.git'])
def test_import_refuses_a_folder_outside_the_repository(lib, folder):
    from django.core.management import CommandError, call_command
    source = lib.tmp / 'src'
    source.mkdir()
    (source / 'f.md').write_bytes(b'x')
    with pytest.raises(CommandError):
        call_command('library_import', '--folder', folder, '--from', str(source))
    assert not lib.main.exists()
