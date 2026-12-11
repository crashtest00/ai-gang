"""The SPARQL 1.1 Protocol, as this endpoint takes it (REQ-01, REQ-02,
REQ-04, REQ-10).

A request is one of the protocol's two operations:

- **query**: ``GET /sparql?query=…``; ``POST /sparql`` with an
  ``application/x-www-form-urlencoded`` body carrying ``query``; or
  ``POST /sparql`` with an ``application/sparql-query`` body.
- **update**: ``POST /sparql`` with an ``application/sparql-update`` body,
  or a form body or query string carrying ``update``.

``read`` returns the operation and its text, or a ``Refusal`` with its HTTP
status and reason. It refuses:

- every update, by either operation, without reading it (403), and a query
  operation whose text is an update (403) — the endpoint never writes
  (REQ-02);
- a query naming ``SERVICE`` (403): Oxigraph would send the pattern and its
  bindings to that endpoint (REQ-10; build brief I-112);
- a query naming its own dataset, by ``FROM``/``FROM NAMED`` or the
  ``default-graph-uri``/``named-graph-uri`` parameters (400): every query is
  answered over one dataset, this instance's project (REQ-04);
- any parameter the protocol does not define for the operation (400), so the
  request has no scope field and no field that addresses another instance
  (REQ-04).
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Union
from urllib.parse import parse_qs

from . import sparql

QUERY, UPDATE = 'query', 'update'
FORM = 'application/x-www-form-urlencoded'
SPARQL_QUERY = 'application/sparql-query'
SPARQL_UPDATE = 'application/sparql-update'

# The protocol's parameters for each operation (SPARQL 1.1 Protocol §2.1,
# §2.2). Nothing else is accepted.
_QUERY_PARAMETERS = {'query', 'default-graph-uri', 'named-graph-uri'}
_UPDATE_PARAMETERS = {'update', 'using-graph-uri', 'using-named-graph-uri'}
_DATASET_PARAMETERS = {'default-graph-uri', 'named-graph-uri'}

READ_ONLY = 'this endpoint is read-only: SPARQL Update is refused, and nothing is changed'
NO_SERVICE = ('SERVICE is refused: a federated query would send the query and its bindings outside the '
              'deployment')
ONE_DATASET = ('the endpoint answers every query over one dataset, this instance\'s project; a query or a '
               'request cannot name its own dataset (FROM, FROM NAMED, default-graph-uri, named-graph-uri)')


@dataclass(frozen=True)
class Request:
    operation: str
    text: str


@dataclass(frozen=True)
class Refusal:
    status: int
    reason: str
    operation: Optional[str]
    text: str
    kind: str


def _single(values: dict, name: str) -> Optional[str]:
    found = values.get(name)
    if not found:
        return None
    return found[0]


def read(method: str, content_type: Optional[str], url_query: str, body: bytes) -> Union[Request, Refusal]:
    """The request's operation and SPARQL text, or why it is refused."""
    media = (content_type or '').split(';', 1)[0].strip().lower()
    parameters = parse_qs(url_query, keep_blank_values=True)
    if method == 'POST' and media == FORM:
        for name, values in parse_qs(body.decode('utf-8', errors='replace'), keep_blank_values=True).items():
            parameters.setdefault(name, []).extend(values)

    text = None
    if method == 'POST' and media == SPARQL_UPDATE:
        operation, text = UPDATE, body.decode('utf-8', errors='replace')
    elif 'update' in parameters:
        operation = UPDATE
    elif method == 'POST' and media == SPARQL_QUERY:
        operation, text = QUERY, body.decode('utf-8', errors='replace')
    elif method == 'POST' and media not in (FORM, ''):
        return Refusal(415, f'unsupported content type {media!r}: send {SPARQL_QUERY}, or {FORM} with a query '
                            'parameter', None, '', 'request')
    else:
        operation = QUERY

    if operation == UPDATE:
        if text is None:
            text = _single(parameters, 'update') or ''
        return Refusal(403, READ_ONLY, UPDATE, text, 'update')

    if text is None:
        text = _single(parameters, 'query')
    shown = text or ''
    if 'query' in parameters and len(parameters['query']) > 1:
        return Refusal(400, 'exactly one query parameter is accepted', QUERY, shown, 'request')
    unknown = sorted(set(parameters) - _QUERY_PARAMETERS)
    if unknown:
        return Refusal(400, f'unknown parameter(s) {", ".join(unknown)}: the SPARQL 1.1 Protocol\'s query '
                            'operation takes query alone here, and no scope, project or instance', QUERY, shown,
                       'request')
    if set(parameters) & _DATASET_PARAMETERS:
        return Refusal(400, ONE_DATASET, QUERY, shown, 'dataset')
    if text is None or not text.strip():
        return Refusal(400, 'no query: send the SPARQL text as the query parameter or as an '
                            f'{SPARQL_QUERY} body', QUERY, shown, 'request')
    if sparql.is_update(text):
        return Refusal(403, READ_ONLY, QUERY, text, 'update')
    if sparql.names_service(text):
        return Refusal(403, NO_SERVICE, QUERY, text, 'service')
    if sparql.names_dataset(text):
        return Refusal(400, ONE_DATASET, QUERY, text, 'dataset')
    return Request(QUERY, text)
