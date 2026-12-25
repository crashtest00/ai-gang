"""Semantic Retrieval REQ-08 (the setting, and off is V6), REQ-09 (a semantic
failure degrades to V6 and says so), REQ-10 (relations reach project passages
only), REQ-11 (derived and rebuildable) and REQ-13's degraded selection,
through the real route, interface and index
(tests/test_semantic_retrieval_support.py).

Comparing with Source ``v7.0.0`` itself, and capturing traffic and egress,
are the live campaign's: here, off is V6's own code path (``ranking.rank``,
which V6's suite runs with the setting off), and "no request" is read from
the interface's own record of every request it answers."""

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from django.apps import apps
from django.core.management import call_command

from retrieval.models import QueryLog
from semantics.models import SemanticQuery
from tests.index_support import commit_all
from tests.semantics_support import close
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, answered, archive_api, ask, checkout, core, corpus, deployment, fixture_text, layer,
    meta_core, off, redis_client, related_units, unit_lines)

pytestmark = pytest.mark.django_db(transaction=True)

QUESTION = 'Who is invoiced when a trailer is sent to the standby lane?'
# The keys a v7.0.0 response and passage hold (services/memory/retrieval/service.py at v7.0.0).
V700_KEYS = {'question', 'scope', 'scopesSearched', 'passages', 'withheld', 'incomplete', 'incompleteReasons',
             'nothingRelevant', 'statusUnavailable', 'notice', 'queryId'}
V700_PASSAGE_KEYS = {'unitId', 'rank', 'score', 'text', 'class', 'scope', 'reference', 'source', 'writtenAt',
                     'ageSeconds', 'writtenAtKnown', 'derived', 'authoritative', 'sourceStatus'}


def _ranked(body):
    return [(p['unitId'], p['rank'], p['score']) for p in body['passages']]


def _v6(client, settings, question, **fields):
    settings.MEMORY_SEMANTIC_SELECTION = 'off'
    body = answered(client, question, **fields)
    settings.MEMORY_SEMANTIC_SELECTION = 'on'
    return body


# --- REQ-08 ----------------------------------------------------------------------------------

def test_req08_off_holds_v700s_keys_sends_the_interface_nothing_and_records_its_state(client, layer, corpus, settings):
    off(settings)
    asked = SemanticQuery.objects.count()
    body = answered(client, QUESTION, workItemId=corpus['W'])
    assert set(body) == V700_KEYS
    assert body['passages'] and all(set(p) == V700_PASSAGE_KEYS for p in body['passages'])
    assert SemanticQuery.objects.count() == asked                 # the interface records every request it gets
    logged = QueryLog.objects.get(pk=body['queryId'])
    assert logged.parameters['semanticSelection'] == 'off' and logged.parameters['workItemId'] == corpus['W']
    # workItemId is still validated with the setting off.
    status, refused = ask(client, QUESTION, workItemId='not-an-id')
    assert status == 400 and 'workItemId' in refused['error']
    # Its passages are V6's: the same with and without workItemId.
    assert _ranked(answered(client, QUESTION)) == _ranked(body)


def test_req08_the_setting_is_on_by_default_and_refuses_any_other_value():
    root = Path(__file__).resolve().parents[1]
    env = {k: v for k, v in os.environ.items() if not k.startswith('MEMORY_SEMANTIC')}
    read = ('import django, os; os.environ["DJANGO_SETTINGS_MODULE"] = "memory.settings"; '
            'from django.conf import settings; '
            'print(settings.MEMORY_SEMANTIC_SELECTION, settings.MEMORY_SEMANTICS_URL, '
            'settings.MEMORY_SEMANTIC_TIME_LIMIT_SECONDS)')
    shown = subprocess.run([sys.executable, '-c', read], cwd=root, env=env, capture_output=True, text=True, check=True)
    assert shown.stdout.split() == ['on', 'http://semantics:9300', '3']
    for value in ('off', 'degraded'):
        shown = subprocess.run([sys.executable, '-c', read], cwd=root, env={**env, 'MEMORY_SEMANTIC_SELECTION': value},
                               capture_output=True, text=True, check=True)
        assert shown.stdout.split()[0] == value
    refused = subprocess.run([sys.executable, '-c', read], cwd=root,
                             env={**env, 'MEMORY_SEMANTIC_SELECTION': 'sometimes'}, capture_output=True, text=True)
    assert refused.returncode != 0 and 'MEMORY_SEMANTIC_SELECTION' in refused.stderr


# --- REQ-09 ----------------------------------------------------------------------------------

class _Interface:
    """A stand-in for memory-semantics on a real port: it accepts and then
    answers as ``respond`` says (sleeping first, or an error status)."""

    def __init__(self, status=200, body=b'{}', delay=0.0):
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get('Content-Length') or 0))
                time.sleep(outer.delay)
                try:
                    self.send_response(outer.status)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', str(len(outer.body)))
                    self.send_header('Vertair-Query-Record', '77')
                    self.end_headers()
                    self.wfile.write(outer.body)
                except OSError:
                    pass

        self.status, self.body, self.delay = status, body, delay
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.url = f'http://127.0.0.1:{self.server.server_address[1]}'
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


def _degraded_as_v6(body, v6, reason):
    assert _ranked(body) == _ranked(v6)
    assert all(p['selectedBy'] == ['text'] for p in body['passages'])
    assert body['incomplete'] is True and any(reason in r for r in body['incompleteReasons']), body['incompleteReasons']
    assert body['semantic']['used'] is False


def test_req09_an_unreachable_failing_or_bounded_interface_answers_from_v6_and_says_so(client, layer, corpus, settings):
    W = corpus['W']
    v6 = _v6(client, settings, QUESTION, workItemId=W)
    settings.MEMORY_SEMANTICS_URL = 'http://127.0.0.1:9'            # memory-semantics stopped: nothing listens
    _degraded_as_v6(answered(client, QUESTION, workItemId=W), v6, 'could not be reached')
    for status, body, reason in ((500, b'{"error": "boom"}', 'answered 500'),
                                 (422, b'{"error": "stopped", "bound": "time", "limit": 10}', 'reached its time bound'),
                                 (200, b'not json', 'not SPARQL JSON')):
        stand_in = _Interface(status, body)
        settings.MEMORY_SEMANTICS_URL = stand_in.url
        try:
            answer = answered(client, QUESTION, workItemId=W)
        finally:
            stand_in.stop()
        _degraded_as_v6(answer, v6, reason)
        if status != 200:
            assert answer['semantic']['queryRecords'] == [77]


def test_req09_an_interface_past_the_time_limit_answers_within_the_limit_plus_v6s_ranking(
        client, layer, corpus, settings):
    W = corpus['W']
    started = time.monotonic()
    v6 = _v6(client, settings, QUESTION, workItemId=W)
    v6_seconds = time.monotonic() - started
    settings.MEMORY_SEMANTIC_TIME_LIMIT_SECONDS = 1
    paused = _Interface(delay=6)                                   # memory-semantics paused past the limit
    settings.MEMORY_SEMANTICS_URL = paused.url
    try:
        started = time.monotonic()
        body = answered(client, QUESTION, workItemId=W)
        elapsed = time.monotonic() - started
    finally:
        paused.stop()
    _degraded_as_v6(body, v6, 'did not answer within 1 seconds')
    assert elapsed < 1 + v6_seconds + 2, (elapsed, v6_seconds)


def test_req09_a_layer_that_has_not_followed_a_change_is_reported_while_its_answer_is_used(client, layer, corpus):
    W = corpus['W']
    assert not any('may be incomplete' in r for r in answered(client, QUESTION, workItemId=W)['incompleteReasons'])
    # A cited document changes; derivation is paused, while the interface answers.
    layer.reupload(corpus['beta'], fixture_text('beta.md').replace('Nightly counts', 'Nightly pallet counts'))
    body = answered(client, QUESTION, workItemId=W)
    assert body['semantic']['used'] is True and related_units(body)
    assert body['incomplete'] is True
    assert any('the semantic layer reports that its results may be incomplete' in r for r in body['incompleteReasons'])


def test_req09_the_routes_latency_with_the_layer_on_is_below_scrummasters_ten_seconds(client, layer, corpus):
    W = corpus['W']
    questions = [(QUESTION, {}), (QUESTION, {'workItemId': W}), ('What does FEATURE-ALPHA#REQ-04 require?', {}),
                 ('Where do trailers wait when they are late?', {'workItemId': W}),
                 ('How are disputes about late fees settled?', {}), ('Who keeps the gate log?', {'workItemId': W})]
    times = []
    for question, fields in questions * 3:
        started = time.monotonic()
        body = answered(client, question, **fields)
        times.append(time.monotonic() - started)
        assert body['semantic']['used'] is True
    times.sort()
    p95 = times[max(0, int(round(0.95 * len(times))) - 1)]
    print(f'REQ-09 latency with the layer on: p95 {p95:.3f} s over {len(times)} requests, max {times[-1]:.3f} s')
    assert p95 < 10


def test_with_the_layer_on_a_missing_embedding_model_answers_from_full_text_flagged_incomplete(
        client, layer, corpus, settings, tmp_path):
    """V6's row 36 (Knowledge Retrieval REQ-07) on the production default:
    the route's model-unavailable branch with the setting ``on`` ranks by full
    text alone, still selects through relations, and says it is incomplete."""
    from index import embedding
    fields = {'workItemId': corpus['W'], 'limit': 50}
    settings.MEMORY_EMBED_MODEL_DIR = str(tmp_path / 'no-model')
    embedding._loaded.clear()
    v6_full_text = {p['unitId'] for p in _v6(client, settings, QUESTION, **fields)['passages']}
    body = answered(client, QUESTION, **fields)
    assert settings.MEMORY_SEMANTIC_SELECTION == 'on' and body['semantic']['used'] is True
    by_text = {p['unitId'] for p in body['passages'] if 'text' in p['selectedBy']}
    assert by_text and by_text <= v6_full_text       # full text only: no passage the embedding ranking found
    assert related_units(body)                       # the relation ranking still joins
    assert body['incomplete'] is True and body['nothingRelevant'] is False
    assert 'embedding model unavailable' in body['incompleteReasons']
    assert QueryLog.objects.get(pk=body['queryId']).index_incomplete is True


# --- REQ-10 ----------------------------------------------------------------------------------

def test_req10_relations_reach_project_passages_only_and_platform_reads_no_relation(
        client, layer, corpus, checkout, settings):
    # A platform document whose Document ID matches a project document's identifier.
    platform = checkout / 'docs' / 'features'
    platform.mkdir(parents=True)
    (platform / 'alpha.md').write_text(fixture_text('alpha.md').replace('Alpha Yard', 'Alpha Yard (platform)'))
    commit_all(checkout)
    layer.settle()
    question = 'What does FEATURE-ALPHA say about the standby lane?'
    v6 = _v6(client, settings, question, limit=50)
    body = answered(client, question, limit=50)
    assert [p for p in body['passages'] if p['scope'] == 'platform'], 'the platform document is not retrieved'
    assert body['semantic']['used'] is True and related_units(body)
    for passage in body['passages']:
        if passage['scope'] == 'platform':
            assert passage['selectedBy'] == ['text']
            assert passage['score'] == next(p['score'] for p in v6['passages'] if p['unitId'] == passage['unitId'])
    assert all(p['scope'] == 'project' for p in body['passages'] if p['unitId'] in related_units(body))

    asked = SemanticQuery.objects.count()
    declared = _v6(client, settings, question, scope='platform', workItemId=corpus['W'])
    body = answered(client, question, scope='platform', workItemId=corpus['W'])
    assert SemanticQuery.objects.count() == asked
    assert _ranked(body) == _ranked(declared) and body['passages']
    assert all(p['selectedBy'] == ['text'] for p in body['passages'])
    assert body['semantic'] == {'used': False, 'seeds': [], 'unresolvedSeeds': [], 'queryRecords': []}


# --- REQ-11 ----------------------------------------------------------------------------------

def test_req11_selection_keeps_no_state_of_its_own():
    assert [m.__name__ for m in apps.get_app_config('retrieval').get_models()] == [
        'QueryLog', 'MemoryCredential']
    migrations = Path(__file__).resolve().parents[1] / 'retrieval' / 'migrations'
    assert sorted(p.name for p in migrations.glob('0*.py')) == [
        '0001_initial.py', '0002_callers_and_credentials.py']


def test_req11_the_interface_is_reached_directly_never_through_a_proxy_the_environment_names(
        client, layer, corpus, monkeypatch):
    for name in ('http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'):
        monkeypatch.setenv(name, 'http://127.0.0.1:9')            # a proxy that would refuse, were it used
    monkeypatch.delenv('no_proxy', raising=False)
    monkeypatch.delenv('NO_PROXY', raising=False)
    body = answered(client, QUESTION, workItemId=corpus['W'])
    assert body['semantic']['used'] is True and related_units(body)


def _by_source(body):
    """Each passage by its source reference, with its paths: unit ids change
    when the index is rebuilt; references and paths do not."""
    return [(p['class'], json.dumps(p['reference'], sort_keys=True), json.dumps(p['selectedBy'], sort_keys=True))
            for p in body['passages']]


def test_req11_dropping_and_rebuilding_the_store_and_the_index_restores_identical_selections(
        client, layer, corpus, settings):
    W = corpus['W']
    asked = [(QUESTION, {}), (QUESTION, {'workItemId': W}), ('What does FEATURE-ALPHA#REQ-04 require?', {})]
    before = [_by_source(answered(client, q, **f)) for q, f in asked]
    assert any(any('steps' in reasons for _, _, reasons in found) for found in before)
    # Drop the semantic store and rebuild it from its inputs; drop and rebuild the index.
    layer.endpoint.close()
    close(layer.semantics)
    shutil.rmtree(layer.path)
    layer.open()
    settings.MEMORY_SEMANTICS_URL = layer.url
    layer.settle(index=False)
    call_command('rebuild_index')
    after = [_by_source(answered(client, q, **f)) for q, f in asked]
    assert after == before


# --- REQ-13's degraded selection ----------------------------------------------------------------

def test_the_degraded_selection_seeds_from_random_entities_the_same_for_the_same_request(client, layer, corpus,
                                                                                          settings):
    settings.MEMORY_SEMANTIC_SELECTION = 'degraded'
    asked = [(QUESTION, {'workItemId': corpus['W']}), ('Who keeps the gate log?', {'workItemId': corpus['W']}),
             ('What does FEATURE-ALPHA#REQ-04 require?', {}), ('How are late fees disputed?', {})]
    seeded = []
    for question, fields in asked:
        first = answered(client, question, **fields)
        again = answered(client, question, **fields)
        seeds = first['semantic']['seeds']
        assert {s['from'] for s in seeds} <= {'random'}            # never the work item, an identifier or V6's
        assert first['semantic']['unresolvedSeeds'] == []        # a valid work item id is not unresolved
        assert seeds == again['semantic']['seeds'] and _ranked(first) == _ranked(again)
        assert QueryLog.objects.get(pk=first['queryId']).parameters['semanticSelection'] == 'degraded'
        seeded += seeds
    assert seeded, 'no random draw seeded anything'
