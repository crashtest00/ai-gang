"""memory-api's client of the semantic query interface (Semantic Retrieval
REQ-02, REQ-05, REQ-09).

The retrieval route reads the semantic layer only through the interface that
``memory-semantics`` serves (``MEMORY_SEMANTICS_URL``, ``http://semantics:9300``
on the ``vertair`` network), with a documented query's text: a SPARQL 1.1
Protocol ``POST /sparql`` with an ``application/sparql-query`` body. Every
such request is recorded there; ``Vertair-Query-Record`` names the record,
which ``GET /sparql/queries/<id>`` returns, and the route lists it in its
response's ``semantic.queryRecords``. ``Vertair-Incomplete`` says whether the
layer may be incomplete (Semantic Query Interface REQ-08).

``ask`` raises ``Failed`` with the reason when the step cannot complete
(REQ-09): the interface cannot be reached, it answers with an error, it
reports that a bound was reached (its 422), or it does not answer within
``MEMORY_SEMANTIC_TIME_LIMIT_SECONDS``.

Value recorded at build (REQ-09): the time limit is 3 seconds. The
interface's own bound is 10 seconds and ScrumMaster's whole retrieval deadline
is 10 seconds (Dispatch Context Assembly REQ-05); 3 seconds leaves the rest
for V6's ranking and the status reads. The limit bounds each wait on the
connection (connecting, and each read), and an answer that arrives after it
has passed in total is not used. Measured in the suite over REQ-12's set
(tests/test_semantic_retrieval_evalset.py), the route's 95th-percentile
latency was 1.80 s with the layer on and 1.16 s with it off; the live
campaign records the deployment's figure in REQ-09.
"""

from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Optional

from django.conf import settings

# The interface is inside the deployment: a proxy named in the process's
# environment is never used for it, so no seed or path can leave (REQ-11).
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))

QUERY_RECORD = 'Vertair-Query-Record'
INCOMPLETE = 'Vertair-Incomplete'
INCOMPLETE_REASONS = 'Vertair-Incomplete-Reasons'


class Failed(Exception):
    """The semantic step cannot complete; ``reason`` says why and
    ``record`` is the query record's id when the interface recorded one."""

    def __init__(self, reason: str, record: Optional[int] = None):
        super().__init__(reason)
        self.reason = reason
        self.record = record


@dataclass
class Answer:
    rows: list
    record: Optional[int]
    incomplete: bool
    reasons: list = field(default_factory=list)


def _record(headers) -> Optional[int]:
    value = headers.get(QUERY_RECORD) if headers is not None else None
    try:
        return int(value) if value is not None else None
    except ValueError:
        return None


def _rows(body: dict) -> list[dict]:
    """A SELECT result's rows, each bound variable's value as a string or,
    for a typed integer, an int."""
    out = []
    for binding in body['results']['bindings']:
        row = {}
        for name, term in binding.items():
            value = term['value']
            if term.get('datatype') == 'http://www.w3.org/2001/XMLSchema#integer':
                value = int(value)
            row[name] = value
        out.append(row)
    return out


def ask(text: str) -> Answer:
    """Send one SELECT query's text; its rows, record id and the
    incompleteness signal, or ``Failed``."""
    limit = float(settings.MEMORY_SEMANTIC_TIME_LIMIT_SECONDS)
    request = urllib.request.Request(f'{settings.MEMORY_SEMANTICS_URL}/sparql', data=text.encode('utf-8'),
                                     method='POST', headers={'Content-Type': 'application/sparql-query',
                                                             'Accept': 'application/sparql-results+json'})
    started = time.monotonic()
    try:
        with _DIRECT.open(request, timeout=limit) as reply:
            body, headers = reply.read(), reply.headers
    except urllib.error.HTTPError as err:
        record = _record(err.headers)
        try:
            detail = json.loads(err.read() or b'{}')
        except ValueError:
            detail = {}
        if err.code == 422 and detail.get('bound'):
            raise Failed(f"the semantic query interface reached its {detail['bound']} bound", record) from None
        raise Failed(f'the semantic query interface answered {err.code}'
                     + (f": {detail['error']}" if detail.get('error') else ''), record) from None
    except (socket.timeout, TimeoutError):
        raise Failed(f'the semantic query interface did not answer within {limit:g} seconds') from None
    except urllib.error.URLError as err:
        if isinstance(err.reason, (socket.timeout, TimeoutError)):
            raise Failed(f'the semantic query interface did not answer within {limit:g} seconds') from None
        raise Failed(f'the semantic query interface could not be reached: {err.reason}') from None
    except OSError as err:
        raise Failed(f'the semantic query interface could not be reached: {err}') from None
    record = _record(headers)
    if time.monotonic() - started > limit:
        raise Failed(f'the semantic query interface did not answer within {limit:g} seconds', record)
    try:
        rows = _rows(json.loads(body))
    except (ValueError, KeyError, TypeError):
        raise Failed('the semantic query interface answered with a result that is not SPARQL JSON', record) from None
    incomplete = headers.get(INCOMPLETE) == 'true'
    reasons = [r.strip() for r in (headers.get(INCOMPLETE_REASONS) or '').split(';') if r.strip()]
    return Answer(rows, record, incomplete, reasons)
