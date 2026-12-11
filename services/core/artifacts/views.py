"""
Retrieval by canonical id — artifact-ingress.md REQ-03.

A direct synchronous GET, the same shape ``workitems/views.py``'s read
endpoints have (same ``X-Actor`` convention for the access log, same
``?flag=true`` query-parameter convention as ``?full=true``). Unauthenticated,
like those reads: the PRD accepts that "any requester that can name an id
can have the artifact" (§14) for this version.

There is deliberately NO upload endpoint here. Uploads go through the
Django Admin Panel, where the actor is the authenticated user rather than
a self-declared header (product owner, September 20, 2026).
"""

from __future__ import annotations

import json
import uuid

from django.http import FileResponse, JsonResponse
from django.views.decorators.http import require_http_methods

from . import readstore
from .models import Artifact, MetadataRefused, UNSET, apply_metadata

# Never sniffed from the bytes and never taken from the original filename:
# V4 does not interpret content (PRD §9), and a guessed content type is an
# interpretation the platform would be asserting on the file's behalf.
ARTIFACT_CONTENT_TYPE = 'application/octet-stream'


def _serialize(artifact: Artifact) -> dict:
    return {
        'id': str(artifact.id),
        'path': artifact.path,
        'originalFilename': artifact.original_filename,
        'uploadedBy': artifact.uploaded_by,
        'createdAt': artifact.created_at.isoformat(),
        'updatedAt': artifact.updated_at.isoformat(),
        **readstore.artifact_metadata(artifact),
    }


@require_http_methods(['GET'])
def get_artifact(request, artifact_id):
    """``GET /artifacts/<id>`` — the bytes.
    ``GET /artifacts/<id>?record=true`` — the record.

    The bytes are streamed from a handle opened on the volume during THIS
    request (REQ-02): the service keeps no copy, so a file edited in place
    on the host is returned in its edited form by the next call, with no
    upload and no restart.
    """
    actor = request.headers.get('X-Actor', 'http-client')
    artifact = readstore.get_artifact(artifact_id, actor=actor)
    if artifact is None:
        return JsonResponse({'error': 'not found'}, status=404)

    if request.GET.get('record') == 'true':
        return JsonResponse(_serialize(artifact))

    try:
        handle = artifact.file.storage.open(artifact.file.name, 'rb')
    except FileNotFoundError:
        # The record says where the file is; the filesystem says whether it
        # is still there, and the filesystem wins (PRD §8).
        return JsonResponse({'error': 'artifact file missing', 'path': artifact.path}, status=404)

    return FileResponse(handle, content_type=ARTIFACT_CONTENT_TYPE)


MAX_LISTING_PAGE = 1000


@require_http_methods(['GET'])
def list_artifacts(request):
    """``GET /artifacts[?cursor=&limit=]`` — every artifact's id and
    ``updatedAt``, a page at a time in id order (artifact-text-extraction.md
    REQ-04). ``cursor`` is the previous page's ``nextCursor``; ``hasMore``
    says whether another page follows. A read of the records only: no bytes,
    no access-log row per file."""
    try:
        limit = int(request.GET.get('limit', str(MAX_LISTING_PAGE)))
        after = uuid.UUID(request.GET['cursor']) if request.GET.get('cursor') else None
    except ValueError:
        return JsonResponse({'error': 'cursor must be an artifact id and limit a positive integer'}, status=400)
    if limit < 1:
        return JsonResponse({'error': 'limit must be a positive integer'}, status=400)
    rows, has_more = readstore.list_artifacts(after, limit=min(limit, MAX_LISTING_PAGE))
    return JsonResponse({
        'artifacts': [{'id': str(a.id), 'updatedAt': a.updated_at.isoformat()} for a in rows],
        'nextCursor': str(rows[-1].id) if rows else request.GET.get('cursor') or None,
        'hasMore': has_more,
    })


@require_http_methods(['GET'])
def list_document_types(request):
    """``GET /artifacts/document-types`` — Core's whole valid-types table."""
    return JsonResponse({'documentTypes': readstore.list_document_types()})


@require_http_methods(['POST'])
def set_metadata(request, artifact_id):
    """``POST /artifacts/<id>/metadata`` — Core's authenticated call to set a
    document's type, status and supersession links (REQ-04, REQ-05, REQ-08).

    Authenticated as Core authenticates a person: the Django admin's session
    login, the one an upload uses, and the same ``change_artifact``
    permission the admin's change view needs. The actor recorded is that
    user's name. This is NOT the unauthenticated ``X-Actor`` pattern of the
    ``/admin/work-items`` routes, and the route is not ``csrf_exempt``: a
    session-authenticated write carries the CSRF token like any admin POST.

    Body (JSON, every key optional): ``type`` (a type name, or null to
    remove the type), ``status`` (one of the six), ``supersedes`` (a list of
    artifact ids this artifact supersedes). Responds with the record.
    """
    user = request.user
    if not user.is_authenticated:
        return JsonResponse({'error': 'authentication required'}, status=401)
    if not user.is_active or not user.has_perm('artifacts.change_artifact'):
        return JsonResponse({'error': 'not permitted'}, status=403)
    try:
        body = json.loads(request.body or b'{}')
        if not isinstance(body, dict):
            raise ValueError('body must be an object')
        supersedes = body.get('supersedes', [])
        if not isinstance(supersedes, list):
            raise ValueError('supersedes must be a list of artifact ids')
        supersedes = [uuid.UUID(str(i)) for i in supersedes]
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - {'type', 'status', 'supersedes'}
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    for key in ('type', 'status'):
        if key in body and not (isinstance(body[key], str) or (key == 'type' and body[key] is None)):
            return JsonResponse({'error': f'{key} must be a string' + (' or null' if key == 'type' else '')},
                                status=400)
    if not Artifact.objects.filter(pk=artifact_id).exists():
        return JsonResponse({'error': 'not found'}, status=404)
    try:
        apply_metadata(
            artifact_id, actor=user.get_username(),
            document_type=body['type'] if 'type' in body else UNSET,
            status=body['status'] if 'status' in body else UNSET,
            supersedes=supersedes,
        )
    except MetadataRefused as err:
        return JsonResponse({'error': str(err)}, status=400)
    return JsonResponse(_serialize(Artifact.objects.get(pk=artifact_id)))
