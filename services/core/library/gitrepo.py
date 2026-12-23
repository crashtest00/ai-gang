"""
The library's git portion — Agent Document Access REQ-02, REQ-13, REQ-16.

**Layout.** One git repository per project, each named by a directory:

- ``<ARTIFACT_ROOT>/git/<repo>/`` is the repository, with ``main`` checked
  out. ``git/`` is the ``library-main`` volume, so Core's reads and the
  librarian see a merged document as ``git/<repo>/<path>`` under the
  artifact root (E-1), which is the record's ``path``.
- ``<LIBRARY_WORK_ROOT>/<repo>/`` is the repository's single working tree,
  a ``git worktree`` with the branch ``work`` checked out, on the
  ``library-work`` volume. Every person and agent edits it.

``git branch`` lists ``main`` and ``work`` and nothing else.

**One git operation at a time** (REQ-16). Saves, merges, the import and the
reconcile pass take ``git_lock``, a PostgreSQL session-level advisory lock
(``pg_advisory_lock``) on one fixed key. Django gives every thread its own
database connection, so the lock excludes two threads of one ``gunicorn``
worker as well as two workers, ``library_import`` and ``library_reconcile``.

**Which repository git reads** (REQ-02, REQ-16). Core never lets git find
the repository from a directory: every call names the git directory and the
work tree explicitly (``--git-dir``, ``--work-tree``). The working tree is on
``library-work``, which the PM Agents container writes, so its ``.git`` file
is the agents' to rewrite; Core never reads it. A call on the working tree
uses the worktree's administrative directory under ``main``'s ``.git/worktrees/``
(``library-main``, which only Core writes), found from ``main``'s side. Every
call also sets ``core.fsmonitor=false``, which overrides any repository's
config, so no fsmonitor program runs, including one named by a repository an
agent nests in the working tree.

**Links** (REQ-02, REQ-16; §4 Security; row 33). Core runs git as root on a
working tree the PM Agents container writes. Two things keep a link at
``<LIBRARY_WORK_ROOT>/<repo>`` from sending git outside it. The work root is
not group-writable (``prepare_library_volumes`` makes it ``2755``), so the
agents cannot rename a repository's working tree or put anything in its
place; the working tree itself stays ``2775``, theirs to write. And every
call on the working tree opens its directory with ``O_NOFOLLOW`` from the
work root, refusing a link (``WorkTreeRefused``), and starts git in that
descriptor's directory (``/proc/<pid>/fd/<n>``) with ``--work-tree .``, so
git takes the work tree from the directory it opened, not from the path.

**Ownership** (git's ``safe.directory``). Every git call names ``main``'s
path, and only that, with ``-c safe.directory=<path>``, so git works in a
repository another user owns without a system-wide exception in Core's image.
The working tree is never named: trusting it is what would let an agent's
``.git`` file choose the repository.

**Modes** (REQ-02). Every git call runs with umask ``002``, so a file git
writes in the working tree is ``0664`` and a directory ``0775``, taking the
group ``LIBRARY_GID`` and the set-group-id bit from the working-tree root
(``prepare_library_volumes``): the PM Agents user writes through the group.
A file the library's save writes in Python is set to ``0664`` explicitly.
"""

from __future__ import annotations

import contextlib
import os
import re
import subprocess

from django.conf import settings
from django.db import connection

from artifacts import storage

MAIN_BRANCH = 'main'
WORK_BRANCH = 'work'

# Where the working trees are when the environment names none; the path
# docker-compose.yml mounts ``library-work`` at in ``api``.
DEFAULT_WORK_ROOT = '/var/lib/vertair/library-work'

# Files 0664, directories 0775 (2775 under the set-group-id root).
GIT_UMASK = 0o002

# The record's ``path`` column is 255 characters (``Artifact.file``).
MAX_RECORD_PATH = 255

# The key of the one advisory lock every git operation of the library takes.
# Eight ASCII bytes, read as a signed 64-bit integer.
LOCK_KEY = int.from_bytes(b'aglibgit', 'big')

# Who git records as a commit's author and committer. The actor is in the
# message's ``Actor:`` trailer.
COMMITTER_NAME = 'Core library'
COMMITTER_EMAIL = 'library@core.invalid'

# Variables that would point git at another repository, index or tree.
_REPOSITORY_VARIABLES = {
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT',
}

_REPO_NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$')


class GitError(RuntimeError):
    """A git command failed."""

    def __init__(self, args, returncode: int, stderr: str):
        super().__init__(f'git {" ".join(args)} exited {returncode}: {stderr.strip()}')
        self.returncode = returncode
        self.stderr = stderr


class WorkTreeRefused(GitError):
    """The working tree's directory is a symbolic link or not a directory."""


class BadPath(ValueError):
    """A repository name or a path inside a repository that the library
    refuses."""


def main_root() -> str:
    """``<ARTIFACT_ROOT>/git``: the ``library-main`` volume."""
    return os.path.join(os.path.realpath(settings.ARTIFACT_ROOT), storage.GIT_DIR)


def work_root() -> str:
    """``LIBRARY_WORK_ROOT``: the ``library-work`` volume."""
    return os.path.realpath(os.environ.get('LIBRARY_WORK_ROOT') or DEFAULT_WORK_ROOT)


def clean_relative_path(value: str) -> str:
    """A path inside a repository, as ``a/b/c``: no empty, ``.`` or ``..``
    component, nothing absolute, no NUL, and nothing under ``.git``."""
    if not isinstance(value, str) or not value or '\x00' in value or value.startswith('/'):
        raise BadPath(f'{value!r} is not a path inside the repository')
    parts = value.split('/')
    if any(p in ('', '.', '..') for p in parts):
        raise BadPath(f'{value!r} is not a normalized path inside the repository')
    if any(p == '.git' for p in parts):
        raise BadPath(f'{value!r} is inside .git')
    return value


def split_record_path(record_path: str) -> tuple[str, str] | None:
    """``git/<repo>/<path>`` as ``(repo, path)``, or None for any other
    record path."""
    prefix = f'{storage.GIT_DIR}/'
    if not record_path.startswith(prefix) or record_path.count('/') < 2:
        return None
    name, relative = record_path[len(prefix):].split('/', 1)
    return name, relative


def list_repos() -> list[str]:
    """The repositories on ``main``, by name."""
    root = main_root()
    if not os.path.isdir(root):
        return []
    return sorted(name for name in os.listdir(root)
                  if _REPO_NAME.match(name) and os.path.isdir(os.path.join(root, name, '.git')))


class Repo:
    """One of the library's repositories, by name."""

    def __init__(self, name: str):
        if not isinstance(name, str) or not _REPO_NAME.match(name):
            raise BadPath(f'{name!r} is not a repository name')
        self.name = name
        self.main_dir = os.path.join(main_root(), name)
        self.work_dir = os.path.join(work_root(), name)

    # ------------------------------------------------------------- state

    def exists(self) -> bool:
        return os.path.isdir(os.path.join(self.main_dir, '.git'))

    def work_git_dir(self) -> str | None:
        """The working tree's administrative directory, ``main``'s
        ``.git/worktrees/<id>``, whose ``gitdir`` file names this working
        tree; or None. Read from ``main``'s side only: the working tree's own
        ``.git`` file is the agents' to rewrite."""
        worktrees = os.path.join(self.main_dir, '.git', 'worktrees')
        target = os.path.join(self.work_dir, '.git')
        try:
            names = sorted(os.listdir(worktrees))
        except (FileNotFoundError, NotADirectoryError):
            return None
        for name in names:
            try:
                with open(os.path.join(worktrees, name, 'gitdir'), encoding='utf-8') as fh:
                    if fh.read().strip() == target:
                        return os.path.join(worktrees, name)
            except OSError:
                continue
        return None

    def has_work_tree(self) -> bool:
        return os.path.isdir(self.work_dir) and self.work_git_dir() is not None

    def record_path(self, relative: str) -> str:
        """The record's ``path`` for a file of this repository (REQ-17)."""
        return f'{storage.GIT_DIR}/{self.name}/{relative}'

    # --------------------------------------------------------------- git

    def git(self, *args: str, work_tree: bool = False, check: bool = True, env: dict | None = None,
            stdin: bytes | None = None) -> subprocess.CompletedProcess:
        """Run git on this repository, naming its git directory and work tree
        (``main``'s, or with ``work_tree`` the working tree's), with ``main``
        as ``safe.directory``, umask 002, and no inherited repository
        variables. See the module docstring."""
        if not work_tree:
            location = ['--git-dir', os.path.join(self.main_dir, '.git'), '--work-tree', self.main_dir]
            return self._run([*location, *args], cwd=self.main_dir, check=check, env=env, stdin=stdin)
        git_dir = self.work_git_dir()
        if git_dir is None:
            raise GitError(args, 128, f'no working tree for {self.name!r}')
        try:
            work_fd = storage.open_directory_beneath(work_root(), self.name)
        except OSError as err:
            raise WorkTreeRefused(args, 128, f'the working tree {self.work_dir} is a symbolic link or not a '
                                             f'directory ({err.strerror}); Core refuses it') from err
        try:
            # git starts in the directory the descriptor holds and takes the
            # work tree from there, so a link swapped in at the path after the
            # open is not followed. See "Links" in the module docstring.
            pinned = f'/proc/{os.getpid()}/fd/{work_fd}'
            return self._run(['--git-dir', git_dir, '--work-tree', '.', *args], cwd=pinned, check=check, env=env,
                             stdin=stdin)
        finally:
            os.close(work_fd)

    def _run(self, args: list[str], *, cwd: str, check: bool = True, env: dict | None = None,
             stdin: bytes | None = None) -> subprocess.CompletedProcess:
        command = [
            'git', '-c', f'safe.directory={self.main_dir}', '-c', 'core.fsmonitor=false',
            '-c', f'user.name={COMMITTER_NAME}', '-c', f'user.email={COMMITTER_EMAIL}',
            '-c', 'core.quotePath=false', *args,
        ]
        environment = {k: v for k, v in os.environ.items() if k not in _REPOSITORY_VARIABLES}
        environment.update({'LC_ALL': 'C', 'GIT_TERMINAL_PROMPT': '0'})
        environment.update(env or {})
        result = subprocess.run(command, cwd=cwd, capture_output=True, env=environment,
                                umask=GIT_UMASK, input=stdin)
        if check and result.returncode != 0:
            raise GitError(args, result.returncode, result.stderr.decode('utf-8', 'replace'))
        return result

    def out(self, *args: str, work_tree: bool = False) -> str:
        return self.git(*args, work_tree=work_tree).stdout.decode('utf-8').strip()

    def rev(self, ref: str) -> str:
        return self.out('rev-parse', '--verify', '--quiet', f'{ref}^{{commit}}')

    def tree_of(self, commit: str) -> str:
        return self.out('rev-parse', f'{commit}^{{tree}}')

    def branches(self) -> list[str]:
        return sorted(self.out('for-each-ref', '--format=%(refname:short)', 'refs/heads/').split())

    def latest_commit(self, relative: str) -> str:
        """``git log -1 --format=%H main -- <path>``: the last commit on
        ``main`` that changed the file, or ``''``."""
        return self.out('log', '-1', '--format=%H', MAIN_BRANCH, '--', relative)

    # ---------------------------------------------------------- creation

    def create(self) -> None:
        """An empty repository with ``main`` (REQ-13), before its first
        commit."""
        os.makedirs(self.main_dir, exist_ok=True)
        self._run(['init', '--quiet', f'--initial-branch={MAIN_BRANCH}', self.main_dir], cwd=self.main_dir)

    def ensure_work_tree(self) -> None:
        """The single working tree, on the branch ``work``, made from
        ``main`` the first time. Needs a commit on ``main``."""
        if self.has_work_tree():
            return
        os.makedirs(work_root(), exist_ok=True)
        if WORK_BRANCH in self.branches():
            self.git('worktree', 'add', '--quiet', self.work_dir, WORK_BRANCH)
        else:
            self.git('worktree', 'add', '--quiet', '-b', WORK_BRANCH, self.work_dir, MAIN_BRANCH)


def commit_message(subject: str, actor: str, *, on_behalf_of: str | None = None) -> str:
    """A commit message with the actor in its ``Actor:`` trailer (REQ-16),
    and, for a chat session's merge, the person it acts for in an
    ``On-behalf-of:`` trailer beside it (Chat Panel REQ-05)."""
    trailers = f'Actor: {actor}\n'
    if on_behalf_of is not None:
        trailers += f'On-behalf-of: {on_behalf_of}\n'
    return f'{subject}\n\n{trailers}'


@contextlib.contextmanager
def git_lock():
    """The one lock saves, merges, the import and the reconcile pass take in
    turn (REQ-16). See the module docstring."""
    with connection.cursor() as cursor:
        cursor.execute('SELECT pg_advisory_lock(%s)', [LOCK_KEY])
    try:
        yield
    finally:
        with connection.cursor() as cursor:
            cursor.execute('SELECT pg_advisory_unlock(%s)', [LOCK_KEY])
