"""
A project's activity through the library API (quota-aware-dispatch.md REQ-07):

  GET  /api/projects/<project>/activity   the latest 20 rows, newest first:
                                          ``{"activity": [{"id", "kind",
                                          "occurredAt", "detail"}]}``

The access rule is that of ``GET /api/work-items`` (``library.work_items``): a
person's session holding ``artifacts.change_artifact``, else 401 with
``login``; an agent token is refused 403. A project with no rows answers an
empty list, whether or not it exists.
"""

from __future__ import annotations

from django.http import JsonResponse

from workitems.activity import latest_activity

from .views import _is_storable, library_view


@library_view(['GET'])
def read(request, caller, project):
    if not _is_storable(project):
        return JsonResponse({'error': 'project holds a character that cannot be stored'}, status=400)
    return JsonResponse({'activity': [
        {'id': str(row.id), 'kind': row.kind, 'occurredAt': row.occurred_at.isoformat(), 'detail': row.detail}
        for row in latest_activity(project)
    ]})
