"""Shared fixtures for Semantic Retrieval's tests (test_semantic_retrieval_*.py).

A test runs a deployment's Memory in one process, every part real:

- **memory-semantics**: ``SelectionLayer``, the assertions' layer (the real
  driver, store and query endpoint on a real port, under the built-in profile,
  with Document Declarations, Specification Semantics, the record graph and
  the assertion record registered as ``run_semantics`` registers them). Its
  documented query ``related.rq`` is what the route sends.
- **memory-indexer**: ``manage.py run_indexer --once`` over the same sources:
  the documents' extraction records, Core's enumerations, the archive through
  memory-api (pytest-django's live server) and the platform corpus (a git
  checkout).
- **memory-api**: the real ``/retrieve`` route, through Django's test client,
  with ``MEMORY_SEMANTIC_SELECTION`` ``on`` and ``MEMORY_SEMANTICS_URL`` the
  layer's endpoint.
- **Core**: one HTTP stub both read (``DeploymentCore``): V6's ``FakeCore``
  serves the four enumerations in Core's serialized shapes, which the indexer
  and the record graph both read; ``StatusCore`` answers the direct work-item
  and A2A Task reads (retrieval's status reads, an evidence's record read); and
  every other path (the artifact list, records and document types) is
  forwarded to Document Declarations' ``MetaCore``, so a document's type and
  ``updatedAt`` are the same to the layer and to retrieval.

``FIXTURES`` is REQ-02's corpus, written for Source: ``alpha.md`` holds R,
``FEATURE-ALPHA#REQ-04`` (line 18; its span is lines 18–30, up to REQ-05 on
line 31); ``beta.md`` cites R on line 40, inside its REQ-07; ``gamma.md``
cites R on line 17; ``delta.md`` holds the entity a promoted fact about R is
also about (``FEATURE-DELTA#REQ-02``) and, in its REQ-09, the fact's
evidence; ``epsilon.md`` cites ``FEATURE-BETA#REQ-07``, so it is three hops
from a work item implementing R; ``notes.md`` is untyped, three paragraphs
(lines 3–8, 10–15 and 17–22) that nothing relates.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from tests.index_support import (  # noqa: F401 - fixtures
    FakeCore, archive_api, checkout, commit_all, core, index_once, redis_client)
from tests.retrieval_support import StatusCore
from tests.semantics_support import record
from tests.test_semantics_assertions_support import SECRET, AssertionLayer
from tests.test_semantics_declarations_support import _production_cache_is_fresh, meta_core  # noqa: F401

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'semantic_retrieval'
FEATURE = 'Feature Specification'
AIG = 'urn:vertair:ontology:'


def fixture_text(name: str) -> str:
    return (FIXTURES / name).read_text()


class DeploymentCore(StatusCore):
    """See the module's docstring."""

    def __init__(self, fake: FakeCore, meta):
        super().__init__(fake)
        self.meta = meta

    def handle(self, handler) -> bool:
        path = handler.path.split('?', 1)[0]
        if not path.startswith('/artifacts') and super().handle(handler):
            return True
        if path in FakeCore.ROUTES:
            return False
        try:
            with urllib.request.urlopen(self.meta.url + handler.path) as reply:
                status, body = reply.status, reply.read()
        except urllib.error.HTTPError as err:
            status, body = err.code, err.read()
        handler.send_response(status)
        handler.send_header('Content-Type', 'application/json')
        handler.send_header('Content-Length', str(len(body)))
        handler.end_headers()
        handler.wfile.write(body)
        return True


class SelectionLayer(AssertionLayer):
    """memory-semantics and memory-indexer over one deployment's sources."""

    def __init__(self, tmp_path, meta, deployment: DeploymentCore):
        self.fake = deployment.core
        super().__init__(tmp_path, meta, deployment, None)

    # --- sources -----------------------------------------------------------------------

    def document(self, name=None, *, text=None, doc_type=FEATURE) -> str:
        """Upload a library file (typed ``doc_type``, or untyped with None)
        and record its extraction, as Core and memory-extraction do."""
        artifact = self.core.upload(doc_type)
        record(artifact, text if text is not None else fixture_text(name), filename=name or 'doc.md')
        return artifact

    def work_item(self, title, description='', *, spec=None) -> str:
        """A work item in Core; ``spec`` is (artifact id, requirement id)."""
        item = self.fake.work_item(title, description, spec_artifact=spec[0] if spec else None)
        if spec:
            item['specification_link']['requirement_id'] = spec[1]
            self.fake.put('work_items', item)
        return item['id']

    def comment(self, work_item_id, body) -> str:
        return self._held(work_item_id, 'comments', self.fake.comment(work_item_id, body), StatusCore.COMMENT_KEYS)

    def delivery(self, work_item_id, kind, reference) -> str:
        return self._held(work_item_id, 'artifacts', self.fake.delivery(work_item_id, kind, reference),
                          StatusCore.ARTIFACT_KEYS)

    def _held(self, work_item_id, field, row, keys) -> str:
        """Core's work item names the comments and delivery artifacts it
        holds, and a new one changes it (``record_deletion``'s survivor
        rule), so its enumeration returns it again with the row."""
        item = self.fake.records['work_items'][work_item_id]
        item[field] = item[field] + [{k: row.get(k) for k in keys}]
        self.fake.put('work_items', item)
        return row['id']

    # --- the deployment's loops ---------------------------------------------------------

    def settle(self, *, index=True, derive=True):
        """One pass of each loop until nothing is behind: memory-semantics'
        (Core's metadata and records read, derivation, the served copy) and
        memory-indexer's."""
        if derive:
            self.cache.catch_up()
            self.follower.catch_up()
            self.derive()
        if index:
            index_once()

    # --- what the layer holds -------------------------------------------------------------

    def entity(self, artifact, local=None) -> str:
        return f'urn:vertair:artifact:{artifact}' + (f'#{local}' if local else '')


@pytest.fixture
def deployment(settings, meta_core, core, redis_client, archive_api, checkout):
    """The Core stub both the layer and the indexer read, with the settings a
    deployment's Memory runs with."""
    stub = DeploymentCore(core, meta_core)
    settings.MEMORY_CORE_URL = core.url
    settings.MEMORY_API_URL = archive_api
    settings.MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS = 0
    settings.ASSERTION_RELAY_SECRET = SECRET
    return stub


@pytest.fixture
def layer(tmp_path, meta_core, deployment, settings):
    built = SelectionLayer(tmp_path, meta_core, deployment)
    settings.MEMORY_SEMANTIC_SELECTION = 'on'
    settings.MEMORY_SEMANTICS_URL = built.url
    yield built
    built.close()


@pytest.fixture
def corpus(layer):
    """REQ-02's fixture: W implements R; beta and gamma cite R; a promoted
    fact is about R and FEATURE-DELTA#REQ-02, with its evidence in delta's
    REQ-09 (lines 18–19); epsilon is three hops from W. ``ids`` names each
    document's artifact id, ``W`` the work item, ``fact`` the fact's id."""
    ids = {name: layer.document(f'{name}.md') for name in ('alpha', 'beta', 'gamma', 'delta', 'epsilon')}
    ids['notes'] = layer.document('notes.md', doc_type=None)
    ids['W'] = layer.work_item('Send late trailers to standby', 'Lorries that miss their slot wait elsewhere.',
                               spec=(ids['alpha'], 'REQ-04'))
    layer.settle()
    fact = layer.enter('The standby lane is watched by the gate log.',
                       [layer.entity(ids['alpha'], 'REQ-04'), layer.entity(ids['delta'], 'REQ-02')],
                       [{'artifactId': ids['delta'], 'lineStart': 18, 'lineEnd': 19}])
    assert fact.status == 201, fact.body
    ids['fact'] = fact.json['id']
    assert layer.promote(ids['fact']).status == 200
    layer.settle()
    return ids


def ask(client, question, **fields):
    response = client.post('/retrieve', data=json.dumps({'question': question, **fields}),
                           content_type='application/json')
    return response.status_code, response.json()


def answered(client, question, **fields) -> dict:
    status, body = ask(client, question, **fields)
    assert status == 200, body
    return body


def off(settings):
    """The setting turned off, as a deployment sets it."""
    settings.MEMORY_SEMANTIC_SELECTION = 'off'


def related_units(body) -> dict:
    """unit id -> its relation paths, for each passage a relation selected."""
    return {p['unitId']: [s for s in p['selectedBy'] if s != 'text'] for p in body['passages']
            if any(s != 'text' for s in p['selectedBy'])}


def unit_lines(unit_id) -> tuple:
    from index.models import IndexUnit
    unit = IndexUnit.objects.get(pk=unit_id)
    return unit.reference.get('artifactId'), unit.reference.get('lineStart'), unit.reference.get('lineEnd')

