"""Shared fixtures for the assertions' tests (test_semantics_assertions_*.py).

``AssertionLayer`` is memory-semantics as it runs: the record graph's layer
(``RecordLayer``: the real driver, store and endpoint under the built-in
profile, Document Declarations, Specification Semantics and the record graph
registered) with the assertion record registered as ``run_semantics`` does,
so every call goes through the endpoint's real routes over HTTP, and the
store is written by the same driver the derivation loop runs.

``ReadingCore`` is the record graph's loopback Core that also answers Core's
direct work-item read, ``GET /work-items/<id>?full=true``, which a record's
evidence is read through; a work item can be given a title there.

A relayed call carries the relay secret the ``assertions_env`` fixture sets
as Memory's setting, and the actor in ``X-Assertion-Actor``, as Core relays a
person's call (Core's half is v7.1's relay track).
"""

from __future__ import annotations

import hashlib
import json
import re
import urllib.error
import urllib.parse
import urllib.request

import pytest
import redis
from pyoxigraph import NamedNode

from semantics import assertions
from tests.extraction_support import REDIS_TEST_URL
from tests.semantics_support import record
from tests.test_semantics_query_support import Response
from tests.test_semantics_records_support import (  # noqa: F401 - fixtures
    STREAM, LoopbackArchive, LoopbackCore, RecordLayer, _production_cache_is_fresh, meta_core)
from tests.test_semantics_specifications_support import FEATURE, fixture_text

SECRET = 'relay-secret-for-the-suite'
PERSON = 'alice'
AIG = 'urn:vertair:ontology:'
ASSERTION, PROMOTED_FACT, DERIVED_FACT = AIG + 'Assertion', AIG + 'PromotedFact', AIG + 'DerivedFact'
WI = 'urn:vertair:work-item:'
_WORK_ITEM = re.compile(r'^/work-items/([0-9a-f-]{36})$')


def sha256_of_lines(text: str, start: int, end: int) -> str:
    """The digest the specification names, computed here without Memory's
    code: SHA-256 of the lines, each ending in a line feed."""
    lines = text.split('\n')
    return hashlib.sha256(''.join(line + '\n' for line in lines[start - 1:end]).encode('utf-8')).hexdigest()


class ReadingCore(LoopbackCore):
    def __init__(self, meta_core):
        super().__init__(meta_core)
        self.titles: dict[str, str] = {}

    def set_title(self, work_item_id, title):
        with self.lock:
            self.titles[work_item_id] = title

    def _full(self, wi) -> dict:
        return {**super()._full(wi), 'title': self.titles.get(wi['id'], 'untitled')}

    def _respond(self, path, query):
        match = _WORK_ITEM.match(path)
        if match and not self.down:
            with self.lock:
                wi = self.work_items.get(match.group(1))
                return (200, self._full(wi)) if wi is not None else (404, {'error': 'no such work item'})
        return super()._respond(path, query)


class AssertionLayer(RecordLayer):
    def open(self):
        assertions.register(self.registry)
        super().open()

    # --- calls, as Core relays them -------------------------------------------------

    def call(self, method, path, body=None, *, secret=SECRET, actor=PERSON, raw=None) -> Response:
        data = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        request = urllib.request.Request(self.url + path, data=data, method=method)
        if data is not None:
            request.add_header('Content-Type', 'application/json')
        if secret is not None:
            request.add_header('X-Assertion-Relay-Secret', secret)
        if actor is not None:
            request.add_header('X-Assertion-Actor', actor)
        try:
            with urllib.request.urlopen(request, timeout=60) as reply:
                return Response(reply.status, dict(reply.headers), reply.read())
        except urllib.error.HTTPError as err:
            return Response(err.code, dict(err.headers), err.read())

    def enter(self, text, about, evidence, **kwargs) -> Response:
        return self.call('POST', '/assertions', {'text': text, 'about': list(about), 'evidence': list(evidence)},
                         **kwargs)

    def promote(self, assertion_id, **kwargs) -> Response:
        return self.call('POST', f'/assertions/{assertion_id}/promote', {}, **kwargs)

    def reject(self, assertion_id, reason=None, **kwargs) -> Response:
        return self.call('POST', f'/assertions/{assertion_id}/reject', {'reason': reason} if reason else {},
                         **kwargs)

    def read(self, assertion_id) -> Response:
        return self.call('GET', f'/assertions/{assertion_id}', secret=None, actor=None)

    def read_about(self, entity) -> Response:
        return self.call('GET', '/assertions?' + urllib.parse.urlencode({'about': entity}), secret=None, actor=None)

    def calls(self, assertion_id) -> list[dict]:
        return self.call('GET', f'/assertion-calls?assertion={assertion_id}', secret=None, actor=None).json['calls']

    # --- documents ------------------------------------------------------------------

    def upload(self, name, *, filename=None, doc_type=FEATURE, text=None) -> str:
        artifact = self.core.upload(doc_type)
        record(artifact, text if text is not None else fixture_text(name), filename=filename or name.split('/')[-1])
        return artifact

    def reupload(self, artifact, text, filename='fixture.md'):
        record(artifact, text, updated_at=self.core.reupload(artifact), filename=filename)

    def assertions(self, entity) -> list[dict]:
        """The documented ``assertions`` query, for an entity's IRI or identifier."""
        return self.run('assertions', NamedNode(entity) if entity.startswith('urn:') else entity)

    def ask(self, text) -> bool:
        return self.sparql(text).json['boolean']


def evidence(artifact, start, end=None) -> dict:
    return {'artifactId': artifact, 'lineStart': start, 'lineEnd': end if end is not None else start}


def entity_iri(artifact, local) -> str:
    return f'urn:vertair:artifact:{artifact}#{local}'


@pytest.fixture
def assertions_env(settings, meta_core):
    loopback = ReadingCore(meta_core)
    archive = LoopbackArchive()
    settings.MEMORY_CORE_URL = loopback.url
    settings.MEMORY_API_URL = archive.url
    settings.MEMORY_REDIS_URL = REDIS_TEST_URL
    settings.MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS = 0
    settings.ASSERTION_RELAY_SECRET = SECRET
    client = redis.Redis.from_url(REDIS_TEST_URL, decode_responses=True)
    client.delete(STREAM)
    yield loopback, archive
    client.delete(STREAM)
    archive.stop()
    loopback.stop()


@pytest.fixture
def alayer(tmp_path, meta_core, assertions_env):
    loopback, archive = assertions_env
    layer = AssertionLayer(tmp_path, meta_core, loopback, archive)
    yield layer
    layer.close()

