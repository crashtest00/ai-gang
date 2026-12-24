"""
Core's relays to Memory's semantic layer — Ontology View REQ-01 to REQ-03.
JSON or SPARQL results on Core's origin, under ``/api/semantics``, each a
person route (``library.auth``): a person's session holding
``artifacts.change_artifact``, else 401 with ``login``; an agent token is
refused 403 because no view names a scope; each state-changing call carries
Django's CSRF token.

  POST /api/semantics/query                the query interface's ``POST /sparql``
                                           (``MEMORY_SEMANTICS_URL``); the body is
                                           the SPARQL query, relayed as sent
  GET  /api/semantics/profile              memory-api's ``GET /profile``
                                           (``MEMORY_API_URL``)
  GET  /api/semantics/assertions?about=    ``GET /assertions?about=``
  GET  /api/semantics/assertions/<id>      ``GET /assertions/<id>``
  GET  /api/semantics/assertion-calls?assertion=
                                           ``GET /assertion-calls?assertion=``
  GET  /api/semantics/lifecycle            memory-api's ``GET /lifecycle``
                                           (Workflow View REQ-01)

``relay`` is the one helper every route here uses (and the lifecycle relay
that follows in this module): it sends one request to one fixed Memory path,
and answers Memory's status, body and content type unchanged, with every
``Vertair-`` header Memory sent, a refusal included. Core adds no Memory path
beyond the ones named above. The reads send no relay secret, since Memory
checks none on them. When Memory cannot be reached the answer is 502, and 504
when it does not answer within ``RELAY_TIMEOUT_SECONDS``, worded as
``assertion_relay.views`` words them.
"""

from __future__ import annotations

import logging
import urllib.error
import urllib.request
from urllib.parse import urlencode

from django.conf import settings
from django.http import HttpResponse, JsonResponse

from .views import library_view

log = logging.getLogger('core.library.semantics')

# Above the query interface's own 10-second bound, so its 422 reaches the
# person before Core gives up (Ontology View § Decisions).
RELAY_TIMEOUT_SECONDS = 15

MEMORY = 'Memory (the semantic layer)'
SPARQL_QUERY = 'application/sparql-query'
VERTAIR_PREFIX = 'vertair-'


def relay(*, base_url: str, path: str, method: str, query: dict[str, list[str]] | None = None,
          body: bytes | None = None, content_type: str | None = None,
          accept: str | None = None) -> HttpResponse:
    """One call to ``base_url`` + ``path``, answered as Memory answered it."""
    url = base_url.rstrip('/') + path
    if query:
        url += '?' + urlencode(query, doseq=True)
    headers = {}
    if content_type:
        headers['Content-Type'] = content_type
    if accept:
        headers['Accept'] = accept
    outgoing = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        reply = urllib.request.urlopen(outgoing, timeout=RELAY_TIMEOUT_SECONDS)
    except urllib.error.HTTPError as refusal:
        reply = refusal  # Memory's refusal: returned as it came
    except TimeoutError:
        log.warning('relay to %s timed out', url)
        return JsonResponse({'error': 'gateway-timeout', 'message': f'{MEMORY} did not answer in time'}, status=504)
    except (urllib.error.URLError, OSError) as exc:
        log.warning('relay to %s failed: %s', url, exc)
        return JsonResponse({'error': 'gateway-unreachable', 'message': f'{MEMORY} is unreachable'}, status=502)
    try:
        payload = reply.read()
    except (TimeoutError, OSError):
        return JsonResponse({'error': 'gateway-timeout', 'message': f'{MEMORY} did not answer in time'}, status=504)
    response = HttpResponse(payload, status=reply.status,
                            content_type=reply.headers.get('Content-Type', 'application/json'))
    for name, value in reply.headers.items():
        if name.lower().startswith(VERTAIR_PREFIX):
            response[name] = value
    return response


def _one_parameter(request, name: str) -> dict[str, list[str]]:
    """The one query parameter a read passes on, with every value sent."""
    return {name: request.GET.getlist(name)} if name in request.GET else {}


@library_view(['POST'])
def query(request, caller):
    """REQ-01: the read-only graph query, relayed to ``POST /sparql``."""
    return relay(base_url=settings.MEMORY_SEMANTICS_URL, path='/sparql', method='POST', body=request.body,
                 content_type=request.META.get('CONTENT_TYPE') or SPARQL_QUERY,
                 accept=request.headers.get('Accept'))


@library_view(['GET'])
def profile(request, caller):
    """REQ-02: the vocabulary, relayed to memory-api's ``GET /profile``."""
    return relay(base_url=settings.MEMORY_API_URL, path='/profile', method='GET')


@library_view(['GET'])
def assertions_about(request, caller):
    """REQ-03: ``GET /assertions?about=<IRI>``."""
    return relay(base_url=settings.MEMORY_SEMANTICS_URL, path='/assertions', method='GET',
                 query=_one_parameter(request, 'about'))


@library_view(['GET'])
def assertion(request, caller, assertion_id):
    """REQ-03: ``GET /assertions/<id>``."""
    return relay(base_url=settings.MEMORY_SEMANTICS_URL, path=f'/assertions/{assertion_id}', method='GET')


@library_view(['GET'])
def assertion_calls(request, caller):
    """REQ-03: ``GET /assertion-calls?assertion=<id>``."""
    return relay(base_url=settings.MEMORY_SEMANTICS_URL, path='/assertion-calls', method='GET',
                 query=_one_parameter(request, 'assertion'))


@library_view(['GET'])
def lifecycle(request, caller):
    """Workflow View REQ-01: the definition lifecycle, relayed to memory-api's ``GET /lifecycle``."""
    return relay(base_url=settings.MEMORY_API_URL, path='/lifecycle', method='GET')
