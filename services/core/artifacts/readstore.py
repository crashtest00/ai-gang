"""
The read path for artifacts — artifact-ingress.md REQ-03, following
``workitems/readstore.py``'s pattern for internal-work-item-service.md
REQ-04: a direct synchronous read with no state-changing effect. A read of
one artifact (``get_artifact``) is recorded in the service's own access log
rather than on Streams; the listing (``GET /artifacts``, ``list_artifacts``)
writes no access-log row.
"""

from __future__ import annotations

from typing import Optional

from django.utils import timezone

from .models import Artifact, ArtifactAccessLog, ArtifactSupersession, DocumentType


def _log_access(operation: str, *, artifact_id=None, actor: Optional[str] = None) -> None:
    ArtifactAccessLog.objects.create(
        operation=operation, artifact_id=artifact_id, actor=actor, occurred_at=timezone.now(),
    )


def get_artifact(artifact_id, *, actor: Optional[str] = None) -> Optional[Artifact]:
    """Fetch an artifact record by canonical id, logging the access.

    Returns the record, not the bytes: REQ-02 means the bytes are read
    from the file on the volume at the moment of the request, so nothing
    here holds them.
    """
    artifact = Artifact.objects.filter(id=artifact_id).first()
    _log_access('getArtifact', artifact_id=artifact_id, actor=actor)
    return artifact


def list_artifacts(after=None, *, limit: int = 1000) -> tuple[list[Artifact], bool]:
    """The library's listing, id and ``updated_at`` — the read the extraction
    sweep needs to find a file no upload event announced
    (artifact-text-extraction.md REQ-04, Decision 2).

    Keyset-paged in id order: ``after`` is the last id of the previous page.
    Returns the page and whether more follow. Unlike ``get_artifact`` it
    writes no access-log row, so a sweep over the whole library does not
    write one row per file."""
    query = Artifact.objects.order_by('id')
    if after is not None:
        query = query.filter(id__gt=after)
    rows = list(query.only('id', 'updated_at')[:limit + 1])
    return rows[:limit], len(rows) > limit


def list_document_types() -> list[dict]:
    """The whole valid-types table (REQ-08), every row, used or not: Memory
    records a concept for each. Writes no access-log row."""
    return [{'name': t.name, 'template': t.template, 'specificationType': t.is_specification}
            for t in DocumentType.objects.order_by('name')]


def _link(link: ArtifactSupersession, other_id) -> dict:
    return {'id': link.id, 'artifactId': str(other_id), 'actor': link.actor, 'addedAt': link.added_at.isoformat()}


def _id(value) -> Optional[str]:
    return str(value) if value is not None else None


def artifact_metadata(artifact: Artifact) -> dict:
    """The metadata half of the artifact record (REQ-01, REQ-04, REQ-05,
    REQ-08): type, status with its history, the latest-commit field, the
    supersession links in both directions, and the governing PRD with its
    history (Governing PRD Link REQ-07). A link carries the id of the link
    record it was read from, so a consumer can cite it (REQ-07)."""
    return {
        'documentType': artifact.document_type_id,
        'status': artifact.status,
        'statusHistory': [
            {'previousStatus': c.previous_status, 'newStatus': c.new_status, 'actor': c.actor,
             'changedAt': c.changed_at.isoformat()}
            for c in artifact.status_changes.order_by('id')
        ],
        'latestCommit': artifact.latest_commit,
        'supersedes': [_link(l, l.superseded_id) for l in artifact.supersedes_links.order_by('id')],
        'supersededBy': [_link(l, l.superseding_id) for l in artifact.superseded_by_links.order_by('id')],
        'governingPrd': _id(artifact.governing_prd_id),
        'governingPrdHistory': [
            {'previousPrd': _id(c.previous_prd_id), 'newPrd': _id(c.new_prd_id), 'actor': c.actor,
             'changedAt': c.changed_at.isoformat()}
            for c in artifact.governing_prd_changes.order_by('id')
        ],
    }
