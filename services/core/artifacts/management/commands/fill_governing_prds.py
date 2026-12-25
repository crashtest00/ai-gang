"""
``python manage.py fill_governing_prds`` — Governing PRD Link REQ-10.

The operator runs it once, after the install that adds the link. It takes
every Feature Specification whose governing PRD is empty, finds the PRD from
the document's ``Governing PRD`` row on ``main``, and sets the link through
``apply_metadata``. A document whose row does not settle the PRD is listed
with the reason, for a person to set (``POST /api/documents/<id>/status`` or
the admin). It never replaces a link, so it can run again: a second run takes
only what is still empty. Nothing else in Core reads a document's content to
find its PRD.
"""

from __future__ import annotations

import posixpath
import re
from urllib.parse import unquote

from django.core.management.base import BaseCommand
from django.db import transaction

from artifacts.models import CALLER_CORE, FEATURE_TYPE, PRD_TYPE, Artifact, MetadataRefused, apply_metadata, lock_records
from library import gitrepo

ACTOR = 'fill_governing_prds'
ROW_NAME = 'Governing PRD'

NOT_IN_A_REPOSITORY = 'the stored file is outside a repository, so it has no folder to resolve a link from'
NOT_ON_MAIN = 'the file is not on main'
NO_ROW = f'no "{ROW_NAME}" row'
NO_LEADING_LINK = 'the row does not start with a link'
NO_DOCUMENT = 'the link leads to no document in the library'
NOT_A_PRD = f'the document the link leads to is not a {PRD_TYPE}'
SEVERAL_PRDS = 'the row links more than one PRD'

# An inline Markdown link: its target is in angle brackets or runs to a space
# or the closing bracket. The text may hold one level of brackets.
_LINK = re.compile(r'\[(?:[^\[\]]|\[[^\[\]]*\])*\]\(\s*(?:<([^<>]*)>|([^\s()]*))[^()]*\)')
_CELL_BORDER = re.compile(r'(?<!\\)\|')


class Unfilled(Exception):
    """A document the command leaves for a person; the text is the reason."""


def governing_prd_row(text: str) -> str | None:
    """What follows the first cell of the first ``Governing PRD`` table row
    before the first ``##`` heading, or None."""
    for line in text.splitlines():
        if line.startswith('## '):
            return None
        if not line.lstrip().startswith('|'):
            continue
        cells = _CELL_BORDER.split(line.strip())[1:]
        if cells[0].strip() == ROW_NAME:
            return '|'.join(cells[1:]).strip()
    return None


def _linked_record(target: str, repo: gitrepo.Repo, folder: str) -> Artifact | None:
    """The record a relative link leads to from ``folder``, in the same
    repository, or None."""
    path = unquote(target.split('#', 1)[0])
    if not path or path.startswith('/'):
        return None
    try:
        relative = gitrepo.clean_relative_path(posixpath.normpath(posixpath.join(folder, path)))
    except gitrepo.BadPath:
        return None
    return Artifact.objects.filter(file=repo.record_path(relative)).first()


def find_prd(record_path: str) -> Artifact:
    """The PRD the document's row settles, or ``Unfilled`` (REQ-10's four
    rules)."""
    split = gitrepo.split_record_path(record_path)
    if split is None:
        raise Unfilled(NOT_IN_A_REPOSITORY)
    name, relative = split
    repo = gitrepo.Repo(name)
    shown = repo.git('show', f'{gitrepo.MAIN_BRANCH}:{relative}', check=False) if repo.exists() else None
    if shown is None or shown.returncode != 0:
        raise Unfilled(NOT_ON_MAIN)
    row = governing_prd_row(shown.stdout.decode('utf-8', 'replace'))
    if row is None:
        raise Unfilled(NO_ROW)
    if _LINK.match(row) is None:
        raise Unfilled(NO_LEADING_LINK)
    folder = posixpath.dirname(relative)
    first, *others = [_linked_record(link[1] or link[2] or '', repo, folder) for link in _LINK.finditer(row)]
    if first is None:
        raise Unfilled(NO_DOCUMENT)
    if first.document_type_id != PRD_TYPE:
        raise Unfilled(NOT_A_PRD)
    if any(other is not None and other.document_type_id == PRD_TYPE and other.pk != first.pk for other in others):
        raise Unfilled(SEVERAL_PRDS)
    return first


class Command(BaseCommand):
    help = "Set each Feature Specification's empty governing PRD from its document; list the ones left empty."

    def handle(self, *args, **options):
        filled, unfilled = 0, []
        empty = Artifact.objects.filter(document_type=FEATURE_TYPE, governing_prd__isnull=True)
        for artifact_id, path in list(empty.order_by('file').values_list('pk', 'file')):
            try:
                filled += self._fill(artifact_id, find_prd(path))
            except (Unfilled, MetadataRefused) as err:
                unfilled.append(f'{path}: {err}')
        self.stdout.write(f'filled {filled}')
        for line in unfilled:
            self.stdout.write(line)

    def _fill(self, artifact_id, prd: Artifact) -> bool:
        """Set one link, in a transaction of its own; False when, with the
        record locked, it is no longer an empty link of a specification."""
        with transaction.atomic():
            record = lock_records([artifact_id, prd.pk]).get(artifact_id)
            if record is None or record.document_type_id != FEATURE_TYPE or record.governing_prd_id is not None:
                return False
            return apply_metadata(artifact_id, actor=ACTOR, caller=CALLER_CORE, governing_prd=prd.pk)
