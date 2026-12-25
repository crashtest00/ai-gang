"""Agent Memory Query REQ-06: a mid-task answer holds at most 10 passages and
12,000 characters, cut whole entry by whole entry, and says what it left out."""

import json

import pytest

from index import embedding
from index.models import IndexUnit
from retrieval import service
from retrieval.models import QueryLog
from tests.index_support import core, redis_client  # noqa: F401 - fixtures
from tests.mid_task_support import caller, modules, post, token  # noqa: F401 - fixtures
from tests.retrieval_support import ask, closed_core, status_core  # noqa: F401 - fixtures
from tests.test_retrieval_duplicates import index, library

through_the_route = pytest.mark.django_db(transaction=True)
QUESTION = 'The outbox retries a failed delivery'


@pytest.fixture(autouse=True)
def one_embedding(monkeypatch):
    """Give every indexed passage the question's own embedding: these tests are
    about length, and embedding hundreds of long passages takes minutes."""
    real = embedding.embed_units
    monkeypatch.setattr(embedding, 'embed_units', lambda texts: real([QUESTION]) * len(texts))


def text_of(n, length):
    """A passage that answers the question, unlike every other ``n``."""
    return (f'The outbox retries a failed delivery, case {n}. ' + f'detail{n}x ' * length)[:length].rstrip().ljust(
        length, '.')


def asked(client, token, **fields):
    """A mid-task answer: ``(text, body)``."""
    response = post(client, {'question': QUESTION, 'caller': caller(), **fields}, token)
    assert response.status_code == 200, response.content
    return response.content.decode(), response.json()


@through_the_route
def test_req06_no_limit_raises_either_bound(client, closed_core, token):
    for n in range(60):
        index(library(text_of(n, 2000)))
    for limit, most in ((None, 10), (1, 1), (3, 3), (10, 10), (50, 10), (1000, 10), (10 ** 30, 10)):
        raw, body = asked(client, token, **({'limit': limit} if limit else {}))
        assert 1 <= len(body['passages']) <= most and len(raw) <= 12_000
        assert len(body['passages']) + body['omitted']['passages'] == most
        assert QueryLog.objects.get(pk=body['queryId']).parameters['limit'] == most
        for passage in body['passages']:
            assert passage['text'] == IndexUnit.objects.get(pk=passage['unitId']).text


@through_the_route
def test_req06_ten_short_passages_are_all_returned(client, closed_core, token):
    for n in range(12):
        index(library(text_of(n, 80)))
    _, body = asked(client, token)
    assert [p['rank'] for p in body['passages']] == list(range(1, 11))
    assert body['omitted'] == {'passages': 0, 'sources': 0, 'withheld': 0, 'other': 0}


@through_the_route
def test_req06_another_caller_keeps_its_own_limit_and_body(client, closed_core):
    for n in range(60):
        index(library(text_of(n, 2000)))
    status, body = ask(client, QUESTION, limit=50, caller={'kind': 'person', 'actor': 'jo'})
    assert status == 200 and len(body['passages']) == 50 and 'omitted' not in body


def ranked_as(monkeypatch, *unit_ids):
    """Make the ranking return these units' candidates in this order."""
    real = service.ranking.rank

    def rank(*args, **kwargs):
        return sorted(real(*args, **kwargs), key=lambda candidate: unit_ids.index(candidate.unit_id))
    monkeypatch.setattr(service.ranking, 'rank', rank)


@through_the_route
def test_req06_a_passage_too_long_is_skipped_and_the_next_one_keeps_its_rank(client, closed_core, token, monkeypatch):
    long, short = index(library(text_of(1, 12_500))), index(library(text_of(2, 300)))
    ranked_as(monkeypatch, long, short)
    _, body = asked(client, token)
    assert [(p['unitId'], p['rank']) for p in body['passages']] == [(short, 2)]
    assert body['omitted']['passages'] == 1


@through_the_route
def test_req06_when_every_passage_is_too_long_none_is_returned_and_the_flags_stand(client, closed_core, token):
    for n in range(3):
        index(library(text_of(n, 12_500)))
    _, body = asked(client, token)
    assert body['passages'] == [] and body['nothingRelevant'] is False
    assert body['omitted']['passages'] == 3


@through_the_route
def test_req06_a_collapsed_passage_keeps_its_own_source_and_counts_the_rest(client, closed_core, token, monkeypatch):
    # The rankings go deep enough to hold every copy, which at an agent's own limit they need not.
    real = service.ranking.rank
    monkeypatch.setattr(service.ranking, 'rank', lambda *args, **kwargs: real(*args, **{**kwargs, 'limit': 50}))
    for _ in range(40):
        index(library(text_of(1, 3000)))
    raw, body = asked(client, token)
    passage, = body['passages']
    assert passage['sources'][0]['unitId'] == passage['unitId']
    assert len(passage['sources']) + body['omitted']['sources'] == 40
    assert 1 < len(passage['sources']) < 40 and len(raw) <= 12_000


# --- The cut itself, over bodies built by hand -----------------------------------------------

def whole(**fields):
    return {'notice': 'n', 'question': 'q', 'scopesSearched': [], 'passages': [], 'withheld': [],
            'incomplete': True, 'incompleteReasons': [], 'nothingRelevant': False, 'statusUnavailable': True,
            'queryId': 1, **fields}


def size(body):
    return len(service.render(body))


def test_req06_the_entries_are_added_in_the_specified_order():
    # Every entry fits but for the room: each kind is cut only after the kinds before it are in.
    entry = 'x' * 1500
    body = whole(passages=[{'rank': 1, 'text': entry, 'sources': [entry, entry]}, {'rank': 2, 'text': entry}],
                 withheld=[entry, entry], scopesSearched=[entry], incompleteReasons=[entry, entry])
    cut = service._within_bound(body)
    assert [p['rank'] for p in cut['passages']] == [1, 2]
    assert len(cut['passages'][0]['sources']) == 2 and len(cut['withheld']) == 2
    assert len(cut['scopesSearched']) == 1 and cut['incompleteReasons'] == []
    assert cut['omitted'] == {'passages': 0, 'sources': 0, 'withheld': 0, 'other': 2}
    assert size(cut) <= 12_000 < size(cut) + 1500


def test_req06_a_short_entry_after_one_that_does_not_fit_is_still_used():
    long, short = 'x' * 12_000, 'y'
    cut = service._within_bound(whole(
        passages=[{'rank': 1, 'text': long}, {'rank': 2, 'text': short, 'sources': [short, long, short]}],
        withheld=[long, short], incompleteReasons=[long, short],
        semantic={'used': True, 'seeds': [long, short], 'unresolvedSeeds': [], 'queryRecords': [7]}))
    assert cut['passages'] == [{'rank': 2, 'text': short, 'sources': [short, short]}]
    assert cut['withheld'] == [short] and cut['incompleteReasons'] == [short]
    assert cut['semantic'] == {'used': True, 'seeds': [short], 'unresolvedSeeds': [], 'queryRecords': [7]}
    assert cut['omitted'] == {'passages': 1, 'sources': 1, 'withheld': 1, 'other': 2}


def test_req06_the_flags_keep_the_values_they_had_before_the_cut():
    cut = service._within_bound(whole(incompleteReasons=['x' * 12_000]))
    assert (cut['incomplete'], cut['nothingRelevant'], cut['statusUnavailable']) == (True, False, True)
    assert cut['incompleteReasons'] == [] and cut['omitted']['other'] == 1


def test_req06_the_whole_body_is_measured_escaped_to_the_character():
    room = 12_000 - size(service._within_bound(whole(passages=[{'text': ''}])))
    exact = 'é' * (room // 6) + 'x' * (room % 6)
    fits = service._within_bound(whole(passages=[{'text': exact}]))
    assert size(fits) == 12_000 and fits['passages'] == [{'text': exact}]
    assert service._within_bound(whole(passages=[{'text': exact + 'x'}]))['passages'] == []


def test_req06_the_cut_leaves_the_body_it_is_given_as_it_was():
    body = whole(passages=[{'text': 'a', 'sources': ['b', 'c']}], semantic={'seeds': ['d']})
    before = json.dumps(body)
    service._within_bound(body)
    assert json.dumps(body) == before
