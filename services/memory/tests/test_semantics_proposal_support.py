"""Shared fixtures for the proposal call's tests (test_semantics_proposal_*.py).

``ProposerStub`` stands in for ``memory-proposer``: one loopback server that
answers the status reporter's ``GET /status`` and the runtime's
``POST /v1/chat/completions`` as llama.cpp's server and ``proposer/reporter.py``
do, and keeps each request it was sent. The suite points Memory's
``MEMORY_PROPOSER_URL`` and ``MEMORY_PROPOSER_STATUS_URL`` at it
(settings, build brief I-11); nothing else in the call is replaced.

``ProposalLayer`` is the assertions' layer (memory-semantics as it runs, every
call through the endpoint's real routes over HTTP, as Core relays them) with
the proposal call and its reads added. Its Core answers a work item's
``display_name`` and ``description``, the two fields a work item source is
read from.
"""

from __future__ import annotations

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
import redis

from semantics.models import ProposalRun
from tests.extraction_support import REDIS_TEST_URL
from tests.test_semantics_assertions_support import (  # noqa: F401 - re-exported
    PERSON, SECRET, AssertionLayer, ReadingCore, entity_iri, evidence)
from tests.test_semantics_records_support import (  # noqa: F401 - fixtures
    STREAM, LoopbackArchive, _production_cache_is_fresh, meta_core)

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'proposal'
RETENTION, EXPORT = 'retention.md', 'export.md'
MODEL = {'name': 'qwen3-4b-instruct-2507', 'license': 'Apache-2.0', 'publisher': 'a-publisher',
         'revision': 'a06e946bb6b655725eafa393f4a9745d460374c9', 'file': 'model-Q4_K_M.gguf',
         'sha256': '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597'}
RUNTIME = {'name': 'llama.cpp', 'version': 'v1.1.1', 'commit': '1579b02545274244eb159d204218d8dfab37baf0'}
DECODING = {'temperature': 0, 'seed': 1207, 'max_tokens': 1024, 'context_size': 8192}
REQUIRED = 4_831_838_208


def fixture_document(name: str) -> str:
    return (FIXTURES / name).read_text()


def available() -> dict:
    return {'state': 'available', 'available': True, 'reason': None, 'error': None, 'model': MODEL,
            'runtime': RUNTIME, 'decoding': DECODING,
            'capacity': {'host_available_bytes': 9_000_000_000, 'container_limit_bytes': 8_000_000_000,
                         'available_bytes': 8_000_000_000, 'required_bytes': REQUIRED, 'sufficient': True}}


def insufficient_capacity() -> dict:
    return {**available(), 'state': 'unavailable', 'available': False, 'reason': 'insufficient-capacity',
            'capacity': {'host_available_bytes': 9_000_000_000, 'container_limit_bytes': 3_000_000_000,
                         'available_bytes': 3_000_000_000, 'required_bytes': REQUIRED, 'sufficient': False}}


def model_failed() -> dict:
    return {**available(), 'state': 'unavailable', 'available': False, 'reason': 'model-failed',
            'error': 'llama-server exited with status 1: error loading model'}


def candidate(text, about, *pieces) -> dict:
    return {'text': text, 'about': list(about), 'evidence': list(pieces)}


def piece(source, start, end, quote) -> dict:
    return {'source': source, 'start_line': start, 'end_line': end, 'quote': quote}


def answer(*candidates) -> str:
    return json.dumps({'candidates': list(candidates)})


# What a model that does well says about the two fixture documents.
RETENTION_PERIOD = candidate(
    'Sessions are kept for 90 days.', ['FEATURE-RETENTION#REQ-01'],
    piece(RETENTION, 17, 17, 'MUST keep every archived session for 90 days'))
SHARED_WINDOW = candidate(
    'Retention and the export window both count 90 days.',
    ['FEATURE-RETENTION#REQ-01', 'FEATURE-EXPORT#REQ-01'],
    piece(RETENTION, 17, 17, 'for 90 days after the session ends'),
    piece(EXPORT, 17, 17, 'ended in the last 90 days'))
LEGAL_HOLD = candidate(
    'Legal hold overrides deletion, and export includes held sessions.',
    ['FEATURE-RETENTION#REQ-03', 'FEATURE-EXPORT#REQ-03'],
    piece(RETENTION, 24, 25, 'MUST NOT be deleted while the hold is in force'),
    piece(EXPORT, 23, 24, 'MUST include every session under legal hold'))


class ProposerStub:
    """A stand-in for memory-proposer: ``status`` is what GET /status
    answers, ``output`` what a completion answers (a string, or a function of
    the request body returning one), ``delay`` how long it waits first."""

    def __init__(self):
        self.status = available()
        self.output = answer()
        self.delay = 0.0
        self.completion_status = 200
        self.completions: list[dict] = []
        self.status_reads = 0
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status, body):
                data = json.dumps(body).encode()
                try:
                    self.send_response(status)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass      # the caller gave up first

            def do_GET(self):  # noqa: N802
                if self.path == '/status':
                    outer.status_reads += 1
                    return self._send(200, outer.status)
                self._send(404, {'error': 'no route'})

            def do_POST(self):  # noqa: N802
                body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
                if self.path != '/v1/chat/completions':
                    return self._send(404, {'error': 'no route'})
                outer.completions.append(body)
                time.sleep(outer.delay)
                if outer.completion_status != 200:
                    return self._send(outer.completion_status, {'error': {'message': 'the runtime failed'}})
                content = outer.output(body) if callable(outer.output) else outer.output
                self._send(200, {'choices': [{'message': {'role': 'assistant', 'content': content},
                                              'finish_reason': 'stop'}]})

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.stopped = False

    def stop(self):
        if not self.stopped:
            self.stopped = True
            self.server.shutdown()
            self.server.server_close()


class ProposalCore(ReadingCore):
    """Core's work-item read with the two fields a proposal reads."""

    def __init__(self, meta_core):
        super().__init__(meta_core)
        self.text: dict[str, dict] = {}

    def set_text(self, work_item_id, display_name, description):
        with self.lock:
            self.text[work_item_id] = {'display_name': display_name, 'description': description}

    def _full(self, wi) -> dict:
        body = super()._full(wi)
        body.update(self.text.get(wi['id'], {'display_name': 'w', 'description': None}))
        return body


class ProposalLayer(AssertionLayer):
    stub: ProposerStub

    def propose(self, sources, **kwargs):
        return self.call('POST', '/proposals', {'sources': list(sources)}, **kwargs)

    def run_record(self, run_id):
        return self.call('GET', f'/proposals/{run_id}', secret=None, actor=None)

    def availability(self):
        return self.call('GET', '/proposal-availability', secret=None, actor=None)

    def upload_fixtures(self) -> tuple[str, str]:
        retention = self.upload(RETENTION, text=fixture_document(RETENTION))
        export = self.upload(EXPORT, text=fixture_document(EXPORT))
        self.settle()
        return retention, export


def source(artifact) -> dict:
    return {'artifactId': artifact}


@pytest.fixture
def stub():
    stub = ProposerStub()
    yield stub
    stub.stop()


@pytest.fixture
def player(tmp_path, meta_core, settings, stub):
    loopback = ProposalCore(meta_core)
    archive = LoopbackArchive()
    settings.MEMORY_CORE_URL = loopback.url
    settings.MEMORY_API_URL = archive.url
    settings.MEMORY_REDIS_URL = REDIS_TEST_URL
    settings.MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS = 0
    settings.ASSERTION_RELAY_SECRET = SECRET
    settings.MEMORY_PROPOSER_URL = stub.url
    settings.MEMORY_PROPOSER_STATUS_URL = stub.url + '/status'
    settings.MEMORY_PROPOSER_TIMEOUT_SECONDS = 30
    client = redis.Redis.from_url(REDIS_TEST_URL, decode_responses=True)
    client.delete(STREAM)
    layer = ProposalLayer(tmp_path, meta_core, loopback, archive)
    layer.stub = stub
    yield layer
    layer.close()
    client.delete(STREAM)
    archive.stop()
    loopback.stop()


def runs() -> list[ProposalRun]:
    return list(ProposalRun.objects.order_by('created_at', 'id'))
