"""``run_semantics`` serves the Semantic Query Interface: the production
command, run as ``memory-semantics`` runs it, answers SPARQL over HTTP while
its loop derives, and what the loop derives reaches the answers
(REQ-01, REQ-02, REQ-08)."""

import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import pytest
from django.core.management import call_command
from django.db import connections

from semantics.declarations.events import STREAM
from tests.semantics_support import record
from tests.test_semantics_declarations_support import stream  # noqa: F401 - fixture
from tests.test_semantics_query_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, http, meta_core)

pytestmark = pytest.mark.django_db(transaction=True)

HEADER = '# {title}\n\n| Field | Value |\n| --- | --- |\n| Document ID | {identifier} |\n'
QUERY = 'SELECT ?id WHERE { ?d <urn:vertair:ontology:documentIdentifier> ?id } ORDER BY ?id'


def _free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def _until(predicate, timeout=30.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = predicate()
        if found:
            return found
        time.sleep(0.1)
    raise AssertionError('timed out')


def test_run_semantics_serves_queries_while_it_derives(tmp_path, settings, meta_core, stream):
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'store')
    settings.MEMORY_SEMANTICS_FOLLOW_SECONDS = 0.2
    first = meta_core.upload('Feature Specification')
    record(first, HEADER.format(title='First', identifier='RUN-1'))
    port = _free_port()
    url = f'http://127.0.0.1:{port}/sparql'
    failures = []

    def run():
        try:
            call_command('run_semantics', '--max-seconds', '20', '--port', str(port))
        except Exception as err:  # noqa: BLE001 - reported below
            failures.append(err)
        finally:
            connections.close_all()     # this thread's, as the process's would end with it

    command = threading.Thread(target=run)
    command.start()

    def answered(expected):
        try:
            response = http(f'{url}?' + urllib.parse.urlencode({'query': QUERY}), timeout=5)
        except (urllib.error.URLError, ConnectionError):
            return None
        if response.status != 200 or response.headers['Vertair-Incomplete'] != 'false':
            return None
        ids = [b['id']['value'] for b in response.json['results']['bindings']]
        return response if ids == expected else None

    _until(lambda: answered(['RUN-1']))
    # A document typed in Core and extracted while it serves is derived by the
    # loop and answered.
    second = meta_core.upload('Feature Specification')
    stream.xadd(STREAM, meta_core.metadata_event(second))
    record(second, HEADER.format(title='Second', identifier='RUN-2'))
    _until(lambda: answered(['RUN-1', 'RUN-2']))
    # And the process's endpoint refuses an update by the update operation.
    refused = http(url, method='POST', body=b'DELETE WHERE { ?s ?p ?o }', content_type='application/sparql-update')
    assert refused.status == 403
    assert answered(['RUN-1', 'RUN-2'])

    command.join(timeout=60)
    assert not command.is_alive() and failures == []
    with pytest.raises((urllib.error.URLError, ConnectionError)):
        urllib.request.urlopen(f'{url}?query=ASK%7B%7D', timeout=2)
