"""Promotion and rejection (Assertions REQ-07), the call record and the
read-only query interface (REQ-12), and Memory's half of the relay (REQ-14),
through memory-semantics' real routes."""

import threading
from datetime import datetime

import pytest

from semantics.models import Assertion, AssertionCall, AssertionEntity, AssertionEvidence, AssertionHistory
from tests.test_semantics_assertions_support import (  # noqa: F401 - fixtures
    PERSON, PROMOTED_FACT, SECRET, _production_cache_is_fresh, alayer, assertions_env, entity_iri, evidence,
    meta_core, sha256_of_lines)
from tests.test_semantics_specifications_support import fixture_text

pytestmark = pytest.mark.django_db(transaction=True)


def _instant(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00'))


def _snapshot():
    return {model.__name__: sorted(map(repr, model.objects.order_by('pk').values()))
            for model in (Assertion, AssertionEntity, AssertionEvidence, AssertionHistory, AssertionCall)}


def _two(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    about = [entity_iri(document, 'REQ-03')]
    one = alayer.enter('REQ-03 names two paths.', about, [evidence(document, 30, 31)]).json
    two = alayer.enter('REQ-03 is obsolete.', about, [evidence(document, 29)]).json
    return document, one, two


# --- REQ-07 ----------------------------------------------------------------------------------------

def test_a_promotion_records_its_promoter_time_and_evidence_as_at_promotion(alayer):
    document, one, _ = _two(alayer)
    promoted = alayer.promote(one['id'], actor='carol')
    assert promoted.status == 200, promoted.body
    a = promoted.json
    assert a['state'] == 'promoted'
    [change] = a['history']
    assert (change['actor'], change['from'], change['to']) == ('carol', 'open', 'promoted') and change['at']
    [piece] = a['evidence']
    assert piece['atPromotion']['digest'] == sha256_of_lines(fixture_text('fixture.md'), 30, 31)
    assert piece['atPromotion']['sourceUpdatedAt'] == piece['sourceUpdatedAt']
    [row] = [r for r in alayer.assertions(entity_iri(document, 'REQ-03')) if r['assertion'] == a['iri']]
    assert (row['category'], row['promotedBy'], row['evidenceChanged']) == (PROMOTED_FACT, 'carol', 'false')
    assert _instant(row['promotedAt']) == _instant(change['at'])


def test_promotion_recomputes_the_digest_and_is_refused_when_a_location_is_gone(alayer):
    document, one, two = _two(alayer)
    shorter = '\n'.join(fixture_text('fixture.md').split('\n')[:29]) + '\n'
    alayer.reupload(document, shorter)
    refused = alayer.promote(one['id'])
    assert (refused.status, refused.json['error'], refused.json['index']) == (422, 'evidence-unresolved', 0)
    assert refused.json['reference']['artifactId'] == document
    assert Assertion.objects.get(pk=one['id']).state == 'open'
    # Line 29 is still there: its digest is taken from the new extraction.
    promoted = alayer.promote(two['id']).json
    assert promoted['evidence'][0]['atPromotion']['digest'] == sha256_of_lines(shorter, 29, 29)
    assert promoted['evidence'][0]['atPromotion']['sourceUpdatedAt'] != promoted['evidence'][0]['sourceUpdatedAt']


def test_a_rejected_assertion_is_kept_in_full_and_read_back(alayer):
    _, _, two = _two(alayer)
    rejected = alayer.reject(two['id'], 'It is current.', actor='dave')
    assert rejected.status == 200
    a = alayer.read(two['id']).json
    assert a['state'] == 'rejected' and a['text'] == 'REQ-03 is obsolete.' and a['evidence'] == two['evidence']
    [change] = a['history']
    assert (change['actor'], change['from'], change['to'], change['reason']) == ('dave', 'open', 'rejected',
                                                                                  'It is current.')


def test_any_other_change_of_state_is_refused_naming_the_state(alayer):
    _, one, two = _two(alayer)
    alayer.promote(one['id'])
    alayer.reject(two['id'])
    before = _snapshot()
    for response, state in ((alayer.promote(two['id']), 'rejected'), (alayer.reject(one['id']), 'promoted'),
                            (alayer.promote(one['id']), 'promoted'), (alayer.reject(two['id']), 'rejected')):
        assert (response.status, response.json['error'], response.json['state']) == (409, 'invalid-state', state)
        assert state in response.json['message']
    after = _snapshot()
    assert after['Assertion'] == before['Assertion'] and after['AssertionHistory'] == before['AssertionHistory']
    assert alayer.promote(99999).status == 404


def test_two_promotions_at_once_promote_once(alayer):
    _, one, _ = _two(alayer)
    results = []
    threads = [threading.Thread(target=lambda: results.append(alayer.promote(one['id']).status)) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert sorted(results) == [200, 409, 409, 409]
    assert AssertionHistory.objects.filter(assertion_id=one['id']).count() == 1


def test_a_promotion_sent_directly_without_the_relay_secret_is_refused(alayer):
    _, one, _ = _two(alayer)
    before = _snapshot()
    refused = alayer.promote(one['id'], secret=None)
    assert (refused.status, refused.json['error']) == (403, 'relay-required')
    assert _snapshot() == before
    assert Assertion.objects.get(pk=one['id']).state == 'open'


# --- REQ-14, Memory's half -------------------------------------------------------------------------

@pytest.mark.parametrize('secret', [None, '', 'wrong', SECRET + 'x', SECRET[:-1]])
def test_each_write_route_refuses_a_call_without_the_relay_secret_and_records_nothing(alayer, secret):
    document, one, _ = _two(alayer)
    before = _snapshot()
    calls = [
        ('POST', '/assertions', {'text': 'X.', 'about': [entity_iri(document, 'REQ-01')],
                                 'evidence': [evidence(document, 16)]}),
        ('POST', f'/assertions/{one["id"]}/promote', {}),
        ('POST', f'/assertions/{one["id"]}/reject', {'reason': 'r'}),
        # The secret is checked first: whatever the call names, it is refused the same way.
        ('POST', '/assertions/99999/promote', {}),
        ('POST', '/assertions', {'text': ''}),
    ]
    for method, path, body in calls:
        response = alayer.call(method, path, body, secret=secret)
        assert (response.status, response.json['error']) == (403, 'relay-required'), (path, response.body)
        assert 'Vertair-Assertion-Call' not in response.headers
    assert _snapshot() == before


def test_with_no_secret_configured_every_write_is_refused(alayer, settings):
    document, one, _ = _two(alayer)
    settings.ASSERTION_RELAY_SECRET = ''
    before = _snapshot()
    for secret in (SECRET, '', None):
        assert alayer.promote(one['id'], secret=secret).json['error'] == 'relay-required'
    assert _snapshot() == before


def test_memory_records_the_actor_core_names_and_refuses_a_call_naming_none(alayer):
    document, one, two = _two(alayer)
    alayer.promote(one['id'], actor='erin')
    assert Assertion.objects.get(pk=one['id']).history.get().actor == 'erin'
    before = _snapshot()
    refused = alayer.reject(two['id'], actor=None)
    assert (refused.status, refused.json['error']) == (400, 'actor-required')
    assert _snapshot() == before


def test_the_reads_check_nothing(alayer):
    _, one, _ = _two(alayer)
    assert alayer.call('GET', f'/assertions/{one["id"]}', secret=None, actor=None).status == 200
    assert alayer.call('GET', f'/assertion-calls?assertion={one["id"]}', secret=None, actor=None).status == 200


# --- REQ-12 ----------------------------------------------------------------------------------------

def test_an_update_adding_a_claim_through_the_query_interface_is_refused(alayer):
    document, one, _ = _two(alayer)
    before, quads = _snapshot(), alayer.quads()
    update = ('PREFIX aig: <urn:vertair:ontology:>\nINSERT DATA { GRAPH <urn:vertair:semantics:graph:x> { '
              '<urn:vertair:assertion:999> a aig:Claim ; aig:claimText "forged" ; aig:category aig:PromotedFact ; '
              f'aig:about <{entity_iri(document, "REQ-03")}> }} }}')
    for how in ('get', 'form', 'direct'):
        assert alayer.sparql(update, how=how).status == 403
    from tests.test_semantics_query_support import http
    import urllib.parse
    assert http(f'{alayer.url}/sparql', method='POST', body=urllib.parse.urlencode({'update': update}).encode(),
                content_type='application/x-www-form-urlencoded').status == 403
    assert alayer.call('PUT', '/assertions', {}).status == 405
    assert _snapshot() == before and alayer.quads() == quads
    assert not alayer.ask('PREFIX aig: <urn:vertair:ontology:> ASK { ?s aig:claimText "forged" }')


def test_every_relayed_call_and_its_result_is_in_the_call_record_with_its_actor(alayer):
    document, one, two = _two(alayer)          # two entries, by alice
    alayer.promote(one['id'], actor='frank')
    alayer.reject(two['id'], 'no', actor='gina')
    alayer.promote(two['id'], actor='hal')     # refused: it is rejected
    alayer.enter('X.', ['urn:vertair:work-item:00000000-0000-0000-0000-000000000000'],
                 [evidence(document, 16)], actor='ivy')    # refused: unknown entity
    calls = list(AssertionCall.objects.order_by('pk'))
    assert [(c.operation, c.actor, c.status, c.refusal) for c in calls] == [
        ('enter', PERSON, 201, None), ('enter', PERSON, 201, None), ('promote', 'frank', 200, None),
        ('reject', 'gina', 200, None), ('promote', 'hal', 409, 'invalid-state'), ('enter', 'ivy', 422,
                                                                                  'unknown-entity')]
    assert all(c.created_at for c in calls)
    assert calls[4].assertion_id == two['id'] and calls[4].response['state'] == 'rejected'
    assert calls[3].request == {'reason': 'no'} and calls[3].response['state'] == 'rejected'
    # Recoverable afterwards: by id, and by assertion.
    response = alayer.promote(one['id'], actor='hal')
    call_id = int(response.headers['Vertair-Assertion-Call'])
    read = alayer.call('GET', f'/assertion-calls/{call_id}', secret=None, actor=None).json
    assert (read['operation'], read['actor'], read['status'], read['refusal']) == ('promote', 'hal', 409,
                                                                                    'invalid-state')
    assert [c['actor'] for c in alayer.calls(one['id'])] == [PERSON, 'frank', 'hal']


def test_an_entry_is_queryable_when_its_call_returns(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    a = alayer.enter('Queryable at once.', [entity_iri(document, 'REQ-02')], [evidence(document, 26)]).json
    # No derivation pass runs between the call and the query.
    assert [r['text'] for r in alayer.assertions(entity_iri(document, 'REQ-02'))] == ['Queryable at once.']
    alayer.promote(a['id'])
    assert {r['category'] for r in alayer.assertions(entity_iri(document, 'REQ-02'))} == {PROMOTED_FACT}
    other = alayer.enter('Gone soon.', [entity_iri(document, 'REQ-02')], [evidence(document, 26)]).json
    alayer.reject(other['id'])
    assert [r['assertion'] for r in alayer.assertions(entity_iri(document, 'REQ-02'))] == [a['iri']]
