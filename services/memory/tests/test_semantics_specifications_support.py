"""Shared fixtures for Specification Semantics' end-to-end tests
(test_semantics_specifications_*.py).

``SpecLayer`` is memory-semantics as it runs: the real driver and store under
the built-in profile, the registry ``declarations.register`` and
``specifications.register`` fill (the same two calls ``SemanticsConfig.ready``
makes on the production registry), Core's metadata through track 3's
``MetaCore`` stub, and the real query endpoint on a real port. Documents are
V6 extraction records, each uploaded to Core and typed.

The Source test corpus is under ``fixtures/semantics/specifications/``,
written for Source (Specification Semantics §4).
"""

from __future__ import annotations

from pathlib import Path

import pytest

from semantics import declarations, driver, profile, specifications
from semantics.declarations.core import CoreMetadata
from semantics.derivation import Registry
from semantics.query.endpoint import Endpoint
from tests.semantics_support import record, close
from tests.test_semantics_query_support import QueryLayer
from tests.test_semantics_declarations_support import _production_cache_is_fresh, meta_core  # noqa: F401 - fixtures

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'semantics' / 'specifications'
AIG = 'urn:vertair:ontology:'
REC = 'urn:vertair:recognition:'
FEATURE = 'Feature Specification'


def fixture_text(name: str) -> str:
    return (FIXTURES / name).read_text()


class SpecLayer(QueryLayer):
    def __init__(self, tmp_path, core):
        self.core = core
        self.cache = CoreMetadata()
        self.registry = Registry()
        declarations.register(self.registry, self.cache)
        specifications.register(self.registry, self.cache)
        self.semantics = driver.open_store(tmp_path / 'store', profile.BUILT_IN, self.registry)
        self.endpoint = Endpoint(self.semantics, '127.0.0.1', 0).start()
        self.url = f'http://127.0.0.1:{self.endpoint.port}'

    def upload(self, name: str, *, text: str | None = None, doc_type: str | None = FEATURE,
               filename: str | None = None) -> str:
        """Upload a fixture to Core, typed, and record its extraction under
        the file name it is stored as (the fixture's own, by default)."""
        artifact = self.core.upload(doc_type)
        record(artifact, text if text is not None else fixture_text(name), filename=filename or name)
        return artifact

    def reupload(self, artifact: str, name: str, *, filename: str | None = None):
        """The same artifact id with new text: Core moves ``updatedAt`` and V6
        records a new current extraction."""
        updated = self.core.reupload(artifact)
        record(artifact, fixture_text(name), updated_at=updated, filename=filename or name)

    def rows(self, text: str) -> list[dict]:
        return self.sparql('PREFIX aig: <urn:vertair:ontology:>\n'
                           'PREFIX rec: <urn:vertair:recognition:>\n'
                           'PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>\n' + text).rows()

    def diagnostics(self) -> list[dict]:
        return self.run('check')


@pytest.fixture
def spec(tmp_path, meta_core):
    layer = SpecLayer(tmp_path, meta_core)
    yield layer
    layer.close()
