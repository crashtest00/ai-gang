"""
``python manage.py prepare_library_volumes`` — makes the library writable by
the PM Agents container (Agent Document Access REQ-01, REQ-02, REQ-05,
REQ-07). ``docker-compose.yml`` runs it as ``api`` starts, as root, before
gunicorn; it is idempotent.

Core's ``api`` runs as root; the PM Agents container runs as a non-root
user whose group is ``LIBRARY_GID``. That user has to create files under
``_incoming/<agentId>/`` (REQ-05), edit stored artifacts in place (REQ-07)
and write the working tree (REQ-02). So this command:

- creates ``_incoming/`` under ``ARTIFACT_ROOT``;
- gives every directory on the artifact volume the group ``LIBRARY_GID``
  and mode ``2775``: the set-group-id bit makes every file and directory
  created under them, by Core or by an agent, take that group;
- gives the working tree's root ``LIBRARY_WORK_ROOT`` the group
  ``LIBRARY_GID`` and mode ``2755``: not group-writable, so an agent cannot
  rename a repository's working tree ``<LIBRARY_WORK_ROOT>/<repo>`` aside and
  put a link in its place for Core's git to follow as root (§4 Security;
  doc-vs-code audit row 33). The working trees under it are made by Core's
  git with umask ``002`` and take the set-group-id bit, so they are
  ``2775`` and the agents write in them (REQ-02);
- gives every regular file on the artifact volume that group and makes it
  group-writable (``0664``, what ``artifacts/storage.py`` writes).

It leaves ``git/``, the git portion's ``main`` (``library-main``), alone:
nothing but Core's library app writes ``main`` (REQ-02). Without
``LIBRARY_GID`` it creates ``_incoming/`` and sets the modes, and changes no
group.

**It follows no symbolic link** (row 16's decision). The volume is the PM
Agents container's to write, so any entry can be swapped for a link while
this runs as root. The walk opens every directory and file with
``O_NOFOLLOW`` relative to its parent's descriptor (``openat``), and sets
the group and mode on that descriptor (``fchown``, ``fchmod``): a link is
never opened, so its target's mode and group are never changed, whenever
the swap happens.
"""

from __future__ import annotations

import os
import stat

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from artifacts import storage

SHARED_DIRECTORY_MODE = 0o2775
# The working trees' root: its entries are Core's alone (row 33).
WORK_ROOT_MODE = 0o2755


def _group(gid):
    if gid is None:
        return None
    try:
        return int(gid)
    except ValueError as err:
        raise CommandError(f'LIBRARY_GID must be a numeric group id, not {gid!r}') from err


def _share(fd: int, mode: int, gid) -> bool:
    """Give the open file or directory ``fd`` the group and mode."""
    st = os.fstat(fd)
    changed = False
    if gid is not None and st.st_gid != gid:
        os.fchown(fd, -1, gid)
        changed = True
    # A chown clears the set-group-id bit, so the mode is set after it.
    if changed or stat.S_IMODE(st.st_mode) != mode:
        os.fchmod(fd, mode)
        changed = True
    return changed


_OPEN_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


def _share_tree(directory: int, gid, *, skip: tuple[str, ...] = ()) -> int:
    """Share the open directory ``directory`` and everything under it,
    opening each entry relative to it with ``O_NOFOLLOW``; a link (``ELOOP``)
    or an entry that vanished is skipped. Returns how many paths changed."""
    changed = _share(directory, SHARED_DIRECTORY_MODE, gid)
    for name in sorted(os.listdir(directory)):
        if name in skip:
            continue
        try:
            fd = os.open(name, _OPEN_FLAGS, dir_fd=directory)
        except OSError:
            continue  # a link, or gone since the listing
        try:
            mode = os.fstat(fd).st_mode
            if stat.S_ISDIR(mode):
                changed += _share_tree(fd, gid)
            elif stat.S_ISREG(mode):
                changed += _share(fd, storage.FILE_MODE, gid)
        finally:
            os.close(fd)
    return changed


def _open_root(path: str) -> int:
    """A volume's root, by the real path the operator's setting names: the
    mount point itself is not on the volume, so it is not the agents' to
    swap."""
    return os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)


class Command(BaseCommand):
    help = "Create _incoming/ and share the library volumes with the PM Agents container's group."

    def handle(self, *args, **options):
        gid = _group(os.environ.get('LIBRARY_GID') or None)
        root = os.path.realpath(settings.ARTIFACT_ROOT)
        if not os.path.isdir(root):
            raise CommandError(f'ARTIFACT_ROOT {root} is not a directory')
        os.makedirs(os.path.join(root, storage.INCOMING_DIR), exist_ok=True)

        fd = _open_root(root)
        try:
            changed = _share_tree(fd, gid, skip=(storage.GIT_DIR,))
        finally:
            os.close(fd)

        work_root = os.environ.get('LIBRARY_WORK_ROOT')
        if work_root:
            if not os.path.isdir(work_root):
                raise CommandError(f'LIBRARY_WORK_ROOT {work_root} is not a directory')
            fd = _open_root(os.path.realpath(work_root))
            try:
                changed += _share(fd, WORK_ROOT_MODE, gid)
            finally:
                os.close(fd)

        self.stdout.write(f'[library] {root} shared with group {gid if gid is not None else "(unchanged)"}; '
                          f'{changed} path(s) changed')
