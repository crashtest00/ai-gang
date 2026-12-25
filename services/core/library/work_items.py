"""
A person's work-item calls through the library API:

  GET  /api/work-items                the list (UI Core Views REQ-04)
  GET  /api/work-items/<id>           one item, with its comments (Work Item
                                      Modal REQ-03)
  POST /api/work-items/<id>/comments  a comment by the session's person (Work
                                      Item Modal REQ-05)
  POST /api/work-items/<id>/resume    a parked item, resumed by the session's
                                      person (Verdict Check and Rework REQ-10)

Each is authenticated as every library API call is (``library.auth``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403 because the views name no scope;
any other method answers 405.

The list's answer is the array ``GET /work-items`` returns for the same selection,
the same fields in the same order, then ``feature`` and ``prd`` (Work Item
Modal REQ-06) and ``parked`` (Verdict Check and Rework REQ-09): the read
store's ``list_work_items`` and the serializer are the same two functions ``workitems.views`` calls. Each read
is logged as every work-item read is, with the person's username as actor.
"""

from __future__ import annotations

import re

from django.db import transaction
from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from artifacts.models import FEATURE_TYPE, PRD_TYPE, SOURCE_GIT, Artifact
from artifacts.storage import GIT_DIR
from workitems import parking, readstore, store
from workitems.models import WorkItem, WorkItemComment, WorkItemSpecificationLink
from workitems.serializers import serialize_comment, serialize_work_item
from workitems.write_gate import Origins, WriteGateRejectedError

from . import decision_state
from .views import _is_storable, _json_object, library_view

# Query parameter -> the read store's keyword. ``assignee`` is handled apart.
FILTERS = {'project': 'project', 'type': 'type', 'status': 'status'}
ASSIGNEE_ME = 'me'
COMMENT_KEYS = {'body'}


def _document(artifact: Artifact) -> dict:
    """A document as the UI lists it (``ui/src/views/ontology/sources.tsx``):
    its id, and for a name the recorded path of a library file without its
    leading ``git/``, else the original filename, else the id."""
    if artifact.source == SOURCE_GIT:
        name = artifact.path.removeprefix(f'{GIT_DIR}/')
    else:
        name = artifact.original_filename or str(artifact.id)
    return {'id': str(artifact.id), 'name': name}


def _governing_documents(items) -> dict:
    """Each item's ``feature`` and ``prd`` (Work Item Modal REQ-06), read for
    all the items together: one read for the parents that are not among the
    items, one for every specification link, one for the linked documents
    with their governing PRDs. The count does not depend on the number of
    items. An item's governing link is its own specification link, else its
    parent's when the parent is a story, and no further up."""
    types = {item.id: item.type for item in items}
    missing = {item.parent_id for item in items if item.parent_id and item.parent_id not in types}
    if missing:
        types.update(WorkItem.objects.filter(id__in=missing).values_list('id', 'type'))
    wanted = set(types) | missing
    links = dict(WorkItemSpecificationLink.objects.filter(work_item_id__in=wanted)
                 .values_list('work_item_id', 'artifact_id'))
    documents = Artifact.objects.filter(id__in=set(links.values())).select_related('governing_prd')
    documents = {document.id: document for document in documents}
    out = {}
    for item in items:
        linked = links.get(item.id)
        if linked is None and types.get(item.parent_id) == 'story':
            linked = links.get(item.parent_id)
        document = documents.get(linked)
        feature = prd = None
        if document is not None and document.document_type_id == FEATURE_TYPE:
            feature = _document(document)
            prd = _document(document.governing_prd) if document.governing_prd_id else None
        elif document is not None and document.document_type_id == PRD_TYPE:
            prd = _document(document)
        out[item.id] = {'feature': feature, 'prd': prd}
    return out


def _parked(marker) -> dict | None:
    if marker is None:
        return None
    verification = marker.verification
    return {
        'cause': marker.cause,
        'reason': marker.reason,
        'parkedAt': marker.parked_at.isoformat(),
        'verification': verification and {'id': str(verification.id), 'name': verification.display_name},
        'pullRequest': marker.pull_request,
    }


def library_work_items(items) -> list[dict]:
    """The one form every library API answer gives a work item. It takes the
    answer's items together, so that a field read from other rows costs the
    same queries for any number of items."""
    items = list(items)
    governing = _governing_documents(items) if items else {}
    markers = parking.open_markers(items) if items else {}
    return [{**serialize_work_item(item), **governing[item.id], 'parked': _parked(markers.get(item.id))}
            for item in items]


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
        if not _is_storable(values[0]):
            return JsonResponse({'error': f'{name} holds a character that cannot be stored'}, status=400)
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
    if not _is_storable(text):
        return JsonResponse({'error': 'body holds a character that cannot be stored'}, status=400)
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


@library_view(['POST'])
def resume_work_item(request, caller, work_item_id):
    """Every refusal of the move itself is a conflict with the present state,
    so it answers 409 with its reason, and nothing is written."""
    try:
        unknown = set(_json_object(request))
    except ValueError as err:
        return JsonResponse({'error': str(err)}, status=400)
    if unknown:
        return JsonResponse({'error': f'unknown keys: {sorted(unknown)}'}, status=400)
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        return _not_found()
    try:
        with transaction.atomic():
            item = WorkItem.objects.select_for_update().filter(id=work_item_id).first()
            if item is None:
                return _not_found()
            parking.resume(item, username=caller.username)
    except (parking.ResumeRefusedError, WriteGateRejectedError, store.DependencyGateError,
            store.ValidationError) as err:
        return JsonResponse({'error': err.code, 'message': str(err)}, status=409)
    [body] = library_work_items([WorkItem.objects.get(id=work_item_id)])
    return JsonResponse(body)
