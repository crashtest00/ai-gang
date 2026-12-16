"""
``python manage.py library_import --folder strategy/ --from <path> [--repo <name>]``
— an operator imports an existing folder once (Agent Document Access
REQ-14, E-5).

Run in Core's ``api`` container with the source folder mounted there. It:

1. lists the regular files under ``--from`` (no symbolic link, nothing under
   a ``.git`` directory) and prints the record path each will have,
   ``git/<repo>/<folder>/<file>``, before anything is written; a path longer
   than the record's 255 characters stops the import here;
2. creates the repository if it is absent (``main``, REQ-13);
3. copies the files into ``main``'s checkout at ``<folder>/``, following no
   symbolic link under ``main`` (a link where a directory should be stops the
   import, naming the path, before anything is committed) and reading each
   from ``--from`` by descriptor, following no symbolic link there either (a
   listed file that has become a link, is reached through one, is not a
   regular file, or is gone stops the import, naming it),
   and commits them
   as one commit with the trailer ``Actor: library-import``; nothing changed
   means no commit. Every source file is opened before the first write, so
   a refused one stops the import with ``main`` untouched; if a write then
   fails, the files written so far are put back as ``HEAD`` has them (or
   removed, if new), so a stopped import leaves ``main``'s checkout as it
   found it;
4. makes the working tree (``work``) if there is none;
5. registers each listed file that has no record, as a merge does
   (REQ-17), with creator ``library-import`` and the file's latest commit
   on ``main``; a listed file that has a record keeps it, and is announced
   (REQ-18) if its latest commit is not the recorded one.

It registers only the files it listed. Running it again on an unchanged
folder makes no commit and no record.
"""

from __future__ import annotations

import contextlib
import errno
import os
import shutil
import stat

from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from artifacts import storage

from library import announce, gitrepo

ACTOR = 'library-import'
DEFAULT_REPO = 'library'


def _source_files(source: str) -> list[str]:
    """Regular files under ``source``, relative, sorted; links not
    followed."""
    found = []
    for dirpath, dirnames, filenames in os.walk(source):
        dirnames[:] = sorted(d for d in dirnames if d != '.git' and not os.path.islink(os.path.join(dirpath, d)))
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            if os.path.isfile(full) and not os.path.islink(full):
                found.append(os.path.relpath(full, source).replace(os.sep, '/'))
    return found


class SourceRefused(OSError):
    """A listed source file that cannot be read without following a link,
    or is not a regular file."""


def _open_source(source: str, relative: str) -> int:
    """A read-only descriptor for the listed file ``source/relative``,
    opened following no symbolic link beneath ``source`` (§4 Security;
    row 40): a file, or a directory above it, swapped for a link after the
    listing raises ``SourceRefused``, as does anything not a regular file."""
    try:
        fd = storage.open_beneath(source, relative, os.O_RDONLY | os.O_NONBLOCK)
    except OSError as err:
        raise SourceRefused(err.errno, err.strerror) from err
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise SourceRefused(errno.EINVAL, 'not a regular file')
    return fd


def _write_beneath(main_dir: str, path: str, source_fd: int) -> None:
    """Copy the open source file ``source_fd`` (closed here) to
    ``main_dir/path`` following no link under
    ``main`` (§4 Security; row 34): each directory is opened, or made, with
    ``O_NOFOLLOW`` from the one before it, a link at the file's own name is
    removed (``unlinkat``, which follows nothing), and the file is opened
    ``O_NOFOLLOW`` in its directory and set to ``0664`` by descriptor. A
    directory on the way that is a link raises ``OSError``."""
    src = open(source_fd, 'rb')
    try:
        directory, name = os.path.split(path)
        dir_fd = storage.open_directory_beneath(main_dir, directory, create=True)
        try:
            with contextlib.suppress(FileNotFoundError):
                if stat.S_ISLNK(os.stat(name, dir_fd=dir_fd, follow_symlinks=False).st_mode):
                    os.unlink(name, dir_fd=dir_fd)
            fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                         storage.FILE_MODE, dir_fd=dir_fd)
        finally:
            os.close(dir_fd)
    except BaseException:
        src.close()
        raise
    with open(fd, 'wb') as out, src:
        if not stat.S_ISREG(os.fstat(out.fileno()).st_mode):
            raise OSError(errno.EINVAL, 'not a regular file')
        os.fchmod(out.fileno(), storage.FILE_MODE)
        shutil.copyfileobj(src, out)


@contextlib.contextmanager
def _named_refusal(repo: gitrepo.Repo, path: str):
    try:
        yield
    except SourceRefused as err:
        raise CommandError(f'{repo.record_path(path)}: not imported: its source file is a symbolic link, is reached '
                           f'through one, is not a regular file, or is gone ({err.strerror}); nothing was written to '
                           f'main') from err
    except OSError as err:
        raise CommandError(f'{repo.record_path(path)}: not written: a directory on its path in main is a symbolic '
                           f'link or not a directory ({err.strerror}); nothing was committed, and main\'s checkout '
                           f'is restored') from err


def _restore(repo: gitrepo.Repo, written: list[str]) -> None:
    """Put back the files a failed import wrote, or began to write, in
    ``main``'s checkout, so the import leaves it as it found it (row 45).
    Each path's directory is opened following no link under ``main``; one
    not reached that way was not written and is left. A path ``HEAD``
    tracks is then checked out from ``HEAD``; any other is removed
    (``unlinkat`` in that directory, which follows nothing)."""
    has_head = repo.git('rev-parse', '--verify', '--quiet', 'HEAD', check=False).returncode == 0
    tracked = set(repo.git('ls-tree', '-r', '-z', '--name-only', 'HEAD').stdout.decode('utf-8').split('\x00')
                  if has_head else ())
    checkout = []
    for path in written:
        directory, name = os.path.split(path)
        try:
            dir_fd = storage.open_directory_beneath(repo.main_dir, directory)
        except OSError as err:
            if err.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
                continue
            raise
        try:
            if path in tracked:
                checkout.append(path)
            else:
                with contextlib.suppress(FileNotFoundError):
                    os.unlink(name, dir_fd=dir_fd)
        finally:
            os.close(dir_fd)
    if checkout:
        repo.git('checkout', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul',
                 stdin=b''.join(p.encode('utf-8') + b'\x00' for p in checkout))


class Command(BaseCommand):
    help = "Import an existing folder into the library's git portion and register its files (once)."

    def add_arguments(self, parser):
        parser.add_argument('--folder', required=True, help='The folder inside the repository, e.g. strategy/.')
        parser.add_argument('--from', dest='source', required=True, help='The folder to import, as mounted here.')
        parser.add_argument('--repo', default=DEFAULT_REPO, help=f'The repository (default {DEFAULT_REPO}).')

    def handle(self, *args, folder, source, repo, **options):
        try:
            repo = gitrepo.Repo(repo)
            folder = gitrepo.clean_relative_path(folder.rstrip('/'))
        except gitrepo.BadPath as err:
            raise CommandError(str(err)) from err
        source = os.path.realpath(source)
        if not os.path.isdir(source):
            raise CommandError(f'--from {source} is not a directory')
        files = [f'{folder}/{relative}' for relative in _source_files(source)]
        if not files:
            raise CommandError(f'--from {source} holds no file to import')
        too_long = [p for p in files if len(repo.record_path(p)) > gitrepo.MAX_RECORD_PATH]
        if too_long:
            raise CommandError(f'record paths are at most {gitrepo.MAX_RECORD_PATH} characters; too long: '
                               + ', '.join(too_long))

        self.stdout.write(f'[library_import] will register {len(files)} file(s) in {repo.name}:')
        for path in files:
            self.stdout.write(f'  {repo.record_path(path)}')

        # Every source file is opened before anything is written, so a
        # refused one stops the import with ``main`` untouched (row 45).
        opened: dict[str, int] = {}
        try:
            for path in files:
                with _named_refusal(repo, path):
                    opened[path] = _open_source(source, path[len(folder) + 1:])
            with gitrepo.git_lock():
                self._write_and_register(repo, folder, files, opened)
        finally:
            for fd in opened.values():
                os.close(fd)

    def _write_and_register(self, repo: gitrepo.Repo, folder: str, files: list[str], opened: dict[str, int]) -> None:
        if not repo.exists():
            repo.create()
            self.stdout.write(f'[library_import] created repository {repo.main_dir}')
        # Every directory first, so a link on the way stops the import
        # before any file is written; the writes then follow no link
        # whatever has changed since.
        for path in files:
            with _named_refusal(repo, path):
                os.close(storage.open_directory_beneath(repo.main_dir, os.path.dirname(path), create=True))
        written: list[str] = []
        try:
            for path in files:
                written.append(path)
                with _named_refusal(repo, path):
                    _write_beneath(repo.main_dir, path, opened.pop(path))
        except BaseException:
            _restore(repo, written)
            raise
        repo.git('add', '--pathspec-from-file=-', '--pathspec-file-nul',
                 stdin=b''.join(p.encode('utf-8') + b'\x00' for p in files))
        has_head = repo.git('rev-parse', '--verify', '--quiet', 'HEAD', check=False).returncode == 0
        staged = repo.git('diff', '--cached', '--quiet', check=False).returncode != 0 if has_head else True
        if staged:
            repo.git('commit', '--quiet', '-m', gitrepo.commit_message(f'Import {folder}/', ACTOR))
            self.stdout.write(f'[library_import] committed {repo.rev(gitrepo.MAIN_BRANCH)} to main')
        else:
            self.stdout.write('[library_import] nothing changed; no commit')
        repo.ensure_work_tree()

        registered = announced = 0
        with transaction.atomic():
            existing = announce.records_by_path(repo.record_path(p) for p in files)
            for path in files:
                commit = repo.latest_commit(path)
                record = existing.get(repo.record_path(path))
                if record is None:
                    artifact = announce.register_git_file(repo.record_path(path), commit=commit, actor=ACTOR)
                    self.stdout.write(f'  registered {artifact.id} {artifact.path}')
                    registered += 1
                elif record.latest_commit != commit:
                    announce.announce_change(record, commit=commit)
                    announced += 1
        self.stdout.write(f'[library_import] {registered} registered, {announced} announced, '
                          f'{len(files) - registered - announced} unchanged')
