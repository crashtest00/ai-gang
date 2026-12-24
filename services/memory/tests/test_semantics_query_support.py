"""Shared fixtures for the Semantic Query Interface's tests
(test_semantics_query_*.py).

The endpoint is tested as ``memory-semantics`` serves it: the real driver and
store under Vertair's built-in profile, the real endpoint
(``semantics.query.endpoint.Endpoint``) on a real HTTP port, its real query
process, and real requests. Core is track 3's ``MetaCore`` stub over HTTP,
and documents are V6's extraction records in Memory's test database, so
these tests are transactional: the endpoint's threads read and write the
database through their own connections.

Specification Semantics (track 5) writes the production parsers for
sections, items, citations and paths. Until then ``SpecDeriver`` and
``SpecResolver`` state what those parsers will, in the profile's vocabulary
(build brief, "One vocabulary, written once"), from a small Markdown form:

    ## REQ-01 — Title            a section (### nests under the ## above it)
    - **GOAL-01** — Title        an item, under the section above it
    `services/x/y.py`            a repository path the entity names
    See FEATURE-A#REQ-01.        a citation, resolved across documents
    Diagnostic: code warning m   a diagnostic about the entity

Each entity is ``urn:vertair:artifact:<id>#<local identifier>``, with its
type, title, local identifier, identity (``<document identifier>#<local>``),
document, parent and line. ``bind`` writes a documented query's ``$entity``
parameter; tracks 5 and 6 can use it to run the same files.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import pytest
from pyoxigraph import Literal, NamedNode

from semantics import declarations, driver, profile
from semantics.declarations.core import CoreMetadata
from semantics.derivation import Derivation, Diagnostic, Registry, SourceReference, Statement
from semantics.query.endpoint import Endpoint
from semantics.vocabulary import AIG, RDF_TYPE, SH_VIOLATION, SH_WARNING
from tests.semantics_support import STAMP, close, record  # noqa: F401
from tests.test_semantics_declarations_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, meta_core)

QUERIES = Path(__file__).resolve().parents[1] / 'semantics' / 'queries'
DOCUMENTED = ('get', 'children', 'cites', 'cited-by', 'shares-sources', 'check', 'untyped', 'trace', 'assertions',
              'related')


def aig(name):
    return NamedNode(AIG + name)


SECTION, ITEM = aig('Section'), aig('Item')
TITLE, LOCAL, IDENTITY = aig('title'), aig('localIdentifier'), aig('identity')
IN_DOCUMENT, PARENT, LINE, NAMES_PATH, CITES = (aig('inDocument'), aig('parent'), aig('line'),
                                                aig('namesPath'), aig('cites'))
RAW_CITATION = NamedNode('urn:test:query:citation')

_HEADING = re.compile(r'^(#{2,3}) (\S+) — (.+)$')
_ITEM = re.compile(r'^- \*\*(\S+)\*\* — (.+)$')
_FIELD = re.compile(r'^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|$')
_SEE = re.compile(r'\bSee ([A-Z][A-Z0-9-]*#[A-Z]+-[0-9]+)')
_DIAGNOSTIC = re.compile(r'^Diagnostic: (\S+) (error|warning) (.+)$')


def entity_iri(artifact_id: str, local: str) -> NamedNode:
    return NamedNode(f'urn:vertair:artifact:{artifact_id}#{local}')


class SpecDeriver:
    name = 'test-spec'

    def context(self, artifact_ids):
        return {}

    def derive(self, document, loaded) -> Derivation:
        doc = NamedNode(f'urn:vertair:artifact:{document.artifact_id}')
        out = Derivation()
        paths = re.compile(loaded.recognition.repository_path_pattern)

        def ref(line):
            return SourceReference(document.artifact_id, document.updated_at, document.sha256, line, line)

        lines = document.text.split('\n')
        identifier = None
        for line in lines:
            field = _FIELD.match(line)
            if field and field.group(1) == loaded.recognition.identifier_field:
                identifier = field.group(2)
        current, sections = doc, {}     # level -> section node
        for number, line in enumerate(lines, start=1):
            heading, item = _HEADING.match(line), _ITEM.match(line)
            if heading or item:
                if heading:
                    level, local, title = len(heading.group(1)), heading.group(2), heading.group(3)
                    parent = sections.get(level - 1, doc)
                    kind = SECTION
                else:
                    local, title = item.groups()
                    parent, kind = sections.get(3) or sections.get(2) or doc, ITEM
                node = entity_iri(document.artifact_id, local)
                for predicate, value in ((RDF_TYPE, kind), (TITLE, Literal(title)), (LOCAL, Literal(local)),
                                         (IN_DOCUMENT, doc), (PARENT, parent), (LINE, Literal(str(number)))):
                    out.statements.append(Statement(node, predicate, value, ref(number)))
                if identifier:
                    out.statements.append(Statement(node, IDENTITY, Literal(f'{identifier}#{local}'), ref(number)))
                if heading:
                    sections = {k: v for k, v in sections.items() if k < level}
                    sections[level] = node
                current = node
                continue
            if current == doc:
                continue
            for named in sorted(set(paths.findall(line))):
                out.statements.append(Statement(current, NAMES_PATH, Literal(named), ref(number)))
            for target in _SEE.findall(line):
                out.internal.append(Statement(current, RAW_CITATION, Literal(target), ref(number)))
            found = _DIAGNOSTIC.match(line)
            if found:
                code, level, message = found.groups()
                out.diagnostics.append(Diagnostic(code=code, level=SH_VIOLATION if level == 'error' else SH_WARNING,
                                                  message=message, sources=(ref(number),), about=current,
                                                  identifier=str(current.value).rsplit('#', 1)[1]))
        return out


class SpecResolver:
    name = 'test-spec-citations'

    def resolve(self, view, loaded) -> Derivation:
        by_identity = {}
        for st in view.statements(IDENTITY):
            by_identity.setdefault(st.object.value, []).append(st.subject)
        out = Derivation()
        for st in view.statements(RAW_CITATION, internal=True):
            for target in by_identity.get(st.object.value, ()):
                out.statements.append(Statement(st.subject, CITES, target, st.source))
        return out


def bind(text: str, entity) -> str:
    """A documented query with its ``$entity`` parameter written as
    ``entity``: an IRI (a ``NamedNode``) or an identifier (a ``str``)."""
    term = entity if isinstance(entity, NamedNode) else Literal(entity)
    return text.replace('$entity', str(term))


def documented(name: str, entity=None) -> str:
    text = (QUERIES / f'{name}.rq').read_text()
    return bind(text, entity) if entity is not None else text


class Response:
    def __init__(self, status, headers, body):
        self.status, self.headers, self.body = status, headers, body

    @property
    def json(self):
        return json.loads(self.body)

    def rows(self) -> list[dict]:
        """A SELECT result's rows, each variable's value as a string."""
        assert self.status == 200, (self.status, self.body)
        return [{name: value['value'] for name, value in binding.items()}
                for binding in self.json['results']['bindings']]

    @property
    def incomplete(self) -> bool:
        return self.headers['Vertair-Incomplete'] == 'true'

    @property
    def record(self) -> int:
        return int(self.headers['Vertair-Query-Record'])


def http(url, *, method='GET', body=None, content_type=None, timeout=60) -> Response:
    request = urllib.request.Request(url, data=body, method=method)
    if content_type:
        request.add_header('Content-Type', content_type)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as reply:
            return Response(reply.status, dict(reply.headers), reply.read())
    except urllib.error.HTTPError as err:
        return Response(err.code, dict(err.headers), err.read())


class QueryLayer:
    """memory-semantics as a test drives it: the real driver and store under
    the built-in profile, over Document Declarations' registrations (reading
    ``MetaCore``) and the test spec deriver and resolver, served by the real
    endpoint on a real port."""

    def __init__(self, tmp_path, core):
        self.core = core
        self.cache = CoreMetadata()
        self.registry = Registry()
        declarations.register(self.registry, self.cache)
        self.registry.register_document_deriver(SpecDeriver())
        self.registry.register_resolver(SpecResolver())
        self.semantics = driver.open_store(tmp_path / 'store', profile.BUILT_IN, self.registry)
        self.endpoint = Endpoint(self.semantics, '127.0.0.1', 0).start()
        self.url = f'http://127.0.0.1:{self.endpoint.port}'

    @property
    def store(self):
        return self.semantics.store

    def document(self, text, doc_type='Feature Specification') -> str:
        """Upload a document to Core, typed, and record its extraction."""
        artifact = self.core.upload(doc_type)
        record(artifact, text)
        return artifact

    def settle(self):
        """Derive until nothing is behind, then bring the endpoint's copy up
        to the store: one pass of run_semantics's loop, repeated."""
        self.cache.catch_up()
        while True:
            done = self.semantics.step()
            self.endpoint.sync()
            if not done.get('derived') and not done.get('removed'):
                return

    def sparql(self, text, *, how='get') -> Response:
        if how == 'get':
            return http(f'{self.url}/sparql?' + urllib.parse.urlencode({'query': text}))
        if how == 'form':
            return http(f'{self.url}/sparql', method='POST', body=urllib.parse.urlencode({'query': text}).encode(),
                        content_type='application/x-www-form-urlencoded')
        return http(f'{self.url}/sparql', method='POST', body=text.encode('utf-8'),
                    content_type='application/sparql-query')

    def run(self, name, entity=None) -> list[dict]:
        response = self.sparql(documented(name, entity), how='direct')
        return response.rows()

    def quads(self) -> set:
        return {str(q) for q in self.store}

    def close(self):
        self.endpoint.close()
        close(self.semantics)


@pytest.fixture
def served(tmp_path, meta_core):
    layer = QueryLayer(tmp_path, meta_core)
    yield layer
    layer.close()


FEATURE_A = '''# Feature A

| Field | Value |
| --- | --- |
| Document ID | FEATURE-A |
| Target version | 7.0 |

## REQ-01 — Gateway routing
Scope: `services/core/gateway/routes.py`, `services/core/gateway/auth.py` and `services/memory/index/store.py`.
- **GOAL-01** — Keep routing in one place
  It names `services/core/gateway/routes.py` again.

### REQ-03 — Routing detail
See FEATURE-B#REQ-05 for the consumer.

## REQ-02 — Unrelated
See FEATURE-A#REQ-01 for the scope.
Diagnostic: unresolved-reference warning A cited section is missing
'''

FEATURE_B = '''# Feature B

| Field | Value |
| --- | --- |
| Document ID | FEATURE-B |

## REQ-05 — Consumer
See FEATURE-A#REQ-01 for the gateway.
Scope: `services/core/gateway/routes.py` and `services/core/gateway/auth.py`.
'''

FEATURE_C = '''# Feature C

| Field | Value |
| --- | --- |
| Document ID | FEATURE-C |

## REQ-07 — Restates without citing
Scope: `services/core/gateway/routes.py`, `services/core/gateway/auth.py` and `services/memory/index/store.py`.
- **GOAL-02** — Cites the goal
  See FEATURE-A#GOAL-01 for it.
Diagnostic: duplicate-id error Two entities define REQ-07
'''


def corpus(layer) -> dict:
    """Three typed specifications: A's REQ-01 is cited by B's REQ-05 and A's
    REQ-02, and A's GOAL-01 (under REQ-01) by C's GOAL-02; C's REQ-07 and B's
    REQ-05 restate REQ-01's scope; A's REQ-03, under REQ-01, cites B."""
    ids = {'A': layer.document(FEATURE_A), 'B': layer.document(FEATURE_B), 'C': layer.document(FEATURE_C)}
    layer.settle()
    return ids
