"""
The library's modes and group (v8.0 Agent Document Access REQ-02, REQ-05,
REQ-07): Core's ``api`` runs as root and the PM Agents container as a
non-root user, so ``prepare_library_volumes`` (run as ``api`` starts) shares
the volumes with that user's group, and Core's storage writes group-writable
files. Driven through the real command and the real admin upload.

The test process owns the temp directories, so the group it gives is its own
primary group: chown to a group of one's own is the one chown a non-root
test may make, and it is the same call ``api`` makes as root.
"""

from __future__ import annotations

import io
import os
import stat

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError

from tests.artifacts_support import MARKDOWN_BYTES, admin_client, stored_path, upload
from tests.test_library_access_support import library_env  # noqa: F401 - fixture


def _mode(path) -> int:
    return stat.S_IMODE(os.lstat(path).st_mode)


def _prepare(monkeypatch, work_root, gid=None):
    monkeypatch.setenv('LIBRARY_GID', str(os.getgid() if gid is None else gid))
    monkeypatch.setenv('LIBRARY_WORK_ROOT', str(work_root))
    out = io.StringIO()
    call_command('prepare_library_volumes', stdout=out)
    return out.getvalue()


def test_prepare_creates_incoming_and_shares_every_directory_and_file(library_env, tmp_path, monkeypatch):
    root = library_env.root
    shard = root / '3f'
    shard.mkdir(mode=0o755)
    stored = shard / '3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77'
    stored.write_bytes(b'stored before v8.0')
    stored.chmod(0o644)
    (root / 'git' / 'library').mkdir(parents=True)
    main_file = root / 'git' / 'library' / 'a.md'
    main_file.write_bytes(b'main')
    main_file.chmod(0o644)
    (root / 'git').chmod(0o755)
    (shard / 'link').symlink_to('/etc/passwd')
    work = tmp_path / 'library-work'
    work.mkdir(mode=0o755)

    output = _prepare(monkeypatch, work)

    gid = os.getgid()
    for directory in (root, root / '_incoming', shard):
        assert _mode(directory) == 0o2775, directory
        assert os.lstat(directory).st_gid == gid
    # The work root is not group-writable: its entries, the working trees, are Core's (row 33).
    assert _mode(work) == 0o2755 and os.lstat(work).st_gid == gid
    assert _mode(stored) == 0o664 and os.lstat(stored).st_gid == gid
    # `main` is written only by Core's library app: the git portion is left alone.
    assert _mode(root / 'git') == 0o755 and _mode(main_file) == 0o644
    assert os.path.islink(shard / 'link')
    assert 'path(s) changed' in output


def test_prepare_is_idempotent(library_env, tmp_path, monkeypatch):
    work = tmp_path / 'library-work'
    work.mkdir()
    _prepare(monkeypatch, work)
    assert _prepare(monkeypatch, work).rstrip().endswith('0 path(s) changed')


def test_a_new_upload_after_prepare_is_group_writable_in_a_shared_directory(library_env, tmp_path, monkeypatch):
    work = tmp_path / 'library-work'
    work.mkdir()
    _prepare(monkeypatch, work)

    artifact = upload(admin_client(), content=MARKDOWN_BYTES, filename='spec.md')

    path = stored_path(library_env, artifact)
    assert _mode(path) == 0o664
    assert os.lstat(path).st_gid == os.getgid()
    # The shard directory inherits the root's set-group-id bit and group.
    assert _mode(path.parent) & 0o2775 == 0o2775


def test_prepare_refuses_a_non_numeric_group(library_env, tmp_path, monkeypatch):
    monkeypatch.setenv('LIBRARY_GID', 'vertair')
    with pytest.raises(CommandError, match='numeric group id'):
        call_command('prepare_library_volumes', stdout=io.StringIO())


def test_prepare_without_a_group_still_creates_incoming(library_env, monkeypatch):
    monkeypatch.delenv('LIBRARY_GID', raising=False)
    monkeypatch.delenv('LIBRARY_WORK_ROOT', raising=False)
    output = io.StringIO()
    call_command('prepare_library_volumes', stdout=output)
    assert (library_env.root / '_incoming').is_dir()
    assert '(unchanged)' in output.getvalue()
