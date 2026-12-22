"""Shared fixtures for Document Declarations' tests (test_semantics_declarations_*.py).

``MetaCore`` serves Core's artifact read surface over real HTTP, with the
v7.0 metadata, in the shapes ``services/core/artifacts/views.py`` returns:

    GET /artifacts/<id>?record=true   the record, with documentType, status,
                                      statusHistory, latestCommit, supersedes
                                      and supersededBy
    GET /artifacts/document-types     {'documentTypes': [...]}, the whole table
    GET /artifacts                    the listing: id and updatedAt, no record read

Its state is what the tests change, as Core's admin and call do. Core's
events are written to the test Redis on the real stream name, in Core's
envelope (``services/core/artifacts/events.py``). Derivation runs as
``memory-semantics`` runs it: the real driver and store under the built-in
profile, over the registry ``declarations.register`` fills, reading
extraction records written to Memory's database.
"""

from __future__ import annotations

import json
import threading
import uuid
from datetime import datetime, timedelta, timezone as dt_timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import pytest
import redis

from semantics import declarations, driver, profile
from semantics.declarations.core import CoreMetadata
from semantics.derivation import Registry
from semantics.vocabulary import AIG
from tests.extraction_support import REDIS_TEST_URL
from tests.semantics_support import STAMP, close, doc_iri, record, select  # noqa: F401

SIX_TYPES = [
    ('Major-version PRD', 'TEMPLATE-PRD.md', True),
    ('Feature Specification', 'TEMPLATE-FEATURE.md', True),
    ('Build Brief', 'TEMPLATE-BUILD-BRIEF.md', False),
    ('Test Plan', 'TEMPLATE-E2E-TEST.md', False),
    ('Squash list', 'TEMPLATE-BUGFIXES.md', False),
    ('Doc-vs-Code Audit', 'TEMPLATE-AUDIT.md', False),
]


class MetaCore:
    def __init__(self):
        self.artifacts: dict[str, dict] = {}
        self.types = [{'name': n, 'template': t, 'specificationType': s} for n, t, s in SIX_TYPES]
        self.lock = threading.Lock()
        self.record_reads: dict[str, int] = {}
        self.listings = 0
        self.down = False
        self._link_ids = 0
        self._clock = STAMP
        core = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _json(self, status, body):
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                url = urlparse(self.path)
                query = parse_qs(url.query)
                parts = url.path.strip('/').split('/')
                if core.down:
                    return self._json(503, {'error': 'down'})
                if parts == ['artifacts']:
                    with core.lock:
                        core.listings += 1
                        ids = sorted(core.artifacts)
                        items = [{'id': i, 'updatedAt': core.artifacts[i]['updatedAt'].isoformat()} for i in ids]
                    return self._json(200, {'artifacts': items, 'nextCursor': None, 'hasMore': False})
                if parts == ['artifacts', 'document-types']:
                    with core.lock:
                        return self._json(200, {'documentTypes': list(core.types)})
                if len(parts) == 2 and parts[0] == 'artifacts' and query.get('record') == ['true']:
                    with core.lock:
                        artifact = core.artifacts.get(parts[1])
                        if artifact is None:
                            return self._json(404, {'error': 'not found'})
                        core.record_reads[parts[1]] = core.record_reads.get(parts[1], 0) + 1
                        return self._json(200, core._serialize(parts[1], artifact))
                # The record graph's reads (semantics.records), with nothing in them: a
                # process that runs the production registry reads these too.
                empty = {('work-items', 'changes'): 'workItems', ('work-item-comments', 'changes'): 'comments',
                         ('work-item-artifacts', 'changes'): 'deliveryArtifacts', ('a2a', 'tasks'): 'tasks'}
                if tuple(parts) in empty:
                    return self._json(200, {empty[tuple(parts)]: [], 'nextCursor': '', 'hasMore': False})
                if parts == ['sessions']:
                    return self._json(200, {'sessions': [], 'cursor': '', 'more': False})
                return self._json(404, {'error': 'no route'})

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.server.shutdown()
        self.server.server_close()

    def _tick(self) -> datetime:
        self._clock += timedelta(seconds=1)
        return self._clock

    def _serialize(self, artifact_id, artifact):
        def link(entry, other):
            return {'id': entry['id'], 'artifactId': other, 'actor': 'admin', 'addedAt': STAMP.isoformat()}
        return {
            'id': artifact_id, 'path': f'{artifact_id[:2]}/{artifact_id}', 'originalFilename': 'f.md',
            'uploadedBy': 'admin', 'createdAt': STAMP.isoformat(), 'updatedAt': artifact['updatedAt'].isoformat(),
            'documentType': artifact['type'], 'status': '', 'statusHistory': [], 'latestCommit': '',
            'supersedes': [link(e, e['other']) for e in artifact['supersedes']],
            'supersededBy': [link(e, other) for other, a in self.artifacts.items() for e in a['supersedes']
                             if e['other'] == artifact_id],
        }

    # --- what Core's admin and call do -----------------------------------------

    def upload(self, doc_type=None, *, updated_at=None) -> str:
        artifact_id = str(uuid.uuid4())
        with self.lock:
            self.artifacts[artifact_id] = {'updatedAt': updated_at or STAMP, 'type': doc_type, 'supersedes': []}
        return artifact_id

    def reupload(self, artifact_id) -> datetime:
        with self.lock:
            now = self._tick()
            self.artifacts[artifact_id]['updatedAt'] = now
        return now

    def set_type(self, artifact_id, doc_type):
        with self.lock:
            self.artifacts[artifact_id]['type'] = doc_type   # moves no updatedAt (Core README)

    def supersede(self, superseding, superseded) -> int:
        with self.lock:
            self._link_ids += 1
            self.artifacts[superseding]['supersedes'].append({'id': self._link_ids, 'other': superseded})
            return self._link_ids

    def add_type(self, name, template='TEMPLATE-X.md', specification=False):
        with self.lock:
            self.types.append({'name': name, 'template': template, 'specificationType': specification})

    # --- Core's events, on the real stream ---------------------------------------

    @staticmethod
    def _envelope(payload):
        now = datetime.now(dt_timezone.utc).isoformat()
        return {'data': json.dumps({'schemaVersion': 1, 'messageId': f'msg-{uuid.uuid4()}', 'kind': 'artifact_event',
                                    'project': '_instance', 'taskId': None, 'contextId': None,
                                    'correlationId': None, 'createdAt': now, 'payload': payload})}

    def uploaded_event(self, artifact_id, action='created'):
        return self._envelope({'eventType': 'artifact.uploaded', 'artifactId': artifact_id, 'path': 'x',
                               'action': action, 'actor': 'admin', 'uploadedAt': STAMP.isoformat()})

    def metadata_event(self, artifact_id, changed=('type',)):
        return self._envelope({'eventType': 'artifact.metadata_changed', 'artifactId': artifact_id,
                               'changed': list(changed), 'documentType': None, 'status': '', 'supersedesAdded': [],
                               'actor': 'admin', 'changedAt': STAMP.isoformat()})

    def type_event(self, name, action='created'):
        return self._envelope({'eventType': 'document_type.changed', 'name': name, 'template': 'T', 'action': action,
                               'specificationType': False, 'actor': 'admin', 'changedAt': STAMP.isoformat()})


@pytest.fixture
def meta_core(settings):
    fake = MetaCore().start()
    settings.MEMORY_CORE_URL = fake.url
    settings.MEMORY_API_URL = fake.url     # its empty session listing
    yield fake
    fake.stop()


def reset_core_cache(core=None) -> None:
    """Leave a CoreMetadata cache unread, as a process that has just started
    (the production registry's by default)."""
    core = core or declarations.CORE
    with core._io, core._lock:
        core._artifacts, core._types, core.loaded = {}, {}, False


@pytest.fixture(autouse=True)
def _production_cache_is_fresh():
    """The production registry's cache of Core's metadata is process-wide;
    each test starts and leaves it unread."""
    reset_core_cache()
    yield
    reset_core_cache()


@pytest.fixture
def stream(settings):
    """The real stream name on Memory's own test Redis database, emptied."""
    from semantics.declarations.events import STREAM
    client = redis.Redis.from_url(REDIS_TEST_URL, decode_responses=True)
    client.delete(STREAM)
    settings.MEMORY_REDIS_URL = REDIS_TEST_URL
    yield client
    client.delete(STREAM)


class Layer:
    """memory-semantics as a test drives it: the real store and driver under
    the built-in profile, over a registry holding Document Declarations'
    derivers, which read ``cache`` (a fresh ``CoreMetadata``)."""

    def __init__(self, tmp_path, name='store'):
        self.cache = CoreMetadata()
        self.registry = Registry()
        declarations.register(self.registry, self.cache)
        self.path = tmp_path / name
        self.semantics = driver.open_store(self.path, profile.BUILT_IN, self.registry)

    @property
    def store(self):
        return self.semantics.store

    def settle(self):
        """Step until nothing is behind, as ``run_semantics``'s loop does."""
        total = {'derived': 0, 'removed': 0}
        while True:
            done = self.semantics.step()
            if not done.get('derived') and not done.get('removed'):
                return total
            total['derived'] += done['derived']
            total['removed'] += done['removed']

    def query(self, text):
        return select(self.store, 'PREFIX aig: <urn:vertair:ontology:>\n'
                                  'PREFIX dcterms: <http://purl.org/dc/terms/>\n'
                                  'PREFIX skos: <http://www.w3.org/2004/02/skos/core#>\n' + text)

    def close(self):
        close(self.semantics)


@pytest.fixture
def layer(tmp_path, meta_core):
    made = Layer(tmp_path)
    yield made
    made.close()


def declared(layer, artifact_id, predicate):
    """The values a document's ``aig:<predicate>`` holds."""
    return sorted(r['v'] for r in layer.query(
        f'SELECT ?v WHERE {{ <urn:vertair:artifact:{artifact_id}> aig:{predicate} ?v }}'))


HEADER = '''# {title}

| Field | Value |
| --- | --- |
| Document ID | {identifier} |
| Target version | {version} |

Body text.
'''
