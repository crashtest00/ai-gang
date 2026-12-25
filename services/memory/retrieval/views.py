"""memory-api's retrieval route (Knowledge Retrieval REQ-01, REQ-03).

- ``POST /retrieve`` with a JSON body, or ``GET /retrieve?question=…``, the
  same fields either way: ``question`` (required), ``scope`` (``project`` or
  ``platform``; none searches both), ``limit``, ``sessionWeight``,
  ``sessionCap``, ``workItemId`` (a work item's canonical id, which seeds
  semantic selection; Semantic Retrieval REQ-01) and ``caller``, an object
  that says who asks (``POST`` only; Agent Memory Query REQ-09). With semantic selection on,
  each passage also carries ``selectedBy`` and the response ``semantic``
  (``service``'s docstring). A person, a test harness and Dispatch Context Assembly
  call the same route and get the same shape. A request declaring any other
  scope, or any field outside those, is refused with 400 and the reason.
- ``GET /retrieve/queries/<id>`` — a recorded query, who asked it and exactly
  what it returned (REQ-03; Agent Memory Query REQ-11).
- ``GET /retrieve/queries?sessionId=…`` or ``?workItemId=…`` — the queries of
  one session or one work item, oldest first (Agent Memory Query REQ-12).

A request whose ``caller`` says it is an agent's is checked: it needs a live
memory credential as its bearer token, or it is refused with 401
(``retrieval.credentials``; Agent Memory Query REQ-05). Memory adds no caller
check to any other request here, and ignores its ``Authorization`` header.
Every read is logged to the container log, which holds no header.
"""

import json

from django.http import HttpResponse, JsonResponse
from django.views.decorators.http import require_http_methods

from archive.views import logged

from . import credentials, service
from .models import QueryLog


def _refused(message):
    return JsonResponse({'error': message}, status=400)


@logged
@require_http_methods(['GET', 'POST'])
def retrieve(request):
    if request.method == 'POST':
        try:
            body = json.loads(request.body or b'{}')
        except ValueError:
            return _refused('the body must be JSON')
        if not isinstance(body, dict):
            return _refused('the body must be a JSON object')
    else:
        body = {key: value for key, value in request.GET.items()}
        for numeric in ('limit', 'sessionCap'):
            if numeric in body:
                try:
                    body[numeric] = int(body[numeric])
                except ValueError:
                    return _refused(f'{numeric} must be a whole number')
        if 'sessionWeight' in body:
            try:
                body['sessionWeight'] = float(body['sessionWeight'])
            except ValueError:
                return _refused('sessionWeight must be a number')
    try:
        # The text that was recorded, sent as it is.
        return HttpResponse(service.answer(body, token=credentials.bearer_token(request)),
                            content_type='application/json')
    except credentials.CredentialRefused as err:
        return JsonResponse({'error': str(err)}, status=401)
    except service.Refused as err:
        return _refused(str(err))


def _caller(entry):
    """Who asked, or None for a row from before callers were recorded."""
    if entry.caller_kind is None:
        return None
    return {'kind': entry.caller_kind, 'identity': entry.caller_identity, 'sessionId': entry.caller_session_id,
            'workItemId': entry.caller_work_item_id}


@logged
@require_http_methods(['GET'])
def query_list(request):
    asked = request.GET
    if len(asked) != 1 or not set(asked) <= {'sessionId', 'workItemId'} or any(len(v) != 1 for _, v in asked.lists()):
        return _refused('name exactly one of sessionId and workItemId, and nothing else')
    (field, value), = asked.items()
    if not service.is_name(value):
        return _refused(f'{field} must be {service.NAME_RULE}')
    if field == 'sessionId':
        found = QueryLog.objects.filter(caller_session_id=value)
    else:
        found = QueryLog.objects.filter(caller_work_item_id=value.lower())
    queries = [{'queryId': entry.id, 'recordedAt': entry.created_at.isoformat(), 'question': entry.question,
                'caller': _caller(entry)}
               for entry in found.defer('response', 'response_text').order_by('created_at', 'id')]
    return JsonResponse({'queries': queries, 'count': len(queries)})


@logged
@require_http_methods(['GET'])
def query_entry(request, query_id):
    entry = QueryLog.objects.filter(pk=query_id).first()
    if entry is None:
        return JsonResponse({'error': f'no recorded query {query_id}'}, status=404)
    return JsonResponse({
        'queryId': entry.id, 'recordedAt': entry.created_at.isoformat(), 'question': entry.question,
        'scopeDeclared': entry.scope_declared, 'scopesSearched': entry.scopes_searched,
        'parameters': entry.parameters, 'indexIncomplete': entry.index_incomplete, 'response': entry.response,
        'caller': _caller(entry), 'responseText': entry.response_text})
