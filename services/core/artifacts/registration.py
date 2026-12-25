"""
Registration of a file an agent wrote — Agent Document Access REQ-05, REQ-06.

An agent writes a file under ``_incoming/<agentId>/`` on the library volume,
then calls ``POST /artifacts/register``. In one step Core assigns a canonical
id, moves the file to its id path with a same-volume rename, creates the
record (``source`` ``agent``, ``uploaded_by`` ``<agentId>:<sessionId>``, and
the document type when one is given, with a Feature Specification's governing
PRD, Governing PRD Link REQ-04) and writes the ``artifact.uploaded``
event to the outbox in the same transaction. Nothing else makes an agent's
file an artifact: a file with no call has no record.

**Confinement** (REQ-06). The path is joined to the volume root and
normalized; it must then lie inside ``_incoming/<agentId>/`` for the
credential's own agent id, and resolving it must not pass through a symbolic
link (its real path must equal its normalized path). It must name a regular
file. The file is opened with ``O_NOFOLLOW`` before the rename, and the
renamed file's inode is compared with the opened one after it: a path swapped
for another between the check and the rename is put back and refused.

**Links** (§4 Security; row 35). The artifact root and its shards are the PM
Agents container's group's to write, so the move names every file by its
directory's descriptor: no link at the incoming directory, the shard or the
destination is followed, and the mode is set by descriptor.
"""

from __future__ import annotations

import contextlib
import os
import stat
import uuid

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from . import events, in_progress, storage
from .models import (SOURCE_AGENT, UNSET, Artifact, DocumentType, MetadataRefused, check_governing_prd,
                     lock_records, record_governing_prd)


class RegistrationRefused(Exception):
    """Nothing was registered. ``status`` is the HTTP status to answer."""

    def __init__(self, status: int, reason: str):
        super().__init__(reason)
        self.status = status
        self.reason = reason


def _inside(path: str, directory: str) -> bool:
    return path == directory or path.startswith(directory + os.sep)


def _confined_source(agent_id: str, incoming_path: str) -> str:
    """The absolute path ``incoming_path`` names, once REQ-06's checks
    pass."""
    root = os.path.realpath(settings.ARTIFACT_ROOT)
    incoming_root = os.path.join(root, storage.INCOMING_DIR)
    own_dir = os.path.join(incoming_root, agent_id)
    if not incoming_path or '\x00' in incoming_path or os.path.isabs(incoming_path):
        raise RegistrationRefused(400, f'incomingPath must be a path under {storage.INCOMING_DIR}/{agent_id}/')
    candidate = os.path.normpath(os.path.join(root, incoming_path))
    if not _inside(candidate, own_dir):
        if _inside(candidate, incoming_root) and candidate != incoming_root:
            raise RegistrationRefused(400, "incomingPath belongs to another agent's directory")
        raise RegistrationRefused(400, f'incomingPath is outside {storage.INCOMING_DIR}/{agent_id}/')
    if os.path.realpath(candidate) != candidate:
        raise RegistrationRefused(400, 'incomingPath resolves through a symbolic link')
    try:
        mode = os.lstat(candidate).st_mode
    except FileNotFoundError:
        raise RegistrationRefused(404, 'incoming file not found') from None
    if stat.S_ISDIR(mode):
        raise RegistrationRefused(400, 'incomingPath names a directory')
    if not stat.S_ISREG(mode):
        raise RegistrationRefused(400, 'incomingPath does not name a regular file')
    return candidate


def _governing_prd(document_type: str | None, governing_prd) -> Artifact | None:
    """The PRD a file registered with this type links, or the refusal
    (Governing PRD Link REQ-04). Its row is locked until the caller's
    transaction ends."""
    try:
        with transaction.atomic():
            records = {} if governing_prd is UNSET else lock_records([governing_prd])
            return check_governing_prd(Artifact(), document_type, governing_prd, records)
    except MetadataRefused as err:
        raise RegistrationRefused(err.http_status, str(err)) from None


def register_incoming(*, agent_id: str, session_id: str, incoming_path: str, original_filename: str,
                      document_type: str | None, governing_prd=UNSET) -> Artifact:
    """REQ-05's one step. ``governing_prd`` is the PRD's artifact id: a
    Feature Specification needs one and no other document has one (Governing
    PRD Link REQ-04). It is checked with the type, before the file moves, and
    again with its row locked when the record is created. Raises ``RegistrationRefused`` and leaves the file
    where it was when anything is refused or fails."""
    type_row = None
    if document_type is not None:
        type_row = DocumentType.objects.filter(pk=document_type).first()
        if type_row is None:
            raise RegistrationRefused(400, f'{document_type!r} is not a valid document type')
    _governing_prd(document_type, governing_prd)

    source = _confined_source(agent_id, incoming_path)
    root = os.path.realpath(settings.ARTIFACT_ROOT)
    source_dir, source_name = os.path.split(os.path.relpath(source, root))
    artifact_id = uuid.uuid4()
    relative = storage.artifact_relative_path(artifact_id)
    shard_name, name = relative.split('/')

    # Every step names a file by its directory's descriptor, never by a path
    # (§4 Security; row 35): the incoming file is opened O_NOFOLLOW in its
    # directory, the shard is opened or made with no link followed, the
    # rename is renameat between the two descriptors, and the mode is set
    # with fchmod on the file's own descriptor. A link planted at the shard
    # name, or swapped in at the destination after the inode check, is never
    # followed.
    with contextlib.ExitStack() as descriptors:
        try:
            incoming_fd = storage.open_directory_beneath(root, source_dir)
        except FileNotFoundError:
            raise RegistrationRefused(404, 'incoming file not found') from None
        except OSError:
            raise RegistrationRefused(400, 'incomingPath resolves through a symbolic link') from None
        descriptors.callback(os.close, incoming_fd)
        try:
            fd = os.open(source_name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                         dir_fd=incoming_fd)
        except FileNotFoundError:
            raise RegistrationRefused(404, 'incoming file not found') from None
        except OSError as err:
            raise RegistrationRefused(400, f'incomingPath cannot be opened as a regular file: {err.strerror}') \
                from None
        descriptors.callback(os.close, fd)
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode):
            raise RegistrationRefused(400, 'incomingPath does not name a regular file')
        try:
            shard_fd = storage.open_directory_beneath(root, shard_name, create=True)
        except OSError:
            raise RegistrationRefused(409, f"the id path's directory {shard_name}/ is a symbolic link or not a "
                                           'directory; nothing was registered') from None
        descriptors.callback(os.close, shard_fd)

        def put_back():
            os.rename(name, source_name, src_dir_fd=shard_fd, dst_dir_fd=incoming_fd)

        try:
            os.rename(source_name, name, src_dir_fd=incoming_fd, dst_dir_fd=shard_fd)
        except FileNotFoundError:
            # A replay racing this call moved it first.
            raise RegistrationRefused(404, 'incoming file not found') from None
        moved = os.stat(name, dir_fd=shard_fd, follow_symlinks=False)
        if (moved.st_dev, moved.st_ino) != (opened.st_dev, opened.st_ino):
            put_back()
            raise RegistrationRefused(400, 'incomingPath changed while it was being registered')

        try:
            # The descriptor opened before the rename is the file the inode
            # check matched, wherever a swap has since put a link.
            os.fchmod(fd, storage.FILE_MODE)
            now = timezone.now()
            with transaction.atomic():
                prd = _governing_prd(document_type, governing_prd)
                artifact = Artifact.objects.create(
                    id=artifact_id, file=relative, original_filename=original_filename,
                    uploaded_by=f'{agent_id}:{session_id}', created_at=now, updated_at=now,
                    document_type=type_row, source=SOURCE_AGENT, governing_prd=prd,
                )
                if prd is not None:
                    record_governing_prd(artifact, previous=None, new=prd, actor=artifact.uploaded_by, changed_at=now)
                events.record_upload(artifact, created=True)
                in_progress.trigger(artifact)
        except BaseException:
            put_back()
            raise
    return artifact
