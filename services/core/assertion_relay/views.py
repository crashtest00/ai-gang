"""The four relayed assertion calls (assertions REQ-14).

Authenticated as Core authenticates a person for its metadata call
(``artifacts.views.set_metadata``): the Django admin's session login. Core
refuses a caller who is not logged in (401) or not active (403) and relays
nothing. Core holds no assertion model, so no model permission is required.
The route is not ``csrf_exempt``: a session-authenticated write carries the
CSRF token like any admin POST.

An authenticated call goes to Memory's matching route with the relay secret
(``X-Assertion-Relay-Secret``) and the person's username
(``X-Assertion-Actor``). Memory's status and body come back unchanged, with
its ``Vertair-Assertion-Call`` header, refusals included. When Memory cannot be
reached Core answers 502 (504 on timeout) naming Memory.
"""

import logging
import urllib.error
import urllib.request

from django.conf import settings
from django.http import HttpResponse, JsonResponse
from django.views.decorators.http import require_http_methods

log = logging.getLogger('core.assertion_relay')

RELAY_HEADER = 'X-Assertion-Relay-Secret'
ACTOR_HEADER = 'X-Assertion-Actor'
CALL_HEADER = 'Vertair-Assertion-Call'
MEMORY = 'Memory (the semantic layer)'


def _refuse(request):
    user = request.user
    if not user.is_authenticated:
        return JsonResponse({'error': 'authentication required'}, status=401)
    if not user.is_active:
        return JsonResponse({'error': 'not permitted'}, status=403)
    return None


def _relay(request, path):
    refused = _refuse(request)
    if refused is not None:
        return refused
    secret = getattr(settings, 'ASSERTION_RELAY_SECRET', '') or ''
    if not secret:
        return JsonResponse({
            'error': 'relay-unavailable',
            'message': 'Core holds no ASSERTION_RELAY_SECRET, so it relays nothing to Memory',
        }, status=503)
    url = settings.MEMORY_SEMANTICS_URL.rstrip('/') + path
    outgoing = urllib.request.Request(
        url, data=request.body, method='POST',
        headers={
            'Content-Type': request.content_type or 'application/json',
            RELAY_HEADER: secret,
            ACTOR_HEADER: request.user.get_username(),
        })
    try:
        reply = urllib.request.urlopen(outgoing, timeout=settings.ASSERTION_RELAY_TIMEOUT_SECONDS)
    except urllib.error.HTTPError as refusal:
        reply = refusal  # Memory's refusal: returned as it came
    except TimeoutError:
        log.warning('relay to %s timed out', url)
        return JsonResponse({'error': 'gateway-timeout', 'message': f'{MEMORY} did not answer in time'}, status=504)
    except (urllib.error.URLError, OSError) as exc:
        log.warning('relay to %s failed: %s', url, exc)
        return JsonResponse({'error': 'gateway-unreachable', 'message': f'{MEMORY} is unreachable'}, status=502)
    try:
        body = reply.read()
    except (TimeoutError, OSError):
        return JsonResponse({'error': 'gateway-timeout', 'message': f'{MEMORY} did not answer in time'}, status=504)
    response = HttpResponse(body, status=reply.status,
                            content_type=reply.headers.get('Content-Type', 'application/json'))
    call = reply.headers.get(CALL_HEADER)
    if call is not None:
        response[CALL_HEADER] = call
    return response


@require_http_methods(['POST'])
def enter(request):
    """``POST /assertions`` — enter an assertion (REQ-03)."""
    return _relay(request, '/assertions')


@require_http_methods(['POST'])
def propose(request):
    """``POST /proposals`` — request proposals (REQ-04)."""
    return _relay(request, '/proposals')


@require_http_methods(['POST'])
def promote(request, assertion_id):
    """``POST /assertions/<id>/promote`` — promote an assertion (REQ-07)."""
    return _relay(request, f'/assertions/{assertion_id}/promote')


@require_http_methods(['POST'])
def reject(request, assertion_id):
    """``POST /assertions/<id>/reject`` — reject an assertion (REQ-07)."""
    return _relay(request, f'/assertions/{assertion_id}/reject')
