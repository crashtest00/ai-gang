"""
Registration of a file an agent wrote — Agent Document Access REQ-05, REQ-06.

An agent writes a file under ``_incoming/<agentId>/`` on the library volume,
then calls ``POST /artifacts/register``. In one step Core assigns a canonical
id, moves the file to its id path with a same-volume rename, creates the
record (``source`` ``agent``, ``uploaded_by`` ``<agentId>:<sessionId>``, and
the document type when one is given) and writes the ``artifact.uploaded``
event to the outbox in the same transaction. Nothing else makes an agent's
file an artifact: a file with no call has no record.

**Confinement** (REQ-06). The path is joined to the volume root and
normalized; it must then lie inside ``_incoming/<agentId>/`` for the
credential's own agent id, and resolving it must not pass through a symbolic
link (its real path must equal its normalized path). It must name a regular
file. The file is opened with ``O_NOFOLLOW`` before the rename, and the
renamed file's inode is compared with the opened one after it: a path swapped
for another between the check and the rename is put back and refused.
"""

from __future__ import annotations

import os
import stat
import uuid

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from . import events, storage
from .models import SOURCE_AGENT, Artifact, DocumentType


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


def register_incoming(*, agent_id: str, session_id: str, incoming_path: str, original_filename: str,
                      document_type: str | None) -> Artifact:
    """REQ-05's one step. Raises ``RegistrationRefused`` and leaves the file
    where it was when anything is refused or fails."""
    type_row = None
    if document_type is not None:
        type_row = DocumentType.objects.filter(pk=document_type).first()
        if type_row is None:
            raise RegistrationRefused(400, f'{document_type!r} is not a valid document type')

    source = _confined_source(agent_id, incoming_path)
    try:
        fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        raise RegistrationRefused(404, 'incoming file not found') from None
    except OSError as err:
        raise RegistrationRefused(400, f'incomingPath cannot be opened as a regular file: {err.strerror}') from None
    try:
        opened = os.fstat(fd)
    finally:
        os.close(fd)
    if not stat.S_ISREG(opened.st_mode):
        raise RegistrationRefused(400, 'incomingPath does not name a regular file')

    artifact_id = uuid.uuid4()
    relative = storage.artifact_relative_path(artifact_id)
    destination = storage.artifact_storage().path(relative)
    shard = os.path.dirname(destination)
    if not os.path.isdir(shard):
        os.makedirs(shard, exist_ok=True)
        # Whatever the process umask: group-writable, keeping the
        # set-group-id bit the shard inherits from the volume's root.
        os.chmod(shard, (os.stat(shard).st_mode & stat.S_ISGID) | storage.DIRECTORY_MODE)
    try:
        os.rename(source, destination)
    except FileNotFoundError:
        # A replay racing this call moved it first.
        raise RegistrationRefused(404, 'incoming file not found') from None
    moved = os.lstat(destination)
    if (moved.st_dev, moved.st_ino) != (opened.st_dev, opened.st_ino):
        os.rename(destination, source)
        raise RegistrationRefused(400, 'incomingPath changed while it was being registered')

    try:
        os.chmod(destination, storage.FILE_MODE)
        now = timezone.now()
        with transaction.atomic():
            artifact = Artifact.objects.create(
                id=artifact_id, file=relative, original_filename=original_filename,
                uploaded_by=f'{agent_id}:{session_id}', created_at=now, updated_at=now,
                document_type=type_row, source=SOURCE_AGENT,
            )
            events.record_upload(artifact, created=True)
    except BaseException:
        os.rename(destination, source)
        raise
    return artifact
