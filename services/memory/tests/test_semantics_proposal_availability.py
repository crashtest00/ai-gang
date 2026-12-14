"""When proposal is unavailable or fails (Assertions REQ-05's Memory half,
REQ-06, REQ-14; build brief I-13), against the stand-in for memory-proposer:
the availability read, the ``proposal-unavailable`` refusal and its record,
the calls that must behave as when proposal is available, a runtime that
never answers, and the relay secret on the proposal route."""

import time

import pytest

from semantics.models import Assertion, AssertionCall
from tests.test_semantics_assertions_support import ASSERTION
from tests.test_semantics_proposal_support import (  # noqa: F401 - fixtures
    PERSON, RETENTION, RETENTION_PERIOD, SECRET, _production_cache_is_fresh, answer, available, entity_iri,
    evidence, insufficient_capacity, meta_core, model_failed, player, runs, source, stub)

pytestmark = pytest.mark.django_db(transaction=True)


# --- the availability read ---------------------------------------------------------------------------

def test_the_availability_read_returns_available_and_the_model(player, stub):
    reply = player.availability()

    assert reply.status == 200
    assert reply.json['available'] is True and reply.json['state'] == 'available' and reply.json['reason'] is None
    assert reply.json['model']['name'] == 'qwen3-4b-instruct-2507' and reply.json['model']['license'] == 'Apache-2.0'
    assert reply.json['capacity']['sufficient'] is True


def test_the_availability_read_needs_no_relay_secret_and_no_actor(player):
    assert player.call('GET', '/proposal-availability', secret=None, actor=None).status == 200
    assert player.call('GET', '/proposal-availability', secret='wrong', actor=None).status == 200


def test_the_availability_read_returns_insufficient_capacity_with_the_figures(player, stub):
    stub.status = insufficient_capacity()

    reply = player.availability()

    assert reply.status == 200
    assert (reply.json['available'], reply.json['state'], reply.json['reason']) == \
        (False, 'unavailable', 'insufficient-capacity')
    assert reply.json['capacity'] == {'host_available_bytes': 9_000_000_000, 'container_limit_bytes': 3_000_000_000,
                                      'available_bytes': 3_000_000_000, 'required_bytes': 4_831_838_208,
                                      'sufficient': False}


def test_the_availability_read_returns_model_failed_with_the_load_error(player, stub):
    stub.status = model_failed()

    reply = player.availability()

    assert (reply.json['available'], reply.json['reason']) == (False, 'model-failed')
    assert reply.json['error'] == 'llama-server exited with status 1: error loading model'


def test_a_model_still_loading_is_unavailable_and_says_so(player, stub):
    stub.status = {**available(), 'state': 'loading', 'available': False}

    reply = player.availability()

    assert (reply.json['available'], reply.json['state'], reply.json['reason']) == (False, 'loading', 'loading')


@pytest.mark.parametrize('how', ['stopped', 'garbage'])
def test_a_proposer_that_does_not_answer_is_reported_unreachable(player, stub, how):
    if how == 'stopped':
        stub.stop()
    else:
        stub.status = ['not', 'the', 'reporter']

    reply = player.availability()

    assert reply.status == 200
    assert (reply.json['available'], reply.json['reason']) == (False, 'proposer-unreachable')
    assert reply.json['error'] and reply.json['model'] is None


# --- the proposal call is refused, and the refusal recorded -----------------------------------------------

@pytest.mark.parametrize('status, reason', [
    (insufficient_capacity, 'insufficient-capacity'), (model_failed, 'model-failed')])
def test_a_proposal_request_is_refused_with_the_reason_and_recorded(player, stub, status, reason):
    retention, _ = player.upload_fixtures()
    stub.status = status()

    reply = player.propose([source(retention)])

    assert reply.status == 503 and reply.json['error'] == 'proposal-unavailable'
    assert reply.json['reason'] == reason and reply.json['state'] == 'unavailable'
    assert reply.json['capacity'] == stub.status['capacity'] and reply.json['detail'] == stub.status['error']
    assert stub.completions == []                                          # the model was not asked
    [run] = runs()
    assert (run.pk, run.status, run.refusal, run.requester) == (reply.json['run'], 'refused',
                                                                'proposal-unavailable', PERSON)
    assert run.sources[0]['artifactId'] == retention and run.model['model']['name'] == 'qwen3-4b-instruct-2507'
    assert run.kept == [] and run.dropped == [] and run.raw_output is None
    entry = AssertionCall.objects.get(pk=int(reply.headers['AIGang-Assertion-Call']))
    assert (entry.operation, entry.actor, entry.status, entry.refusal) == ('propose', PERSON, 503,
                                                                           'proposal-unavailable')
    assert player.run_record(run.pk).json['refusal'] == 'proposal-unavailable'
    assert Assertion.objects.count() == 0


def test_a_stopped_proposer_refuses_the_request_and_records_it(player, stub):
    retention, _ = player.upload_fixtures()
    stub.stop()

    reply = player.propose([source(retention)])

    assert reply.status == 503 and reply.json['reason'] == 'proposer-unreachable' and reply.json['detail']
    [run] = runs()
    assert run.status == 'refused' and run.model is None


def test_entry_promotion_rejection_and_the_assertions_query_work_while_proposal_is_unavailable(player, stub):
    retention, _ = player.upload_fixtures()
    stub.status = insufficient_capacity()
    assert player.propose([source(retention)]).status == 503

    requirement = entity_iri(retention, 'REQ-01')
    first = player.enter('Kept for 90 days.', [requirement], [evidence(retention, 17)])
    second = player.enter('Kept for ever.', [requirement], [evidence(retention, 17)])
    assert first.status == 201 and second.status == 201
    assert player.promote(first.json['id']).json['state'] == 'promoted'
    assert player.reject(second.json['id'], 'wrong').json['state'] == 'rejected'
    assert [(r['text'], r['category']) for r in player.assertions(requirement)] == [
        ('Kept for 90 days.', 'urn:aigang:ontology:PromotedFact')]
    assert player.read(second.json['id']).status == 200
    assert player.sparql('ASK { ?s ?p ?o }').json['boolean'] is True


def test_raising_the_limit_makes_proposal_available_again(player, stub):
    retention, _ = player.upload_fixtures()
    stub.status = insufficient_capacity()
    assert player.propose([source(retention)]).status == 503
    stub.status = available()
    stub.output = answer(RETENTION_PERIOD)

    assert player.availability().json['available'] is True
    reply = player.propose([source(retention)])

    assert reply.status == 201 and len(reply.json['kept']) == 1
    assert [r.status for r in runs()] == ['refused', 'ran']


# --- a run that never answers, or answers nothing usable (build brief I-13) ----------------------------

def test_a_run_that_never_answers_ends_at_the_timeout_and_is_recorded_with_its_error(player, stub, settings):
    retention, _ = player.upload_fixtures()
    settings.MEMORY_PROPOSER_TIMEOUT_SECONDS = 1
    stub.delay = 4
    started = time.monotonic()

    reply = player.propose([source(retention)])

    assert time.monotonic() - started < 3.5          # not the stub's delay, and no hang
    assert reply.status == 502 and reply.json['error'] == 'proposal-failed' and 'timed out' in reply.json['message']
    [run] = runs()
    assert (run.status, run.refusal, run.pk) == ('failed', 'proposal-failed', reply.json['run'])
    assert 'timed out' in run.message and run.raw_output is None and run.kept == []
    assert Assertion.objects.count() == 0


def test_a_runtime_that_answers_an_error_fails_the_run(player, stub):
    retention, _ = player.upload_fixtures()
    stub.completion_status = 500

    reply = player.propose([source(retention)])

    assert reply.status == 502 and 'HTTP 500' in reply.json['message']
    assert [r.status for r in runs()] == ['failed']


def test_a_runtime_that_is_gone_while_its_reporter_still_answers_fails_the_run(player, stub, settings):
    retention, _ = player.upload_fixtures()
    settings.MEMORY_PROPOSER_URL = 'http://127.0.0.1:1'      # nothing listens: the runtime was killed

    reply = player.propose([source(retention)])

    assert reply.status == 502 and reply.json['error'] == 'proposal-failed' and 'refused' in reply.json['message']
    assert [r.status for r in runs()] == ['failed']


@pytest.mark.parametrize('output', ['', '   ', 'not json', '[]', '{"candidates": "x"}', '{"other": []}', 'null'])
def test_an_answer_that_is_not_the_schemas_json_fails_the_run_and_keeps_what_was_said(player, stub, output):
    retention, _ = player.upload_fixtures()
    stub.output = output

    reply = player.propose([source(retention)])

    assert reply.status == 502 and reply.json['error'] == 'proposal-failed'
    [run] = runs()
    assert run.status == 'failed' and run.raw_output == (output if output.strip() else None)
    assert run.kept == [] and Assertion.objects.count() == 0


def test_a_run_with_no_candidates_is_a_run_that_kept_none(player, stub):
    retention, _ = player.upload_fixtures()
    stub.output = answer()

    reply = player.propose([source(retention)])

    assert reply.status == 201 and reply.json['kept'] == [] and reply.json['dropped'] == []
    assert [r.status for r in runs()] == ['ran']


# --- the relay secret (REQ-14) ---------------------------------------------------------------------------

@pytest.mark.parametrize('secret', [None, '', 'wrong', SECRET + 'x'])
def test_a_proposal_without_the_relay_secret_is_refused_and_leaves_no_record(player, stub, secret):
    retention, _ = player.upload_fixtures()

    reply = player.propose([source(retention)], secret=secret)

    assert reply.status == 403 and reply.json['error'] == 'relay-required'
    assert stub.completions == [] and stub.status_reads == 0
    assert runs() == [] and AssertionCall.objects.count() == 0


def test_a_proposal_without_an_actor_is_refused_and_leaves_no_record(player, stub):
    retention, _ = player.upload_fixtures()

    reply = player.propose([source(retention)], actor=None)

    assert reply.status == 400 and reply.json['error'] == 'actor-required'
    assert stub.completions == [] and runs() == [] and AssertionCall.objects.count() == 0


def test_the_proposal_route_has_no_other_methods_and_the_run_read_needs_no_secret(player, stub):
    retention, _ = player.upload_fixtures()
    stub.output = answer(RETENTION_PERIOD)
    run = player.propose([source(retention)]).json['run']

    assert player.call('GET', f'/proposals/{run}', secret=None, actor=None).status == 200
    assert player.call('GET', '/proposals', secret=None, actor=None).status == 404
    assert player.call('DELETE', f'/proposals/{run}').status == 405
    assert player.call('POST', f'/proposals/{run}', {}).status == 404
