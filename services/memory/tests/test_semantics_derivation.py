"""Ontology Profile REQ-02 through the HeaderDeriver test double (a unit check
of the driver's recognition plumbing, not REQ-02's acceptance, which is
tests/test_semantics_recognition_parsers.py through the production parsers),
REQ-06 (the rebuild), REQ-07
(derivation on a current extraction, replacement, re-resolution in one step,
catch-up from the extraction records, re-derivation when the shipped profile
changes, lag) and REQ-08 (nothing leaves the deployment).

Derivation is driven the way ``memory-semantics`` drives it: extraction
records written to Memory's database, the store opened by
``driver.open_store`` and advanced by ``Semantics.step``, which
``run_semantics`` loops over; the two commands are run too. Pausing
derivation is not calling ``step`` (build brief I-93).
"""

import gc
import json
import socket

import pytest
from django.core.management import CommandError, call_command
from pyoxigraph import Literal, NamedNode, Store

from extraction.models import OUTCOME_FAILED, ExtractionRecord
from semantics import profile
from semantics.vocabulary import AIG, INTERNAL_GRAPH
from tests.semantics_support import (AIG_CITES, AIG_IDENTIFIER, AIG_TITLE, BASE, PREFIXES, CitationResolver,
                                     HeaderDeriver, close, dataset, doc_iri, document, has, later, make_registry,
                                     new_id, open_semantics, record, select, statements, write_profile)
from semantics.derivation import Derivation, Registry
from tests.test_semantics_declarations_support import _production_cache_is_fresh, meta_core  # noqa: F401 - fixtures

pytestmark = pytest.mark.django_db

CITED_BY = NamedNode(AIG + 'citedBy')


def _profile(tmp_path, extra='', name='p'):
    return write_profile(tmp_path / name, base=BASE + extra)


def _records():
    return list(ExtractionRecord.objects.order_by('artifact_id').values())


# --- REQ-07: a current extraction is derived, and replaces the previous one ----

def test_a_current_extraction_is_derived_with_its_source_reference(tmp_path):
    artifact = new_id()
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), make_registry())
    record(artifact, document('A-ID', 'Doc A', '7.0'))
    assert semantics.step()['derived'] == 1
    store = semantics.store
    assert has(store, doc_iri(artifact), AIG_IDENTIFIER, Literal('A-ID'))
    rows = select(store, f'''
        PREFIX aig: <urn:vertair:ontology:>
        SELECT ?artifact ?updated ?sha ?start ?end ?category WHERE {{
          GRAPH ?g {{ {doc_iri(artifact)} aig:documentIdentifier "A-ID" }}
          ?g aig:category ?category ; aig:sourceReference ?r .
          ?r aig:artifactId ?artifact ; aig:sourceUpdatedAt ?updated ; aig:sourceSha256 ?sha ;
             aig:lineStart ?start ; aig:lineEnd ?end }}''')
    assert rows == [{'artifact': artifact, 'updated': '2026-12-01T09:00:00Z', 'sha': 'f' * 64, 'start': '5',
                     'end': '5', 'category': AIG + 'DerivedFact'}]


def test_a_new_extraction_replaces_what_the_previous_one_derived(tmp_path):
    artifact = new_id()
    record(artifact, document('OLD-ID', 'Old title'))
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), make_registry())
    record(artifact, document('NEW-ID', 'New title'), updated_at=later())
    assert semantics.step()['derived'] == 1
    store = semantics.store
    assert has(store, doc_iri(artifact), AIG_IDENTIFIER, Literal('NEW-ID'))
    assert not has(store, doc_iri(artifact), AIG_IDENTIFIER, Literal('OLD-ID'))
    assert not has(store, doc_iri(artifact), AIG_TITLE, Literal('Old title'))
    assert {s for s in statements(store) if 'OLD' in s[2] or 'Old' in s[2]} == set()


def test_a_failed_extraction_derives_nothing_and_withdraws_the_previous(tmp_path):
    artifact = new_id()
    record(artifact, document('A-ID', 'Doc A'))
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), make_registry())
    assert statements(semantics.store)
    record(artifact, '', updated_at=later(), outcome=OUTCOME_FAILED)
    semantics.step()
    assert statements(semantics.store) == set()


def test_nothing_is_derived_when_nothing_changed(tmp_path):
    record(new_id(), document('A-ID', 'Doc A'))
    registry = make_registry()
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), registry)
    deriver = registry.document_derivers[0]
    before, calls = dataset(semantics.store), list(deriver.calls)
    assert semantics.step() == {'derived': 0, 'removed': 0, 'failed': 0}
    assert dataset(semantics.store) == before and deriver.calls == calls


def test_a_change_in_a_derivers_context_re_derives_the_document(tmp_path):
    artifact = new_id()
    record(artifact, document('A-ID', 'Doc A'))

    class Typed(HeaderDeriver):
        """Derives only documents its context says are typed, as Document
        Declarations derives only what Core types."""
        name = 'typed'
        typed: set = set()

        def context(self, ids):
            return {i: 'typed' if i in self.typed else '' for i in ids}

        def derive(self, doc, loaded):
            return super().derive(doc, loaded) if doc.artifact_id in self.typed else Derivation()

    registry = Registry()
    deriver = Typed()
    registry.register_document_deriver(deriver)
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), registry)
    assert statements(semantics.store) == set()
    deriver.typed = {artifact}
    assert semantics.status()['behind'] == {'extraction': 1}
    assert semantics.step()['derived'] == 1
    assert has(semantics.store, doc_iri(artifact), AIG_IDENTIFIER, Literal('A-ID'))


# --- REQ-07: references through another document re-resolve in the same step -

def test_a_change_to_one_document_re_resolves_and_re_infers_the_others_in_the_same_step(tmp_path):
    a, b = new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    directory = _profile(tmp_path, 'aig:citedBy owl:inverseOf aig:cites .\n')
    semantics = open_semantics(tmp_path / 'store', directory, make_registry())
    assert has(semantics.store, doc_iri(b), AIG_CITES, doc_iri(a))

    # A's identifier changes: B's citation no longer resolves, and what it
    # entailed goes with it, in the step that derives A.
    record(a, document('A2-ID', 'Doc A'), updated_at=later())
    assert semantics.step()['derived'] == 1
    assert not has(semantics.store, doc_iri(b), AIG_CITES, doc_iri(a))
    assert not has(semantics.store, doc_iri(a), CITED_BY, doc_iri(b))
    after_change = dataset(semantics.store)

    # B is re-uploaded citing the new identifier: resolved again.
    record(b, document('B-ID', 'Doc B', cites=['A2-ID']), updated_at=later(2))
    semantics.step()
    assert has(semantics.store, doc_iri(a), CITED_BY, doc_iri(b))
    incremental = dataset(semantics.store)

    # What each step left is what a rebuild over the same inputs holds.
    semantics.rebuild()
    assert dataset(semantics.store) == incremental
    record(b, document('B-ID', 'Doc B', cites=['A-ID']), updated_at=later(3))
    semantics.step()
    assert statements(semantics.store) == {s for s in _statements(after_change)}


def _statements(quads):
    return {(s, p, o) for s, p, o, g in quads if g.startswith('<urn:vertair:semantics:graph:')}


# --- REQ-07: catch-up after downtime, and the lag -------------------------------

def test_catch_up_after_downtime_derives_the_backlog_without_loss(tmp_path):
    a, b, c = new_id(), new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    directory = _profile(tmp_path)
    semantics = open_semantics(tmp_path / 'store', directory, make_registry())
    close(semantics)

    # While memory-semantics is down: a new document, a re-upload, a failure.
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    record(a, document('A-ID', 'Doc A, retitled'), updated_at=later())
    record(c, '', outcome=OUTCOME_FAILED)

    semantics = open_semantics(tmp_path / 'store', directory, make_registry())
    status = semantics.status()
    assert status['incomplete'] is True
    assert status['behind'] == {'extraction': 3}
    assert status['reasons'] == ['extraction: 3 input(s) not derived yet']
    assert semantics.step()['derived'] == 3
    assert semantics.status()['incomplete'] is False
    assert has(semantics.store, doc_iri(a), AIG_TITLE, Literal('Doc A, retitled'))
    assert has(semantics.store, doc_iri(b), AIG_CITES, doc_iri(a))
    caught_up = dataset(semantics.store)
    semantics.rebuild()
    assert dataset(semantics.store) == caught_up


def test_lag_is_observable_while_derivation_is_paused_and_clears_when_it_runs(tmp_path):
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), make_registry())
    assert semantics.status()['incomplete'] is False
    for n in range(3):
        record(new_id(), document(f'D{n}-ID', f'Doc {n}'))
    status = semantics.status()
    assert status['incomplete'] is True and status['behind'] == {'extraction': 3}
    semantics.step()
    status = semantics.status()
    assert (status['incomplete'], status['reasons'], status['lastStep']['derived']) == (False, [], 3)


def test_a_failed_derivation_is_reported_and_holds_no_other_document_back(tmp_path):
    good, bad = new_id(), new_id()
    record(good, document('GOOD-ID', 'Good'))
    record(bad, document('BAD-ID', 'Bad'))

    class Breaks(HeaderDeriver):
        name = 'breaks'
        broken = True

        def derive(self, doc, loaded):
            if doc.artifact_id == bad and self.broken:
                raise ValueError('cannot read this one')
            return super().derive(doc, loaded)

    registry = Registry()
    deriver = Breaks()
    registry.register_document_deriver(deriver)
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), registry)
    assert has(semantics.store, doc_iri(good), AIG_IDENTIFIER, Literal('GOOD-ID'))
    status = semantics.status()
    assert status['incomplete'] is True
    assert status['failures'] == [{'input': f'extraction:{bad}', 'reason': 'ValueError: cannot read this one'}]
    assert status['behind'] == {}
    # Not retried until its input changes.
    assert semantics.step()['derived'] == 0
    record(bad, document('BAD-ID', 'Bad, fixed'), updated_at=later())
    deriver.broken = False
    assert semantics.step()['derived'] == 1
    assert semantics.status()['incomplete'] is False


def test_a_removed_input_removes_what_it_derived(tmp_path):
    artifact = new_id()
    record(artifact, document('A-ID', 'Doc A'))
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), make_registry())
    ExtractionRecord.objects.filter(artifact_id=artifact).delete()
    assert semantics.step()['removed'] == 1
    assert statements(semantics.store) == set()


# --- REQ-07: a changed profile re-derives everything (I-75) ---------------------

def test_a_changed_profile_re_derives_everything_when_memory_semantics_starts(tmp_path):
    a, b = new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path, name='v1'), make_registry())
    first_digest = semantics.profile_digest
    assert not has(semantics.store, doc_iri(a), CITED_BY, doc_iri(b))
    close(semantics)

    # A release ships a profile that declares citedBy; no input changed.
    v2 = _profile(tmp_path, 'aig:citedBy owl:inverseOf aig:cites .\n', name='v2')
    semantics = open_semantics(tmp_path / 'store', v2, make_registry())
    assert semantics.profile_digest != first_digest
    assert has(semantics.store, doc_iri(a), CITED_BY, doc_iri(b))
    digest = [q.object.value for q in semantics.store.quads_for_pattern(None, None, None, INTERNAL_GRAPH)
              if q.predicate.value.endswith('profileDigest')]
    assert digest == [semantics.profile.digest]
    rebuilt = dataset(semantics.store)
    close(semantics)
    # The same profile again: nothing is re-derived.
    semantics = open_semantics(tmp_path / 'store', v2, make_registry())
    assert dataset(semantics.store) == rebuilt and semantics.last_step == {}


# --- REQ-02, recognition declared as data, through the HeaderDeriver double ----
# A unit check of the driver's plumbing, not REQ-02's acceptance: that runs the
# production parsers, in tests/test_semantics_recognition_parsers.py.

def test_two_profiles_differing_only_in_recognition_derive_different_statements(tmp_path):
    a = new_id()
    text = (document('A-ID', 'Doc A', field='Document ID').rstrip('\n') + '\n| Doc Number | 42 |\n')
    record(a, text)
    renamed = PREFIXES + '''
aig:Document a owl:Class .
aig:cites a owl:ObjectProperty .
aig:recognition a rec:Recognition ;
    rec:identifierField "Doc Number" ;
    rec:titleField "Doc Number" ;
    rec:targetVersionField "Target version" .
'''
    one = open_semantics(tmp_path / 's1', _profile(tmp_path), make_registry())
    two = open_semantics(tmp_path / 's2', write_profile(tmp_path / 'p2', base=renamed), make_registry())
    assert has(one.store, doc_iri(a), AIG_IDENTIFIER, Literal('A-ID'))
    assert has(two.store, doc_iri(a), AIG_IDENTIFIER, Literal('42'))
    assert has(one.store, doc_iri(a), AIG_TITLE, Literal('Doc A'))
    assert has(two.store, doc_iri(a), AIG_TITLE, Literal('42'))
    assert statements(one.store) != statements(two.store)


# --- REQ-06: the rebuild --------------------------------------------------------

DOCUMENTED_SHAPES = [
    # Shaped like the documented queries: an entity with its declarations
    # and sources; what cites it, with category and source; the diagnostics.
    '''PREFIX aig: <urn:vertair:ontology:>
       SELECT ?doc ?p ?v ?artifact ?line WHERE { GRAPH ?g { ?doc ?p ?v } ?g aig:sourceReference ?r .
         ?r aig:artifactId ?artifact . OPTIONAL { ?r aig:lineStart ?line } } ORDER BY ?doc ?p ?v ?artifact ?line''',
    '''PREFIX aig: <urn:vertair:ontology:>
       SELECT ?from ?to ?category ?artifact ?line WHERE { GRAPH ?g { ?from aig:cites ?to } ?g aig:category ?category ;
         aig:sourceReference ?r . ?r aig:artifactId ?artifact ; aig:lineStart ?line } ORDER BY ?from ?to ?line''',
    '''PREFIX aig: <urn:vertair:ontology:>
       SELECT ?d ?level ?message WHERE { ?d a aig:Diagnostic ; aig:level ?level ; aig:message ?message }
       ORDER BY ?message''',
]


def test_dropping_and_rebuilding_restores_every_statement_and_diagnostic_and_changes_no_input(tmp_path):
    a, b, c = new_id(), new_id(), new_id()
    record(a, document('A-ID', 'Doc A', '7.0'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID', 'NOWHERE-ID']))
    record(c, document('C-ID', 'Doc C', cites=['A-ID', 'B-ID']))
    extra = '''aig:citedBy owl:inverseOf aig:cites .
aig:VersionShape a sh:NodeShape ; sh:targetClass aig:Document ;
    sh:property [ sh:path aig:targetVersion ; sh:minCount 1 ; sh:severity sh:Warning ] .
'''
    inputs = _records()
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path, extra), make_registry())
    captured = [select(semantics.store, q) for q in DOCUMENTED_SHAPES]
    assert captured[1] and len(captured[2]) == 2
    everything = dataset(semantics.store)

    call_store = semantics.store
    call_store.clear()
    assert len(call_store) == 0
    semantics.rebuild()
    assert [select(semantics.store, q) for q in DOCUMENTED_SHAPES] == captured
    assert dataset(semantics.store) == everything
    assert _records() == inputs


# --- REQ-08: nothing leaves the deployment --------------------------------------

def test_a_full_rebuild_opens_no_network_connection(tmp_path, monkeypatch):
    a, b = new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    semantics = open_semantics(tmp_path / 'store', profile.BUILT_IN, make_registry())
    connections = []
    monkeypatch.setattr(socket.socket, 'connect', lambda self, address: connections.append(address))
    monkeypatch.setattr(socket.socket, 'connect_ex', lambda self, address: connections.append(address) or 0)
    monkeypatch.setattr(socket, 'create_connection', lambda *a, **k: connections.append(a))
    semantics.rebuild()
    assert has(semantics.store, doc_iri(b), AIG_CITES, doc_iri(a))
    assert connections == []


# --- The commands memory-semantics runs -------------------------------------------

@pytest.mark.django_db(transaction=True)
def test_run_semantics_derives_under_the_built_in_profile_and_rebuild_semantics_rebuilds(
        tmp_path, settings, meta_core, _production_cache_is_fresh):
    artifact = new_id()
    record(artifact, document('A-ID', 'Doc A'))
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'store')
    call_command('run_semantics', '--once')
    gc.collect()
    store = Store.read_only(str(tmp_path / 'store'))
    internal = {(q.subject.value, q.predicate.value, q.object.value)
                for q in store.quads_for_pattern(None, None, None, INTERNAL_GRAPH)}
    assert ('urn:vertair:semantics:state', 'urn:vertair:semantics:profileDigest',
            profile.load(profile.BUILT_IN).digest) in internal
    # Under the production registry the extraction record is followed, and
    # so is Core's metadata (Document Declarations): its table of types and
    # the library's untyped count. Core is a stub served over HTTP.
    keys = sorted(json.loads(o) for s, p, o in internal if p.endswith(':key'))
    assert keys == sorted([['extraction', artifact], ['core-metadata', 'document-types'],
                           ['core-metadata', 'library']])
    del store
    gc.collect()

    out = []
    call_command('rebuild_semantics', stdout=type('W', (), {'write': lambda self, s: out.append(s)})())
    assert json.loads(out[0])['derived'] == 3


def test_rebuild_semantics_refuses_while_memory_semantics_holds_the_store(tmp_path, settings, meta_core):
    settings.MEMORY_SEMANTICS_STORE = str(tmp_path / 'store')
    held = Store(str(tmp_path / 'store'))
    with pytest.raises(CommandError, match='stop memory-semantics first'):
        call_command('rebuild_semantics')
    del held


def test_the_resolver_runs_once_per_step_over_the_whole_parsed_layer(tmp_path):
    record(new_id(), document('A-ID', 'Doc A'))
    resolver = CitationResolver()
    registry = Registry()
    registry.register_document_deriver(HeaderDeriver())
    registry.register_resolver(resolver)
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), registry)
    assert resolver.runs == 1
    semantics.step()
    assert resolver.runs == 1   # nothing changed, nothing ran
    record(new_id(), document('B-ID', 'Doc B', cites=['A-ID']))
    semantics.step()
    assert resolver.runs == 2


def test_a_long_catch_up_is_derived_in_bounded_steps(tmp_path, monkeypatch):
    from semantics import driver
    semantics = open_semantics(tmp_path / 'store', _profile(tmp_path), make_registry())
    monkeypatch.setattr(driver, 'STEP_KEYS', 2)
    for n in range(3):
        record(new_id(), document(f'D{n}-ID', f'Doc {n}'))
    assert semantics.step()['derived'] == 2
    assert semantics.status()['behind'] == {'extraction': 1}
    assert semantics.step()['derived'] == 1
    assert semantics.status()['incomplete'] is False


def test_what_a_deriver_keeps_for_resolvers_is_never_served(tmp_path):
    from tests.semantics_support import RAW_CITATION
    a, b = new_id(), new_id()
    record(a, document('A-ID', 'Doc A'))
    record(b, document('B-ID', 'Doc B', cites=['A-ID']))
    store = open_semantics(tmp_path / 'store', _profile(tmp_path), make_registry()).store
    assert has(store, doc_iri(b), AIG_CITES, doc_iri(a))
    assert not any(p == str(RAW_CITATION) for _s, p, _o in statements(store))
    kept = [q for q in store if q.predicate == RAW_CITATION]
    assert len(kept) == 1 and kept[0].graph_name.value.startswith('urn:vertair:semantics:stash:')
