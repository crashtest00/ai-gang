"""The proposal routes ``memory-semantics`` serves beside the assertion
routes (Assertions REQ-04, REQ-05, REQ-06, REQ-14). The endpoint
(``semantics.query.endpoint``) matches each route and, for the relayed one,
checks the relay secret before anything else.

    POST /proposals              ask for proposals over named sources
                                 (relayed): {"sources": [{"artifactId": ...}
                                 | {"workItemId": ...}, ...]}
    GET  /proposals/<run id>     a run record: what the call returned, for
                                 any run, refused or failed ones included
    GET  /proposal-availability  whether memory-proposer can propose, and
                                 why not (REQ-05)

A relayed call names its actor in ``X-Assertion-Actor``; without one it is
refused ``actor-required`` and recorded nowhere. Every other proposal call is
recorded (``run.propose``) and its response carries the call's id in
``Vertair-Assertion-Call`` (readable at ``GET /assertion-calls/<id>``). A call
that kept a candidate returns once the new assertions' nodes are in the
store, so a query sent after it sees them. The run record is never written to
the store.
"""

from __future__ import annotations

import json
import logging
import re

from ..assertions.record import NOT_FOUND, Refused
from ..assertions.routes import ACTOR_HEADER, ACTOR_REQUIRED, CALL_HEADER, JSON
from ..models import ProposalRun
from . import client, run

log = logging.getLogger('memory.semantics')


def _reply(status: int, body, headers=None):
    return status, JSON, json.dumps(body, ensure_ascii=False).encode('utf-8'), headers or {}


def propose(endpoint, request, match):
    actor = (request.headers.get(ACTOR_HEADER) or '').strip()
    if not actor:
        return _reply(400, {'error': ACTOR_REQUIRED, 'message': f'a relayed call names its actor in {ACTOR_HEADER}'})
    try:
        body = json.loads(request.body or b'null')
    except ValueError:
        body = None
    status, payload, call = run.propose(endpoint.semantics.store, actor, body)
    if status < 300 and payload['kept']:
        try:
            endpoint.semantics.write_claims()
            endpoint.sync()
        except Exception:  # noqa: BLE001 - the record is written; the loop writes the store
            log.exception('a proposal run\'s statements could not be written yet')
    return _reply(status, payload, {CALL_HEADER: str(call)})


def read_run(endpoint, request, match):
    found = ProposalRun.objects.filter(pk=match.group(1)).first()
    if found is None:
        refused = Refused(404, NOT_FOUND, f'no proposal run {match.group(1)}', {'run': match.group(1)})
        return _reply(refused.status, refused.body())
    return _reply(200, run.run_json(found))


def read_availability(endpoint, request, match):
    return _reply(200, client.availability())


# (method, path, handler, relayed): appended to the endpoint's route table.
ROUTES = (
    ('POST', re.compile(r'^/proposals$'), propose, True),
    ('GET', re.compile(r'^/proposals/([0-9a-f-]{36})$'), read_run, False),
    ('GET', re.compile(r'^/proposal-availability$'), read_availability, False),
)
