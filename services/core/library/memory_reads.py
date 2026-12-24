"""
Core's two reads from Memory — Definition Work Tracking REQ-13.

Both exist only to compute a document's content hint, on the read that asks
for it, and neither is kept: ``lifecycle_steps`` reads ``GET /lifecycle`` on
memory-api (``MEMORY_API_URL``), and ``cited_document_ids`` asks the semantic
query interface (``MEMORY_SEMANTICS_URL``) what a document cites. When either
does not answer, ``MemoryUnavailable`` is raised and the hint says it is
unavailable; nothing is computed from an earlier answer (Lifecycle Profile
REQ-08). Core asks Memory nothing about a document's type, status or
supersession.

An answer the semantic query interface marks incomplete
(``Vertair-Incomplete: true``: its derivation lags the documents) is treated as
no answer, since a citation it has not derived yet would otherwise read as a
document with nothing to wait on.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request

from django.conf import settings

# Seconds either read may take before it counts as unanswered.
READ_TIMEOUT_SECONDS = 10

DOCUMENT_IRI = re.compile(r'^urn:vertair:artifact:([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-'
                          r'[0-9a-fA-F]{12})$')
# An IRI that may be written between angle brackets in a query.
SAFE_IRI = re.compile(r'^[^\s<>"{}|\\^`]+$')

# The documented ``cites`` query (Semantic Query Interface REQ-05, REQ-07),
# reduced to the cited entity: each aig:cites whose citing entity is the
# document or reaches it by aig:parent.
CITES_QUERY = """PREFIX aig: <urn:vertair:ontology:>
SELECT DISTINCT ?to
WHERE {
  ?from aig:parent* <%(document)s> .
  GRAPH ?g { ?from aig:cites ?to }
  ?g aig:category ?category .
}
"""

# The part of the documented ``get`` query that names the document a section
# or item is in (aig:inDocument).
IN_DOCUMENT_QUERY = """PREFIX aig: <urn:vertair:ontology:>
SELECT DISTINCT ?node ?document
WHERE {
  VALUES ?node { %(nodes)s }
  GRAPH ?g { ?node aig:inDocument ?document }
}
"""


class MemoryUnavailable(Exception):
    """Memory did not answer a read; ``reason`` says which and why."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _fetch(request: urllib.request.Request, what: str):
    try:
        with urllib.request.urlopen(request, timeout=READ_TIMEOUT_SECONDS) as reply:
            return reply.status, reply.headers, reply.read()
    except urllib.error.HTTPError as err:
        raise MemoryUnavailable(f'{what} answered {err.code}') from None
    except (urllib.error.URLError, OSError) as err:
        raise MemoryUnavailable(f'{what} did not answer: {err}') from None


def lifecycle_steps() -> list[dict]:
    """The lifecycle's steps from ``GET /lifecycle`` on memory-api, each with
    its ``order``, ``produces`` and ``requiredSections``."""
    what = 'the lifecycle view (memory-api GET /lifecycle)'
    url = settings.MEMORY_API_URL.rstrip('/') + '/lifecycle'
    _status, _headers, body = _fetch(urllib.request.Request(url, method='GET'), what)
    try:
        steps = json.loads(body)['steps']
        if not isinstance(steps, list):
            raise TypeError('steps is not a list')
    except (ValueError, KeyError, TypeError) as err:
        raise MemoryUnavailable(f'{what} answered something that is not the lifecycle: {err}') from None
    return steps


def _select(query: str, what: str) -> list[dict]:
    url = settings.MEMORY_SEMANTICS_URL.rstrip('/') + '/sparql'
    request = urllib.request.Request(
        url, data=query.encode('utf-8'), method='POST',
        headers={'Content-Type': 'application/sparql-query', 'Accept': 'application/sparql-results+json'})
    _status, headers, body = _fetch(request, what)
    if (headers.get('Vertair-Incomplete') or '').lower() == 'true':
        raise MemoryUnavailable(f'{what} answered incompletely (its derivation lags the documents)')
    try:
        bindings = json.loads(body)['results']['bindings']
        return [{name: value['value'] for name, value in binding.items()} for binding in bindings]
    except (ValueError, KeyError, TypeError) as err:
        raise MemoryUnavailable(f'{what} answered something that is not a result: {err}') from None


def cited_document_ids(artifact_id) -> set[str]:
    """The ids of the documents ``artifact_id`` cites, a citation of any
    category counting. A cited entity that is not a document is resolved to
    the document its ``aig:inDocument`` names; one that names no document is
    ignored."""
    what = 'the semantic query interface (cites)'
    rows = _select(CITES_QUERY % {'document': f'urn:vertair:artifact:{artifact_id}'}, what)
    documents: set[str] = set()
    entities: list[str] = []
    for row in rows:
        target = row.get('to', '')
        match = DOCUMENT_IRI.match(target)
        if match:
            documents.add(match.group(1).lower())
        elif SAFE_IRI.match(target):
            entities.append(target)
    if entities:
        nodes = ' '.join(f'<{iri}>' for iri in sorted(set(entities)))
        for row in _select(IN_DOCUMENT_QUERY % {'nodes': nodes}, what):
            match = DOCUMENT_IRI.match(row.get('document', ''))
            if match:
                documents.add(match.group(1).lower())
    return documents
