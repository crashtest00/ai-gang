"""
v8.0 Agent Document Access, §4 Security: the paths on which Core, running as
root, writes or moves a file where the PM Agents container can put a
symbolic link. Each test plays the agent's part on the filesystem, plants or
swaps in the link, and drives Core through its real path: the merge through
``POST /api/merge``, the import through ``manage.py library_import``,
registration through ``POST /artifacts/register`` with an agent credential,
and the re-upload through Core's admin change view. A race is played at a
seam, a wrapper that swaps the link in just after Core's last check by path.

- The merge refuses a working tree whose directory is a link, and the work
  root is not the agents' to rename entries in (REQ-02, REQ-16; doc-vs-code
  audit row 33).
- The import writes through no link under ``main`` (REQ-14, REQ-17; row 34).
- Registration follows no link at the shard or the destination (REQ-05,
  REQ-06; row 35).
- The admin's re-upload writes through no link at the file or its shard
  (REQ-13; V7 artifact upload REQ-04; row 36).
"""

from __future__ import annotations

import os

import pytest

from artifacts import admin as artifact_admin
from artifacts.models import Artifact
from tests.artifacts_support import (
    MARKDOWN_BYTES, admin_client, change_url, files_under, post_upload, stored_path, upload,
)
from tests.test_library_app_support import lib, outbox_events

__all__ = ['lib']

SECRET = b'SECRET-outside-the-library\n'
NEW_BYTES = b'# Re-uploaded\n'


def _outside_dir(env, name: str = 'outside'):
    outside = env.tmp / name
    outside.mkdir()
    return outside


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
