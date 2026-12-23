"""The proposal call (Assertions REQ-04, REQ-06), through memory-semantics'
real route over HTTP, as Core relays a person's call, against a stand-in for
memory-proposer (``ProposerStub``) that serves the runtime's HTTP API. The
model's output is the stub's; everything Memory does with it is real."""

import pytest
from django.db import IntegrityError, transaction

from extraction.models import ExtractionRecord
from semantics.models import Assertion, AssertionCall, ProposalRun
from tests.test_semantics_assertions_support import ASSERTION, sha256_of_lines
from tests.test_semantics_proposal_support import (  # noqa: F401 - fixtures
    EXPORT, LEGAL_HOLD, MODEL, PERSON, RETENTION, RETENTION_PERIOD, SHARED_WINDOW, _production_cache_is_fresh,
    answer, candidate, entity_iri, fixture_document, meta_core, piece, player, runs, source, stub)

pytestmark = pytest.mark.django_db(transaction=True)


# --- REQ-04: the platform proposes only when a person asks, over named sources ---------------------

def test_a_proposal_over_two_documents_records_open_proposed_assertions_that_quote_their_evidence(player, stub):
    retention, export = player.upload_fixtures()
    stub.output = answer(RETENTION_PERIOD, SHARED_WINDOW, LEGAL_HOLD)

    reply = player.propose([source(retention), source(export)])

    assert reply.status == 201, reply.body
    run = reply.json
    assert [k['candidate'] for k in run['kept']] == [RETENTION_PERIOD, SHARED_WINDOW, LEGAL_HOLD]
    assert run['dropped'] == []
    for kept in run['kept']:
        a = player.read(kept['assertion']).json
        assert a['state'] == 'open' and a['origin'] == {'kind': 'proposed', 'run': run['run']}
        assert kept['iri'] == a['iri']
        # Every piece of evidence resolves in the document it cites, and its
        # digest is that of the lines the model cited.
        assert len(a['evidence']) == len(kept['candidate']['evidence'])
        for stored, cited in zip(a['evidence'], kept['candidate']['evidence']):
            text = fixture_document(cited['source'])
            assert stored['artifactId'] == (retention if cited['source'] == RETENTION else export)
            assert (stored['lineStart'], stored['lineEnd']) == (cited['start_line'], cited['end_line'])
            assert stored['digest'] == sha256_of_lines(text, cited['start_line'], cited['end_line'])
            quoted = ' '.join(text.split('\n')[cited['start_line'] - 1:cited['end_line']]).split()
            assert ' '.join(cited['quote'].split()) in ' '.join(quoted)
    # The assertion is about the entities the candidate's identities name.
    a = player.read(run['kept'][1]['assertion']).json
    assert a['about'] == [entity_iri(retention, 'REQ-01'), entity_iri(export, 'REQ-01')]
    assert sorted(x.pk for x in Assertion.objects.all()) == sorted(k['assertion'] for k in run['kept'])
    assert {x.proposal_run for x in Assertion.objects.all()} == {run['run']}


def test_the_model_is_given_the_sources_text_with_line_numbers_and_their_entities(player, stub):
    retention, export = player.upload_fixtures()

    player.propose([source(retention), source(export)])

    [request] = stub.completions
    prompt = request['messages'][0]['content']
    assert f'Source: {RETENTION}\n1: # Session Retention' in prompt
    assert '17: The archive MUST keep every archived session for 90 days after the session ends.' in prompt
    assert f'Source: {EXPORT}\n1: # Data Export' in prompt or f'Source: {EXPORT}\n1: #' in prompt
    assert '- FEATURE-RETENTION#REQ-03 — Legal hold' in prompt
    assert '- FEATURE-EXPORT#REQ-03 — Held sessions' in prompt
    # Decoded at temperature 0 with the fixed seed, its output held to the candidates schema.
    assert (request['temperature'], request['seed'], request['max_tokens']) == (0, 1207, 1024)
    assert request['response_format']['type'] == 'json_schema'
    assert 'candidates' in request['response_format']['json_schema']['schema']['properties']


def test_a_proposal_over_one_document_gives_the_model_only_that_document(player, stub):
    retention, export = player.upload_fixtures()

    player.propose([source(retention)])

    prompt = stub.completions[0]['messages'][0]['content']
    assert f'Source: {RETENTION}' in prompt and EXPORT not in prompt and 'FEATURE-EXPORT' not in prompt


def test_nothing_but_the_call_starts_a_proposal(player, stub):
    player.upload_fixtures()
    before = len(runs())
    # Three more documents uploaded and typed, and derivation run over them
    # more than once, as the loop does.
    for n in range(3):
        player.upload(RETENTION, filename=f'more-{n}.md', text=fixture_document(EXPORT).replace(
            'FEATURE-EXPORT', f'FEATURE-MORE-{n}'))
    player.settle()
    player.settle()
    assert len(runs()) == before == 0
    assert stub.completions == []
    assert Assertion.objects.count() == 0


def test_a_request_over_an_untyped_document_is_refused_naming_it(player, stub):
    retention, _ = player.upload_fixtures()
    untyped = player.upload(RETENTION, doc_type=None, text=fixture_document(EXPORT))
    player.settle()

    reply = player.propose([source(retention), source(untyped)])

    assert reply.status == 422 and reply.json['error'] == 'invalid-source'
    assert reply.json['source'] == source(untyped) and untyped in reply.json['message']
    assert stub.completions == []
    [run] = runs()
    assert run.status == 'refused' and run.refusal == 'invalid-source' and run.pk == reply.json['run']
    assert run.sources == [source(retention), source(untyped)]


@pytest.mark.parametrize('named, error', [
    ([{'path': 'docs/x.md'}], 'invalid-source'),
    (['not-an-object'], 'invalid-source'),
    ([{'artifactId': 'not-a-uuid'}], 'invalid-source'),
    ([{'artifactId': '00000000-0000-4000-8000-000000000000'}], 'invalid-source'),
    ([{'workItemId': 'no-such-work-item'}], 'invalid-source'),
    ([{'commentId': '1'}], 'invalid-source'),
    ([{'artifactId': 'a', 'workItemId': 'b'}], 'invalid-source'),
    ([], 'invalid-request'),
])
def test_a_source_of_any_other_kind_is_refused_by_name(player, stub, named, error):
    player.upload_fixtures()

    reply = player.propose(named)

    assert reply.status in (400, 422) and reply.json['error'] == error
    if named:
        assert reply.json['source'] == named[0]
    assert stub.completions == [] and Assertion.objects.count() == 0
    assert [r.refusal for r in runs()] == [error]


def test_a_request_without_a_sources_list_or_with_a_source_twice_is_refused(player, stub):
    retention, _ = player.upload_fixtures()
    for body in (None, {}, {'sources': 'x'}, {'sources': [source(retention), source(retention)]}):
        reply = player.call('POST', '/proposals', body)
        assert reply.status == 400 and reply.json['error'] == 'invalid-request', body
    assert reply.json['source'] == source(retention)
    assert stub.completions == []
    assert [r.refusal for r in runs()] == ['invalid-request'] * 4


def test_a_typed_document_without_a_current_extraction_is_refused(player, stub):
    from tests.test_semantics_specifications_support import FEATURE
    artifact = player.core.upload(FEATURE)      # typed in Core; no extraction recorded
    player.settle()

    reply = player.propose([source(artifact)])

    assert reply.status == 422 and reply.json['error'] == 'invalid-source'
    assert 'no current extraction' in reply.json['message']
    assert stub.completions == []


def test_a_work_item_is_a_source_and_its_evidence_is_a_record_location(player, stub):
    work_item = player.loopback.work_item()
    player.loopback.set_text(work_item, 'Retention window', 'Keep sessions for 90 days.\nPurge them afterwards.')
    player.settle()
    name = f'work-item/{work_item}/description'
    stub.output = answer(candidate('The work item says to purge after 90 days.', [work_item],
                                   piece(name, 1, 2, 'Keep sessions for 90 days. Purge them afterwards.')))

    reply = player.propose([{'workItemId': work_item}])

    assert reply.status == 201, reply.body
    [kept] = reply.json['kept']
    prompt = stub.completions[0]['messages'][0]['content']
    assert f'Source: work-item/{work_item}/display_name\n1: Retention window' in prompt
    assert f'Source: {name}\n1: Keep sessions for 90 days.\n2: Purge them afterwards.' in prompt
    assert f'- {work_item} — Retention window' in prompt
    a = player.read(kept['assertion']).json
    assert a['about'] == [f'urn:vertair:work-item:{work_item}']
    [stored] = a['evidence']
    assert (stored['kind'], stored['owner'], stored['recordClass'], stored['recordId'], stored['recordField']) == \
        ('record', 'core', 'work_item', work_item, 'description')
    assert reply.json['sources'] == [{'kind': 'work-item', 'workItemId': work_item, 'owner': 'core',
                                      'recordClass': 'work_item', 'fields': ['display_name', 'description'],
                                      'entities': [work_item]}]


def test_a_work_item_with_no_text_is_refused(player, stub):
    work_item = player.loopback.work_item()
    player.loopback.set_text(work_item, '', None)
    player.settle()

    reply = player.propose([{'workItemId': work_item}])

    assert reply.status == 422 and 'has no text' in reply.json['message'] and stub.completions == []


def test_a_work_item_core_cannot_read_is_source_unavailable(player, stub):
    work_item = player.loopback.work_item()
    player.loopback.set_text(work_item, 'Title', 'Text.')
    player.settle()
    player.loopback.down = True

    reply = player.propose([{'workItemId': work_item}])

    assert reply.status == 503 and reply.json['error'] == 'source-unavailable'
    assert [r.refusal for r in runs()] == ['source-unavailable'] and stub.completions == []


def test_a_kept_assertion_is_a_claim_about_its_entities_and_a_person_can_decide_it(player, stub):
    retention, export = player.upload_fixtures()
    stub.output = answer(RETENTION_PERIOD, SHARED_WINDOW)
    [first, second] = player.propose([source(retention), source(export)]).json['kept']

    rows = player.assertions(entity_iri(retention, 'REQ-01'))
    assert {(r['text'], r['category']) for r in rows} == {(RETENTION_PERIOD['text'], ASSERTION),
                                                          (SHARED_WINDOW['text'], ASSERTION)}
    assert player.promote(first['assertion']).json['state'] == 'promoted'
    assert player.reject(second['assertion'], 'not so').json['state'] == 'rejected'


# --- REQ-06: every proposal run is recorded -------------------------------------------------------

def test_the_run_record_holds_every_field_and_is_recovered_by_its_identifier(player, stub):
    retention, export = player.upload_fixtures()
    raw = answer(RETENTION_PERIOD, SHARED_WINDOW,
                 candidate('Retention is forever.', ['FEATURE-RETENTION#REQ-01'],
                           piece(RETENTION, 17, 17, 'MUST keep every archived session forever')))
    stub.output = raw

    reply = player.propose([source(retention), source(export)])
    call = reply.headers['Vertair-Assertion-Call']

    run = player.run_record(reply.json['run'])
    assert run.status == 200 and run.json == reply.json
    r = run.json
    assert r['requester'] == PERSON and r['recordedAt'] and r['status'] == 'ran'
    assert r['refusal'] is None and r['message'] is None
    # The named sources, with the stamps of the extractions they were read from.
    extraction = {str(row.artifact_id): row for row in ExtractionRecord.objects.all()}
    assert [s['artifactId'] for s in r['sources']] == [retention, export]
    for s in r['sources']:
        row = extraction[s['artifactId']]
        assert s['sourceUpdatedAt'] == row.source_updated_at.isoformat() and s['sourceSha256'] == row.source_sha256
        assert s['kind'] == 'library' and s['entities']
    assert r['sources'][0]['entities'] == ['FEATURE-RETENTION#§1', 'FEATURE-RETENTION#§2',
                                           'FEATURE-RETENTION#REQ-01', 'FEATURE-RETENTION#REQ-02',
                                           'FEATURE-RETENTION#REQ-03']
    # The model's identity and version, and its raw output, as the model returned it.
    assert r['model']['model'] == MODEL and r['model']['runtime']['name'] == 'llama.cpp'
    assert r['model']['decoding']['seed'] == 1207
    assert r['rawOutput'] == raw
    # Each kept candidate with the assertion it became; each dropped one with its reason.
    assert [k['candidate'] for k in r['kept']] == [RETENTION_PERIOD, SHARED_WINDOW]
    assert {k['assertion'] for k in r['kept']} == {a.pk for a in Assertion.objects.filter(proposal_run=r['run'])}
    [dropped] = r['dropped']
    assert dropped['reason'] == 'quote-mismatch' and dropped['candidate']['text'] == 'Retention is forever.'
    # The call is in the call record with its actor and result (REQ-12).
    entry = AssertionCall.objects.get(pk=int(call))
    assert (entry.operation, entry.actor, entry.status, entry.assertion_id) == ('propose', PERSON, 201, None)
    assert entry.request == {'sources': [source(retention), source(export)]} and entry.response == r
    assert player.call('GET', f'/assertion-calls/{call}', secret=None, actor=None).json['response'] == r


def test_a_quote_absent_from_its_cited_lines_is_dropped_as_quote_mismatch(player, stub):
    retention, _ = player.upload_fixtures()
    # The text is in the document, but not on the lines the model cites.
    stub.output = answer(candidate('Held sessions stay.', ['FEATURE-RETENTION#REQ-03'],
                                   piece(RETENTION, 17, 17, 'MUST NOT be deleted while the hold is in force')))

    reply = player.propose([source(retention)])

    assert reply.status == 201 and reply.json['kept'] == []
    [dropped] = reply.json['dropped']
    assert dropped['reason'] == 'quote-mismatch' and 'evidence[0]' in dropped['detail']
    assert Assertion.objects.count() == 0


@pytest.mark.parametrize('evidence_piece, reason', [
    (piece('other.md', 17, 17, 'MUST keep'), 'evidence-unresolved'),                   # not a given source
    (piece(RETENTION, 17, 99, 'MUST keep'), 'evidence-unresolved'),                    # past the last line
    (piece(RETENTION, 0, 17, 'MUST keep'), 'evidence-unresolved'),                     # lines count from 1
    (piece(RETENTION, 18, 17, 'MUST keep'), 'evidence-unresolved'),                    # end before start
    (piece(RETENTION, '17', 17, 'MUST keep'), 'evidence-unresolved'),                  # not a whole number
    (piece(RETENTION, True, True, 'MUST keep'), 'evidence-unresolved'),
    (piece(RETENTION, 17, 17, ''), 'quote-mismatch'),
    (piece(RETENTION, 17, 17, None), 'quote-mismatch'),
    (piece(RETENTION, 17, 17, 'MUST keep every archived session for 91 days'), 'quote-mismatch'),
    ('not an object', 'evidence-unresolved'),
])
def test_each_way_evidence_can_fail_drops_the_candidate_with_its_reason(player, stub, evidence_piece, reason):
    retention, _ = player.upload_fixtures()
    stub.output = answer({'text': 'A claim.', 'about': ['FEATURE-RETENTION#REQ-01'], 'evidence': [evidence_piece]})

    reply = player.propose([source(retention)])

    assert reply.status == 201 and reply.json['kept'] == []
    assert [d['reason'] for d in reply.json['dropped']] == [reason]
    assert Assertion.objects.count() == 0


def test_a_candidate_about_an_entity_the_sources_do_not_derive_is_dropped_as_unknown_entity(player, stub):
    retention, export = player.upload_fixtures()
    good = piece(RETENTION, 17, 17, 'MUST keep every archived session')
    stub.output = answer(
        candidate('Not a thing.', ['FEATURE-RETENTION#REQ-09'], good),                    # no such entity
        candidate('Another document.', ['FEATURE-EXPORT#REQ-01'], good),                  # exists, but not named
        candidate('An IRI.', [entity_iri(retention, 'REQ-01')], good),                    # identities only
        candidate('One good, one not.', ['FEATURE-RETENTION#REQ-01', 'NOPE'], good),
        {'text': 'No entity.', 'about': [], 'evidence': [good]},
        {'text': 'Wrong type.', 'about': 'FEATURE-RETENTION#REQ-01', 'evidence': [good]})

    reply = player.propose([source(retention)])

    assert reply.json['kept'] == []
    assert [d['reason'] for d in reply.json['dropped']] == ['unknown-entity'] * 6
    assert Assertion.objects.count() == 0


def test_an_identity_two_documents_declare_is_not_an_entity_a_candidate_can_name(player, stub):
    retention, _ = player.upload_fixtures()
    twin = player.upload(RETENTION, filename='retention-copy.md', text=fixture_document(RETENTION))
    player.settle()
    stub.output = answer(RETENTION_PERIOD)

    reply = player.propose([source(retention), source(twin)])

    assert reply.json['kept'] == []
    [dropped] = reply.json['dropped']
    assert dropped['reason'] == 'unknown-entity' and '2 entities' in dropped['detail']
    # Two files with one filename are told apart in the prompt.
    prompt = stub.completions[0]['messages'][0]['content']
    assert f'Source: {RETENTION}\n' in prompt and f'Source: retention-copy.md\n' in prompt


@pytest.mark.parametrize('malformed', [
    {'about': ['FEATURE-RETENTION#REQ-01'], 'evidence': [piece(RETENTION, 17, 17, 'MUST keep')]},
    {'text': '  ', 'about': ['FEATURE-RETENTION#REQ-01'], 'evidence': [piece(RETENTION, 17, 17, 'MUST keep')]},
    {'text': 'x', 'about': ['FEATURE-RETENTION#REQ-01']},
    {'text': 'x', 'about': ['FEATURE-RETENTION#REQ-01'], 'evidence': []},
    {'text': 'x', 'about': ['FEATURE-RETENTION#REQ-01'], 'evidence': 'MUST keep'},
    'a string', 7, None,
])
def test_a_malformed_candidate_is_dropped_and_never_recorded(player, stub, malformed):
    retention, _ = player.upload_fixtures()
    stub.output = answer(malformed)

    reply = player.propose([source(retention)])

    assert reply.status == 201 and reply.json['kept'] == []
    [dropped] = reply.json['dropped']
    assert dropped['reason'] in ('evidence-unresolved', 'unknown-entity') and 'malformed' in dropped['detail']
    assert Assertion.objects.count() == 0


def test_a_quote_may_cross_a_wrapped_line_and_a_candidate_may_cite_several_lines(player, stub):
    retention, _ = player.upload_fixtures()
    stub.output = answer(candidate('Purge records the deletion time.', ['FEATURE-RETENTION#REQ-02'],
                                   piece(RETENTION, 20, 21, 'MUST delete the session and record the deletion')))

    reply = player.propose([source(retention)])

    assert [d['reason'] for d in reply.json['dropped']] == []
    [kept] = reply.json['kept']
    assert (lambda a: (a['evidence'][0]['lineStart'], a['evidence'][0]['lineEnd']))(
        player.read(kept['assertion']).json) == (20, 21)


def test_the_same_candidate_twice_is_two_assertions_and_one_bad_one_does_not_stop_the_good(player, stub):
    retention, _ = player.upload_fixtures()
    bad = candidate('Bad.', ['FEATURE-RETENTION#REQ-01'], piece(RETENTION, 17, 17, 'MUST keep forever'))
    stub.output = answer(RETENTION_PERIOD, bad, RETENTION_PERIOD)

    reply = player.propose([source(retention)])

    assert [k['candidate'] for k in reply.json['kept']] == [RETENTION_PERIOD, RETENTION_PERIOD]
    assert [d['candidate'] for d in reply.json['dropped']] == [bad]
    assert Assertion.objects.count() == 2


def test_a_candidate_whose_source_changed_while_the_model_ran_is_dropped_by_the_assertion_record(player, stub):
    retention, _ = player.upload_fixtures()

    def output(_request):
        # The document is re-uploaded, shorter, while the model is running.
        player.reupload(retention, '# Session Retention\n', filename=RETENTION)
        return answer(RETENTION_PERIOD)
    stub.output = output

    reply = player.propose([source(retention)])

    assert reply.status == 201 and reply.json['kept'] == []
    [dropped] = reply.json['dropped']
    assert dropped['reason'] == 'evidence-unresolved' and 'evidence-unresolved:' in dropped['detail']
    assert Assertion.objects.count() == 0


def test_a_record_that_cannot_be_read_when_a_candidate_is_recorded_drops_it_as_unresolved(player, stub):
    work_item = player.loopback.work_item()
    player.loopback.set_text(work_item, 'Title', 'Keep sessions for 90 days.')
    player.settle()

    def output(_request):
        player.loopback.down = True
        return answer(candidate('A claim.', [work_item],
                                piece(f'work-item/{work_item}/description', 1, 1, 'Keep sessions')))
    stub.output = output

    reply = player.propose([{'workItemId': work_item}])

    [dropped] = reply.json['dropped']
    assert dropped['reason'] == 'evidence-unresolved' and 'source-unavailable' in dropped['detail']
    assert Assertion.objects.count() == 0


def test_the_run_record_is_not_served_as_statements(player, stub):
    retention, export = player.upload_fixtures()
    stub.output = answer(RETENTION_PERIOD)
    run = player.propose([source(retention), source(export)]).json['run']
    player.settle()

    served = player.sparql('SELECT * WHERE { GRAPH ?g { ?s ?p ?o } }').rows()
    assert not [r for r in served if run in ' '.join(map(str, r.values()))]
    assert not [r for r in served if 'raw' in str(r.get('p', '')).lower() and 'proposal' in str(r.get('p', ''))]
    assert not any(run in str(q) for q in player.semantics.store)


def test_the_run_record_cannot_hold_a_status_or_a_refusal_it_does_not_allow(player):
    base = dict(id='11111111-1111-4111-8111-111111111111', requester=PERSON, sources=[])
    for bad in (dict(status='unknown'), dict(status='ran', refusal='proposal-failed'),
                dict(status='refused'), dict(status='failed', refusal=None), dict(status='ran', requester='')):
        with pytest.raises(IntegrityError), transaction.atomic():
            ProposalRun.objects.create(**{**base, **bad})
    ProposalRun.objects.create(**base, status='ran')
    assert ProposalRun.objects.count() == 1


def test_an_unknown_run_is_not_found(player):
    reply = player.run_record('22222222-2222-4222-8222-222222222222')
    assert reply.status == 404 and reply.json['error'] == 'not-found'
