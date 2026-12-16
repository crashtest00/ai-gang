"""memory-api's lifecycle route (Lifecycle Profile REQ-07).

``GET /lifecycle`` returns the active lifecycle steps in ascending order,
each with its IRI, and each step's checks, read from AI Gang's loaded
profile. The same profile yields byte-identical responses. There is no route
that writes the lifecycle: any method but GET is refused with 405.

The view comes from the loaded profile, not from the derived store and not
from Core, so it answers while derivation lags and while Core is unreachable.
Memory adds no caller check (as for every memory-api read), and every read is
logged to the container log.
"""

import functools
import json

from django.http import HttpResponse
from django.views.decorators.http import require_http_methods

from archive.views import logged
from semantics import profile

from . import steps


@functools.lru_cache(maxsize=1)
def built_in():
    """AI Gang's profile, loaded once per process. Nothing selects another."""
    return profile.load(profile.BUILT_IN)


@logged
@require_http_methods(['GET'])
def lifecycle(request):
    body = json.dumps(steps.read(built_in().triples), sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    return HttpResponse(body, content_type='application/json')
