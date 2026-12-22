"""The assertion routes ``memory-semantics`` serves beside the SPARQL endpoint
(Assertions REQ-01, REQ-03, REQ-07, REQ-12, REQ-14). The endpoint
(``semantics.query.endpoint``) matches each route and, for a relayed one,
checks the relay secret before anything else.

    POST /assertions                 enter an assertion (relayed)
    POST /assertions/<id>/promote    promote an open assertion (relayed)
    POST /assertions/<id>/reject     reject an open assertion, with an
                                     optional ``reason`` (relayed)
    GET  /assertions/<id>            the assertion read, by identifier
    GET  /assertions?about=<IRI>     the assertion read, by entity
    GET  /assertion-calls/<id>       one call and its result
    GET  /assertion-calls?assertion=<id>
                                     the calls on one assertion, oldest first

A relayed call names its actor, the person Core authenticated, in
``X-Assertion-Actor``; a relayed call without one is refused
``actor-required`` and recorded nowhere. Every other relayed call is recorded
with its result in the call record, and its response carries the call's id in
``Vertair-Assertion-Call``. A call that changes the record returns once its
assertion's node is in the store, or out of it (``Semantics.write_claims``),
so a query sent after it sees it.
"""

from __future__ import annotations

import json
import logging
import re
from typing import Optional

from pyoxigraph import NamedNode

from ..models import AssertionCall
from ..vocabulary import SEMANTICS
from . import record

log = logging.getLogger('memory.semantics')

JSON = 'application/json'
ACTOR_HEADER = 'X-Assertion-Actor'
CALL_HEADER = 'Vertair-Assertion-Call'
ACTOR_REQUIRED = 'actor-required'
_SERVED = SEMANTICS + 'graph:'


def _json(value) -> bytes:
    return json.dumps(value, ensure_ascii=False).encode('utf-8')


def _reply(status: int, body, headers: Optional[dict] = None):
    return status, JSON, _json(body), headers or {}


def holds(store, entity: str) -> bool:
    """The semantic layer holds ``entity``: some derived statement is about
    it. An assertion and its evidence nodes are not entities."""
    if entity.startswith((record.IRI_PREFIX, SEMANTICS)):
        return False
    try:
        node = NamedNode(entity)
    except ValueError:
        return False
    return any(isinstance(q.graph_name, NamedNode) and q.graph_name.value.startswith(_SERVED)
               for q in store.quads_for_pattern(node, None, None, None))


def _body(request) -> Optional[object]:
    try:
        return json.loads(request.body or b'null')
    except ValueError:
        return None


def _decide(endpoint, request, operation: str, act):
    actor = (request.headers.get(ACTOR_HEADER) or '').strip()
    if not actor:
        return _reply(400, {'error': ACTOR_REQUIRED, 'message': f'a relayed call names its actor in {ACTOR_HEADER}'})
    body = _body(request)
    status, payload, call = record.call(operation, actor, body, lambda: act(actor, body),
                                        created=operation == 'enter')
    if status < 300:
        _write(endpoint)
    return _reply(status, payload, {CALL_HEADER: str(call)})


def _write(endpoint) -> None:
    """The record changed: bring the store, and the served copy, to it
    before the call returns. A failure here is caught up by the next
    derivation pass, which compares the record with what the store holds."""
    try:
        endpoint.semantics.write_claims()
        endpoint.sync()
    except Exception:  # noqa: BLE001 - the record is written; the loop writes the store
        log.exception('an assertion call\'s statements could not be written yet')


def enter(endpoint, request, match):
    store = endpoint.semantics.store
    return _decide(endpoint, request, 'enter',
                   lambda actor, body: record.record(body, exists=lambda e: holds(store, e), actor=actor))


def promote(endpoint, request, match):
    return _decide(endpoint, request, 'promote', lambda actor, body: record.promote(int(match.group(1)), actor))


def reject(endpoint, request, match):
    def act(actor, body):
        reason = body.get('reason') if isinstance(body, dict) else None
        if reason is not None and not isinstance(reason, str):
            raise record.Refused(400, record.INVALID, 'reason: a string, when given')
        return record.reject(int(match.group(1)), actor, reason or None)
    return _decide(endpoint, request, 'reject', act)


def read(endpoint, request, match):
    try:
        return _reply(200, record.read(int(match.group(1))))
    except record.Refused as refused:
        return _reply(refused.status, refused.body())


def read_about(endpoint, request, match):
    entity = request.query.get('about')
    if not entity:
        return _reply(400, {'error': record.INVALID, 'message': 'about: the entity\'s IRI'})
    return _reply(200, {'about': entity, 'assertions': record.about(entity)})


def read_call(endpoint, request, match):
    entry = AssertionCall.objects.filter(pk=int(match.group(1))).first()
    if entry is None:
        return _reply(404, {'error': record.NOT_FOUND, 'message': f'no assertion call {match.group(1)}'})
    return _reply(200, record.call_json(entry))


def read_calls(endpoint, request, match):
    assertion = request.query.get('assertion', '')
    if not assertion.isdigit():
        return _reply(400, {'error': record.INVALID, 'message': 'assertion: an assertion\'s id'})
    calls = [record.call_json(c) for c in AssertionCall.objects.filter(assertion_id=int(assertion)).order_by('pk')]
    return _reply(200, {'assertion': int(assertion), 'calls': calls})


# (method, path, handler, relayed): the endpoint's route table
# (``semantics.query.endpoint``) takes these.
ROUTES = (
    ('POST', re.compile(r'^/assertions$'), enter, True),
    ('POST', re.compile(r'^/assertions/(\d+)/promote$'), promote, True),
    ('POST', re.compile(r'^/assertions/(\d+)/reject$'), reject, True),
    ('GET', re.compile(r'^/assertions/(\d+)$'), read, False),
    ('GET', re.compile(r'^/assertions$'), read_about, False),
    ('GET', re.compile(r'^/assertion-calls/(\d+)$'), read_call, False),
    ('GET', re.compile(r'^/assertion-calls$'), read_calls, False),
)
