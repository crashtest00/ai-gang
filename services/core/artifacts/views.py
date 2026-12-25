"""
Retrieval by canonical id — artifact-ingress.md REQ-03.

A direct synchronous GET, the same shape ``workitems/views.py``'s read
endpoints have (same ``X-Actor`` convention for the access log, same
``?flag=true`` query-parameter convention as ``?full=true``). Unauthenticated,
like those reads: the PRD accepts that "any requester that can name an id
can have the artifact" (§14) for this version.

There is deliberately NO upload endpoint here. Uploads go through the
Django Admin Panel, where the actor is the authenticated user rather than
a self-declared header (product owner, September 20, 2026). An agent's file
becomes an artifact by registration (``POST /artifacts/register``, Agent
Document Access REQ-05), authenticated by the agent's own credential.

**Who a write names** (Agent Document Access REQ-12). An agent credential
gives ``<agentId>:<sessionId>``: the agent id is the credential's name, the
session id the caller's claim. A person's Core session gives the session
user's username. An ``actor`` key in a body is accepted and ignored.

**CSRF follows the authentication** (REQ-11). The two write views are
``csrf_exempt`` so that a call carrying neither a session nor a token reaches
the view's own 401, and a call authenticated by an agent token, which carries
no cookie, needs no CSRF token. A call the session authenticates is checked
by ``CsrfViewMiddleware`` here, in the view, as the middleware would have.
"""

from __future__ import annotations

import json
import os
import uuid

from django.http import FileResponse, JsonResponse
from django.middleware.csrf import CsrfViewMiddleware
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods

from . import credentials, readstore, storage
from .models import (CALLER_AGENT, CALLER_PERSON, SCOPE_REGISTER, SCOPE_STATUS, Artifact, MetadataRefused, UNSET,
                     apply_metadata)
from .registration import RegistrationRefused, register_incoming

# REQ-12: a body may name an actor; it is never read.
IGNORED_ACTOR_KEY = 'actor'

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
        'source': artifact.source,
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
        fd = storage.open_stored_file(artifact.file.name)
    except FileNotFoundError:
        # The record says where the file is; the filesystem says whether it
        # is still there, and the filesystem wins (PRD §8).
        return JsonResponse({'error': 'artifact file missing', 'path': artifact.path}, status=404)
    except storage.NotAStoredFile:
        # The volume is shared with the PM Agents container's group, so a
        # stored file can be swapped for a link; none is followed (Agent
        # Document Access §4 Security).
        return JsonResponse({'error': 'artifact file is not a regular file reached without a link',
                             'path': artifact.path}, status=404)

    return FileResponse(os.fdopen(fd, 'rb'), content_type=ARTIFACT_CONTENT_TYPE,
                        filename=os.path.basename(artifact.file.name))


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


def _session_csrf_refusal(request):
    """Django's CSRF check for a session-authenticated write, or None when
    it passes."""
    return CsrfViewMiddleware(lambda _request: None).process_view(request, None, (), {})


def _json_object(request) -> dict:
    body = json.loads(request.body or b'{}')
    if not isinstance(body, dict):
        raise ValueError('body must be an object')
    return body


def _session_id(body: dict):
    session_id = body.get('sessionId')
    if not isinstance(session_id, str) or not session_id.strip():
        return None
    return session_id


def delivered_keys(body: dict):
    """``taskId`` and ``basis`` of a Delivered set (Definition Work Tracking
    REQ-17), parsed: a work-item id (or ``None``) and a list of artifact ids
    (or ``None``). Raises ``ValueError`` on a malformed one. A person's
    call carries them too; Core refuses Delivered to a person whatever they
    say, so they only make that refusal the answer."""
    task_id = body.get('taskId')
    if task_id is not None:
        if not isinstance(task_id, str):
            raise ValueError('taskId must be a work item id (a string)')
        try:
            task_id = uuid.UUID(task_id)
        except ValueError:
            raise ValueError('taskId must be a work item id (a UUID)') from None
    basis = body.get('basis')
    if basis is not None:
        if not isinstance(basis, list) or not all(isinstance(i, str) for i in basis):
            raise ValueError('basis must be a list of artifact ids')
        try:
            basis = [uuid.UUID(i) for i in basis]
        except ValueError:
            raise ValueError('basis must be a list of artifact ids (UUIDs)') from None
    return task_id, basis


def governing_prd_key(body: dict, key: str = 'governingPrd'):
    """The governing PRD a body names (Governing PRD Link REQ-04, REQ-05): an
    artifact id, ``None`` for ``null``, or ``UNSET`` when the key is absent.
    Raises ``ValueError`` on anything else."""
    value = body.get(key, UNSET)
    if value is UNSET or value is None:
        return value
    try:
        if not isinstance(value, str):
            raise ValueError
        return uuid.UUID(value)
    except ValueError:
        raise ValueError(f"{key} must be the PRD's artifact id") from None


def refusal_response(err: MetadataRefused) -> JsonResponse:
    """The answer to a refused metadata call: a coded refusal's ``error`` is
    its code (REQ-09, REQ-10); any other keeps its reason as ``error``."""
    if err.code is None:
        return JsonResponse({'error': str(err)}, status=err.http_status)
    return JsonResponse({'error': err.code, 'message': str(err)}, status=err.http_status)


@csrf_exempt
@require_http_methods(['POST'])
def set_metadata(request, artifact_id):
    """``POST /artifacts/<id>/metadata`` — Core's authenticated call to set a
    document's type, status, supersession links and governing PRD (Document
    Declarations REQ-04, REQ-05, REQ-08; Governing PRD Link REQ-05): Core's
    status call.

    Two callers (Agent Document Access REQ-12):

    - **An agent**, by its bearer token, with the ``status`` scope. The body
      carries ``sessionId``; the actor recorded is ``<agentId>:<sessionId>``.
    - **A person**, by the Django admin's session login and the same
      ``change_artifact`` permission the admin's change view needs. The actor
      recorded is that user's name. A session-authenticated write carries
      the CSRF token like any admin POST.

    A valid token is tried first; without one the session decides; with
    neither the call is 401. This is NOT the unauthenticated ``X-Actor``
    pattern of the ``/admin/work-items`` routes.

    A chat session's token (class ``chat``, Chat Panel REQ-05) is an agent
    whose ``sessionId`` is the chat session's, from its record; the body's
    is optional and ignored.

    Body (JSON, every key optional but ``sessionId`` for an agent): ``type``
    (a type name, or null to remove the type), ``status`` (one of the six),
    ``supersedes`` (a list of artifact ids this artifact supersedes),
    ``governingPrd`` (the artifact id of a Feature Specification's PRD,
    required when ``type`` makes the document one),
    ``sessionId`` (an agent's session), ``taskId`` (the delivery-check task,
    for an agent's Delivered), ``basis`` (the artifact ids that decide
    Delivered), ``actor`` (ignored). A type and a
    status in one call are set in one transaction, the type first. Responds
    with the record.

    The caller class (Definition Work Tracking REQ-10) is the credential's:
    an agent with ``status``, or a person's admin session. A refusal that
    has a code (``status-not-on-ladder``, ``no-statuses-for-type``: 400;
    ``status-not-settable-by-caller``: 403) answers with the code as
    ``error`` and the reason as ``message``.
    """
    credential = credentials.authenticate(request)
    if credential is None:
        user = request.user
        if not user.is_authenticated:
            return JsonResponse({'error': 'authentication required'}, status=401)
        if not user.is_active or not user.has_perm('artifacts.change_artifact'):
            return JsonResponse({'error': 'not permitted'}, status=403)
        refusal = _session_csrf_refusal(request)
        if refusal is not None:
            return refusal
    elif SCOPE_STATUS not in credential.scopes:
        return JsonResponse({'error': f'this credential lacks the {SCOPE_STATUS} scope'}, status=403)
    try:
        body = _json_object(request)
        supersedes = body.get('supersedes', [])
        if not isinstance(supersedes, list):
            raise ValueError('supersedes must be a list of artifact ids')
        supersedes = [uuid.UUID(str(i)) for i in supersedes]
        task_id, basis = delivered_keys(body)
        governing_prd = governing_prd_key(body)
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - {'type', 'status', 'supersedes', 'governingPrd', 'sessionId', 'taskId', 'basis',
                           IGNORED_ACTOR_KEY}
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    for key in ('type', 'status'):
        if key in body and not (isinstance(body[key], str) or (key == 'type' and body[key] is None)):
            return JsonResponse({'error': f'{key} must be a string' + (' or null' if key == 'type' else '')},
                                status=400)
    if credential is None:
        actor = request.user.get_username()
        caller = CALLER_PERSON
    else:
        caller = CALLER_AGENT
        # Chat Panel REQ-05: a chat session's token takes its session id from
        # the session's record, which ``credentials.authenticate`` attached;
        # a ``sessionId`` in the body is not read.
        chat_session = getattr(credential, 'chat_session', None)
        session_id = chat_session['sessionId'] if chat_session is not None else _session_id(body)
        if session_id is None:
            return JsonResponse({'error': 'sessionId (a non-empty string) is required with an agent token'},
                                status=400)
        actor = f'{credential.name}:{session_id}'
    if not Artifact.objects.filter(pk=artifact_id).exists():
        return JsonResponse({'error': 'not found'}, status=404)
    try:
        apply_metadata(
            artifact_id, actor=actor, caller=caller,
            document_type=body['type'] if 'type' in body else UNSET,
            status=body['status'] if 'status' in body else UNSET,
            supersedes=supersedes, agent_id=credential.name if credential is not None else None,
            task_id=task_id, basis=basis, governing_prd=governing_prd,
        )
    except MetadataRefused as err:
        return refusal_response(err)
    return JsonResponse(_serialize(Artifact.objects.get(pk=artifact_id)))


REGISTER_KEYS = {'incomingPath', 'originalFilename', 'sessionId', 'documentType', 'governingPrd', IGNORED_ACTOR_KEY}


@csrf_exempt
@require_http_methods(['POST'])
def register(request):
    """``POST /artifacts/register`` — make a file an agent wrote under
    ``_incoming/<agentId>/`` an artifact (Agent Document Access REQ-05,
    REQ-06). An agent's bearer token with the ``register`` scope; no session
    authenticates this call, since the file's directory and the actor are
    the credential's agent.

    Body: ``{"incomingPath": "_incoming/<agentId>/<file>", "originalFilename":
    "<name>", "sessionId": "<id>", "documentType": "<type>", "governingPrd":
    "<artifact id>"}``. The type is optional; the PRD is required with the
    type Feature Specification and refused with any other (Governing PRD Link
    REQ-04). Responds ``201 {"id", "path", "uploadedBy"}``.
    """
    credential = credentials.authenticate(request)
    if credential is None:
        return JsonResponse({'error': 'a valid bearer token is required'}, status=401)
    if SCOPE_REGISTER not in credential.scopes:
        return JsonResponse({'error': f'this credential lacks the {SCOPE_REGISTER} scope'}, status=403)
    try:
        body = _json_object(request)
        governing_prd = governing_prd_key(body)
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - REGISTER_KEYS
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    incoming_path = body.get('incomingPath')
    original_filename = body.get('originalFilename', '')
    session_id = _session_id(body)
    document_type = body.get('documentType')
    if not isinstance(incoming_path, str) or not incoming_path:
        return JsonResponse({'error': 'incomingPath (a non-empty string) is required'}, status=400)
    if not isinstance(original_filename, str):
        return JsonResponse({'error': 'originalFilename must be a string'}, status=400)
    if session_id is None:
        return JsonResponse({'error': 'sessionId (a non-empty string) is required'}, status=400)
    if document_type is not None and not isinstance(document_type, str):
        return JsonResponse({'error': 'documentType must be a string'}, status=400)
    try:
        artifact = register_incoming(
            agent_id=credential.name, session_id=session_id, incoming_path=incoming_path,
            original_filename=original_filename, document_type=document_type, governing_prd=governing_prd,
        )
    except RegistrationRefused as err:
        return JsonResponse({'error': err.reason}, status=err.status)
    return JsonResponse({'id': str(artifact.id), 'path': artifact.path, 'uploadedBy': artifact.uploaded_by},
                        status=201)
