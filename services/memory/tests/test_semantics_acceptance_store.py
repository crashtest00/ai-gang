"""Ontology Profile's acceptance checks on the derived store, end to end:
REQ-06 (rebuildable), REQ-07 (derivation lag is visible; re-resolution;
catch-up) and REQ-08 (nothing leaves the deployment).

REQ-06's capture (build brief I-107) is the documented queries' results
*and* every served statement, as a ``CONSTRUCT`` and as a ``SELECT`` with its
category, inferring rule and source reference, so a rebuild that loses an
inferred, Dublin Core or SKOS statement fails.
"""

import gc
import json
import socket
import time

import pytest
from django.core.management import call_command
from pyoxigraph import RdfFormat, parse

from extraction.models import ExtractionRecord
from semantics import declarations
from tests.test_semantics_acceptance_support import (  # noqa: F401 - fixtures
    FRESHNESS_BOUND_SECONDS, PRD, SPECIFICATION, _production_cache_is_fresh, acc, acore, doc, ent, extractor,
    line_of, spec, spool_dir, stream_clean)
from tests.test_semantics_declarations_support import reset_core_cache
from tests.test_semantics_query_support import DOCUMENTED

pytestmark = pytest.mark.django_db(transaction=True)

AIG = 'urn:vertair:ontology:'
GRAPHS = 'FILTER(STRSTARTS(STR(?g), "urn:vertair:semantics:graph:"))'

EVERY_STATEMENT = f'''SELECT ?s ?p ?o ?category ?inferredBy ?artifact ?updated ?sha ?start ?end ?coreRecord WHERE {{
  GRAPH ?g {{ ?s ?p ?o }} {GRAPHS} ?g aig:category ?category .
  OPTIONAL {{ ?g aig:inferredBy ?inferredBy }}
  OPTIONAL {{ ?g aig:sourceReference ?r . ?r aig:artifactId ?artifact .
    OPTIONAL {{ ?r aig:sourceUpdatedAt ?updated }} OPTIONAL {{ ?r aig:sourceSha256 ?sha }}
    OPTIONAL {{ ?r aig:lineStart ?start }} OPTIONAL {{ ?r aig:lineEnd ?end }}
    OPTIONAL {{ ?r aig:coreRecord ?coreRecord }} }}
}}'''
CONSTRUCT_STATEMENTS = f'CONSTRUCT {{ ?s ?p ?o }} WHERE {{ GRAPH ?g {{ ?s ?p ?o }} {GRAPHS} }}'
CONSTRUCT_PROVENANCE = f'''CONSTRUCT {{ ?g ?mp ?mo . ?r ?rp ?ro }} WHERE {{
  {{ SELECT DISTINCT ?g WHERE {{ GRAPH ?g {{ ?s ?p ?o }} {GRAPHS} }} }}
  ?g ?mp ?mo . OPTIONAL {{ ?g aig:sourceReference ?r . ?r ?rp ?ro }} }}'''


def key(rows):
    return sorted(json.dumps(r, sort_keys=True) for r in rows)


def triples(layer, query):
    reply = layer.sparql('PREFIX aig: <urn:vertair:ontology:>\n' + query)
    assert reply.status == 200, reply.body
    return {(str(t.subject), str(t.predicate), str(t.object))
            for t in parse(reply.body, format=RdfFormat.TURTLE)}


def capture(layer, entities) -> dict:
    """What a person can read from the store: each documented query over
    each entity, and every served statement with its category and sources."""
    taken = {f'{name}:{entity}': key(layer.run(name, entity)) for name in DOCUMENTED for entity in entities}
    taken['untyped'] = key(layer.run('untyped'))
    taken['select'] = key(layer.rows(EVERY_STATEMENT))
    taken['construct'] = sorted(triples(layer, CONSTRUCT_STATEMENTS))
    taken['provenance'] = sorted(triples(layer, CONSTRUCT_PROVENANCE))
    taken['diagnostics'] = key(layer.run('check'))
    return taken


def inputs(core) -> dict:
    """The rebuild's inputs, as they stand: V6's extraction records and
    Core's records and bytes."""
    return {
        'extraction': sorted(json.dumps({k: str(v) for k, v in row.items()}, sort_keys=True)
                             for row in ExtractionRecord.objects.values()),
        'core': {i: (core.record(i), core.artifacts[i]['content']) for i in sorted(core.artifacts)},
        'types': list(core.types),
    }


CORPUS = {
    'prd': (PRD, spec('PRD-ROOT', 'Root PRD', '## 1. Goals\n\n### GOAL-01 — One store\nScope: `services/alpha/store.py`'
                                              ' and `services/alpha/api.py`.\n')),
    'a': (SPECIFICATION, spec('FEATURE-A', 'Feature A', '## REQ-01 — Cited\nScope: `services/alpha/store.py` and '
                                                        '`services/alpha/api.py`.\n- **GOAL-02** — A goal\n')),
    'b': (SPECIFICATION, spec('FEATURE-B', 'Feature B', '## REQ-01 — Cites A\nSee FEATURE-A#REQ-01 and '
                                                        'FEATURE-A#REQ-09 and FEATURE-GONE#REQ-01.\n'
                                                        'Scope: `services/alpha/store.py` and `services/alpha/api.py`.\n')),
    'old': (SPECIFICATION, spec('FEATURE-OLD', 'Feature Old', '## REQ-01 — Replaced\n')),
    'twin1': ('Build Brief', spec('BRIEF-TWIN', 'Twin one')),
    'twin2': ('Build Brief', spec('BRIEF-TWIN', 'Twin two')),
    'untyped': (None, '# Notes\n\nNo type.\n'),
}


def load_corpus(layer, core):
    ids = {name: layer.upload(text, doc_type) for name, (doc_type, text) in CORPUS.items()}
    assert core.call(ids['b'], supersedes=[ids['old']])[0] == 200
    layer.settle()
    return ids


# --- REQ-06: the derived store is rebuildable ---------------------------------------------------

def test_req_06_dropping_the_store_and_rebuilding_restores_every_statement_and_diagnostic(acc, acore, settings):
    ids = load_corpus(acc, acore)
    entities = ['FEATURE-A', 'FEATURE-A#REQ-01', 'FEATURE-B#REQ-01', 'PRD-ROOT#GOAL-01', 'FEATURE-OLD',
                'BRIEF-TWIN', ent(ids['b'], 'REQ-01'), doc(ids['b'])]
    before = capture(acc, entities)
    inputs_before = inputs(acore)

    # The capture is not vacuous: it holds inferred, Dublin Core, SKOS and diagnostic statements.
    selected = [json.loads(row) for row in before['select']]
    assert any(r.get('inferredBy') for r in selected)
    predicates = {r['p'] for r in selected}
    assert {'http://purl.org/dc/terms/references', 'http://purl.org/dc/terms/replaces',
            'http://purl.org/dc/terms/identifier', 'http://purl.org/dc/terms/type',
            'http://www.w3.org/2004/02/skos/core#prefLabel', AIG + 'supersededBy', AIG + 'cites'} <= predicates
    codes = {json.loads(r)['code'] for r in before['diagnostics']}
    assert {'duplicate-document-id', 'unresolved-reference'} <= codes
    assert all(r.get('artifact') is not None for r in selected if r['category'] == AIG + 'DerivedFact')
    assert ('urn:vertair:ontology:Document' in {r['o'] for r in selected if r['s'] == doc(ids['untyped'])}) is False

    # Drop the store (its volume's contents), and rebuild it as ``rebuild_semantics`` does in a new process.
    acc.drop_store()
    reset_core_cache()
    settings.MEMORY_SEMANTICS_STORE = str(acc.store_path)
    out = []
    call_command('rebuild_semantics', stdout=type('W', (), {'write': lambda self, s: out.append(s)})())
    assert json.loads(out[0])['derived'] > 0
    gc.collect()
    acc.start()
    after = capture(acc, entities)

    for name in before:
        assert after[name] == before[name], name
    assert inputs(acore) == inputs_before       # no extraction record, file or Core record changed


def test_req_06_a_status_belongs_to_core_alone_and_is_not_in_the_store(acc, acore):
    artifact = acc.upload(CORPUS['a'][1], SPECIFICATION)
    assert acore.call(artifact, status='Draft')[0] == 200
    acc.settle()
    held = {r['o'] for r in acc.rows(EVERY_STATEMENT)} | {r['p'] for r in acc.rows(EVERY_STATEMENT)}
    assert 'Draft' not in held and not any('status' in v.lower() for v in held if v.startswith('urn:vertair'))


# --- REQ-07: derivation lag is visible --------------------------------------------------------------

def test_req_07_an_uploaded_and_typed_document_is_queryable_within_the_bound_and_so_is_a_retype(acc, acore):
    started = time.monotonic()
    artifact = acc.upload(CORPUS['a'][1], SPECIFICATION)
    acc.settle()
    assert time.monotonic() - started < FRESHNESS_BOUND_SECONDS
    assert [r['v'] for r in acc.rows(f'SELECT ?v WHERE {{ <{doc(artifact)}> aig:documentIdentifier ?v }}')] == [
        'FEATURE-A']
    assert acc.ask(f'ASK {{ <{doc(artifact)}> dcterms:type <urn:vertair:documentType:Feature%20Specification> }}')

    started = time.monotonic()
    acore.type_as(artifact, 'Build Brief')
    acc.settle()
    assert time.monotonic() - started < FRESHNESS_BOUND_SECONDS
    assert acc.ask(f'ASK {{ <{doc(artifact)}> dcterms:type <urn:vertair:documentType:Build%20Brief> }}')
    assert not acc.ask(f'ASK {{ <{doc(artifact)}> dcterms:type <urn:vertair:documentType:Feature%20Specification> }}')
    assert not acc.ask(f'ASK {{ <{doc(artifact)}> a aig:SpecificationDocument }}')


def test_req_07_a_new_type_row_is_queryable_within_the_bound_and_a_document_can_take_it(acc, acore):
    artifact = acc.upload(CORPUS['a'][1], None)
    acc.settle()
    acore.add_type('Runbook', 'TEMPLATE-RUNBOOK.md', False)
    acore.type_as(artifact, 'Runbook')
    started = time.monotonic()
    acc.settle()
    assert time.monotonic() - started < FRESHNESS_BOUND_SECONDS
    assert acc.rows('SELECT ?label WHERE { <urn:vertair:documentType:Runbook> skos:prefLabel ?label }') == [
        {'label': 'Runbook'}]
    assert acc.ask(f'ASK {{ <{doc(artifact)}> dcterms:type <urn:vertair:documentType:Runbook> }}')
    assert acore.call(artifact, status='Draft')[0] == 400    # not a specification type: no status


def test_req_07_lag_is_observable_while_derivation_is_behind_and_clears_when_it_runs(acc, acore):
    first = acc.upload(CORPUS['a'][1], SPECIFICATION)
    acc.settle()
    assert acc.sparql('ASK { ?s ?p ?o }').incomplete is False

    # Derivation stops (the loop does not step); documents arrive, a type changes, Core's notifications are read.
    second = acc.upload(CORPUS['b'][1], SPECIFICATION)
    acore.type_as(first, 'Build Brief')
    acc.follow()
    reply = acc.sparql('ASK { ?s ?p ?o }')
    assert reply.incomplete is True
    status = acc.semantics.status()
    assert status['incomplete'] and status['behind'].get('extraction', 0) >= 1 and status['behind'].get('core-metadata')
    # The old state is still what is served, flagged as possibly incomplete.
    assert acc.ask(f'ASK {{ <{doc(first)}> dcterms:type <urn:vertair:documentType:Feature%20Specification> }}')

    acc.settle()
    assert acc.sparql('ASK { ?s ?p ?o }').incomplete is False
    assert acc.ask(f'ASK {{ <{doc(second)}> aig:documentIdentifier "FEATURE-B" }}')
    assert acc.ask(f'ASK {{ <{doc(first)}> dcterms:type <urn:vertair:documentType:Build%20Brief> }}')


def test_req_07_after_downtime_the_backlog_is_derived_without_loss_even_for_a_missed_notification(
        acc, acore, stream_clean):
    first = acc.upload(CORPUS['a'][1], SPECIFICATION)
    old = acc.upload(CORPUS['old'][1], SPECIFICATION)
    acc.settle()

    acc.stop()          # memory-semantics is down
    reset_core_cache()
    second = acc.upload(CORPUS['b'][1], SPECIFICATION)
    assert acore.call(second, supersedes=[old])[0] == 200
    acore.type_as(first, 'Test Plan')
    stream_clean.delete('vertair:artifacts:events')      # a notification that was never read
    acc.reupload(old, spec('FEATURE-OLD', 'Feature Old, retitled', '## REQ-01 — Replaced\n'))

    from semantics.declarations.events import MetadataConsumer
    from tests.extraction_support import REDIS_TEST_URL
    acc.consumer = MetadataConsumer(declarations.CORE, REDIS_TEST_URL, 'acceptance')
    acc.consumer.ensure_group()
    acc.cache.catch_up()          # run_semantics reads Core whole before it opens the store
    acc.start()
    reply = acc.sparql('ASK { ?s ?p ?o }')
    assert reply.incomplete is True                     # the lag is observable before the backlog is derived
    acc.settle()
    assert acc.sparql('ASK { ?s ?p ?o }').incomplete is False
    assert acc.ask(f'ASK {{ <{doc(first)}> dcterms:type <urn:vertair:documentType:Test%20Plan> }}')
    assert acc.ask(f'ASK {{ <{doc(second)}> aig:supersedes <{doc(old)}> }}')
    assert acc.ask(f'ASK {{ <{doc(old)}> aig:title "Feature Old, retitled" }}')
    assert acc.ask(f'ASK {{ <{doc(second)}> aig:documentIdentifier "FEATURE-B" }}')
    caught_up = {tuple(sorted(r.items())) for r in acc.rows(EVERY_STATEMENT)}
    acc.semantics.rebuild()
    acc.endpoint.sync()
    assert {tuple(sorted(r.items())) for r in acc.rows(EVERY_STATEMENT)} == caught_up


def test_req_07_a_reference_is_re_resolved_in_the_step_another_document_changes_what_it_resolves_through(acc, acore):
    citing_text = spec('FEATURE-B', 'Feature B', '## REQ-01 — Cites A\nSee FEATURE-A#REQ-01 for it.\n')
    citing = acc.upload(citing_text)
    acc.settle()
    assert not acc.ask('ASK { ?s aig:cites ?o }')           # the cited document is not in the library yet
    cited = acc.upload(spec('FEATURE-A', 'Feature A', '## REQ-02 — Another section\n'))
    acc.settle()
    # The document exists but has no REQ-01: a diagnostic, no relation.
    assert any(r['code'] == 'unresolved-reference' and r['artifact'] == citing for r in acc.run('check'))
    assert not acc.ask('ASK { ?s aig:cites ?o }')

    acc.reupload(cited, spec('FEATURE-A', 'Feature A', '## REQ-01 — Cited\n'))
    acc.settle()    # one step: the relation, what it entails, and no diagnostic
    assert acc.ask(f'ASK {{ <{ent(citing, "REQ-01")}> aig:cites <{ent(cited, "REQ-01")}> }}')
    assert acc.ask(f'ASK {{ <{ent(citing, "REQ-01")}> dcterms:references <{ent(cited, "REQ-01")}> }}')
    assert not [r for r in acc.run('check') if r['code'] == 'unresolved-reference']
    snapshot = {tuple(sorted(r.items())) for r in acc.rows(EVERY_STATEMENT)}

    # The identifier it resolved through is renumbered away: the relation, its entailment and its diagnostic follow.
    acc.reupload(cited, spec('FEATURE-A', 'Feature A', '## REQ-02 — Renumbered\n'))
    acc.settle()
    assert not acc.ask('ASK { ?s aig:cites ?o }') and not acc.ask('ASK { ?s dcterms:references ?o }')
    assert any(r['code'] == 'unresolved-reference' and r['artifact'] == citing for r in acc.run('check'))
    changed = {tuple(sorted(r.items())) for r in acc.rows(EVERY_STATEMENT)}
    assert changed != snapshot
    acc.semantics.rebuild()     # the store holds what a rebuild over the same inputs holds
    acc.endpoint.sync()
    assert {tuple(sorted(r.items())) for r in acc.rows(EVERY_STATEMENT)} == changed


def test_req_07_nothing_is_re_derived_on_a_schedule_or_at_query_time(acc, acore):
    acc.upload(CORPUS['a'][1], SPECIFICATION)
    acc.settle()
    last = dict(acc.semantics.last_step)
    reads = ExtractionRecord.objects.count()
    for name in ('get', 'cites', 'check', 'untyped'):
        acc.run(name, 'FEATURE-A#REQ-01' if name in ('get', 'cites') else None)
    time.sleep(1)
    assert acc.semantics.last_step == last and ExtractionRecord.objects.count() == reads


# --- REQ-08: derivation runs inside the deployment -------------------------------------------------------

def test_req_08_a_full_rebuild_and_the_documented_queries_open_no_connection_outside_the_deployment(
        acc, acore, monkeypatch):
    ids = load_corpus(acc, acore)
    core_port = int(acore.url.rsplit(':', 1)[1])
    endpoint_port = acc.endpoint.port
    connections = []
    real = socket.socket.connect

    def watch(self, address):
        connections.append(address)
        return real(self, address)

    monkeypatch.setattr(socket.socket, 'connect', watch)
    monkeypatch.setattr(socket.socket, 'connect_ex', lambda self, address: connections.append(address) or 0)
    created = socket.create_connection

    def watch_create(address, *args, **kwargs):
        connections.append(address)
        return created(address, *args, **kwargs)

    monkeypatch.setattr(socket, 'create_connection', watch_create)

    reset_core_cache()
    acc.semantics.rebuild()                       # a full rebuild: reads Core, derives, infers, validates
    acc.endpoint.sync()
    for name in DOCUMENTED:
        acc.run(name, 'FEATURE-A#REQ-01')
    assert connections
    # Every connection is to this deployment: Core (its own read surface) or the query endpoint.
    for host, port in connections:
        assert host == '127.0.0.1' and port in (core_port, endpoint_port), (host, port)
    assert ids
