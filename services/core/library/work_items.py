"""
A person's work-item calls through the library API:

  GET  /api/work-items                the list (UI Core Views REQ-04)
  GET  /api/work-items/<id>           one item, with its comments (Work Item
                                      Modal REQ-03)
  POST /api/work-items/<id>/comments  a comment by the session's person (Work
                                      Item Modal REQ-05)

Each is authenticated as every library API call is (``library.auth``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403 because the views name no scope;
any other method answers 405.

The list's answer is the array ``GET /work-items`` returns for the same selection,
the same fields in the same order: the read store's ``list_work_items`` and
the serializer are the same two functions ``workitems.views`` calls. Each read
is logged as every work-item read is, with the person's username as actor.
"""

from __future__ import annotations

import re

from django.db import transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from workitems import readstore, store
from workitems.models import WorkItemComment
from workitems.serializers import serialize_comment, serialize_work_item
from workitems.write_gate import Origins, WriteGateRejectedError

from . import decision_state
from .views import _json_object, library_view

# Query parameter -> the read store's keyword. ``assignee`` is handled apart.
FILTERS = {'project': 'project', 'type': 'type', 'status': 'status'}
ASSIGNEE_ME = 'me'
COMMENT_KEYS = {'body'}


def library_work_items(items) -> list[dict]:
    """The one form every library API answer gives a work item. It takes the
    answer's items together, so that a field read from other rows costs the
    same queries for any number of items."""
    return [serialize_work_item(item) for item in items]


@library_view(['GET'])
def list_work_items(request, caller):
    unknown = sorted(set(request.GET) - set(FILTERS) - {'assignee'})
    if unknown:
        return JsonResponse({'error': f'unknown parameters: {unknown}'}, status=400)
    selection = {}
    for name in request.GET:
        values = request.GET.getlist(name)
        if len(values) != 1 or values[0] == '':
            return JsonResponse({'error': f'{name} takes one non-empty value'}, status=400)
        selection[name] = values[0]
    if selection.get('assignee', ASSIGNEE_ME) != ASSIGNEE_ME:
        return JsonResponse({'error': f'assignee takes only the value {ASSIGNEE_ME!r}'}, status=400)
    keywords = {FILTERS[name]: value for name, value in selection.items() if name in FILTERS}
    if 'assignee' in selection:
        keywords['assignee_user'] = caller.username
    rows = readstore.list_work_items(**keywords, actor=caller.username)
    return JsonResponse(library_work_items(rows), safe=False)


def _not_found() -> JsonResponse:
    return JsonResponse({'error': 'no such work item'}, status=404)


@library_view(['GET'])
def work_item(request, caller, work_item_id):
    item = readstore.get_work_item(work_item_id, actor=caller.username)
    if item is None:
        return _not_found()
    tasks = decision_state.record_tasks(item.id)
    comments = WorkItemComment.objects.filter(work_item_id=item.id).order_by('created_at', 'id')
    [body] = library_work_items([item])
    return JsonResponse({
        **body,
        'comments': [serialize_comment(comment) for comment in comments],
        'decision': decision_state.decision_state(item, tasks),
        'commentable': decision_state.comment_refusal(item, tasks) is None,
    })


@library_view(['POST'])
def comment_on_work_item(request, caller, work_item_id):
    """The body is checked before the id, as REQ-05 orders its answers, so the
    route takes any id and this view refuses a malformed one.

    The origin is a person's edit, ``ADMIN_UI``: the write gate then records
    the comment or refuses it, and never forwards it. The checks and the write
    share one transaction and its locks (``decision_state``)."""
    try:
        body = _json_object(request)
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    unknown = set(body) - COMMENT_KEYS
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    text = body.get('body')
    if not isinstance(text, str) or not text.strip():
        return JsonResponse({'error': 'body (a string that is not blank) is required'}, status=400)
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        return _not_found()
    try:
        with transaction.atomic():
            item, tasks = decision_state.lock_with_record_tasks(work_item_id)
            if item is None:
                return _not_found()
            refusal = decision_state.comment_refusal(item, tasks)
            if refusal is not None:
                return JsonResponse({'error': refusal.error, 'message': refusal.message}, status=409)
            written = store.append_comment(item.id, caller.username, text, origin=Origins.ADMIN_UI)
            comment = WorkItemComment.objects.get(pk=written['id'])
    except WriteGateRejectedError as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)
    return JsonResponse(serialize_comment(comment), status=201)
