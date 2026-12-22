"""The endpoint's HTTP server, inside ``memory-semantics`` (``run_semantics``).

    POST/GET /sparql            the SPARQL 1.1 Protocol's query operation;
                                its update operation is refused (protocol.py)
    GET /sparql/queries/<id>    a recorded request and exactly what it
                                returned (REQ-03)
    /assertions, /assertion-calls
                                the assertion routes (``ROUTES``;
                                semantics.assertions.routes)
    /proposals, /proposal-availability
                                the proposal routes (``ROUTES``;
                                semantics.proposal.routes)

Every response to a GET or POST to ``/sparql`` carries ``Vertair-Incomplete``
(REQ-08) and, once recorded, ``Vertair-Query-Record``, the record's id. PUT,
DELETE and PATCH get 405 and any other method the base handler's 501, with
neither header; a request whose Content-Length is not an integer gets no
response (``int()`` raises in ``_handle``/``_read_only`` and the server closes
the connection). The endpoint adds no
caller authentication, as memory-api adds none (PRD §7.4).

**The relay secret (Assertions REQ-14).** A relayed route (an assertion
entry, proposal request, promotion or rejection) answers only a call that carries
``X-Assertion-Relay-Secret`` equal to the ``ASSERTION_RELAY_SECRET`` setting,
which only Core and Memory hold. The check comes first, before the route's
own checks or any read of the record, so a call without the secret, or with
a wrong one, is refused ``relay-required`` (403) whatever it names, and
leaves no record (build brief I-62). The values are compared in constant
time; an unset or empty setting refuses every relayed call. The reads, and
the SPARQL endpoint, check nothing.

**Recording comes before returning (REQ-03).** Each query's row (a GET or
POST to ``/sparql``) is written before its response is sent; if it cannot be
written, the result is withheld and the caller gets 503, so no query's answer
leaves the endpoint unrecorded.

**Incompleteness (REQ-08)** is read when the result is ready: the driver's
lag (``Semantics.status``: inputs not derived yet, or that failed to
derive) and whether the query process's copy is behind the store.
"""

from __future__ import annotations

import hmac
import json
import logging
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Optional
from urllib.parse import parse_qs, urlsplit

from django.conf import settings
from django.db import DatabaseError, close_old_connections, connection

from .. import query as bounds
from ..assertions.routes import ROUTES as ASSERTION_ROUTES
from ..models import SemanticQuery
from ..proposal.routes import ROUTES as PROPOSAL_ROUTES
from . import protocol
from .served import QueryFailed, Served

log = logging.getLogger('memory.semantics')

JSON = 'application/json'
_RECORD = re.compile(r'^/sparql/queries/(\d+)$')
INCOMPLETE = 'Vertair-Incomplete'
INCOMPLETE_REASONS = 'Vertair-Incomplete-Reasons'
QUERY_RECORD = 'Vertair-Query-Record'
BOUND = 'Vertair-Bound'
RELAY_HEADER = 'X-Assertion-Relay-Secret'
RELAY_REQUIRED = 'relay-required'

# The routes beside /sparql: (method, path pattern, handler, relayed). A
# handler is called as ``handler(endpoint, request, match)`` and returns
# (status, media type, body, headers). A relayed route is answered only after
# the relay secret is checked (``relay_secret_matches``).
ROUTES = ASSERTION_ROUTES + PROPOSAL_ROUTES


def relay_secret_matches(given) -> bool:
    expected = getattr(settings, 'ASSERTION_RELAY_SECRET', '') or ''
    if not expected:
        return False
    return hmac.compare_digest((given or '').encode('utf-8'), expected.encode('utf-8'))


class Request:
    """One request to a route: its query parameters, headers and body."""

    def __init__(self, method, query, headers, body):
        self.method, self.query, self.headers, self.body = method, query, headers, body


def _header_text(text: str) -> str:
    return text.replace('\r', ' ').replace('\n', ' ').encode('ascii', 'replace').decode('ascii')


class Endpoint:
    def __init__(self, semantics, host: str, port: int):
        self.semantics = semantics
        self.served = Served(semantics)
        endpoint = self

        class Handler(_Handler):
            owner = endpoint

        self.server = ThreadingHTTPServer((host, port), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, name='semantic-query-interface',
                                       daemon=True)

    @property
    def port(self) -> int:
        return self.server.server_address[1]

    def start(self) -> 'Endpoint':
        self.served.sync()
        self.thread.start()
        log.info('the semantic query interface is serving on port %s', self.port)
        return self

    def sync(self) -> None:
        """Bring the served copy up to the store (after a derivation step)."""
        self.served.sync()

    def route(self, method: str, path: str, url_query: str, headers, body: bytes):
        """The response of the route ``path`` names, or None when none does."""
        for route_method, pattern, handler, relayed in ROUTES:
            match = pattern.match(path)
            if match is None or route_method != method:
                continue
            if relayed and not relay_secret_matches(headers.get(RELAY_HEADER)):
                return 403, JSON, _json({'error': RELAY_REQUIRED,
                                         'message': 'this call is accepted only as relayed by Core'}), {}
            query = {k: v[0] for k, v in parse_qs(url_query).items()}
            return handler(self, Request(method, query, headers, body), match)
        return None

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.served.close()

    # --- one request ----------------------------------------------------------

    def signal(self) -> tuple[bool, list[str]]:
        try:
            reasons = list(self.semantics.status()['reasons'])
        except Exception as err:  # noqa: BLE001 - an unknown lag is reported as a lag
            reasons = [f'the derivation state could not be read: {type(err).__name__}']
        if self.served.behind():
            reasons.append('the served statements are being brought up to the store')
        return bool(reasons), reasons

    def answer(self, method: str, content_type: Optional[str], url_query: str, body: bytes):
        """The response to one request to /sparql: (status, media type, body,
        headers). Recorded before it is returned."""
        started = time.monotonic()
        request = protocol.read(method, content_type, url_query, body)
        bound = refusal = count = None
        headers = {}
        if isinstance(request, protocol.Refusal):
            status, media, payload = request.status, JSON, _json({'error': request.reason,
                                                                  'refused': request.kind})
            operation, text, refusal = request.operation, request.text, request.reason
        else:
            operation, text = request.operation, request.text
            time_limit, result_limit = bounds.TIME_LIMIT_SECONDS, bounds.RESULT_LIMIT
            try:
                outcome = self.served.run(text, time_limit=time_limit, result_limit=result_limit)
            except QueryFailed as err:
                log.error('a query failed: %s', err)
                status, media, payload = 500, JSON, _json({'error': str(err)})
            else:
                if outcome.bound == 'time':
                    bound = 'time'
                    status, media, payload = 422, JSON, _json({
                        'error': f'the query reached the time bound of {time_limit:g} seconds and was stopped; '
                                 'no result is returned, because a result cut short is not complete',
                        'bound': 'time', 'limit': time_limit, 'unit': 'seconds'})
                elif outcome.bound == 'result-size':
                    bound = 'result-size'
                    unit = 'rows' if outcome.extra.get('form') == 'select' else 'triples'
                    status, media, payload = 422, JSON, _json({
                        'error': f'the result passed the result-size bound of {result_limit} {unit}; no result '
                                 'is returned, because a result cut short is not complete',
                        'bound': 'result-size', 'limit': result_limit, 'unit': unit})
                elif not outcome.ok:
                    status = 400 if outcome.syntax else 500
                    media, payload = JSON, _json({'error': outcome.error})
                else:
                    status, media, payload, count = 200, outcome.media_type, outcome.body, outcome.count
            if bound:
                headers[BOUND] = bound
        incomplete, reasons = self.signal()
        headers[INCOMPLETE] = 'true' if incomplete else 'false'
        if incomplete:
            headers[INCOMPLETE_REASONS] = _header_text('; '.join(reasons))
        elapsed = int((time.monotonic() - started) * 1000)
        try:
            entry = SemanticQuery.objects.create(
                operation=operation, text=text or '', status=status, media_type=media,
                response=payload.decode('utf-8', errors='replace'), incomplete=incomplete,
                incomplete_reasons=reasons, bound=bound, refusal=refusal, result_count=count, elapsed_ms=elapsed)
        except DatabaseError as err:
            log.error('a query could not be recorded, so its result is withheld: %s', err)
            headers.pop(BOUND, None)
            return 503, JSON, _json({'error': 'the query could not be recorded, so its result is withheld'}), headers
        headers[QUERY_RECORD] = str(entry.pk)
        log.info('sparql %s: %s %s in %s ms, record %s%s', operation or 'request', status,
                 bound or refusal or (f'{count} result(s)' if count is not None else 'no result'), elapsed,
                 entry.pk, ', incomplete' if incomplete else '')
        return status, media, payload, headers

    def record(self, record_id: int):
        entry = SemanticQuery.objects.filter(pk=record_id).first()
        if entry is None:
            return 404, JSON, _json({'error': f'no recorded query {record_id}'}), {}
        return 200, JSON, _json({
            'queryRecord': entry.pk, 'recordedAt': entry.created_at.isoformat(), 'operation': entry.operation,
            'text': entry.text, 'status': entry.status, 'mediaType': entry.media_type, 'response': entry.response,
            'incomplete': entry.incomplete, 'incompleteReasons': entry.incomplete_reasons, 'bound': entry.bound,
            'refusal': entry.refusal, 'resultCount': entry.result_count, 'elapsedMs': entry.elapsed_ms}), {}


def _json(value) -> bytes:
    return json.dumps(value, ensure_ascii=False).encode('utf-8')


class _Handler(BaseHTTPRequestHandler):
    owner: Endpoint
    protocol_version = 'HTTP/1.1'
    server_version = 'memory-semantics'
    sys_version = ''

    def log_message(self, format, *args):  # noqa: A002 - the base class's name
        log.debug('%s %s', self.address_string(), format % args)

    def _send(self, status, media, body, headers):
        self.send_response(status)
        self.send_header('Content-Type', f'{media}; charset=utf-8' if media.startswith('text/') else media)
        self.send_header('Content-Length', str(len(body)))
        for name, value in headers.items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def _handle(self, method):
        close_old_connections()
        try:
            url = urlsplit(self.path)
            body = b''
            length = int(self.headers.get('Content-Length') or 0)
            if length:
                body = self.rfile.read(length)
            if url.path == '/sparql':
                return self._send(*self.owner.answer(method, self.headers.get('Content-Type'), url.query, body))
            match = _RECORD.match(url.path)
            if match and method == 'GET':
                return self._send(*self.owner.record(int(match.group(1))))
            routed = self.owner.route(method, url.path, url.query, self.headers, body)
            if routed is not None:
                return self._send(*routed)
            return self._send(404, JSON, _json({'error': f'no route {url.path}'}), {})
        except DatabaseError as err:
            log.error('the record could not be read: %s', err)
            return self._send(503, JSON, _json({'error': 'the query record could not be read'}), {})
        finally:
            connection.close()

    def do_GET(self):  # noqa: N802 - the base class's names
        self._handle('GET')

    def do_POST(self):  # noqa: N802
        self._handle('POST')

    def _read_only(self):
        length = int(self.headers.get('Content-Length') or 0)
        if length:
            self.rfile.read(length)
        self._send(405, JSON, _json({'error': protocol.READ_ONLY}), {'Allow': 'GET, POST'})

    do_PUT = do_DELETE = do_PATCH = _read_only


def serve(semantics, host: str = '0.0.0.0', port: int = bounds.PORT) -> Endpoint:
    """Start the endpoint over ``semantics``'s store, in its own threads."""
    return Endpoint(semantics, host, port).start()
