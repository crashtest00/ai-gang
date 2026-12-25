"""Agent Memory Query REQ-12: the queries of one session, or of one work item."""

from datetime import timedelta

import pytest
from django.utils import timezone

from retrieval.models import QueryLog
from tests.index_support import core, redis_client  # noqa: F401 - fixtures
from tests.mid_task_support import (  # noqa: F401 - fixtures
    AGENT, ITEM, ask_as, caller, modules, post, token, unknown_id)
from tests.retrieval_support import ask, closed_core, status_core  # noqa: F401 - fixtures

pytestmark = pytest.mark.django_db(transaction=True)


def listed(client, **asked):
    response = client.get('/retrieve/queries', asked)
    assert response.status_code == 200, response.content
    return response.json()


def test_req12_a_sessions_queries_and_a_work_items_are_listed(client, closed_core, token):
    other = unknown_id()
    mine = [ask_as(client, token, f'question {n}')[1]['queryId'] for n in range(2)]
    elsewhere = ask_as(client, token, 'question 2', caller=caller(sessionId='session-2'))[1]['queryId']
    dispatch = post(client, {'question': 'dispatch', 'caller': {'kind': 'scrummaster', 'workItemId': ITEM}}).json()
    ask_as(client, token, 'another item', caller=caller(sessionId='session-3', workItemId=other))
    ask(client, 'no caller', workItemId=ITEM)

    body = listed(client, sessionId='session-1')
    assert list(body) == ['queries', 'count'] and body['count'] == 2
    assert [q['queryId'] for q in body['queries']] == mine
    first = QueryLog.objects.get(pk=mine[0])
    assert body['queries'][0] == {
        'queryId': mine[0], 'recordedAt': first.created_at.isoformat(), 'question': 'question 0',
        'caller': {'kind': 'agent', 'identity': AGENT, 'sessionId': 'session-1', 'workItemId': ITEM}}
    for given in (ITEM, ITEM.upper()):
        body = listed(client, workItemId=given)
        assert [q['queryId'] for q in body['queries']] == [*mine, elsewhere, dispatch['queryId']]
        assert body['count'] == 4


def test_req12_the_oldest_is_first_and_a_tie_goes_by_query_id(client, db):
    now = timezone.now()
    rows = [QueryLog.objects.create(question=f'q{n}', scopes_searched=[], parameters={}, response={},
                                    index_incomplete=False, caller_kind='agent', caller_session_id='s')
            for n in range(120)]
    for row, at in ((rows[0], now), (rows[1], now - timedelta(hours=1)), (rows[2], now - timedelta(hours=1))):
        QueryLog.objects.filter(pk=row.pk).update(created_at=at)
    QueryLog.objects.filter(pk__gt=rows[2].pk).update(created_at=now + timedelta(hours=1))
    body = listed(client, sessionId='s')
    assert [q['queryId'] for q in body['queries']] == [r.pk for r in (rows[1], rows[2], rows[0], *rows[3:])]
    assert body['count'] == 120


def test_req12_an_id_nothing_was_asked_for_gives_an_empty_list(client, db):
    assert listed(client, sessionId='nobody') == {'queries': [], 'count': 0}
    assert listed(client, workItemId=unknown_id()) == {'queries': [], 'count': 0}


@pytest.mark.parametrize('query', ['', f'sessionId=s&workItemId={ITEM}', 'sessionId=s&limit=5', 'limit=5',
                                   'sessionId=s&sessionId=t', 'sessionId=', 'workItemId=', 'sessionId=%00'])
def test_req12_any_other_request_is_refused(client, db, query):
    response = client.get(f'/retrieve/queries?{query}')
    assert response.status_code == 400 and list(response.json()) == ['error']


def test_req12_the_list_is_read_only(client, db):
    assert client.post('/retrieve/queries').status_code == 405
