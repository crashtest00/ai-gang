"""
A story's acceptance through the library API (story-acceptance.md):

  GET  /api/work-items/<id>/acceptance  what the acceptance view shows
                                        (REQ-07)
  POST /api/work-items/<id>/acceptance  a person's decision on each criterion:
                                        the story is done or goes back
                                        (REQ-03 to REQ-05)

The read is authenticated as every library API call is (``library.auth``), and
every account that may read the work item modal may read it: who may accept is
part of the answer. It is logged as every work-item read is, with the person's
username as actor.

Only a person who may be assigned work can write. A caller that Core knows and
that may not write gets 403 and one access-log row, before the library's
sign-in, which would refuse with no row (REQ-05). ``reviewId``, ``checkId``,
``verdictAt`` and ``deploymentId`` of the body are what the read gave, so a
story that changed since is refused.
"""

from __future__ import annotations

import re
from typing import Any, Optional

from django.http import JsonResponse
from django.urls.converters import UUIDConverter
from django.views.decorators.csrf import csrf_exempt

from artifacts import credentials
from workitems import acceptance as story_acceptance
from workitems import readstore, store
from workitems.assignment import ASSIGNABLE_USERS_GROUP
from workitems.write_gate import WriteGateRejectedError

from .auth import PERSON_PERMISSION, authenticate_project
from .views import _is_storable, _json_object, library_view

SHOWN_KEYS = ('reviewId', 'checkId', 'verdictAt', 'deploymentId')
BODY_KEYS = {*SHOWN_KEYS, 'entries'}
REFUSED_OPERATION = 'recordAcceptance.refused'


def _not_found() -> JsonResponse:
    return JsonResponse({'error': 'no such story', 'message': 'There is no story with this id.'}, status=404)


def _is_id(text: str) -> bool:
    return re.fullmatch(UUIDConverter.regex, text) is not None


@csrf_exempt
def acceptance(request, work_item_id):
    if request.method == 'POST':
        refused = _refused_caller(request)
        if refused is not None:
            actor, message = refused
            # No transaction is open here, so no rollback removes the row.
            readstore.log_access(REFUSED_OPERATION, work_item_id=work_item_id if _is_id(work_item_id) else None,
                                 actor=actor)
            return JsonResponse({'error': 'only a person may accept a story', 'message': message}, status=403)
    return _signed_in(request, work_item_id)


def _refused_caller(request) -> Optional[tuple[str, str]]:
    """The name of a caller that Core knows and that may not write, with the
    reason, or None. A caller that Core does not know is left to the library's
    sign-in."""
    credential = credentials.authenticate(request)
    if credential is not None:
        return credential.name, "An agent's or a chat's credential cannot accept a story. A person signs in to do it."
    project, _ = authenticate_project(request)
    if project is not None:
        return f'project:{project}', "A project's token cannot accept a story. A person signs in to do it."
    user = request.user
    if user.is_authenticated and not story_acceptance.may_accept(user):
        lacks = (f'is not in the group `{ASSIGNABLE_USERS_GROUP}`' if user.has_perm(PERSON_PERMISSION)
                 else f'lacks the permission `{PERSON_PERMISSION}`')
        return user.get_username(), f'Your account {lacks}, so it cannot accept a story.'
    return None


@library_view(['GET', 'POST'])
def _signed_in(request, caller, work_item_id):
    if request.method == 'POST':
        return _write(request, caller, work_item_id)
    if not _is_id(work_item_id):
        return _not_found()
    item = readstore.get_work_item(work_item_id, actor=caller.username)
    if item is None or item.type != 'story':
        return _not_found()
    return JsonResponse(story_acceptance.read_acceptance(item, request.user))


def _write(request, caller, work_item_id) -> JsonResponse:
    """The body is checked before the id, as REQ-03 orders its answers. Each
    refusal by the story's present state is caught outside the transaction,
    which has then written nothing."""
    try:
        body = _json_object(request)
        _check_shown_values(body)
        entries = story_acceptance.validate_entries(body['entries'])
    except (ValueError, story_acceptance.AcceptanceEntriesInvalidError) as err:
        return JsonResponse({'error': 'invalid body', 'message': str(err)}, status=400)
    if not _is_id(work_item_id):
        return _not_found()
    try:
        record = story_acceptance.accept_story(
            work_item_id, person=caller.username, review_id=body['reviewId'], check_id=body['checkId'],
            verdict_at=body['verdictAt'], deployment_id=body['deploymentId'], entries=entries)
    except story_acceptance.StoryNotFoundError:
        return _not_found()
    except story_acceptance.CriteriaMismatchError as err:
        return JsonResponse({'error': 'CRITERIA_MISMATCH', 'message': str(err)}, status=409)
    except (story_acceptance.AcceptanceConflictError, WriteGateRejectedError, store.ValidationError) as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)
    return JsonResponse(story_acceptance.serialize_record(record), status=201)


def _check_shown_values(body: dict) -> None:
    """``ValueError`` for a key that is missing or unknown, a value of another
    type than the read gives, or text anywhere that cannot be stored."""
    missing, unknown = BODY_KEYS - set(body), set(body) - BODY_KEYS
    if missing:
        raise ValueError(f'missing keys: {sorted(missing)}')
    if unknown:
        raise ValueError(f'unknown keys: {sorted(unknown)}')
    for key in SHOWN_KEYS:
        if body[key] is not None and not isinstance(body[key], str):
            raise ValueError(f'{key} must be text or null')
    if not _all_storable(body):
        raise ValueError('the body holds a character that cannot be stored')


def _all_storable(value: Any) -> bool:
    if isinstance(value, str):
        return _is_storable(value)
    if isinstance(value, dict):
        return all(_is_storable(key) and _all_storable(member) for key, member in value.items())
    return not isinstance(value, list) or all(map(_all_storable, value))
