"""
Audited — Definition Work Tracking REQ-15.

Two things live here, and both are Core's own settings, recorded with actor
``platform:core`` through ``apply_metadata`` as Core's caller class:

- ``set_audited``: the operation the audit story calls when it records a
  passing pass. It takes, for each audited document, the commit that last
  changed the document as of the commit the pass read
  (``audited_change_commit``), and sets Audited only where the document's
  type is a specification type and its ``latest_commit`` equals that commit.
  Each document is decided on its own, in its own transaction: a stale commit
  or a type without statuses refuses that document
  (``document-changed-since-pass``, ``no-statuses-for-type``) and the others
  are still set. Equality of two commit names needs no history walk.
- ``revert_if_audited``: while a document is Audited, a registration that
  records a different ``latest_commit`` sets it to Ready for Audit, in the
  registration's own transaction. One function, called from
  ``library.announce`` (``register_git_file`` and ``announce_change``), which
  every path that records a commit goes through: a merge, a save, the
  ``library_reconcile`` pass and ``library_import``.
"""

from __future__ import annotations

from dataclasses import dataclass

from django.db import transaction

from .in_progress import ACTOR
from .models import (
    CALLER_CORE, ERROR_DOCUMENT_CHANGED_SINCE_PASS, ERROR_NO_STATUSES_FOR_TYPE, Artifact, MetadataRefused,
    apply_metadata,
)

AUDITED = 'Audited'
READY_FOR_AUDIT = 'Ready for Audit'
# Not one of REQ-15's two codes: a document the pass names that Core has no
# record of.
ERROR_DOCUMENT_NOT_FOUND = 'document-not-found'


@dataclass(frozen=True)
class AuditedDocument:
    """One document of a passing pass: its artifact id and the commit that
    last changed it as of the commit the pass read."""

    artifact_id: object
    audited_change_commit: str | None


@dataclass(frozen=True)
class AuditedOutcome:
    """What ``set_audited`` did for one document: ``audited`` is true when it
    reads Audited afterwards (set now, or already so); otherwise ``error`` is
    the refusal code and ``message`` its reason."""

    artifact_id: object
    audited: bool
    error: str | None = None
    message: str | None = None


def _set_one(document: AuditedDocument) -> AuditedOutcome:
    try:
        with transaction.atomic():
            # The type is read after the lock, not joined (``lock_records``).
            artifact = Artifact.objects.select_for_update().filter(pk=document.artifact_id).first()
            if artifact is None:
                raise MetadataRefused(f'no artifact {document.artifact_id}', code=ERROR_DOCUMENT_NOT_FOUND,
                                      http_status=404)
            if artifact.document_type is None or not artifact.document_type.is_specification:
                raise MetadataRefused(
                    'a status is held only on a document of a specification type '
                    f'(this document is {artifact.document_type_id or "untyped"})',
                    code=ERROR_NO_STATUSES_FOR_TYPE)
            if not document.audited_change_commit or artifact.latest_commit != document.audited_change_commit:
                raise MetadataRefused(
                    f'the document is at commit {artifact.latest_commit}, not {document.audited_change_commit}, '
                    'the commit the pass read', code=ERROR_DOCUMENT_CHANGED_SINCE_PASS, http_status=409)
            apply_metadata(artifact.pk, actor=ACTOR, caller=CALLER_CORE, status=AUDITED)
    except MetadataRefused as refusal:
        return AuditedOutcome(document.artifact_id, False, refusal.code, str(refusal))
    return AuditedOutcome(document.artifact_id, True)


def set_audited(documents) -> list[AuditedOutcome]:
    """REQ-15's operation: set Audited, actor ``platform:core``, on each
    ``AuditedDocument`` that qualifies, and refuse the rest one by one. The
    outcomes come back in the order given."""
    return [_set_one(document) for document in documents]


def revert_if_audited(artifact: Artifact, *, previous_commit: str | None) -> bool:
    """REQ-15's return: ``artifact`` has just had its ``latest_commit``
    recorded, and ``previous_commit`` is what it was before. When it is
    Audited and the commit differs, set it to Ready for Audit, actor
    ``platform:core``, in the caller's transaction. Returns whether it did;
    ``artifact``'s own ``status`` is refreshed when it does."""
    with transaction.atomic():
        current = Artifact.objects.select_for_update(of=('self',)).get(pk=artifact.pk)
        if current.status != AUDITED or current.latest_commit == previous_commit:
            return False
        apply_metadata(current.pk, actor=ACTOR, caller=CALLER_CORE, status=READY_FOR_AUDIT)
    artifact.status = READY_FOR_AUDIT
    return True
