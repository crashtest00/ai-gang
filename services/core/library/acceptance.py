"""
A story's acceptance through the library API (story-acceptance.md):

  GET  /api/work-items/<id>/acceptance  what the acceptance view shows
                                        (REQ-07)

It is authenticated as every library API call is (``library.auth``), and every
account that may read the work item modal may read it: who may accept is part
of the answer. The read is logged as every work-item read is, with the
person's username as actor.
"""

from __future__ import annotations

import re

from django.http import JsonResponse
from django.urls.converters import UUIDConverter

from workitems import acceptance as story_acceptance
from workitems import readstore

from .views import library_view


def _not_found() -> JsonResponse:
    return JsonResponse({'error': 'no such story', 'message': 'There is no story with this id.'}, status=404)


@library_view(['GET'])
def acceptance(request, caller, work_item_id):
    if not re.fullmatch(UUIDConverter.regex, work_item_id):
        return _not_found()
    item = readstore.get_work_item(work_item_id, actor=caller.username)
    if item is None or item.type != 'story':
        return _not_found()
    return JsonResponse(story_acceptance.read_acceptance(item, request.user))
