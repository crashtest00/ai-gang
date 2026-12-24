"""
Merge to ``main`` — Agent Document Access REQ-16, REQ-17, REQ-18, REQ-19.

One merge, under ``gitrepo.git_lock``:

1. **Snapshot.** ``git add -A`` in the working tree and ``git write-tree``
   give the tree everyone has saved. If it differs from ``work``'s commit,
   a commit of it, ``C``, is made with ``work`` as its parent; it is on no
   branch yet.
2. **Merge.** ``git merge-tree --write-tree main C`` merges it with
   ``main`` without touching either checkout. If ``main`` moved since
   ``work`` was last made equal to it (a commit that did not pass through
   this merge, REQ-19), the snapshot applies on top of it; a content
   conflict refuses the merge with 409 and the paths, and neither branch
   changes. A result equal to ``main`` is ``nothing to merge``: no commit.
3. **Checks before the commit.** A ``documentType`` that is not one of
   Core's valid types, or that names a file the merge does not add, is
   refused with 400 (it is checked before anything, then against the
   merge's added files). A file whose record path ``git/<repo>/<path>`` is
   longer than the record's 255 characters is refused with 400 (I-36).
   A file on ``main`` that the merge would turn into a link or any other
   non-file (git mode other than ``100644``/``100755``), or a directory on
   ``main`` it would replace with one, is refused with 400 (REQ-17,
   REQ-18; §4 Security): ``main`` takes no link where a document was, as
   REQ-17 registers no added link. A Feature Specification this call types
   names its governing PRD in ``governingPrds``, by path or artifact id; the
   four refusals are ``_governing_prds``'s (Governing PRD Link REQ-03). They
   are decided from the call alone, so an added file the call gives no type
   holds nobody's merge up (REQ-09).
4. **Commit.** One commit on ``main`` with the merged tree and ``main`` as
   its only parent (a squash), the actor in its ``Actor:`` trailer;
   ``main``'s checkout fast-forwards to it.
5. **work = main.** ``work`` moves to ``C`` and then, with
   ``git reset --keep``, to the new ``main``: the working tree takes what
   ``main`` gained from elsewhere and keeps any edit saved since the
   snapshot.
6. **Core learns it** (REQ-17, REQ-18), in one transaction after the
   commit: each added file is registered with the merge's actor (a path
   that already has a record keeps it, its type and its governing PRD, and is
   announced instead), the added PRDs before the documents they govern, and each
   changed registered document is announced with the commit. If that
   transaction fails the merge stands, the response says ``coreNotified``
   ``no``, and the next reconcile pass makes the announcements (REQ-19).
7. **Automatic collaboration** (Automatic Collaboration REQ-01), still under
   the lock, in a transaction of its own: ``collaboration.after_merge``
   creates a task for a waiting comment thread when its conditions hold. It
   never raises, so it cannot change the response.
"""

from __future__ import annotations

import contextlib
import logging
import os
import stat
import uuid

from django.db import transaction
from django.db.models import Q

from artifacts.models import (FEATURE_TYPE, PRD_NO_RECORD, PRD_ONLY_FOR_FEATURE, PRD_REQUIRED, PRD_TYPE, PRD_WRONG_TYPE,
                              Artifact, DocumentType, MetadataRefused, lock_records, require_prd)

from . import announce, collaboration, gitrepo

logger = logging.getLogger(__name__)

SNAPSHOT_SUBJECT = 'Library working tree'
MERGE_SUBJECT = 'Merge the library working tree to main'


class MergeRefused(Exception):
    """Nothing was committed. ``status`` is the HTTP status to answer."""

    def __init__(self, status: int, body: dict):
        super().__init__(body.get('error'))
        self.status = status
        self.body = body


def _merge_tree(repo: gitrepo.Repo, ours: str, theirs: str) -> tuple[str, list[str]]:
    """The merged tree and the conflicted paths (none on a clean merge)."""
    result = repo.git('merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs,
                      check=False)
    if result.returncode not in (0, 1):
        raise gitrepo.GitError(('merge-tree',), result.returncode, result.stderr.decode('utf-8', 'replace'))
    fields = [f for f in result.stdout.decode('utf-8').split('\x00') if f]
    return fields[0], sorted(set(fields[1:])) if result.returncode == 1 else []


# Governing PRD Link REQ-03: why an added path that already had a record is in
# ``failed`` when the call typed it otherwise. The caller may not have the
# right to set metadata, so the merge never applies them.
KEPT_RECORD = ('the document already had a record: the type and the governing PRD were not applied; '
               'the metadata call sets them')

REGULAR_FILE_MODES = ('100644', '100755')


def _changes(repo: gitrepo.Repo, old: str, new: str) -> tuple[list[str], list[str], list[str]]:
    """The paths a tree change adds, the paths it changes in place, and the
    paths on ``old`` it would make a link or other non-file: a file whose
    new mode is not a regular file's, or a removed file under a path the
    change makes a link or other non-file (a directory replaced by one)."""
    raw = repo.git('diff-tree', '-r', '--no-renames', '-z', old, new).stdout.decode('utf-8')
    fields = raw.split('\x00')
    added, changed, removed, non_files, linked = [], [], [], set(), []
    for i in range(0, len(fields) - 1, 2):
        new_mode, status = fields[i].split(' ')[1], fields[i][-1]
        path = fields[i + 1]
        if status == 'A':
            added.append(path)
            if new_mode not in REGULAR_FILE_MODES:
                non_files.add(path)
        elif status in ('M', 'T'):
            changed.append(path)
            if new_mode not in REGULAR_FILE_MODES:
                linked.append(path)
        elif status == 'D':
            removed.append(path)
    for path in removed:
        parts = path.split('/')
        ancestors = ('/'.join(parts[:n]) for n in range(1, len(parts)))
        linked.extend(a for a in ancestors if a in non_files)
    return added, changed, sorted(set(linked))


def _catch_up(repo: gitrepo.Repo, *, work_before: str, snapshot: str, target: str) -> bool:
    """Make ``work`` equal ``target``, keeping edits saved after the
    snapshot. Returns whether it did."""
    if snapshot != work_before:
        repo.git('update-ref', f'refs/heads/{gitrepo.WORK_BRANCH}', snapshot, work_before)
    if target == snapshot:
        return True
    try:
        result = repo.git('reset', '--quiet', '--keep', target, work_tree=True, check=False)
    except gitrepo.WorkTreeRefused as err:
        logger.error('library merge: work could not be moved to %s: %s', target, err)
        return False
    if result.returncode != 0:
        logger.error('library merge: work could not be moved to %s: %s', target,
                     result.stderr.decode('utf-8', 'replace').strip())
        return False
    return True


def _unregistrable(repo: gitrepo.Repo, relative: str) -> str | None:
    """Why a merged file cannot be registered, or None. Its path on ``main``
    must resolve under ``git/<repo>/`` to a regular file (§4, Security)."""
    full = os.path.join(repo.main_dir, relative)
    if os.path.realpath(full) != full:
        return 'resolves through a symbolic link'
    try:
        if not stat.S_ISREG(os.lstat(full).st_mode):
            return 'is not a regular file'
    except FileNotFoundError:
        return 'is missing from main'
    return None


def _notify_core(repo: gitrepo.Repo, *, commit: str, actor: str, added: list[str], changed: list[str],
                 document_types: dict[str, str], prds: dict[str, uuid.UUID | str]) -> dict:
    """REQ-17's registration and REQ-18's announcement, in one transaction.
    Never raises: a failure is ``coreNotified`` ``no``. ``prds`` is what
    ``_governing_prds`` returned: each added specification's PRD, by id, or by
    path when this merge registers it."""
    registered, announced, failed = [], [], []
    try:
        with transaction.atomic():
            # The PRDs' rows stay locked until the records are written, so a PRD
            # cannot be retyped in between (REQ-03). They and the documents this
            # merge announces are locked together, in ``lock_records``'s order.
            existing = announce.records_by_path(repo.record_path(p) for p in added + changed)
            prd_ids = [prd for prd in prds.values() if isinstance(prd, uuid.UUID)]
            locked = lock_records([*(record.pk for record in existing.values()), *prd_ids]) if prd_ids else {}
            existing = {path: locked.get(record.pk, record) for path, record in existing.items()}
            # A PRD this merge adds is registered before the documents it governs.
            new_prds: dict[str, Artifact] = {}
            for relative in sorted(added, key=lambda path: document_types.get(path) != PRD_TYPE):
                record = existing.get(repo.record_path(relative))
                document_type, prd = document_types.get(relative), None
                if document_type == FEATURE_TYPE:
                    named = prds[relative]
                    prd = locked.get(named) if isinstance(named, uuid.UUID) else new_prds.get(named)
                if record is not None:
                    if document_type == FEATURE_TYPE and (
                            record.document_type_id != FEATURE_TYPE or prd is None or record.governing_prd_id != prd.pk):
                        failed.append({'path': relative, 'reason': KEPT_RECORD})
                    announce.announce_change(record, commit=commit)
                    announced.append({'path': relative, 'id': str(record.id)})
                    continue
                reason = _unregistrable(repo, relative)
                if reason is not None:
                    failed.append({'path': relative, 'reason': f'not registered: the file {reason}'})
                    continue
                if document_type == FEATURE_TYPE:
                    try:
                        require_prd(prd)
                    except MetadataRefused as err:
                        failed.append({'path': relative, 'reason': f'registered with no type and no governing PRD: '
                                                                   f'{err}. Set both with the metadata call'})
                        document_type = prd = None
                artifact = announce.register_git_file(repo.record_path(relative), commit=commit, actor=actor,
                                                      document_type=document_type, governing_prd=prd)
                if document_type == PRD_TYPE:
                    new_prds[relative] = artifact
                registered.append({'path': relative, 'id': str(artifact.id)})
            for relative in changed:
                record = existing.get(repo.record_path(relative))
                if record is not None:
                    announce.announce_change(record, commit=commit)
                    announced.append({'path': relative, 'id': str(record.id)})
    except Exception:  # noqa: BLE001 — the merge stands whatever failed (REQ-19)
        logger.exception('library merge %s: Core was not notified; the next reconcile pass announces it', commit)
        return {'coreNotified': 'no', 'registered': [], 'announced': [], 'failed': []}
    return {'coreNotified': 'yes', 'registered': registered, 'announced': announced, 'failed': failed}


def validate_document_types(document_types) -> dict[str, str]:
    """``{path: type}``; every type one of Core's valid types (REQ-17)."""
    if document_types is None:
        return {}
    if not isinstance(document_types, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in document_types.items()):
        raise MergeRefused(400, {'error': 'documentTypes must map a path to a type name'})
    known = set(DocumentType.objects.filter(pk__in=list(document_types.values())).values_list('name', flat=True))
    invalid = sorted({v for v in document_types.values() if v not in known})
    if invalid:
        raise MergeRefused(400, {'error': f'not a valid document type: {", ".join(map(repr, invalid))}'})
    return document_types


def validate_governing_prds(governing_prds) -> dict[str, str]:
    """``{path: PRD}``, each PRD a path or an artifact id (Governing PRD Link
    REQ-03). What each names is checked against the merge
    (``_governing_prds``)."""
    if governing_prds is None:
        return {}
    if not isinstance(governing_prds, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in governing_prds.items()):
        raise MergeRefused(400, {'error': "governingPrds must map a path to the PRD's path or artifact id"})
    return governing_prds


def _governing_prds(repo: gitrepo.Repo, *, added: list[str], document_types: dict[str, str],
                    governing_prds: dict[str, str]) -> dict[str, uuid.UUID | str]:
    """The PRD of each Feature Specification the call types, or REQ-03's
    refusal with every path it concerns. A PRD with a record is its id; one
    this merge adds, and types as a PRD in the same call, is its path."""
    def refuse(error: str, paths: list[str]):
        if paths:
            raise MergeRefused(400, {'error': error, 'paths': sorted(paths)})

    specifications = {path for path, name in document_types.items() if name == FEATURE_TYPE}
    refuse(f'{PRD_REQUIRED} in governingPrds', list(specifications - set(governing_prds)))
    refuse(PRD_ONLY_FOR_FEATURE, list(set(governing_prds) - specifications))

    ids = {}
    for named in governing_prds.values():
        with contextlib.suppress(ValueError):
            ids[named] = uuid.UUID(named)
    rows = Artifact.objects.filter(
        Q(file__in=[repo.record_path(named) for named in governing_prds.values()]) | Q(pk__in=ids.values()),
    ).only('id', 'file', 'document_type')
    by_path, by_id = {row.path: row for row in rows}, {row.pk: row for row in rows}

    prds, unknown, wrong = {}, [], []
    for path, named in governing_prds.items():
        record = by_path.get(repo.record_path(named)) or by_id.get(ids.get(named))
        if record is not None:
            prds[path] = record.pk
            is_prd = record.document_type_id == PRD_TYPE
        elif named in added:
            prds[path] = named
            is_prd = document_types.get(named) == PRD_TYPE
        else:
            unknown.append(path)
            continue
        if not is_prd:
            wrong.append(path)
    refuse(PRD_NO_RECORD, unknown)
    refuse(PRD_WRONG_TYPE, wrong)
    return prds


def merge(repo: gitrepo.Repo, *, actor: str, document_types: dict[str, str],
          governing_prds: dict[str, str] | None = None, on_behalf_of: str | None = None) -> dict:
    """Squash-merge the working tree into ``main``. Returns the response
    body; raises ``MergeRefused`` when nothing was committed for a reason
    the caller answers. ``on_behalf_of``, given only for a chat session's
    merge, is the person both commits name in an ``On-behalf-of:`` trailer
    (Chat Panel REQ-05)."""
    with gitrepo.git_lock():
        if not repo.exists() or not repo.has_work_tree():
            raise MergeRefused(404, {'error': f'no library repository {repo.name!r} with a working tree'})
        main_before = repo.rev(gitrepo.MAIN_BRANCH)
        work_before = repo.rev(gitrepo.WORK_BRANCH)
        repo.git('add', '--all', work_tree=True)
        try:
            tree = repo.out('write-tree', work_tree=True)
            if tree == repo.tree_of(work_before):
                snapshot = work_before
            else:
                snapshot = repo.out('commit-tree', tree, '-p', work_before, '-m',
                                    gitrepo.commit_message(SNAPSHOT_SUBJECT, actor, on_behalf_of=on_behalf_of))
            merged_tree, conflicts = _merge_tree(repo, main_before, snapshot)
            if conflicts:
                raise MergeRefused(409, {'error': 'the working tree conflicts with main', 'paths': conflicts})
            if merged_tree == repo.tree_of(main_before):
                nothing = True
            else:
                nothing = False
                added, changed, linked = _changes(repo, main_before, merged_tree)
                if linked:
                    raise MergeRefused(400, {'error': 'the merge would replace a file or directory on main with '
                                                      'a link or other non-file; restore it as a file',
                                             'paths': linked})
                strays = sorted(set(document_types) - set(added))
                if strays:
                    raise MergeRefused(400, {'error': 'documentTypes names files this merge does not add',
                                             'paths': strays})
                too_long = [p for p in added if len(repo.record_path(p)) > gitrepo.MAX_RECORD_PATH]
                if too_long:
                    raise MergeRefused(400, {
                        'error': f'a record path git/{repo.name}/<path> is at most {gitrepo.MAX_RECORD_PATH} '
                                 'characters; rename these files',
                        'paths': too_long})
                prds = _governing_prds(repo, added=added, document_types=document_types,
                                       governing_prds=governing_prds or {})
        except BaseException:
            # The index goes back to work's commit; the files are untouched.
            with contextlib.suppress(gitrepo.WorkTreeRefused):
                repo.git('reset', '--quiet', work_tree=True, check=False)
            raise

        if nothing:
            _catch_up(repo, work_before=work_before, snapshot=snapshot, target=main_before)
            return {'result': 'nothing to merge'}

        commit = repo.out('commit-tree', merged_tree, '-p', main_before, '-m',
                          gitrepo.commit_message(MERGE_SUBJECT, actor, on_behalf_of=on_behalf_of))
        repo.git('merge', '--quiet', '--ff-only', commit)
        work_equals_main = _catch_up(repo, work_before=work_before, snapshot=snapshot, target=commit)
        body = {'result': 'merged', 'commit': commit, 'actor': actor, 'workEqualsMain': work_equals_main}
        body.update(_notify_core(repo, commit=commit, actor=actor, added=added, changed=changed,
                                 document_types=document_types, prds=prds))
        collaboration.after_merge(repo, commit=commit, added=added, changed=changed)
        return body
