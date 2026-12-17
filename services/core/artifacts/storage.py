"""
Volume-backed storage for artifact files — artifact-ingress.md REQ-02
(the stored file is the record), REQ-04 (re-upload replaces content under
the same id and path) and REQ-05 (values that become paths are validated).

Layout (the open question the spec leaves to implementation, §6.1):

    <ARTIFACT_ROOT>/<first two characters of the id>/<the id>

e.g. artifact ``3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77`` is stored at
``<ARTIFACT_ROOT>/3f/3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77``. The path is
derived from the canonical id and from nothing else — see ``upload_to``.
A human on the host takes the first two characters of an id, and the file
is there under its full id; that predictability is what REQ-02's in-place
editing depends on. The two-character shard exists so the root does not
become one directory holding every artifact in the instance.

Files carry **no extension**: the original filename never reaches the
filesystem at all (REQ-05), so there is nothing to take an extension
from, and nothing on the volume that a tool could dispatch on by name.
This is the same "custody without interpretation" line the PRD draws
(§8) expressed in the layout.

**Modes** (Agent Document Access REQ-05, REQ-07). Core's ``api`` runs as
root, while the PM Agents container runs as a non-root user that has to
create files under ``_incoming/<agentId>/`` and edit stored artifacts in
place. The library is shared through its group: ``prepare_library_volumes``
(run as ``api`` starts) gives the volume's directories the PM Agents
container's group with the set-group-id bit, so every file and directory
made under them inherits that group, and this storage writes files
group-writable (``FILE_MODE``) in group-writable directories
(``DIRECTORY_MODE``).

**Links** (Agent Document Access §4 Security; row 16's decision). The
volume is shared with the PM Agents container's group, so any file or
directory on it can be swapped for a symbolic link. Core opens a stored file
only through ``open_beneath``/``open_stored_file``: no link is followed,
at the file or at any directory between the root and it.

**Not here.** ``INCOMING_DIR`` (``_incoming/``) is where an agent writes a
file before registering it (REQ-05); ``GIT_DIR`` (``git/``) is the mount
point of the library's git portion (REQ-02). Neither is an id path, and no
id path can collide with them: a shard is two hex digits.
"""

from __future__ import annotations

import os
import stat
import uuid

from django.conf import settings
from django.core.exceptions import SuspiciousFileOperation
from django.core.files.storage import FileSystemStorage

# Characters of the canonical id used as the shard directory name.
SHARD_LENGTH = 2

# Group-writable, so the PM Agents container's user, in the library's
# group, can edit a stored file in place (REQ-07). See "Modes" above.
FILE_MODE = 0o664
DIRECTORY_MODE = 0o775

INCOMING_DIR = '_incoming'
GIT_DIR = 'git'


class NotAStoredFile(OSError):
    """The path is not a regular file reached without a symbolic link."""


def _components(relative: str) -> list[str]:
    parts = relative.split('/')
    if not relative or relative.startswith('/') or any(p in ('', '.', '..') for p in parts):
        raise NotAStoredFile(f'{relative!r} is not a normalized relative path')
    return parts


def open_directory_beneath(root: str, relative: str, *, create: bool = False) -> int:
    """A descriptor for the directory ``root/relative`` (``''`` for ``root``
    itself), each component opened with ``O_NOFOLLOW`` from the one before it,
    as ``open_beneath`` does. With ``create``, a missing component is made
    with ``mkdir`` relative to its parent's descriptor (``mkdirat``, which
    follows no link either) and given ``DIRECTORY_MODE``, keeping the
    set-group-id bit it inherits, whatever the process umask. A link or a
    non-directory on the way raises ``OSError`` (``ELOOP`` or ``ENOTDIR``)."""
    parts = _components(relative) if relative else []
    directory = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        for part in parts:
            made = False
            if create:
                try:
                    os.mkdir(part, DIRECTORY_MODE, dir_fd=directory)
                    made = True
                except FileExistsError:
                    pass
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=directory)
            os.close(directory)
            directory = child
            if made:
                os.fchmod(directory, (os.fstat(directory).st_mode & stat.S_ISGID) | DIRECTORY_MODE)
    except BaseException:
        os.close(directory)
        raise
    return directory


def open_beneath(root: str, relative: str, flags: int, mode: int = 0o666, *, create_parents: bool = False) -> int:
    """A descriptor for ``root/relative``, opened following no symbolic link
    below ``root``: each directory is opened with ``O_NOFOLLOW`` from the one
    before it (``openat``), and the last component with ``flags`` and
    ``O_NOFOLLOW``. A link anywhere on the way raises ``OSError`` (``ELOOP``
    or ``ENOTDIR``), so a directory swapped for a link after a caller's
    checks is still not followed. ``root`` is trusted as it is; callers pass
    its real path. ``relative`` is ``a/b/c``: no empty, ``.`` or ``..``
    component. With ``create_parents``, missing directories are made as
    ``open_directory_beneath`` makes them."""
    parts = _components(relative)
    directory = open_directory_beneath(root, '/'.join(parts[:-1]), create=create_parents)
    try:
        return os.open(parts[-1], flags | os.O_NOFOLLOW | os.O_CLOEXEC, mode, dir_fd=directory)
    finally:
        os.close(directory)


def open_stored_file(name: str) -> int:
    """A read-only descriptor for the stored file ``name`` (a record's
    ``path``) under ``ARTIFACT_ROOT``. Refused with ``NotAStoredFile`` when
    the path resolves through a symbolic link (a real-path check, then
    ``open_beneath``, which closes the race between the two) or is not a
    regular file; ``FileNotFoundError`` when nothing is there."""
    root = os.path.realpath(settings.ARTIFACT_ROOT)
    full = os.path.join(root, name)
    if not os.path.lexists(full):
        raise FileNotFoundError(full)
    if os.path.realpath(full) != os.path.normpath(full):
        raise NotAStoredFile(f'{name!r} resolves through a symbolic link')
    try:
        fd = open_beneath(root, name, os.O_RDONLY | os.O_NONBLOCK)
    except FileNotFoundError:
        raise
    except OSError as err:
        raise NotAStoredFile(f'{name!r} is not a regular file reached without a link: {err}') from err
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise NotAStoredFile(f'{name!r} is not a regular file')
    return fd


def _validated_artifact_id(value) -> str:
    """REQ-05's validation for the one value that DOES become a path
    component: the canonical id.

    The returned string is re-derived from a parsed ``uuid.UUID`` rather
    than echoed back from the input, so what reaches the filesystem is
    always 32 hex digits and four hyphens whatever was handed in — a path
    separator, a ``..``, a NUL or a leading ``/`` cannot survive
    ``uuid.UUID()``. Anything that will not parse is refused outright,
    with Django's own ``SuspiciousFileOperation`` (which Django's request
    machinery already renders as a 400 rather than a 500).
    """
    try:
        parsed = uuid.UUID(str(value))
    except (AttributeError, TypeError, ValueError) as err:
        raise SuspiciousFileOperation(
            f'artifact id {value!r} is not a canonical id and cannot be used as a path component'
        ) from err
    return str(parsed)


def artifact_relative_path(artifact_id) -> str:
    """The storage-relative path for an artifact id — see the module
    docstring for the layout, and ``_validated_artifact_id`` for what
    makes it safe."""
    identifier = _validated_artifact_id(artifact_id)
    return f'{identifier[:SHARD_LENGTH]}/{identifier}'


def upload_to(instance, filename: str) -> str:
    """``FileField(upload_to=...)`` — the enforcement point for REQ-05.

    ``filename`` is the name the uploading client supplied. It is accepted
    and **ignored**: the path is a pure function of the canonical id, so
    an upload named ``../../etc/passwd`` has no route to the filesystem at
    all. The name itself is kept verbatim on the record
    (``Artifact.original_filename``) as an opaque string.
    """
    return artifact_relative_path(instance.id)


class ArtifactFileStorage(FileSystemStorage):
    """``FileSystemStorage`` rooted at ``settings.ARTIFACT_ROOT``, with
    Django's collision-renaming turned off.

    Two deliberate departures from the base class:

    - **``location``/``base_location`` are plain properties, not
      ``cached_property``.** ``StorageSettingsMixin._clear_cached_properties``
      only invalidates the base class's caches for ``MEDIA_ROOT`` and
      friends, so a cached location would ignore ``ARTIFACT_ROOT`` and
      silently pin the first value it ever saw.

    - **Re-upload overwrites in place (REQ-04).** Django's default is to
      keep both files by picking a new, random name on collision, which
      would change an artifact's path on every re-upload and break "the
      id, the path, and every reference already made to it" — so
      ``get_available_name`` returns the name unchanged, and
      ``OS_OPEN_FLAGS`` trades ``O_EXCL`` (fail if it exists) for
      ``O_TRUNC`` (truncate and rewrite).
    """

    # O_EXCL replaced by O_TRUNC: same path, new bytes (REQ-04).
    OS_OPEN_FLAGS = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_BINARY', 0)

    @property
    def base_location(self):
        return self._value_or_setting(self._location, settings.ARTIFACT_ROOT)

    @property
    def location(self):
        return os.path.abspath(self.base_location)

    @property
    def file_permissions_mode(self):
        return FILE_MODE

    @property
    def directory_permissions_mode(self):
        return DIRECTORY_MODE

    def get_available_name(self, name, max_length=None):
        return name

    def _save(self, name, content):
        """Writes the upload through ``open_beneath`` (Agent Document Access
        §4 Security; row 36): the shard is opened, or made, with no link
        followed, and the file is opened ``O_WRONLY|O_CREAT|O_TRUNC`` with
        ``O_NOFOLLOW`` relative to it and set to ``FILE_MODE`` by
        descriptor. A stored file or shard an agent swapped for a link
        raises ``NotAStoredFile`` and nothing is written, so the link's
        target is never written as root.

        The same descriptor serves a spooled large upload: its temp file is
        copied in, not moved, so the overwrite-in-place contract (REQ-04)
        holds for it as for a small one, and Django's ``file_move_safe``,
        which follows links, is never used.
        """
        root = os.path.realpath(self.location)
        try:
            fd = open_beneath(root, name, self.OS_OPEN_FLAGS | os.O_NONBLOCK, FILE_MODE, create_parents=True)
        except OSError as err:
            raise NotAStoredFile(f'{name!r} cannot be written without following a symbolic link: {err}') from err
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise NotAStoredFile(f'{name!r} is not a regular file')
            os.fchmod(fd, FILE_MODE)
            with os.fdopen(fd, 'wb', closefd=False) as out:
                for chunk in content.chunks():
                    out.write(chunk)
        finally:
            os.close(fd)
        return name


def artifact_storage() -> ArtifactFileStorage:
    """``FileField(storage=...)`` takes this callable rather than an
    instance, so the migration records a stable dotted path to it instead
    of a serialized storage object."""
    return ArtifactFileStorage()
