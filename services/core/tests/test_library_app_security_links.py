"""
v8.0 Agent Document Access, §4 Security: the paths on which Core, running as
root, writes or moves a file where the PM Agents container can put a
symbolic link. Each test plays the agent's part on the filesystem, plants or
swaps in the link, and drives Core through its real path: the merge through
``POST /api/merge``, the import through ``manage.py library_import``,
registration through ``POST /artifacts/register`` with an agent credential,
and the re-upload through Core's admin change view. A race is played at a
seam, a wrapper that swaps the link in just after Core's last check by path.

- Registration follows no link at the shard or the destination (REQ-05,
  REQ-06; doc-vs-code audit row 35).
- The admin's re-upload writes through no link at the file or its shard
  (REQ-13; V7 artifact upload REQ-04; doc-vs-code audit row 36).
"""

from __future__ import annotations

import itertools
import json
import os
import stat
import uuid

import pytest

from artifacts import admin as artifact_admin
from artifacts import registration
from artifacts.models import Artifact
from tests.artifacts_support import (
    MARKDOWN_BYTES, admin_client, change_url, files_under, post_upload, stored_path, upload,
)
from tests.test_library_access_support import AGENT, issue, register, write_incoming
from tests.test_library_app_support import lib, outbox_events

__all__ = ['lib']

SECRET = b'SECRET-outside-the-library\n'
NEW_BYTES = b'# Re-uploaded\n'


def _outside_dir(env, name: str = 'outside'):
    outside = env.tmp / name
    outside.mkdir()
    return outside


# ------------------------------------------------------------------ row 35

def _mode(path) -> int:
    return stat.S_IMODE(os.lstat(path).st_mode)


def test_registration_follows_no_link_planted_at_the_shard_name(lib):
    """The id is random, so the agent plants a link at every shard name."""
    issued = issue(AGENT)
    path = write_incoming(lib, AGENT, 'x.md', b'# agent file\n')
    outside = _outside_dir(lib)
    for pair in itertools.product('0123456789abcdef', repeat=2):
        (lib.root / ''.join(pair)).symlink_to(outside, target_is_directory=True)

    response = register(issued.token, path)

    assert response.status_code == 409, response.content
    assert 'symbolic link' in json.loads(response.content)['error']
    assert os.listdir(outside) == []
    assert (lib.root / path).read_bytes() == b'# agent file\n'
    assert Artifact.objects.count() == 0
    assert outbox_events() == []


def _is_id(name: str) -> bool:
    try:
        return str(uuid.UUID(name)) == name
    except ValueError:
        return False


def test_registration_does_not_chmod_a_destination_swapped_for_a_link_after_the_inode_check(lib, monkeypatch):
    """The seam is the inode check itself: as soon as Core has looked at the
    renamed file (``stat``/``lstat`` of the id path), the agent moves it
    aside and puts a link to a file of root's in its place."""
    issued = issue(AGENT)
    path = write_incoming(lib, AGENT, 'x.md', b'# agent file\n')
    (lib.root / path).chmod(0o600)
    precious = lib.tmp / 'precious'
    precious.write_bytes(SECRET)
    precious.chmod(0o600)
    real_lstat, real_stat = os.lstat, os.stat
    swapped = []

    def look_then_swap(real):
        def wrapper(target, *args, **kwargs):
            result = real(target, *args, **kwargs)
            name = os.path.basename(os.fsdecode(target))
            if not swapped and _is_id(name):
                destination = lib.root / name[:2] / name
                if stat.S_ISREG(real_lstat(destination).st_mode):
                    os.rename(destination, lib.tmp / 'moved-aside')
                    destination.symlink_to(precious)
                    swapped.append(destination)
            return result
        return wrapper

    monkeypatch.setattr(registration.os, 'lstat', look_then_swap(real_lstat))
    monkeypatch.setattr(registration.os, 'stat', look_then_swap(real_stat))
    response = register(issued.token, path)
    monkeypatch.undo()

    assert swapped, 'the seam never ran'
    assert response.status_code == 201, response.content
    assert _mode(precious) == 0o600
    assert precious.read_bytes() == SECRET
    assert _mode(lib.tmp / 'moved-aside') == 0o664  # the agent's own file took the mode


def test_registration_still_makes_a_group_writable_shard_and_file(lib):
    issued = issue(AGENT)
    old_umask = os.umask(0o077)
    try:
        response = register(issued.token, write_incoming(lib, AGENT, 'x.md'))
    finally:
        os.umask(old_umask)
    stored = lib.root / json.loads(response.content)['path']
    assert response.status_code == 201
    assert _mode(stored) == 0o664 and _mode(stored.parent) & 0o775 == 0o775


# ------------------------------------------------------------------ row 36

def _unchanged(artifact, events):
    after = Artifact.objects.get(pk=artifact.pk)
    assert (after.path, after.uploaded_by, after.updated_at) == (artifact.path, artifact.uploaded_by,
                                                                 artifact.updated_at)
    assert outbox_events(artifact.id) == events


@pytest.mark.parametrize('spooled', [False, True], ids=['in-memory', 'spooled'])
def test_a_reupload_over_a_stored_file_swapped_for_a_link_is_refused(lib, settings, spooled):
    if spooled:
        settings.FILE_UPLOAD_MAX_MEMORY_SIZE = 0
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='spec.md')
    events = outbox_events(artifact.id)
    stored = stored_path(lib, artifact)
    secret = lib.tmp / 'secret.txt'
    secret.write_bytes(SECRET)
    stored.unlink()
    stored.symlink_to(secret)

    response = post_upload(client, content=NEW_BYTES, filename='spec.md', url=change_url(artifact.id))

    assert response.status_code == 200  # the change form again, with the refusal
    assert artifact_admin.STORED_FILE_LINK_REFUSAL in response.content.decode()
    assert secret.read_bytes() == SECRET
    assert os.path.islink(stored)
    _unchanged(artifact, events)


def test_a_reupload_over_a_shard_swapped_for_a_link_is_refused(lib):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='spec.md')
    events = outbox_events(artifact.id)
    stored = stored_path(lib, artifact)
    outside = _outside_dir(lib)
    (outside / stored.name).write_bytes(SECRET)
    os.rename(stored.parent, lib.tmp / 'shard-moved')
    stored.parent.symlink_to(outside, target_is_directory=True)

    response = post_upload(client, content=NEW_BYTES, filename='spec.md', url=change_url(artifact.id))

    assert response.status_code == 200
    assert artifact_admin.STORED_FILE_LINK_REFUSAL in response.content.decode()
    assert (outside / stored.name).read_bytes() == SECRET
    _unchanged(artifact, events)


def _swap_after_the_forms_check(monkeypatch, swap):
    """The seam between the admin form's check by path and the write: the
    check passes, then the agent swaps the link in."""
    real_check = artifact_admin._stored_file_refusal

    def check_then_swap(artifact_id):
        reason = real_check(artifact_id)
        swap()
        return reason

    monkeypatch.setattr(artifact_admin, '_stored_file_refusal', check_then_swap)


@pytest.mark.parametrize('spooled', [False, True], ids=['in-memory', 'spooled'])
@pytest.mark.parametrize('where', ['file', 'shard'])
def test_a_link_swapped_in_after_the_forms_check_is_not_written_through(lib, settings, monkeypatch, where, spooled):
    if spooled:
        settings.FILE_UPLOAD_MAX_MEMORY_SIZE = 0
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='spec.md')
    events = outbox_events(artifact.id)
    stored = stored_path(lib, artifact)
    outside = _outside_dir(lib)
    target = outside / stored.name
    target.write_bytes(SECRET)

    def swap():
        if where == 'file':
            stored.unlink()
            stored.symlink_to(target)
        else:
            os.rename(stored.parent, lib.tmp / 'shard-moved')
            stored.parent.symlink_to(outside, target_is_directory=True)

    _swap_after_the_forms_check(monkeypatch, swap)
    from artifacts.storage import NotAStoredFile

    with pytest.raises(NotAStoredFile):
        post_upload(client, content=NEW_BYTES, filename='spec.md', url=change_url(artifact.id))

    assert target.read_bytes() == SECRET
    assert sorted(os.listdir(outside)) == [stored.name]
    _unchanged(artifact, events)


def test_a_reupload_over_a_regular_stored_file_still_overwrites_in_place(lib):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='spec.md')

    response = post_upload(client, content=NEW_BYTES, filename='spec.md', url=change_url(artifact.id))

    assert response.status_code == 302
    assert stored_path(lib, artifact).read_bytes() == NEW_BYTES
    assert files_under(lib.root) == [artifact.path]
