"""Assertions in the semantic layer: every result shows each statement's
category (Assertions REQ-08), with AC-06 for its assertions (REQ-02); a
promoted fact whose evidence changed is reported, not retracted (REQ-09); the
record governs (REQ-10); and the store's assertion statements are rebuilt from
the record (REQ-11). Run through the real routes, driver, store, endpoint and
documented queries."""

import gc
import json
import shutil

import pytest
from django.core.management import call_command

from extraction.models import ExtractionRecord
from tests.test_semantics_assertions_support import (  # noqa: F401 - fixtures
    ASSERTION, DERIVED_FACT, PERSON, PROMOTED_FACT, WI, _production_cache_is_fresh, alayer, assertions_env,
    entity_iri, evidence, meta_core, sha256_of_lines)
from tests.test_semantics_declarations_support import reset_core_cache
from tests.test_semantics_query_support import DOCUMENTED, documented
from tests.test_semantics_specifications_support import fixture_text

pytestmark = pytest.mark.django_db(transaction=True)

FIXTURE = fixture_text('fixture.md')
ASK = ('PREFIX aig: <urn:vertair:ontology:> ASK { GRAPH ?g { ?s aig:claimText ?t '
       'FILTER NOT EXISTS { ?s aig:category ?c } } }')
DERIVE_PY = 'services/memory/semantics/specifications/derive.py'


def _scene(alayer):
    """A work item that implements FEATURE-FIXTURE#REQ-03 (Record Graph
    REQ-04), and about REQ-03 an open assertion, a promoted fact and a
    rejected assertion, each citing the lines its claim quotes."""
    document = alayer.upload_fixture()
    wi = alayer.loopback.work_item(spec=(document, 'REQ-03'))
    alayer.settle()
    requirement = entity_iri(document, 'REQ-03')
    assert alayer.objects(WI + wi, 'implements') == {requirement}
    open_ = alayer.enter(f'REQ-03 names {DERIVE_PY}.', [requirement], [evidence(document, 30)]).json
    fact = alayer.enter('REQ-03 is the requirement the citing fixture cites in each of the four forms.',
                        [requirement], [evidence(document, 28, 29)]).json
    assert alayer.promote(fact['id']).status == 200
    gone = alayer.enter('REQ-03 is about rate limits.', [requirement], [evidence(document, 29)]).json
    assert alayer.reject(gone['id'], 'It is not.').status == 200
    return document, wi, requirement, open_, fact, gone


# --- REQ-08 ----------------------------------------------------------------------------------------

def test_get_trace_and_assertions_show_each_rows_category_and_the_three_differ(alayer):
    document, wi, requirement, open_, fact, gone = _scene(alayer)

    got = alayer.run('get', 'FEATURE-FIXTURE#REQ-03')
    assert all(r.get('category') for r in got)
    assert {r['category'] for r in got} == {DERIVED_FACT, ASSERTION, PROMOTED_FACT}
    claims = {r['subject']: r for r in got if r['direction'] == 'about'}
    assert set(claims) == {open_['iri'], fact['iri']}
    assert claims[fact['iri']]['category'] == PROMOTED_FACT and claims[open_['iri']]['category'] == ASSERTION

    # trace from a work item that implements the requirement (build brief I-16).
    traced = alayer.trace(WI + wi)
    assert all(r.get('category') for r in traced)
    assert {r['category'] for r in traced} == {DERIVED_FACT, ASSERTION, PROMOTED_FACT}
    about = {r['to']: r for r in traced if r['relation'] == 'urn:vertair:ontology:about'}
    assert set(about) == {open_['iri'], fact['iri']}
    assert {r['from'] for r in about.values()} == {requirement}
    assert about[fact['iri']]['toClass'] == 'urn:vertair:ontology:Claim'
    assert about[fact['iri']]['recordClass'] == 'assertion' and about[fact['iri']]['sourceOwner'] == 'memory'
    # trace follows none of them further: nothing is reached from a claim.
    assert not [r for r in traced if r['from'] in (open_['iri'], fact['iri'])]

    rows = alayer.assertions(requirement)
    assert {r['assertion']: r['category'] for r in rows} == {open_['iri']: ASSERTION, fact['iri']: PROMOTED_FACT}
    assert all(r['text'] and r['evidence'] for r in rows)
    assert {r['promotedBy'] for r in rows if r['assertion'] == fact['iri']} == {PERSON}
    assert not any('promotedBy' in r for r in rows if r['assertion'] == open_['iri'])
    assert alayer.assertions('FEATURE-FIXTURE#REQ-03') == rows      # by identity as by IRI

    assert alayer.ask(ASK) is False

    # The rejected assertion is in no query result, and the assertion read returns it.
    for name in DOCUMENTED:
        for entity in ([None] if name in ('check', 'untyped') else [requirement, WI + wi]):
            body = alayer.sparql(documented(name, _term(entity)), how='direct').body.decode()
            assert gone['iri'] not in body and 'rate limits' not in body, name
    assert alayer.rows(f'SELECT * WHERE {{ GRAPH ?g {{ ?s ?p ?o }} FILTER(?s = <{gone["iri"]}> || '
                       f'?o = <{gone["iri"]}>) }}') == []
    assert alayer.read(gone['id']).json['state'] == 'rejected'

    # AC-06 for these assertions (REQ-02), after REQ-08's check and before REQ-09's: each evidence reference,
    # followed through its source's read, holds text with the recorded digest that supports the claim.
    for row in rows:
        artifact, start, end = row['artifact'], int(row['lineStart']), int(row['lineEnd'])
        text = ExtractionRecord.objects.get(artifact_id=artifact).text
        assert sha256_of_lines(text, start, end) == row['evidenceDigest']
        cited = '\n'.join(text.split('\n')[start - 1:end])
        if row['category'] == ASSERTION:          # an open assertion's quoted text is at its location (§1)
            assert DERIVE_PY in cited
        else:                                     # a promoted fact's support is its promoter's judgment
            assert 'four forms' in cited


def _term(entity):
    from pyoxigraph import NamedNode
    return NamedNode(entity) if entity is not None else None


def test_an_assertion_is_a_node_never_a_bare_statement_between_entities(alayer):
    document, wi, requirement, open_, fact, _ = _scene(alayer)
    graphs = alayer.rows(f'SELECT DISTINCT ?c ?meta WHERE {{ GRAPH ?g {{ <{fact["iri"]}> aig:category ?c }} '
                         '?g aig:category ?meta }')
    assert [(r['c'], r['meta']) for r in graphs] == [(PROMOTED_FACT, PROMOTED_FACT)]
    # Every statement in a claim's graph has the claim, or one of its evidence nodes, as its subject.
    rows = alayer.rows(f'SELECT ?s ?p ?o WHERE {{ GRAPH ?g {{ <{fact["iri"]}> a aig:Claim . ?s ?p ?o }} }}')
    assert rows and all(r['s'].startswith(fact['iri']) for r in rows)
    # An evidence node is a source reference, with the digest and the extraction's stamp.
    [ev] = [r['o'] for r in rows if r['p'] == 'urn:vertair:ontology:evidence']
    held = {r['p'].rsplit(':', 1)[1]: r['o'] for r in rows if r['s'] == ev}
    assert held['artifactId'] == document and held['lineStart'] == '28' and held['lineEnd'] == '29'
    assert held['evidenceDigest'] == sha256_of_lines(FIXTURE, 28, 29) and held['sourceUpdatedAt']


def test_claims_are_no_premise_of_inference_resolution_or_validation(alayer):
    document = alayer.upload_fixture()
    wi = alayer.loopback.work_item(spec=(document, 'REQ-03'))
    alayer.settle()
    derived = lambda: {(layer, frozenset(iris)) for layer, iris in alayer.semantics.derived.items()}  # noqa: E731
    before_derived, before_check = derived(), alayer.run('check')
    before_resolved = {i for i, g in alayer.semantics.graphs.items() if g.layer == 'resolved'}
    a = alayer.enter('The work item implements REQ-01 too.', [WI + wi, entity_iri(document, 'REQ-01')],
                     [evidence(document, 16)]).json
    alayer.promote(a['id'])
    alayer.settle()
    assert derived() == before_derived
    assert {i for i, g in alayer.semantics.graphs.items() if g.layer == 'resolved'} == before_resolved
    assert alayer.run('check') == before_check
    assert alayer.rows(f'SELECT ?g WHERE {{ ?g aig:premise ?p . ?p ?r <{a["iri"]}> }}') == []
    assert alayer.rows(f'SELECT ?g WHERE {{ ?g aig:inferredBy ?rule . GRAPH ?g {{ <{a["iri"]}> ?p ?o }} }}') == []


# --- REQ-09 ----------------------------------------------------------------------------------------

def _evidence_warnings(alayer):
    return [r for r in alayer.run('check') if r['code'] == 'evidence-changed']


def test_a_promoted_fact_whose_evidence_changed_is_marked_and_reported_then_cleared(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    requirement = entity_iri(document, 'REQ-03')
    fact = alayer.enter('REQ-03 names derive.py.', [requirement], [evidence(document, 30, 31),
                                                                     evidence(document, 11)]).json
    alayer.promote(fact['id'])
    assert {r['evidenceChanged'] for r in alayer.assertions(requirement)} == {'false'}

    # A re-upload that leaves the cited lines as they were changes nothing.
    alayer.reupload(document, FIXTURE.replace('Nor does this one.', 'Nor does this one, still.'))
    alayer.settle()
    assert {r['evidenceChanged'] for r in alayer.assertions(requirement)} == {'false'}
    assert _evidence_warnings(alayer) == []

    # The cited lines changed: within one derivation pass, marked and reported, and still a promoted fact.
    alayer.reupload(document, FIXTURE.replace('It names `services', 'It once named `services'))
    alayer.settle()
    rows = alayer.assertions(requirement)
    assert {r['category'] for r in rows} == {PROMOTED_FACT}
    assert {r['evidenceChanged'] for r in rows} == {'true'}
    assert {(r['lineStart'], r['changed']) for r in rows} == {('30', 'true'), ('11', 'false')}
    assert {r['text'] for r in rows} == {'REQ-03 names derive.py.'} and {r['promotedBy'] for r in rows} == {PERSON}
    [warning] = {r['diagnostic']: r for r in _evidence_warnings(alayer)}.values()
    assert warning['about'] == fact['iri'] and warning['level'].endswith('Warning')
    assert f'artifact {document} lines 30-31' in warning['message']
    assert alayer.read(fact['id']).json['state'] == 'promoted'

    # The text returns: the mark and the warning are gone.
    alayer.reupload(document, FIXTURE)
    alayer.settle()
    assert {r['evidenceChanged'] for r in alayer.assertions(requirement)} == {'false'}
    assert _evidence_warnings(alayer) == []

    # Lines that are gone are changed evidence too.
    alayer.reupload(document, '\n'.join(FIXTURE.split('\n')[:20]) + '\n')
    alayer.settle()
    rows = alayer.assertions(requirement)
    assert {(r['lineStart'], r['changed']) for r in rows} == {('30', 'true'), ('11', 'false')}
    assert {r['category'] for r in rows} == {PROMOTED_FACT}


def test_an_open_assertion_is_not_compared(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    requirement = entity_iri(document, 'REQ-03')
    alayer.enter('REQ-03 names derive.py.', [requirement], [evidence(document, 30)])
    alayer.reupload(document, FIXTURE.replace('It names `services', 'It once named `services'))
    alayer.settle()
    assert {r['evidenceChanged'] for r in alayer.assertions(requirement)} == {'false'}
    assert _evidence_warnings(alayer) == []


def test_record_evidence_is_compared_when_its_record_is_derived_again(alayer):
    core = alayer.loopback
    wi, other = core.work_item(), core.work_item()
    core.set_title(wi, 'Retry three times')
    alayer.settle()
    title = {'owner': 'core', 'recordClass': 'work_item', 'recordId': wi, 'recordField': 'title'}
    fact = alayer.enter('The work item retries three times.', [WI + wi], [title]).json
    alayer.promote(fact['id'])
    core.set_title(wi, 'Retry twice')
    core.link(wi, other)                # the work item's record changes, so it is derived again
    alayer.settle()
    [row] = alayer.assertions(WI + wi)
    assert (row['evidenceChanged'], row['changed'], row['category']) == ('true', 'true', PROMOTED_FACT)
    assert row['coreRecord'] == f'core:work_item:{wi}#title'
    core.set_title(wi, 'Retry three times')
    core.link(wi, other, 'relates')
    alayer.settle()
    assert alayer.assertions(WI + wi)[0]['evidenceChanged'] == 'false'


# --- REQ-10 ----------------------------------------------------------------------------------------

def test_a_promoted_fact_that_disagrees_with_the_record_changes_nothing_and_both_are_returned(alayer):
    document = alayer.upload_fixture()
    wi = alayer.loopback.work_item(spec=(document, 'REQ-03'))
    alayer.settle()
    requirement = entity_iri(document, 'REQ-03')
    before_check, before_spec = alayer.run('check'), dict(alayer.loopback.work_items[wi])
    fact = alayer.enter('This work item implements REQ-09.', [WI + wi], [evidence(document, 28)]).json
    assert alayer.promote(fact['id']).status == 200
    alayer.settle()
    assert alayer.objects(WI + wi, 'implements') == {requirement}
    assert alayer.loopback.work_items[wi] == before_spec          # Core's work item and its specification link
    assert alayer.run('check') == before_check
    got = alayer.run('get', _term(WI + wi))
    implements = [r for r in got if r['predicate'] == 'urn:vertair:ontology:implements']
    assert {(r['object'], r['category']) for r in implements} == {(requirement, DERIVED_FACT)}
    claims = [r for r in got if r['direction'] == 'about']
    assert {(r['subject'], r['object'], r['category']) for r in claims} == {
        (fact['iri'], 'This work item implements REQ-09.', PROMOTED_FACT)}


# --- REQ-11 ----------------------------------------------------------------------------------------

def _capture(alayer, entities):
    taken = {f'{name}:{e}': sorted(json.dumps(r, sort_keys=True) for r in alayer.run(name, _term(e)))
             for name in ('assertions', 'get') for e in entities}
    taken['check'] = sorted(json.dumps(r, sort_keys=True) for r in alayer.run('check'))
    return taken


def test_dropping_the_store_and_rebuilding_restores_every_assertion_node(alayer, settings):
    document = alayer.upload_fixture()
    wi = alayer.loopback.work_item(spec=(document, 'REQ-03'))
    alayer.settle()
    one, two, three = entity_iri(document, 'REQ-01'), entity_iri(document, 'REQ-03'), WI + wi
    alayer.enter('REQ-01 groups entities.', [one], [evidence(document, 16)])
    changed = alayer.enter('REQ-03 names derive.py.', [two], [evidence(document, 30)]).json
    alayer.promote(changed['id'])
    kept = alayer.enter('The work item implements REQ-03.', [three, two], [evidence(document, 28)]).json
    alayer.promote(kept['id'])
    alayer.reupload(document, FIXTURE.replace('It names `services', 'It once named `services'))
    alayer.settle()
    before = _capture(alayer, (one, two, three))
    before['trace'] = sorted(json.dumps(r, sort_keys=True) for r in alayer.trace(three))
    assert any('"evidenceChanged": "true"' in r for r in before[f'assertions:{two}'])
    assert any('evidence-changed' in r for r in before['check'])

    # Drop the store and rebuild it as ``rebuild_semantics`` does, in place of memory-semantics.
    alayer.endpoint.close()
    from tests.semantics_support import close
    close(alayer.semantics)
    shutil.rmtree(alayer.path)
    reset_core_cache()
    settings.MEMORY_SEMANTICS_STORE = str(alayer.path)
    out = []
    call_command('rebuild_semantics', stdout=type('W', (), {'write': lambda self, s: out.append(s)})())
    assert json.loads(out[0])['derived'] > 0
    gc.collect()
    alayer.open()
    alayer.endpoint.sync()
    after = _capture(alayer, (one, two, three))
    after['trace'] = sorted(json.dumps(r, sort_keys=True) for r in alayer.trace(three))
    for name in before:
        assert after[name] == before[name], name
