"""Shared fixtures for the record graph's tests (test_semantics_records_*.py).

``LoopbackCore`` serves Core's record reads over real HTTP, in the shapes
``services/core/workitems`` returns them:

    GET /work-items/changes          {'workItems', 'nextCursor', 'hasMore'}: each the work
                                     item's full record, with its links, artifacts,
                                     comments, specification link and artifact links
    GET /work-item-comments/changes  {'comments', ...}
    GET /work-item-artifacts/changes {'deliveryArtifacts', ...}: each with
                                     ``pull_request_ref``, the key track 1's Core adds
    GET /a2a/tasks                   {'tasks', ...}: each Task with its messages

and, for every other route, forwards to ``MetaCore`` (the artifact reads
Document Declarations follows), so one Core URL serves both. A record is
"changed" by a counter that every write moves, as Core's ``change_xid`` does:
a read from a cursor returns what was written after it, and deleting a
comment, artifact or link moves the work item that survives it, as
``record_deletion`` does.

``LoopbackArchive`` serves memory-api's session listing and manifests:
``GET /sessions?since=`` (410 for a cursor issued before ``rebuilt()``) and
``GET /sessions/<id>``.

``RecordLayer`` is memory-semantics as it runs: the real driver, store and
query endpoint under the built-in profile, over the registry the three
``register`` calls fill (Document Declarations, Specification Semantics, the
record graph), reading ``MetaCore`` for Core's artifacts, the loopback Core
and archive for the records, and documents written as V6's extraction
records. Core's events are written to the test Redis on the real stream name.
"""

from __future__ import annotations

import json
import threading
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone as dt_timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import pytest
import redis
from pyoxigraph import NamedNode

from semantics import declarations, driver, profile, records, specifications
from semantics.declarations.core import CoreMetadata
from semantics.derivation import Registry
from semantics.query.endpoint import Endpoint
from semantics.records.follow import RecordFollower
from tests.extraction_support import REDIS_TEST_URL
from tests.semantics_support import STAMP, close, record  # noqa: F401
from tests.test_semantics_declarations_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, meta_core)
from tests.test_semantics_query_support import QueryLayer
from tests.test_semantics_specifications_support import FEATURE, fixture_text

AIG = 'urn:vertair:ontology:'
STREAM = 'vertair:workitems:test:events'
PAGE = 2          # a page of two, so every read crosses pages

SHA = 'a' * 40
SQUASH = '3f9c0de7b1' + 'c' * 30
PR_URL = 'https://github.com/Acme/App/pull/7'
PR_NORMALIZED = 'https://github.com/acme/app/pull/7'


def aig(name: str) -> str:
    return AIG + name


class _Server:
    """A loopback HTTP server over a handler function ``(path, query) ->
    (status, body)``."""

    def __init__(self, respond):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                url = urlparse(self.path)
                status, body = outer.respond(url.path, {k: v[0] for k, v in parse_qs(url.query).items()})
                data = json.dumps(body).encode()
                self.send_response(status)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.respond = respond
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


def _new_id() -> str:
    return str(uuid.uuid4())


class LoopbackCore:
    def __init__(self, meta_core):
        self.meta = meta_core
        self.lock = threading.RLock()
        self.counter = 0
        self.work_items: dict[str, dict] = {}
        self.comments: dict[str, dict] = {}
        self.artifacts: dict[str, dict] = {}
        self.links: dict[str, dict] = {}
        self.artifact_links: dict[str, dict] = {}
        self.tasks: dict[str, dict] = {}
        self.down = False
        self.reads: list[str] = []
        self.server = _Server(self._respond)
        self.url = self.server.url

    def stop(self):
        self.server.stop()

    def _tick(self) -> int:
        self.counter += 1
        return self.counter

    # --- what Core's writes do ---------------------------------------------------

    def work_item(self, *, parent=None, spec=None, project='alpha') -> str:
        """``spec``: (library artifact id, requirement id)."""
        with self.lock:
            work_item_id = _new_id()
            self.work_items[work_item_id] = {'id': work_item_id, 'parent_id': parent, 'project': project,
                                             'spec': spec, 'seq': self._tick()}
            return work_item_id

    def set_specification_link(self, work_item_id, spec):
        with self.lock:
            self.work_items[work_item_id]['spec'] = spec
            self._touch(work_item_id)

    def link(self, from_id, to_id, link_type='blocks') -> str:
        with self.lock:
            link_id = _new_id()
            self.links[link_id] = {'id': link_id, 'from_work_item_id': from_id, 'to_work_item_id': to_id,
                                   'link_type': link_type}
            self._touch(from_id, to_id)
            return link_id

    def inform(self, work_item_id, artifact_id) -> str:
        with self.lock:
            row_id = _new_id()
            self.artifact_links[row_id] = {'id': row_id, 'work_item_id': work_item_id, 'artifact_id': artifact_id}
            self._touch(work_item_id)
            return row_id

    def comment(self, work_item_id) -> str:
        with self.lock:
            comment_id = _new_id()
            self.comments[comment_id] = {'id': comment_id, 'work_item_id': work_item_id, 'author': 'agent',
                                         'body': 'text', 'seq': self._tick()}
            self._touch(work_item_id)
            return comment_id

    def artifact(self, work_item_id, kind, reference, pull_request_ref=None) -> str:
        with self.lock:
            row_id = _new_id()
            self.artifacts[row_id] = {'id': row_id, 'work_item_id': work_item_id, 'artifact_type': kind,
                                      'reference': reference, 'pull_request_ref': pull_request_ref,
                                      'seq': self._tick()}
            self._touch(work_item_id)
            return row_id

    def task(self, work_item_id, messages=()) -> str:
        """``messages``: (message id, session id or None), in order."""
        with self.lock:
            task_id = _new_id()
            self.tasks[task_id] = {'id': task_id, 'workItemId': work_item_id, 'project': 'alpha',
                                   'messages': [{'messageId': m, 'metadata': {'sessionId': s} if s else {}}
                                                for m, s in messages], 'seq': self._tick()}
            return task_id

    def add_message(self, task_id, message_id, session_id=None):
        with self.lock:
            task = self.tasks[task_id]
            task['messages'].append({'messageId': message_id, 'metadata': {'sessionId': session_id}
                                     if session_id else {}})
            task['seq'] = self._tick()

    def delete_comment(self, comment_id):
        with self.lock:
            row = self.comments.pop(comment_id)
            self._touch(row['work_item_id'])

    def delete_artifact(self, row_id):
        with self.lock:
            row = self.artifacts.pop(row_id)
            self._touch(row['work_item_id'])

    def delete_link(self, link_id):
        with self.lock:
            row = self.links.pop(link_id)
            self._touch(row['from_work_item_id'], row['to_work_item_id'])

    def delete_work_item(self, work_item_id):
        with self.lock:
            self.work_items.pop(work_item_id)
            for table in (self.comments, self.artifacts):
                for key in [k for k, r in table.items() if r['work_item_id'] == work_item_id]:
                    table.pop(key)

    def _touch(self, *work_item_ids):
        for work_item_id in work_item_ids:
            if work_item_id in self.work_items:
                self.work_items[work_item_id]['seq'] = self._tick()

    # --- Core's reads --------------------------------------------------------------

    def _full(self, wi) -> dict:
        i = wi['id']
        spec = wi['spec']
        return {
            'id': i, 'parent_id': wi['parent_id'], 'project': wi['project'], 'display_name': 'w',
            'links': [dict(l) for l in self.links.values() if i in (l['from_work_item_id'], l['to_work_item_id'])],
            'artifacts': [self._artifact(a) for a in self.artifacts.values() if a['work_item_id'] == i],
            'comments': [self._comment(c) for c in self.comments.values() if c['work_item_id'] == i],
            'specification_link': {'work_item_id': i, 'artifact_id': spec[0], 'requirement_id': spec[1]}
            if spec else None,
            'artifact_links': [{'id': a['id'], 'work_item_id': i, 'artifact_id': a['artifact_id'], 'position': 0}
                               for a in self.artifact_links.values() if a['work_item_id'] == i],
            'history': [],
        }

    @staticmethod
    def _comment(c) -> dict:
        return {k: v for k, v in c.items() if k != 'seq'}

    def _artifact(self, a) -> dict:
        row = {k: v for k, v in a.items() if k != 'seq'}
        if a['pull_request_ref'] is None:
            row.pop('pull_request_ref')      # Core returns the key for a paired commit only
        return row

    def _page(self, rows: list, query: dict, key: str, render) -> dict:
        since = int(query.get('cursor') or 0)
        wanted = sorted((r for r in rows if r['seq'] > since), key=lambda r: r['seq'])
        page = wanted[:PAGE]
        return {key: [render(r) for r in page], 'nextCursor': str(page[-1]['seq'] if page else since),
                'hasMore': len(wanted) > PAGE}

    def _respond(self, path: str, query: dict):
        if self.down:
            return 503, {'error': 'down'}
        with self.lock:
            self.reads.append((path, query.get('cursor', '')))
            if path == '/work-items/changes':
                return 200, self._page(list(self.work_items.values()), query, 'workItems', self._full)
            if path == '/work-item-comments/changes':
                project = {i: w['project'] for i, w in self.work_items.items()}
                return 200, self._page(list(self.comments.values()), query, 'comments', lambda c: {
                    **self._comment(c), 'project': project.get(c['work_item_id'])})
            if path == '/work-item-artifacts/changes':
                return 200, self._page(list(self.artifacts.values()), query, 'deliveryArtifacts', lambda a: {
                    **self._artifact(a), 'project': 'alpha', 'specification_link': None})
            if path == '/a2a/tasks':
                return 200, self._page(list(self.tasks.values()), query, 'tasks',
                                       lambda t: {k: v for k, v in t.items() if k != 'seq'})
        try:
            with urllib.request.urlopen(self.meta.url + path + ('?' + '&'.join(f'{k}={v}' for k, v in query.items())
                                                                 if query else '')) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as err:
            return err.code, json.loads(err.read() or b'{}')

    # --- Core's events, on the real stream ------------------------------------------

    @staticmethod
    def publish(client, event_type: str, data=None) -> None:
        now = datetime.now(dt_timezone.utc).isoformat()
        payload = {'eventType': event_type, **({'data': data} if data is not None else {})}
        client.xadd(STREAM, {'data': json.dumps({'schemaVersion': 1, 'messageId': f'msg-{uuid.uuid4()}',
                                                 'kind': 'work_item_event', 'project': 'alpha', 'taskId': None,
                                                 'contextId': None, 'correlationId': None, 'createdAt': now,
                                                 'payload': payload})})


class LoopbackArchive:
    def __init__(self):
        self.lock = threading.Lock()
        self.epoch = str(uuid.uuid4())
        self.sessions: dict[str, dict] = {}
        self.counter = 0
        self.down = False
        self.server = _Server(self._respond)
        self.url = self.server.url

    def stop(self):
        self.server.stop()

    def session(self, session_id=None, *, prs=(), commits=()) -> str:
        """An archived session; again with the same id, its manifest grows."""
        session_id = session_id or _new_id()
        with self.lock:
            self.counter += 1
            self.sessions[session_id] = {'seq': self.counter, 'manifest': {
                'session_id': session_id, 'project': 'alpha', 'status': 'active', 'files': [],
                'pull_requests': [{'repository': 'acme/app', 'number': int(u.rstrip('/').rsplit('/', 1)[1]), 'url': u,
                                   'first_seen': None} for u in prs],
                'commits': [{'hash': h, 'role': 'authored', 'time': None} for h in commits]}}
        return session_id

    def rebuilt(self):
        """Memory's database was rebuilt: every earlier cursor is refused."""
        with self.lock:
            self.epoch = str(uuid.uuid4())

    def _respond(self, path, query):
        with self.lock:
            if self.down:
                return 503, {'error': 'down'}
            if path == '/sessions':
                raw = query.get('since') or ''
                since = 0
                if raw:
                    epoch, _, seq = raw.partition(':')
                    if epoch != self.epoch:
                        return 410, {'error': 'stale cursor'}
                    since = int(seq)
                rows = sorted((s['seq'], i) for i, s in self.sessions.items() if s['seq'] > since)
                page = rows[:PAGE]
                last = page[-1][0] if page else since
                return 200, {'sessions': [i for _, i in page], 'cursor': f'{self.epoch}:{last}',
                             'more': len(rows) > PAGE}
            parts = path.strip('/').split('/')
            if len(parts) == 2 and parts[0] == 'sessions' and parts[1] in self.sessions:
                return 200, self.sessions[parts[1]]['manifest']
            return 404, {'error': 'no such session'}


class RecordLayer(QueryLayer):
    """See the module's docstring."""

    def __init__(self, tmp_path, core, loopback, archive, *, name='store'):
        self.core, self.loopback, self.archive = core, loopback, archive
        self.cache = CoreMetadata()
        self.follower = RecordFollower()
        self.registry = Registry()
        declarations.register(self.registry, self.cache)
        specifications.register(self.registry, self.cache)
        records.register(self.registry, self.follower)
        self.path = tmp_path / name
        self.open()

    def open(self):
        self.semantics = driver.open_store(self.path, profile.BUILT_IN, self.registry)
        self.endpoint = Endpoint(self.semantics, '127.0.0.1', 0).start()
        self.url = f'http://127.0.0.1:{self.endpoint.port}'

    def settle(self):
        """Read Core's metadata and the records, then derive until nothing is
        behind and bring the endpoint's copy up to the store: one pass of
        run_semantics's loop, repeated."""
        self.cache.catch_up()
        self.follower.catch_up()
        self.derive()

    def derive(self):
        while True:
            done = self.semantics.step()
            self.endpoint.sync()
            if not done.get('derived') and not done.get('removed'):
                return

    def upload_fixture(self, text=None, doc_type=FEATURE) -> str:
        artifact = self.core.upload(doc_type)
        record(artifact, text if text is not None else fixture_text('fixture.md'), filename='fixture.md')
        return artifact

    def rows(self, text: str) -> list[dict]:
        return self.sparql('PREFIX aig: <urn:vertair:ontology:>\n'
                           'PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>\n' + text).rows()

    def trace(self, entity: str) -> list[dict]:
        """The documented ``trace`` from a work item, by IRI or by identifier."""
        return self.run('trace', NamedNode(entity) if entity.startswith('urn:') else entity)

    def objects(self, subject: str, predicate: str) -> set:
        """The objects of ``<subject> aig:<predicate> ?o`` as the endpoint serves them."""
        return {r['o'] for r in self.rows(f'SELECT ?o WHERE {{ <{subject}> aig:{predicate} ?o }}')}

    def reopen(self):
        """A stopped and restarted memory-semantics: the store reopened, the
        follower and the mirror as the database holds them."""
        self.endpoint.close()
        close(self.semantics)
        self.open()

    def close(self):
        self.endpoint.close()
        close(self.semantics)


@pytest.fixture
def records_env(settings, meta_core):
    loopback = LoopbackCore(meta_core)
    archive = LoopbackArchive()
    settings.MEMORY_CORE_URL = loopback.url
    settings.MEMORY_API_URL = archive.url
    settings.MEMORY_REDIS_URL = REDIS_TEST_URL
    settings.MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS = 0
    settings.MEMORY_INDEX_STREAM_DISCOVERY_SECONDS = 0.01
    client = redis.Redis.from_url(REDIS_TEST_URL, decode_responses=True)
    client.delete(STREAM)
    yield loopback, archive
    client.delete(STREAM)
    archive.stop()
    loopback.stop()


@pytest.fixture
def stream_client(records_env):
    return redis.Redis.from_url(REDIS_TEST_URL, decode_responses=True)


@pytest.fixture
def rlayer(tmp_path, meta_core, records_env):
    loopback, archive = records_env
    layer = RecordLayer(tmp_path, meta_core, loopback, archive)
    yield layer
    layer.close()
