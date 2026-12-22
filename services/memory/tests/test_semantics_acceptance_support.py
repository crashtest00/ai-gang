"""Shared fixtures for the v7.0 ontology acceptance tests
(test_semantics_acceptance_*.py).

These tests run the semantic layer end to end, as far as Memory's suite can:

- documents are uploaded to a Core stub, which serves their bytes and
  metadata over HTTP in Core's response shapes, and V6's real extraction
  (``jobs.enqueue``, the job store, the spool and the extractor process)
  turns each upload into a current ``ExtractionRecord``;
- derivation is ``memory-semantics``'s: the real driver and store, Vertair's
  built-in profile, and the production registry ``SemanticsConfig.ready``
  fills (``derivation.REGISTRY``), reading Core's metadata through the
  production cache (``declarations.CORE``) and its notifications through the
  production consumer (``MetadataConsumer``) on the real stream name;
- queries are the real endpoint (``semantics.query.endpoint.Endpoint``) on a
  real port, running the documented queries from their shipped ``.rq`` files.

Core itself is not run: Memory's suite cannot. ``AcceptanceCore`` answers
Core's calls in the shapes ``services/core/artifacts/views.py`` returns and
applies the rules ``apply_metadata`` applies, without Core's session login
and CSRF. The run against real Core is the orchestrator's, on ``vertair-env``.

Fixtures are written for Source. Nothing here is copied from Vertair
Management's documents.
"""

from __future__ import annotations

import json
import shutil
import threading
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone as dt_timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
import redis

from extraction import jobs
from semantics import declarations, derivation, driver, profile
from semantics.declarations.events import STREAM, MetadataConsumer
from semantics.query.endpoint import Endpoint
from tests.extraction_support import REDIS_TEST_URL, drain
from tests.extraction_support import extractor, spool_dir  # noqa: F401 - fixtures
from tests.semantics_support import STAMP, close
from tests.test_semantics_declarations_support import SIX_TYPES, _production_cache_is_fresh  # noqa: F401 - fixture
from tests.test_semantics_query_support import QueryLayer, documented, http

PROFILE_DIR = profile.BUILT_IN
SPECIFICATION = 'Feature Specification'
PRD = 'Major-version PRD'
STATUSES = ('Draft', 'WIP', 'Ready for Audit', 'Audited', 'In Progress', 'Delivered')

# Ontology Profile REQ-07's freshness bound: declared provisionally at 60 s
# (semantics/__init__.py), measured at gate G2.
FRESHNESS_BOUND_SECONDS = 60

PREFIXES = '''PREFIX aig: <urn:vertair:ontology:>
PREFIX rec: <urn:vertair:recognition:>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
PREFIX dcterms: <http://purl.org/dc/terms/>
PREFIX skos: <http://www.w3.org/2004/02/skos/core#>
PREFIX owl: <http://www.w3.org/2002/07/owl#>
'''


class AcceptanceCore:
    """Core's artifact surface over real HTTP: the bytes, the record with its
    metadata, the listing, the valid-types table, and the metadata call
    (``POST /artifacts/<id>/metadata``). Every change is announced on the
    artifact event stream in Core's envelope, as Core announces it."""

    def __init__(self):
        self.artifacts: dict[str, dict] = {}
        self.types = [{'name': n, 'template': t, 'specificationType': s} for n, t, s in SIX_TYPES]
        self.lock = threading.Lock()
        self.down = False
        self._link_ids = 0
        self._clock = STAMP
        self.client = redis.Redis.from_url(REDIS_TEST_URL, decode_responses=True)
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
                with core.lock:
                    if parts == ['artifacts']:
                        ids = sorted(core.artifacts)
                        items = [{'id': i, 'updatedAt': core.artifacts[i]['updatedAt'].isoformat()} for i in ids]
                        return self._json(200, {'artifacts': items, 'nextCursor': None, 'hasMore': False})
                    if parts == ['artifacts', 'document-types']:
                        return self._json(200, {'documentTypes': list(core.types)})
                    if len(parts) == 2 and parts[0] == 'artifacts':
                        artifact = core.artifacts.get(parts[1])
                        if artifact is None:
                            return self._json(404, {'error': 'not found'})
                        if query.get('record') == ['true']:
                            return self._json(200, core._record(parts[1], artifact))
                        data = artifact['content']
                        self.send_response(200)
                        self.send_header('Content-Type', 'application/octet-stream')
                        self.send_header('Content-Length', str(len(data)))
                        self.end_headers()
                        self.wfile.write(data)
                        return None
                # The record graph's reads (semantics.records), with nothing in them: a
                # process that runs the production registry reads these too.
                empty = {('work-items', 'changes'): 'workItems', ('work-item-comments', 'changes'): 'comments',
                         ('work-item-artifacts', 'changes'): 'deliveryArtifacts', ('a2a', 'tasks'): 'tasks'}
                if tuple(parts) in empty:
                    return self._json(200, {empty[tuple(parts)]: [], 'nextCursor': '', 'hasMore': False})
                if parts == ['sessions']:
                    return self._json(200, {'sessions': [], 'cursor': '', 'more': False})
                return self._json(404, {'error': 'no route'})

            def do_POST(self):
                parts = urlparse(self.path).path.strip('/').split('/')
                if len(parts) == 3 and parts[0] == 'artifacts' and parts[2] == 'metadata':
                    size = int(self.headers.get('Content-Length') or 0)
                    try:
                        body = json.loads(self.rfile.read(size) or b'{}')
                    except ValueError:
                        return self._json(400, {'error': 'body must be JSON'})
                    status, reply = core._apply(parts[1], body)
                    return self._json(status, reply)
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

    # --- the record, in Core's shape ---------------------------------------------

    def _tick(self) -> datetime:
        self._clock += timedelta(seconds=1)
        return self._clock

    def _record(self, artifact_id, artifact):
        def link(entry, other):
            return {'id': entry['id'], 'artifactId': other, 'actor': entry['actor'], 'addedAt': entry['addedAt']}
        return {
            'id': artifact_id, 'path': f'{artifact_id[:2]}/{artifact_id}', 'originalFilename': artifact['filename'],
            'uploadedBy': 'admin', 'createdAt': artifact['createdAt'].isoformat(),
            'updatedAt': artifact['updatedAt'].isoformat(),
            'documentType': artifact['type'], 'status': artifact['status'],
            'statusHistory': list(artifact['history']), 'latestCommit': None,
            'supersedes': [link(e, e['other']) for e in artifact['supersedes']],
            'supersededBy': [link(e, other) for other, a in self.artifacts.items() for e in a['supersedes']
                             if e['other'] == artifact_id],
        }

    def record(self, artifact_id) -> dict:
        with self.lock:
            return self._record(artifact_id, self.artifacts[artifact_id])

    def is_specification(self, type_name) -> bool:
        return any(t['name'] == type_name and t['specificationType'] for t in self.types)

    # --- Core's announcements, on the real stream --------------------------------

    def _announce(self, payload):
        now = datetime.now(dt_timezone.utc).isoformat()
        envelope = {'schemaVersion': 1, 'messageId': f'msg-{uuid.uuid4()}', 'kind': 'artifact_event',
                    'project': '_instance', 'taskId': None, 'contextId': None, 'correlationId': None,
                    'createdAt': now, 'payload': payload}
        self.client.xadd(STREAM, {'data': json.dumps(envelope)})

    def _announce_upload(self, artifact_id, action):
        self._announce({'eventType': 'artifact.uploaded', 'artifactId': artifact_id, 'path': f'x/{artifact_id}',
                        'action': action, 'actor': 'admin', 'uploadedAt': STAMP.isoformat()})

    # --- what an upload does ------------------------------------------------------

    def upload(self, content: bytes, filename: str = 'document.md') -> str:
        """An upload through the admin: stored, untyped, announced."""
        artifact_id = str(uuid.uuid4())
        now = self._tick()
        with self.lock:
            self.artifacts[artifact_id] = {'content': content, 'filename': filename, 'createdAt': now,
                                           'updatedAt': now, 'type': None, 'status': None, 'history': [],
                                           'supersedes': []}
        self._announce_upload(artifact_id, 'created')
        return artifact_id

    def reupload(self, artifact_id: str, content: bytes) -> datetime:
        """A re-upload under the same id: new bytes, a new ``updatedAt``; the
        metadata, the status included, is untouched."""
        now = self._tick()
        with self.lock:
            self.artifacts[artifact_id]['content'] = content
            self.artifacts[artifact_id]['updatedAt'] = now
        self._announce_upload(artifact_id, 'replaced')
        return now

    def add_type(self, name, template='TEMPLATE-X.md', specification=False):
        """A new row of the valid-types table."""
        with self.lock:
            self.types.append({'name': name, 'template': template, 'specificationType': specification})
        self._announce({'eventType': 'document_type.changed', 'name': name, 'template': template,
                        'action': 'created', 'specificationType': specification, 'actor': 'admin',
                        'changedAt': STAMP.isoformat()})

    # --- Core's call: ``apply_metadata`` (services/core/artifacts/models.py) ----------

    def _apply(self, artifact_id, body) -> tuple[int, dict]:
        unknown = set(body) - {'type', 'status', 'supersedes'}
        if unknown:
            return 400, {'error': f'unknown keys: {sorted(unknown)}'}
        with self.lock:
            artifact = self.artifacts.get(artifact_id)
            if artifact is None:
                return 404, {'error': 'not found'}
            changed, now = [], self._tick()
            new_type = artifact['type']
            if 'type' in body:
                if body['type'] is not None and not any(t['name'] == body['type'] for t in self.types):
                    return 400, {'error': f'{body["type"]!r} is not a valid document type'}
                if body['type'] != artifact['type']:
                    new_type = body['type']
                    changed.append('type')
            has_status = new_type is not None and any(
                t['name'] == new_type and t['specificationType'] for t in self.types)
            new_status = artifact['status']
            if 'status' in body:
                if body['status'] not in STATUSES:
                    return 400, {'error': f'{body["status"]!r} is not a valid status'}
                if not has_status:
                    return 400, {'error': 'a status is held only on a document of a specification type '
                                          f'(this document is {new_type or "untyped"})'}
                new_status = body['status']
            elif not has_status:
                new_status = None
            added = []
            for target in body.get('supersedes', []):
                if target not in self.artifacts:
                    return 400, {'error': f'no artifact {target} to supersede'}
            if new_status != artifact['status']:
                artifact['history'].append({'previousStatus': artifact['status'], 'newStatus': new_status,
                                            'actor': 'admin', 'changedAt': now.isoformat()})
                artifact['status'] = new_status
                changed.append('status')
            artifact['type'] = new_type
            for target in body.get('supersedes', []):
                if not any(e['other'] == target for e in artifact['supersedes']):
                    self._link_ids += 1
                    artifact['supersedes'].append({'id': self._link_ids, 'other': target, 'actor': 'admin',
                                                   'addedAt': now.isoformat()})
                    added.append(target)
            if added:
                changed.append('supersedes')
            reply = self._record(artifact_id, artifact)
        if changed:
            self._announce({'eventType': 'artifact.metadata_changed', 'artifactId': artifact_id,
                            'changed': changed, 'documentType': new_type, 'status': new_status,
                            'supersedesAdded': added, 'actor': 'admin', 'changedAt': now.isoformat()})
        return 200, reply

    def call(self, artifact_id, **body) -> tuple[int, dict]:
        """``POST /artifacts/<id>/metadata``, as a caller sends it."""
        request = urllib.request.Request(f'{self.url}/artifacts/{artifact_id}/metadata',
                                         data=json.dumps(body).encode(), method='POST',
                                         headers={'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(request, timeout=30) as reply:
                return reply.status, json.loads(reply.read())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read())

    def type_as(self, artifact_id, doc_type):
        status, reply = self.call(artifact_id, type=doc_type)
        assert status == 200, reply


class Acceptance(QueryLayer):
    """memory-semantics as it runs, over a Core stub and V6's real
    extraction: production registry, production cache, production consumer,
    the real endpoint. ``profile_dir`` may name a test profile."""

    def __init__(self, tmp_path, core, spool, profile_dir=PROFILE_DIR):
        self.core = core
        self.spool = spool
        self.cache = declarations.CORE
        self.registry = derivation.REGISTRY
        self.profile_dir = profile_dir
        self.store_path = tmp_path / 'store'
        self.consumer = MetadataConsumer(self.cache, REDIS_TEST_URL, 'acceptance')
        self.consumer.ensure_group()    # before the catch-up, as run_semantics does
        self.cache.catch_up()
        self.start()

    def start(self):
        self.semantics = driver.open_store(self.store_path, self.profile_dir, self.registry)
        self.endpoint = Endpoint(self.semantics, '127.0.0.1', 0).start()
        self.url = f'http://127.0.0.1:{self.endpoint.port}'

    def stop(self):
        self.endpoint.close()
        close(self.semantics)

    def drop_store(self):
        """Stop memory-semantics and delete its volume's contents."""
        self.stop()
        shutil.rmtree(self.store_path)

    # --- documents ---------------------------------------------------------------------

    def extract(self, artifact_id, trigger='created'):
        """V6's extraction of one upload, through the job store, the spool and
        the extractor process, to a current ``ExtractionRecord``."""
        jobs.enqueue(artifact_id, trigger)
        states = drain(self.spool)
        assert states == ['done'], states

    def upload(self, text, doc_type=SPECIFICATION, filename='document.md', *, extract=True) -> str:
        """Upload a Markdown file, type it in Core through Core's call, and
        let V6 extract it. Nothing derives until ``settle``."""
        artifact_id = self.core.upload(text.encode('utf-8'), filename)
        if doc_type is not None:
            self.core.type_as(artifact_id, doc_type)
        if extract:
            self.extract(artifact_id)
        return artifact_id

    def reupload(self, artifact_id, text):
        self.core.reupload(artifact_id, text.encode('utf-8'))
        self.extract(artifact_id, 'replaced')

    def follow(self):
        """Apply every notification Core announced, as ``run_semantics``'s
        consumer thread does."""
        while self.consumer.poll(0):
            pass

    def settle(self):
        self.follow()
        while True:
            done = self.semantics.step()
            self.endpoint.sync()
            if not done.get('derived') and not done.get('removed'):
                return

    # --- reading ---------------------------------------------------------------------------

    def rows(self, text: str) -> list[dict]:
        return self.sparql(PREFIXES + text).rows()

    def ask(self, text: str) -> bool:
        reply = self.sparql(PREFIXES + text)
        assert reply.status == 200, reply.body
        return reply.json['boolean']

    def table(self, text: str) -> list[dict]:
        """Bindings keyed by variable, from a SELECT."""
        return self.rows(text)


@pytest.fixture
def acore(settings, stream_clean):
    fake = AcceptanceCore().start()
    settings.MEMORY_CORE_URL = fake.url
    settings.MEMORY_API_URL = fake.url     # its empty session listing
    yield fake
    fake.stop()


@pytest.fixture
def stream_clean(settings):
    """The real stream name on Memory's own test Redis database, emptied."""
    client = redis.Redis.from_url(REDIS_TEST_URL, decode_responses=True)
    client.delete(STREAM)
    settings.MEMORY_REDIS_URL = REDIS_TEST_URL
    yield client
    client.delete(STREAM)


@pytest.fixture
def acc(tmp_path, acore, spool_dir, extractor):
    layer = Acceptance(tmp_path, acore, spool_dir)
    yield layer
    layer.stop()


def make_profile(tmp_path: Path, extra: str, name: str = 'profile') -> Path:
    """A test profile: Vertair's built-in files, and one more holding
    ``extra``, run through the same loader."""
    target = tmp_path / name
    shutil.copytree(PROFILE_DIR, target)
    (target / 'test-extra.ttl').write_text(
        '@prefix aig: <urn:vertair:ontology:> .\n@prefix rec: <urn:vertair:recognition:> .\n'
        '@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n@prefix owl: <http://www.w3.org/2002/07/owl#> .\n'
        '@prefix sh: <http://www.w3.org/ns/shacl#> .\n@prefix dcterms: <http://purl.org/dc/terms/> .\n' + extra)
    return target


@pytest.fixture
def acc_with(tmp_path, acore, spool_dir, extractor):
    """A factory: the layer over a test profile made of the built-in files
    plus ``extra``."""
    made = []

    def build(extra: str):
        layer = Acceptance(tmp_path, acore, spool_dir, make_profile(tmp_path, extra))
        made.append(layer)
        return layer

    yield build
    for layer in made:
        layer.stop()


# --- documents, written for Source ---------------------------------------------------

def spec(identifier: str, title: str, body: str = '', *, version: str = '7.0', path: str | None = None) -> str:
    lines = [f'# {title}', '', '| Field | Value |', '| --- | --- |', f'| Document ID | {identifier} |',
             f'| Target version | {version} |']
    if path:
        lines.append(f'| Path | {path} |')
    return '\n'.join(lines) + '\n\n' + body


def line_of(text: str, needle: str) -> int:
    """The 1-based line of ``text`` that contains ``needle``, once."""
    lines = [n for n, line in enumerate(text.split('\n'), start=1) if needle in line]
    assert len(lines) == 1, (needle, lines)
    return lines[0]


def ent(artifact_id, local):
    """An entity's IRI: ``urn:vertair:artifact:<id>#<local identifier>``."""
    return f'urn:vertair:artifact:{artifact_id}#{local}'


def doc(artifact_id):
    return f'urn:vertair:artifact:{artifact_id}'


def sources(layer, s, p, o) -> set:
    """What each graph holding the statement ``<s> <p> <o>`` carries:
    (artifact id, first line, inferring rule or None) per source reference."""
    rows = layer.rows(f'''SELECT ?artifact ?line ?by WHERE {{
      GRAPH ?g {{ <{s}> <{p}> <{o}> }} ?g aig:sourceReference ?r . ?r aig:artifactId ?artifact .
      OPTIONAL {{ ?r aig:lineStart ?line }} OPTIONAL {{ ?g aig:inferredBy ?by }} }}''')
    return {(r['artifact'], int(r['line']) if r.get('line') else None, r.get('by')) for r in rows}


def extracted(artifact_id) -> list[str]:
    """The lines of V6's current extraction record of an artifact."""
    from extraction.models import ExtractionRecord
    return ExtractionRecord.objects.get(artifact_id=artifact_id).text.split('\n')


def lines_at(row: dict) -> str:
    """The extracted text a result's source reference points at."""
    lines = extracted(row['artifact'])
    start, end = int(row['lineStart']), int(row['lineEnd'])
    return '\n'.join(lines[start - 1:end])
