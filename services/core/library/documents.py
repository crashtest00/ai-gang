"""
Documents: list, read, save — Agent Document Access REQ-09, REQ-15, REQ-18.

A document is named one of two ways:

- ``git/<repo>/<path>``: a file of the git portion. It is read and saved in
  the working tree (``<LIBRARY_WORK_ROOT>/<repo>/<path>``), never on
  ``main`` (REQ-15). A registered one is also named by its artifact id.
- ``<artifact id>``: any other artifact, read and saved at its id path on
  the artifact volume.

Every read returns the content's SHA-256 as its ``ETag``. A save carries the
value its client read in ``If-Match``, and is refused with 409 when the file's
present hash differs or the file is gone. A save takes ``gitrepo.git_lock``,
so its check and its write are one step against other saves and merges.

A save outside the git portion is announced at once (REQ-18): ``updated_at``
moves and an ``artifact.uploaded`` event (``replaced``) is written, with no
commit. A save of a git-portion document changes the working tree only: no
commit, no registration, no announcement (REQ-15).

**Links.** The library follows no symbolic link: a git-portion path must
resolve to itself under its repository's working tree, and every read and
write opens the file with ``artifacts.storage.open_beneath``, one component
at a time from the volume's root with ``O_NOFOLLOW`` (REQ-09; §4 Security).
The real-path check in ``resolve`` answers early; the component-wise open is
what holds when a directory is swapped for a link after that check. The list
walks each working tree by descriptor the same way: a subdirectory is opened
with ``O_NOFOLLOW`` from its parent's descriptor and listed through it, and
one that is a link by then is skipped.
"""

from __future__ import annotations

import errno
import hashlib
import os
import stat
import uuid
from dataclasses import dataclass

from django.db import transaction

from artifacts import storage
from artifacts.models import FEATURE_TYPE, SOURCE_GIT, Artifact

from . import announce, gitrepo


class DocumentError(Exception):
    def __init__(self, status: int, body: dict):
        super().__init__(body.get('error'))
        self.status = status
        self.body = body


@dataclass
class Document:
    ref: str
    artifact: Artifact | None
    in_git_portion: bool
    # The volume's root and the path under it that every open walks.
    root: str
    relative: str


def etag_of(content: bytes) -> str:
    return '"' + hashlib.sha256(content).hexdigest() + '"'


def _parse_if_match(value: str | None) -> set[str]:
    if not value:
        return set()
    tags = set()
    for part in value.split(','):
        part = part.strip()
        if part.startswith('W/'):
            part = part[2:]
        if part:
            tags.add(part if part.startswith('"') else f'"{part}"')
    return tags


# ------------------------------------------------------------------ resolve

def _git_document(record_path: str, artifact: Artifact | None = None) -> Document:
    """``git/<repo>/<path>`` in the working tree."""
    parts = gitrepo.split_record_path(record_path)
    if parts is None:
        raise DocumentError(404, {'error': 'not a git-portion document'})
    name, relative = parts
    try:
        repo = gitrepo.Repo(name)
        relative = gitrepo.clean_relative_path(relative)
    except gitrepo.BadPath as err:
        raise DocumentError(404, {'error': str(err)}) from None
    if not repo.has_work_tree():
        raise DocumentError(404, {'error': f'no library repository {name!r}'})
    full = os.path.join(repo.work_dir, relative)
    if os.path.realpath(full) != full:
        raise DocumentError(404, {'error': 'the path resolves through a symbolic link'})
    return Document(ref=record_path, artifact=artifact, in_git_portion=True, root=gitrepo.work_root(),
                    relative=f'{name}/{relative}')


def resolve(ref: str) -> Document:
    """The document ``ref`` names: an artifact id, or ``git/<repo>/<path>``."""
    try:
        artifact_id = uuid.UUID(ref)
    except ValueError:
        artifact_id = None
    if artifact_id is None:
        record = Artifact.objects.filter(file=ref, source=SOURCE_GIT).first()
        return _git_document(ref, record)
    artifact = Artifact.objects.filter(pk=artifact_id).first()
    if artifact is None:
        raise DocumentError(404, {'error': 'not found'})
    if artifact.source == SOURCE_GIT:
        return _git_document(artifact.path, artifact)
    root = os.path.realpath(artifact.file.storage.location)
    relative = storage.artifact_relative_path(artifact.id)
    full = os.path.join(root, relative)
    if os.path.realpath(full) != full:
        raise DocumentError(404, {'error': 'the path resolves through a symbolic link'})
    return Document(ref=str(artifact.id), artifact=artifact, in_git_portion=False, root=root, relative=relative)


# --------------------------------------------------------------------- read

def read_bytes(document: Document) -> bytes | None:
    """The file's bytes, or None when there is no regular file there. Opens
    with ``open_beneath``: a symbolic link, at the file or any directory
    above it, is not followed."""
    try:
        fd = storage.open_beneath(document.root, document.relative, os.O_RDONLY | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        chunks = []
        while chunk := os.read(fd, 1 << 20):
            chunks.append(chunk)
        return b''.join(chunks)
    finally:
        os.close(fd)


# --------------------------------------------------------------------- save

def _write(document: Document, content: bytes) -> None:
    """Overwrite the file in place (same inode, owner and group), never
    through a link at the file or any directory above it, and leave it
    ``0664``."""
    try:
        fd = storage.open_beneath(document.root, document.relative, os.O_WRONLY | os.O_TRUNC | os.O_NONBLOCK)
    except OSError:
        raise DocumentError(409, {'error': 'the document is gone'}) from None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise DocumentError(409, {'error': 'the document is gone'})
        view = memoryview(content)
        while view:
            view = view[os.write(fd, view):]
        try:
            os.fchmod(fd, storage.FILE_MODE)
        except PermissionError:
            pass  # another user's file; its mode stays as that user left it
    finally:
        os.close(fd)


def save(document: Document, content: bytes, if_match: str | None) -> dict:
    """REQ-09's save. Returns the response body; raises ``DocumentError``."""
    expected = _parse_if_match(if_match)
    if not expected:
        raise DocumentError(428, {'error': 'a save carries the ETag its client read, in If-Match'})
    with gitrepo.git_lock():
        present = read_bytes(document)
        if present is None:
            raise DocumentError(409, {'error': 'the document is gone'})
        if etag_of(present) not in expected:
            raise DocumentError(409, {'error': 'the document changed since it was read',
                                      'etag': etag_of(present)})
        _write(document, content)
        if not document.in_git_portion:
            with transaction.atomic():
                announce.announce_change(Artifact.objects.select_for_update().get(pk=document.artifact.pk))
    return {'ref': document.ref, 'etag': etag_of(content)}


# --------------------------------------------------------------------- list

# A directory that is gone, is a link, or is no longer a directory when it is
# opened: the listing skips it.
_NOT_A_DIRECTORY = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP)


def _open_child_directory(parent_fd: int, name: str) -> int | None:
    """``name`` under the directory ``parent_fd`` holds, opened with
    ``O_NOFOLLOW`` relative to it; ``None`` if it is no longer a directory."""
    try:
        return os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=parent_fd)
    except OSError as err:
        if err.errno in _NOT_A_DIRECTORY:
            return None
        raise


def _governing_prd(record: Artifact) -> dict:
    """The ``governingPrd`` key of a Feature Specification's entry, ``null``
    when its link is empty; no key for any other document (Governing PRD Link
    REQ-07). The id is the record's own column: no query is run for it."""
    if record.document_type_id != FEATURE_TYPE:
        return {}
    return {'governingPrd': str(record.governing_prd_id) if record.governing_prd_id is not None else None}


def _tree(directory_fd: int, relative: str, repo: gitrepo.Repo, records: dict[str, Artifact]) -> list[dict]:
    """The entries of the directory ``directory_fd`` holds. A file with a
    record carries its ``id``, ``documentType`` and ``status``, the values the
    status read returns (REQ-05), and a Feature Specification its
    ``governingPrd``; a file with none carries ``id: null`` and
    none of them. The walk is by
    descriptor: each subdirectory is opened from its parent's descriptor
    with ``O_NOFOLLOW`` and listed through that descriptor, so a
    subdirectory swapped for a link after it is seen as a directory is
    skipped, never listed (REQ-09; §4 Security)."""
    entries = []
    with os.scandir(directory_fd) as scan:
        for entry in sorted(scan, key=lambda e: e.name):
            if entry.name == '.git':
                continue
            path = f'{relative}/{entry.name}' if relative else entry.name
            if entry.is_dir(follow_symlinks=False):
                child_fd = _open_child_directory(directory_fd, entry.name)
                if child_fd is None:
                    continue
                try:
                    entries.append({'name': entry.name, 'type': 'directory',
                                    'children': _tree(child_fd, path, repo, records)})
                finally:
                    os.close(child_fd)
            elif entry.is_file(follow_symlinks=False):
                record_path = repo.record_path(path)
                record = records.get(record_path)
                item = {'name': entry.name, 'type': 'file', 'ref': record_path,
                        'id': str(record.id) if record is not None else None}
                if record is not None:
                    item['documentType'] = record.document_type_id
                    item['status'] = record.status
                    item.update(_governing_prd(record))
                entries.append(item)
    return entries


def _unmerged_count(repo: gitrepo.Repo) -> int:
    """How many paths differ between the working tree and ``main``: added,
    changed and removed, registered or not (REQ-05). It is what Merge to main
    would commit, found the way the merge finds it, ``git add --all``'s view
    of the working tree (untracked files, ``.gitignore`` honoured), but
    read-only: ``--no-optional-locks`` keeps the diff from refreshing the
    index, and nothing is staged. ``--no-renames`` counts a rename as the
    removal and the addition it is."""
    tracked = repo.git('--no-optional-locks', 'diff', '--name-only', '--no-renames', '-z', gitrepo.MAIN_BRANCH, '--',
                       work_tree=True).stdout
    untracked = repo.git('--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z',
                         work_tree=True).stdout
    return len({path for path in (tracked + untracked).split(b'\0') if path})


def listing() -> dict:
    """The git portion as a tree per repository, read from the working
    tree, with each repository's ``unmerged`` count (REQ-05), and the other
    artifacts by original filename."""
    records = {a.path: a for a in Artifact.objects.filter(source=SOURCE_GIT).only(
        'id', 'file', 'document_type', 'status', 'governing_prd')}
    repos = []
    for name in gitrepo.list_repos():
        repo = gitrepo.Repo(name)
        if not repo.has_work_tree():
            continue
        try:
            work_fd = storage.open_directory_beneath(gitrepo.work_root(), name)
        except OSError as err:
            if err.errno in _NOT_A_DIRECTORY:
                continue
            raise
        try:
            repos.append({'repo': name, 'tree': _tree(work_fd, '', repo, records),
                          'unmerged': _unmerged_count(repo)})
        finally:
            os.close(work_fd)
    others = [{'id': str(a.id), 'originalFilename': a.original_filename, 'source': a.source, **_governing_prd(a)}
              for a in Artifact.objects.exclude(source=SOURCE_GIT).order_by('original_filename', 'id')
              .only('id', 'original_filename', 'source', 'document_type', 'governing_prd')]
    return {'git': repos, 'artifacts': others}
