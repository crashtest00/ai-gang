"""
In-process registration and announcement — Agent Document Access REQ-14,
REQ-17, REQ-18, REQ-19.

Core's library app writes the ``artifacts`` app's records through the ORM;
there is no HTTP call. Every function here writes in the caller's
transaction, so a record and its ``artifact.uploaded`` event commit or roll
back together (the outbox, ``artifacts.events.record_upload``).

- ``register_git_file``: a file a merge (or the import) added to ``main``
  becomes a record whose ``path`` is ``git/<repo>/<path>``, ``source``
  ``git``, ``latest_commit`` the commit, ``uploaded_by`` the actor, with the
  document type when one is given and, for a Feature Specification, its
  governing PRD (Governing PRD Link REQ-03); event ``created``.
- ``announce_change``: a registered document changed (a merge, a save
  outside the git portion, or a commit the reconcile pass found):
  ``updated_at`` is now, ``latest_commit`` the commit when there is one;
  event ``replaced``. No actor is kept: the record's ``uploaded_by`` is left
  as it is.

``announce_change`` also returns an Audited document to Ready for Audit when
it records a different commit (Definition Work Tracking REQ-15,
``artifacts.audited.revert_if_audited``); a record ``register_git_file``
creates has no status to return.

Each of the two then runs the In Progress trigger (Definition Work Tracking
REQ-14, ``artifacts.in_progress``): when the document is a Build Brief that a
step item links, the specifications that step item links are set In Progress.
"""

from __future__ import annotations

import os
import uuid

from django.utils import timezone

from artifacts import audited, events, in_progress
from artifacts.models import SOURCE_GIT, Artifact, DocumentType, record_governing_prd


def register_git_file(record_path: str, *, commit: str, actor: str, document_type: str | None = None,
                      governing_prd: Artifact | None = None) -> Artifact:
    """The new record. ``governing_prd`` is one the caller has checked and
    holds locked (``artifacts.models.require_prd``)."""
    now = timezone.now()
    type_row = DocumentType.objects.get(pk=document_type) if document_type is not None else None
    artifact = Artifact.objects.create(
        id=uuid.uuid4(), file=record_path, original_filename=os.path.basename(record_path), uploaded_by=actor,
        created_at=now, updated_at=now, document_type=type_row, source=SOURCE_GIT, latest_commit=commit,
        governing_prd=governing_prd,
    )
    if governing_prd is not None:
        record_governing_prd(artifact, previous=None, new=governing_prd, actor=actor, changed_at=now)
    events.record_upload(artifact, created=True)
    in_progress.trigger(artifact)
    return artifact


def announce_change(artifact: Artifact, *, commit: str | None = None) -> None:
    artifact.updated_at = timezone.now()
    fields = ['updated_at']
    previous_commit = artifact.latest_commit
    if commit is not None:
        artifact.latest_commit = commit
        fields.append('latest_commit')
    artifact.save(update_fields=fields)
    if commit is not None:
        # Definition Work Tracking REQ-15: a new commit returns an Audited
        # document to Ready for Audit, in this transaction. Every path that
        # records a commit (merge, library_reconcile, library_import)
        # reaches here.
        audited.revert_if_audited(artifact, previous_commit=previous_commit)
    events.record_upload(artifact, created=False)
    in_progress.trigger(artifact)


def records_by_path(record_paths) -> dict[str, Artifact]:
    """The records that already exist for these paths, by path."""
    return {a.path: a for a in Artifact.objects.filter(file__in=list(record_paths))}
