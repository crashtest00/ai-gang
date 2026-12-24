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
- The import writes through no link under ``main`` (REQ-14, REQ-17; doc-vs-code audit row 34).
- Registration follows no link at the shard or the destination (REQ-05,
  REQ-06; doc-vs-code audit row 35).
- The admin's re-upload writes through no link at the file or its shard
  (REQ-13; V7 artifact upload REQ-04; doc-vs-code audit row 36).
- A refused import leaves ``main``'s checkout as it found it (REQ-14, I-2;
  doc-vs-code audit row 45).
- The import holds its ``--from`` folder by descriptor, so the folder
  swapped for a link is not followed (§4 Security; doc-vs-code audit row 46).
- A person's list (``GET /api/documents``) names nothing under a
  subdirectory of the working tree swapped for a link after the walk sees
  it as a directory (REQ-09, §4 Security; doc-vs-code audit row 39).
"""

from __future__ import annotations

import io
import itertools
import json
import os
import stat
import uuid

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError

from artifacts import admin as artifact_admin
from artifacts import registration, storage
from artifacts.models import Artifact
from library import documents, gitrepo
from library.management.commands import library_import
from tests.artifacts_support import (
    MARKDOWN_BYTES, admin_client, change_url, files_under, post_upload, stored_path, upload,
)
from tests.test_library_access_support import AGENT, issue, register, write_incoming
from tests.test_library_app_support import (
    csrf, git, head, import_folder, lib, merge, outbox_events, person, record_for,
)

__all__ = ['lib']

SECRET = b'SECRET-outside-the-library\n'
NEW_BYTES = b'# Re-uploaded\n'


def _outside_dir(env, name: str = 'outside'):
    outside = env.tmp / name
    outside.mkdir()
    return outside


def _merge_as(client):
    return merge(client, token=csrf(client))


# ------------------------------------------------------------------ row 33

A = b'# A\n'
B = b'# B\n'


def _main_tree(env) -> list[str]:
    return git(env.main, 'ls-tree', '-r', '--name-only', 'main').split()


def _porcelain(env) -> str:
    """``git status --porcelain`` in ``main``'s checkout: empty when an
    import left it as it found it (row 45)."""
    return git(env.main, 'status', '--porcelain', '--untracked-files=all')


def _work_index(env) -> list[str]:
    """The working tree's index, read from ``main``'s side as Core reads it."""
    worktrees = env.main / '.git' / 'worktrees'
    (admin,) = list(worktrees.iterdir())
    return git(env.main, '--git-dir', str(admin), 'ls-files', '--cached').split()


def test_the_merge_refuses_a_working_tree_directory_swapped_for_a_link(lib):
    import_folder(lib, {'a.md': A, 'b.md': B})
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'edited\n')
    outside = _outside_dir(lib)
    (outside / 'secret.txt').write_bytes(SECRET)
    main_before, tree_before = head(lib), _main_tree(lib)
    os.rename(lib.tree, lib.work / 'library-aside')
    lib.tree.symlink_to(outside, target_is_directory=True)

    response = _merge_as(person())

    assert response.status_code == 409, response.content
    assert 'symbolic link' in response.json()['error']
    assert head(lib) == main_before and _main_tree(lib) == tree_before
    assert 'secret.txt' not in _work_index(lib)
    assert sorted(os.listdir(outside)) == ['secret.txt']
    assert (outside / 'secret.txt').read_bytes() == SECRET


def test_a_working_tree_swapped_for_a_link_after_cores_check_is_not_followed(lib, monkeypatch):
    """The seam is the working tree's open for the merge's ``git add``: the
    check passes on the real directory, then the agent renames it aside and
    puts a link in its place, before git starts. That git works in the
    directory Core opened, and the merge's next call on the working tree is
    refused: nothing reaches ``main`` and nothing is read or written
    outside."""
    import_folder(lib, {'a.md': A, 'b.md': B})
    (lib.tree / 'strategy' / 'a.md').write_bytes(A + b'edited\n')
    outside = _outside_dir(lib)
    (outside / 'secret.txt').write_bytes(SECRET)
    main_before, tree_before = head(lib), _main_tree(lib)
    real_open = storage.open_directory_beneath
    swapped = []

    def open_then_swap(root, relative, **kwargs):
        fd = real_open(root, relative, **kwargs)
        if root == gitrepo.work_root() and relative == 'library' and not swapped:
            os.rename(lib.tree, lib.work / 'library-aside')
            lib.tree.symlink_to(outside, target_is_directory=True)
            swapped.append(relative)
        return fd

    monkeypatch.setattr(gitrepo.storage, 'open_directory_beneath', open_then_swap)
    response = _merge_as(person())
    monkeypatch.undo()

    assert swapped
    assert response.status_code == 409, response.content
    assert head(lib) == main_before and _main_tree(lib) == tree_before
    assert 'secret.txt' not in _work_index(lib)
    assert sorted(os.listdir(outside)) == ['secret.txt']
    assert (lib.work / 'library-aside' / 'strategy' / 'a.md').read_bytes() == A + b'edited\n'


def test_prepare_leaves_the_work_root_closed_to_the_group_and_the_working_tree_open(lib, monkeypatch):
    import_folder(lib, {'a.md': A})
    monkeypatch.setenv('LIBRARY_GID', str(os.getgid()))
    call_command('prepare_library_volumes', stdout=io.StringIO())

    assert stat.S_IMODE(os.stat(lib.work).st_mode) == 0o2755
    assert stat.S_IMODE(os.stat(lib.tree).st_mode) & 0o775 == 0o775
    assert stat.S_IMODE(os.stat(lib.tree / 'strategy').st_mode) & 0o775 == 0o775


# ------------------------------------------------------------------ row 34

def _import(env, folder: str, files: dict[str, bytes]):
    source = env.tmp / 'second-source'
    for relative, content in files.items():
        (source / relative).parent.mkdir(parents=True, exist_ok=True)
        (source / relative).write_bytes(content)
    call_command('library_import', '--folder', folder, '--from', str(source), stdout=io.StringIO())


@pytest.mark.parametrize('link, folder, files', [
    ('evil', 'evil/', {'planted.md': b'ROOT-WROTE-THIS\n'}),
    ('strategy/deep', 'strategy/', {'deep/planted.md': b'ROOT-WROTE-THIS\n', 'top.md': b'top\n'}),
], ids=['folder', 'parent'])
def test_the_import_writes_nothing_through_a_directory_link_on_main(lib, link, folder, files):
    """A link on ``main``, as an added link merges there, then an operator's
    import through it."""
    import_folder(lib, {'a.md': A})
    outside = _outside_dir(lib)
    (lib.main / link).symlink_to(outside, target_is_directory=True)
    main_before = head(lib)

    with pytest.raises(CommandError, match='symbolic link'):
        _import(lib, folder, files)

    assert os.listdir(outside) == []
    assert head(lib) == main_before
    assert all(record_for(f'{folder}{relative}') is None for relative in files)
    assert not (lib.main / 'strategy' / 'top.md').exists()
    assert _porcelain(lib) == f'?? {link}'  # the planted link alone


def test_a_directory_swapped_for_a_link_after_the_imports_first_pass_is_not_written_through(lib, monkeypatch):
    import_folder(lib, {'a.md': A})
    outside = _outside_dir(lib)
    real_write = library_import._write_beneath
    swapped = []

    def swap_then_write(main_dir, path, source_file):
        if not swapped:
            os.rename(lib.main / 'evil', lib.tmp / 'evil-aside')
            (lib.main / 'evil').symlink_to(outside, target_is_directory=True)
            swapped.append(path)
        return real_write(main_dir, path, source_file)

    monkeypatch.setattr(library_import, '_write_beneath', swap_then_write)
    with pytest.raises(CommandError, match='symbolic link'):
        _import(lib, 'evil/', {'planted.md': b'ROOT-WROTE-THIS\n'})

    assert swapped
    assert os.listdir(outside) == []


def test_the_import_still_replaces_a_link_at_a_files_own_name(lib):
    """The behaviour the import had: a link where an imported file goes is
    removed, and the file written in its place; the link's target is not
    written."""
    import_folder(lib, {'a.md': A})
    precious = lib.tmp / 'precious'
    precious.write_bytes(SECRET)
    (lib.main / 'strategy' / 'a.md').unlink()
    (lib.main / 'strategy' / 'a.md').symlink_to(precious)

    _import(lib, 'strategy/', {'a.md': A + b'again\n'})

    assert precious.read_bytes() == SECRET
    assert not os.path.islink(lib.main / 'strategy' / 'a.md')
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A + b'again\n'


# ------------------------------------------------------------------ row 40

def _no_secret_in_main(env) -> bool:
    for dirpath, dirnames, filenames in os.walk(env.main):
        dirnames[:] = [d for d in dirnames if d != '.git']
        for name in filenames:
            full = os.path.join(dirpath, name)
            if not os.path.islink(full) and SECRET in open(full, 'rb').read():
                return False
    return True


@pytest.mark.parametrize('swapped', ['race.md', 'sub'], ids=['file', 'directory-above'])
def test_a_source_file_swapped_for_a_link_after_the_listing_is_refused(lib, monkeypatch, swapped):
    """Row 40: the operator's ``--from`` folder is one an agent can write; a
    listed file, or a directory above it, swapped for a link to an outside
    file after the listing is not read through."""
    import_folder(lib, {'a.md': A})
    outside_file = lib.tmp / 'outside-secret'
    outside_file.write_bytes(SECRET)
    outside_dir = _outside_dir(lib)
    (outside_dir / 'deep.md').write_bytes(SECRET)
    source = lib.tmp / 'raced-source'
    (source / 'sub').mkdir(parents=True)
    (source / 'race.md').write_bytes(b'# innocent\n')
    (source / 'sub' / 'deep.md').write_bytes(b'# innocent too\n')
    main_before = head(lib)
    real_listing = library_import._source_files
    listed = []

    def list_then_swap(root):
        listed.extend(real_listing(root))
        target = source / swapped
        os.rename(target, lib.tmp / 'aside')
        target.symlink_to(outside_file if swapped == 'race.md' else outside_dir,
                          target_is_directory=swapped == 'sub')
        return list(listed)

    monkeypatch.setattr(library_import, '_source_files', list_then_swap)
    refused = 'strategy/race.md' if swapped == 'race.md' else 'strategy/sub/deep.md'
    with pytest.raises(CommandError, match=f'{refused}: not imported: its source file is a symbolic link'):
        call_command('library_import', '--folder', 'strategy/', '--from', str(source), stdout=io.StringIO())

    assert listed == ['race.md', 'sub/deep.md']
    assert head(lib) == main_before
    assert _no_secret_in_main(lib)
    assert _porcelain(lib) == ''
    assert record_for(refused) is None
    assert not Artifact.objects.filter(file__startswith='git/').exclude(file__endswith='/strategy/a.md').exists()


# ------------------------------------------------------------------ row 45

def test_a_source_refused_after_earlier_files_leaves_main_as_it_was(lib, monkeypatch):
    """Row 45: the files listed before a refused one (a tracked file
    changed, a new file) are not left in ``main``'s checkout, where a later
    merge's ``--ff-only`` would trip on them and a re-run would commit them."""
    import_folder(lib, {'a.md': A})
    outside_dir = _outside_dir(lib)
    (outside_dir / 'deep.md').write_bytes(SECRET)
    source = lib.tmp / 'later-source'
    (source / 'sub').mkdir(parents=True)
    (source / 'a.md').write_bytes(A + b'changed\n')
    (source / 'b-new.md').write_bytes(b'# new\n')
    (source / 'sub' / 'deep.md').write_bytes(b'# innocent\n')
    main_before = head(lib)
    real_listing = library_import._source_files

    def list_then_swap(root):
        listed = real_listing(root)
        os.rename(source / 'sub', lib.tmp / 'aside')
        (source / 'sub').symlink_to(outside_dir, target_is_directory=True)
        return listed

    monkeypatch.setattr(library_import, '_source_files', list_then_swap)
    with pytest.raises(CommandError, match='strategy/sub/deep.md: not imported: its source file'):
        call_command('library_import', '--folder', 'strategy/', '--from', str(source), stdout=io.StringIO())

    assert _porcelain(lib) == ''
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A
    assert not os.path.lexists(lib.main / 'strategy' / 'b-new.md')
    assert head(lib) == main_before
    assert _no_secret_in_main(lib)
    assert record_for('strategy/b-new.md') is None and record_for('strategy/sub/deep.md') is None


def test_a_write_refused_after_earlier_files_puts_main_back(lib, monkeypatch):
    """Row 45: a write into ``main`` that fails after earlier files are
    written (here a directory under ``main`` swapped for a link between the
    directory pass and its file's write) puts those files back: the tracked
    one as ``HEAD`` has it, the new one removed."""
    import_folder(lib, {'a.md': A})
    outside = _outside_dir(lib)
    source = lib.tmp / 'write-source'
    (source / 'sub').mkdir(parents=True)
    (source / 'a.md').write_bytes(A + b'changed\n')
    (source / 'b-new.md').write_bytes(b'# new\n')
    (source / 'sub' / 'planted.md').write_bytes(b'ROOT-WROTE-THIS\n')
    main_before = head(lib)
    real_write = library_import._write_beneath
    swapped = []

    def swap_then_write(main_dir, path, source_file):
        if path == 'strategy/sub/planted.md':
            os.rename(lib.main / 'strategy' / 'sub', lib.tmp / 'sub-aside')
            (lib.main / 'strategy' / 'sub').symlink_to(outside, target_is_directory=True)
            swapped.append(path)
        return real_write(main_dir, path, source_file)

    monkeypatch.setattr(library_import, '_write_beneath', swap_then_write)
    with pytest.raises(CommandError, match='strategy/sub/planted.md: not written'):
        call_command('library_import', '--folder', 'strategy/', '--from', str(source), stdout=io.StringIO())
    monkeypatch.undo()
    (lib.main / 'strategy' / 'sub').unlink()  # the agent's link; not the import's

    assert swapped
    assert os.listdir(outside) == []
    assert _porcelain(lib) == ''
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A
    assert not os.path.lexists(lib.main / 'strategy' / 'b-new.md')
    assert head(lib) == main_before
    assert record_for('strategy/b-new.md') is None


# ------------------------------------------------------------------ row 46

@pytest.mark.parametrize('when', ['after-listing', 'before-listing'])
def test_the_from_folder_swapped_for_a_link_is_not_followed(lib, monkeypatch, when):
    """Row 46: an agent that can write the parent of ``--from`` swaps the
    folder itself for a link to an outside folder holding a file of the
    same name (and one of its own) once the command has opened it, after or
    before the listing. Neither the outside bytes nor the outside name
    reach ``main``, a record or the operator's listing: the import reads the
    folder it opened."""
    outside = _outside_dir(lib)
    (outside / 'a.md').write_bytes(SECRET)
    (outside / 'OUTSIDE-NAME.md').write_bytes(SECRET)
    source = lib.tmp / 'swapped-root'
    source.mkdir()
    (source / 'a.md').write_bytes(A)
    real_listing = library_import._source_files
    swapped = []

    def swap():
        os.rename(source, lib.tmp / 'root-aside')
        source.symlink_to(outside, target_is_directory=True)
        swapped.append(when)

    def listing_with_swap(root):
        if when == 'before-listing':
            swap()
        listed = real_listing(root)
        if when == 'after-listing':
            swap()
        return listed

    monkeypatch.setattr(library_import, '_source_files', listing_with_swap)
    out = io.StringIO()
    call_command('library_import', '--folder', 'strategy/', '--from', str(source), stdout=out)

    assert swapped == [when]
    assert 'OUTSIDE-NAME' not in out.getvalue()
    assert _no_secret_in_main(lib)
    assert (lib.main / 'strategy' / 'a.md').read_bytes() == A
    assert not os.path.lexists(lib.main / 'strategy' / 'OUTSIDE-NAME.md')
    assert record_for('strategy/OUTSIDE-NAME.md') is None
    assert record_for('strategy/a.md') is not None
    assert git(lib.main, 'show', 'main:strategy/a.md').encode() + b'\n' == A
    assert _porcelain(lib) == ''


def test_a_link_planted_in_the_source_is_still_skipped(lib):
    """The behaviour the import had: a link inside ``--from`` (not raced) is
    not listed, copied or registered; the regular files beside it are."""
    outside_file = lib.tmp / 'outside-secret'
    outside_file.write_bytes(SECRET)
    source = lib.tmp / 'planted-source'
    source.mkdir()
    (source / 'real.md').write_bytes(A)
    (source / 'link.md').symlink_to(outside_file)
    (source / 'linkdir').symlink_to(_outside_dir(lib), target_is_directory=True)
    (lib.tmp / 'outside' / 'inside.md').write_bytes(SECRET)

    call_command('library_import', '--folder', 'strategy/', '--from', str(source), stdout=io.StringIO())

    assert record_for('strategy/real.md') is not None
    assert (lib.main / 'strategy' / 'real.md').read_bytes() == A
    assert record_for('strategy/link.md') is None
    assert record_for('strategy/linkdir/inside.md') is None
    assert not os.path.lexists(lib.main / 'strategy' / 'link.md')
    assert not os.path.lexists(lib.main / 'strategy' / 'linkdir')
    assert _no_secret_in_main(lib)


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


# ------------------------------------------------------------------ row 39

OUTSIDE_NAME = 'SECRET-NAME-outside-the-library.txt'


def _listing_with_outside(env):
    """``strategy/sub`` in the working tree, and an outside directory
    holding a file whose name must never reach the list."""
    import_folder(env, {'a.md': A, 'sub/c.md': B})
    outside = _outside_dir(env)
    (outside / OUTSIDE_NAME).write_bytes(SECRET)
    return outside


def _swap_sub(env, outside):
    sub = env.tree / 'strategy' / 'sub'
    os.rename(sub, env.tmp / 'sub-aside')
    sub.symlink_to(outside, target_is_directory=True)


def _list(client):
    response = client.get('/api/documents')
    assert response.status_code == 200, response.content
    return response


def _strategy_children(response) -> dict[str, dict]:
    (repo,) = response.json()['git']
    (strategy,) = repo['tree']
    return {child['name']: child for child in strategy['children']}


def test_a_subdirectory_swapped_for_a_link_before_it_is_listed_is_not_listed_through(lib, monkeypatch):
    """The seam is the walk's step into a subdirectory it has seen as a
    directory: as the walk descends into ``strategy/sub``, the agent moves it
    aside and puts a link to an outside directory in its place."""
    outside = _listing_with_outside(lib)
    real_tree = documents._tree
    swapped = []

    def swap_then_descend(directory, relative, repo, ids):
        if relative == 'strategy/sub' and not swapped:
            _swap_sub(lib, outside)
            swapped.append(relative)
        return real_tree(directory, relative, repo, ids)

    monkeypatch.setattr(documents, '_tree', swap_then_descend)
    response = _list(person())
    monkeypatch.undo()

    assert swapped, 'the seam never ran'
    assert OUTSIDE_NAME.encode() not in response.content
    assert 'SECRET' not in response.content.decode()


def test_a_subdirectory_swapped_for_a_link_after_the_directory_check_is_skipped(lib, monkeypatch):
    """The seam is between the walk's check that ``strategy/sub`` is a
    directory and its open: the open finds a link and the walk skips it."""
    outside = _listing_with_outside(lib)
    real_open = documents._open_child_directory
    swapped = []

    def swap_then_open(parent_fd, name):
        if name == 'sub' and not swapped:
            _swap_sub(lib, outside)
            swapped.append(name)
        return real_open(parent_fd, name)

    monkeypatch.setattr(documents, '_open_child_directory', swap_then_open)
    response = _list(person())
    monkeypatch.undo()

    assert swapped, 'the seam never ran'
    assert OUTSIDE_NAME.encode() not in response.content
    children = _strategy_children(response)
    assert 'sub' not in children
    assert children['a.md']['ref'] == 'git/library/strategy/a.md'


def test_a_real_nested_subdirectory_is_still_listed(lib):
    import_folder(lib, {'a.md': A, 'sub/c.md': B, 'sub/deeper/d.md': B})
    outside = _outside_dir(lib)
    (outside / OUTSIDE_NAME).write_bytes(SECRET)
    (lib.tree / 'strategy' / 'planted').symlink_to(outside, target_is_directory=True)

    response = _list(person())

    assert OUTSIDE_NAME.encode() not in response.content
    children = _strategy_children(response)
    assert 'planted' not in children
    sub = children['sub']
    assert sub['type'] == 'directory'
    names = {child['name']: child for child in sub['children']}
    assert names['c.md'] == {'name': 'c.md', 'type': 'file', 'ref': 'git/library/strategy/sub/c.md',
                             'id': str(record_for('strategy/sub/c.md').id),
                             'documentType': None, 'status': None}  # UI Core Views REQ-05
    assert names['deeper']['type'] == 'directory'
    assert names['deeper']['children'][0]['ref'] == 'git/library/strategy/sub/deeper/d.md'
    assert list(names) == sorted(names)
