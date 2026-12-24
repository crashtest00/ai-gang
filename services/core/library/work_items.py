"""
``GET /api/work-items``: a person reads work items through the library API
(UI Core Views REQ-04).

It is authenticated as every library API call is (``library.auth``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403 because the view names no scope;
any method but ``GET`` answers 405.

The answer is the array ``GET /work-items`` returns for the same selection,
the same fields in the same order: the read store's ``list_work_items`` and
the serializer are the same two functions ``workitems.views`` calls. The read
is logged as every work-item read is, with the person's username as actor.
"""

from __future__ import annotations

from django.http import JsonResponse

from workitems import readstore
from workitems.serializers import serialize_work_item

from .views import library_view

# Query parameter -> the read store's keyword. ``assignee`` is handled apart.
FILTERS = {'project': 'project', 'type': 'type', 'status': 'status'}
ASSIGNEE_ME = 'me'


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
    return JsonResponse([serialize_work_item(row) for row in rows], safe=False)
