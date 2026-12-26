"""
A person's acts on a release through the library API (Release in Vertair
REQ-01, REQ-07):

  POST /api/releases                          a release at `proposed`, from
                                              ``project`` and ``name``
  GET  /api/work-items/<id>/release           what the release's section shows
  POST /api/work-items/<id>/release/request   `proposed` -> `in-progress`
  POST /api/work-items/<id>/release/cancel    the move to `cancelled`
  POST /api/work-items/<id>/release/approve   the approval: the version, the
                                              notes and a decision on each
                                              criterion

Each is authenticated as every library API call is (``library.auth``), and the
actor is the session's person. ``status`` of a body is what the person saw, so
a release that has moved since is refused with 409. Every act answers with the
release as the read gives it.

Only a person who may accept a story may approve a release. A caller that Core
knows and that may not gets 403 and one access-log row, as for a story
(``library.acceptance``).
"""

from __future__ import annotations

from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt

from workitems import acceptance as story_acceptance
from workitems import readstore, release_approval, store
from workitems.assignment import ASSIGNABLE_USERS_GROUP
from workitems.write_gate import WriteGateRejectedError

from .acceptance import REFUSED_OPERATION, _all_storable, _is_id, _refused_caller
from .auth import PERSON_PERMISSION
from .views import _json_object, library_view

APPROVE_TEXTS = ('status', 'candidateSha', 'version', 'notes')
# What the read showed of the candidate's check, or null when it has none.
APPROVE_CHECK = ('checkId', 'verdictAt')
CONFLICTS = (story_acceptance.AcceptanceConflictError, WriteGateRejectedError, store.ValidationError)


def _not_found() -> JsonResponse:
    return JsonResponse({'error': 'no such release', 'message': 'There is no release with this id.'}, status=404)


def _invalid(err: Exception) -> JsonResponse:
    return JsonResponse({'error': 'invalid body', 'message': str(err)}, status=400)


def _conflict(err: Exception) -> JsonResponse:
    return JsonResponse({'error': err.code, 'message': str(err)}, status=409)


def _body(request, *texts: str, others: tuple[str, ...] = ()) -> dict:
    """The body with exactly these keys, or ``ValueError``."""
    body = _json_object(request)
    missing, unknown = {*texts, *others} - set(body), set(body) - {*texts, *others}
    if missing:
        raise ValueError(f'missing keys: {sorted(missing)}')
    if unknown:
        raise ValueError(f'unknown keys: {sorted(unknown)}')
    for key in texts:
        if not isinstance(body[key], str):
            raise ValueError(f'{key} must be text')
    if not _all_storable(body):
        raise ValueError('the body holds a character that cannot be stored')
    return body


def _answer(request, release, status: int = 200) -> JsonResponse:
    return JsonResponse(release_approval.read_release(release, request.user), status=status)


@library_view(['POST'])
def create(request, caller):
    try:
        body = _body(request, 'project', 'name')
        for key in ('project', 'name'):
            if not body[key].strip():
                raise ValueError(f'{key} must not be blank')
    except ValueError as err:
        return _invalid(err)
    try:
        release = release_approval.create(project=body['project'], name=body['name'].strip(), person=caller.username)
    except CONFLICTS as err:
        return _conflict(err)
    return _answer(request, release, 201)


@library_view(['GET'])
def read(request, caller, work_item_id):
    item = readstore.get_work_item(work_item_id, actor=caller.username) if _is_id(work_item_id) else None
    if item is None or item.type != 'release':
        return _not_found()
    return _answer(request, item)


def _act(request, caller, work_item_id, act) -> JsonResponse:
    """An act whose body holds the status that the person saw and no more."""
    try:
        body = _body(request, 'status')
    except ValueError as err:
        return _invalid(err)
    if not _is_id(work_item_id):
        return _not_found()
    try:
        release = act(work_item_id, status=body['status'], person=caller.username)
    except release_approval.ReleaseNotFoundError:
        return _not_found()
    except CONFLICTS as err:
        return _conflict(err)
    return _answer(request, release)


@library_view(['POST'])
def request_release(request, caller, work_item_id):
    return _act(request, caller, work_item_id, release_approval.request)


@library_view(['POST'])
def cancel(request, caller, work_item_id):
    return _act(request, caller, work_item_id, release_approval.cancel)


@csrf_exempt
def approve(request, work_item_id):
    refused = _refused_caller(request) if request.method == 'POST' else None
    if refused is not None:
        actor, _ = refused
        # No transaction is open here, so no rollback removes the row.
        readstore.log_access(REFUSED_OPERATION, work_item_id=work_item_id if _is_id(work_item_id) else None,
                             actor=actor)
        return JsonResponse({
            'error': 'only a person may approve a release',
            'message': f'A person approves a release, signed in with an account that has the permission '
                       f'`{PERSON_PERMISSION}` and is in the group `{ASSIGNABLE_USERS_GROUP}`.',
        }, status=403)
    return _approve(request, work_item_id)


@library_view(['POST'])
def _approve(request, caller, work_item_id):
    try:
        body = _body(request, *APPROVE_TEXTS, others=(*APPROVE_CHECK, 'entries'))
        for key in APPROVE_CHECK:
            if body[key] is not None and not isinstance(body[key], str):
                raise ValueError(f'{key} must be text or null')
        entries = story_acceptance.validate_entries(body['entries'])
    except (ValueError, story_acceptance.AcceptanceEntriesInvalidError) as err:
        return _invalid(err)
    if not _is_id(work_item_id):
        return _not_found()
    try:
        release_approval.approve(
            work_item_id, person=caller.username, status=body['status'], candidate_sha=body['candidateSha'],
            version=body['version'], notes=body['notes'], entries=entries, check_id=body['checkId'],
            verdict_at=body['verdictAt'])
    except release_approval.ReleaseNotFoundError:
        return _not_found()
    except story_acceptance.CriteriaMismatchError as err:
        return JsonResponse({'error': 'CRITERIA_MISMATCH', 'message': str(err)}, status=409)
    except CONFLICTS as err:
        return _conflict(err)
    return _answer(request, store.get_work_item(work_item_id))
