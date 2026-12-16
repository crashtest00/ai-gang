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
- gives every directory on the artifact volume, and the working tree's root
  ``LIBRARY_WORK_ROOT``, the group ``LIBRARY_GID`` and mode ``2775``: the
  set-group-id bit makes every file and directory created under them,
  by Core or by an agent, take that group;
- gives every regular file on the artifact volume that group and makes it
  group-writable (``0664``, what ``artifacts/storage.py`` writes).

It leaves ``git/``, the git portion's ``main`` (``library-main``), alone:
nothing but Core's library app writes ``main`` (REQ-02). It follows no
symbolic link. Without ``LIBRARY_GID`` it creates ``_incoming/`` and sets
the modes, and changes no group.
"""

from __future__ import annotations

import os
import stat

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from artifacts import storage

SHARED_DIRECTORY_MODE = 0o2775


def _group(gid):
    if gid is None:
        return None
    try:
        return int(gid)
    except ValueError as err:
        raise CommandError(f'LIBRARY_GID must be a numeric group id, not {gid!r}') from err


def _share(path: str, mode: int, gid, st: os.stat_result) -> bool:
    changed = False
    if gid is not None and st.st_gid != gid:
        os.chown(path, -1, gid, follow_symlinks=False)
        changed = True
    # A chown clears the set-group-id bit, so the mode is set after it.
    if changed or stat.S_IMODE(st.st_mode) != mode:
        os.chmod(path, mode)
        changed = True
    return changed


class Command(BaseCommand):
    help = "Create _incoming/ and share the library volumes with the PM Agents container's group."

    def handle(self, *args, **options):
        gid = _group(os.environ.get('LIBRARY_GID') or None)
        root = os.path.realpath(settings.ARTIFACT_ROOT)
        if not os.path.isdir(root):
            raise CommandError(f'ARTIFACT_ROOT {root} is not a directory')
        os.makedirs(os.path.join(root, storage.INCOMING_DIR), exist_ok=True)

        changed = 0
        for dirpath, dirnames, filenames in os.walk(root):
            if dirpath == root and storage.GIT_DIR in dirnames:
                dirnames.remove(storage.GIT_DIR)
            changed += _share(dirpath, SHARED_DIRECTORY_MODE, gid, os.lstat(dirpath))
            for name in filenames:
                path = os.path.join(dirpath, name)
                st = os.lstat(path)
                if stat.S_ISREG(st.st_mode):
                    changed += _share(path, storage.FILE_MODE, gid, st)

        work_root = os.environ.get('LIBRARY_WORK_ROOT')
        if work_root:
            if not os.path.isdir(work_root):
                raise CommandError(f'LIBRARY_WORK_ROOT {work_root} is not a directory')
            changed += _share(work_root, SHARED_DIRECTORY_MODE, gid, os.lstat(work_root))

        self.stdout.write(f'[library] {root} shared with group {gid if gid is not None else "(unchanged)"}; '
                          f'{changed} path(s) changed')
