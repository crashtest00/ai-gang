"""Supersession-aware Retrieval REQ-01 … REQ-04 (Know PRD AC-01): a document
that Core records as superseded is withheld and its replacement named,
through the real route, over an index the real indexer filled, against the
stand-in for Core's artifact records (tests/retrieval_support.py)."""

from collections import Counter
from datetime import timedelta

import pytest

from extraction.models import ExtractionRecord
from index.models import IndexUnit
from retrieval.models import QueryLog
from tests.index_support import (  # noqa: F401 - fixtures
    core, extraction, index_once, redis_client, stream, upload_event,
)
from tests.retrieval_support import ask, status_core  # noqa: F401 - fixture

pytestmark = pytest.mark.django_db(transaction=True)

BOTH = 'How often does the quokka gateway retry a failed delivery?'
TEXT_A = 'The quokka gateway retries a failed delivery three times. The pelican lamp is painted green.\n'
TEXT_B = 'The quokka gateway retries a failed delivery seven times, with a pause between attempts.\n'
TEXT_C = 'The quokka gateway retries a failed delivery nine times and then raises an alarm.\n'
ONLY_A = 'Which colour is the pelican lamp painted?'


@pytest.fixture
def document(core, redis_client, status_core):
    """Uploads a document: its extraction, and its record in Core."""
    def upload(text, status=None):
        artifact_id, updated_at = extraction(text=text)
        status_core.artifacts[artifact_id] = updated_at.isoformat()
        status_core.artifact_status[artifact_id] = status
        return artifact_id
    return upload


@pytest.fixture
def pair(document):
    a, b = document(TEXT_A), document(TEXT_B)
    index_once()
    return a, b


def answered(client, question, **fields):
    status, body = ask(client, question, **fields)
    assert status == 200, body
    return body


def returned(body):
    """The artifacts whose passages the answer returns."""
    return {p['reference']['artifactId'] for p in body['passages']}


def named(body):
    """Withheld artifact -> what each of its entries names as its replacement."""
    entries = {}
    for entry in body['withheld']:
        entries.setdefault(entry['reference']['artifactId'], []).append(entry.get('supersededBy'))
    return entries


# --- REQ-01: a superseded document's passages are withheld ---------------------------

def test_req01_a_superseded_documents_passages_are_withheld_until_the_link_is_gone(client, pair, status_core):
    a, b = pair
    status_core.supersede(a, b)
    body = answered(client, BOTH)
    assert returned(body) == {b}
    assert named(body) == {a: [[b]]}
    status_core.superseded_by.clear()
    body = answered(client, BOTH)
    assert returned(body) == {a, b} and body['withheld'] == []


def test_req01_a_question_only_the_superseded_document_answers_is_not_nothing_relevant(client, document, status_core):
    a, b = document(TEXT_A), document('Invoices are filed by the finance team every Friday.\n')
    index_once()
    assert returned(answered(client, ONLY_A)) == {a}
    status_core.supersede(a, b)
    body = answered(client, ONLY_A)
    assert body['passages'] == [] and body['nothingRelevant'] is False
    # REQ-03: the entries are the same as when the replacement matches too.
    assert named(body) == {a: [[b]]}


def test_req01_in_a_chain_each_document_names_its_own_replacement(client, pair, document, status_core):
    a, b = pair
    c = document(TEXT_C)
    index_once()
    assert returned(answered(client, BOTH)) == {a, b, c}
    status_core.supersede(a, b)
    status_core.supersede(b, c)
    body = answered(client, BOTH)
    assert returned(body) == {c}
    assert named(body) == {a: [[b]], b: [[c]]}


def test_req01_two_documents_that_supersede_each_other_are_both_withheld(client, pair, status_core):
    a, b = pair
    status_core.supersede(a, b)
    status_core.supersede(b, a)
    body = answered(client, BOTH)
    assert body['passages'] == [] and named(body) == {a: [[b]], b: [[a]]}


# --- REQ-02: one test per row of the rule ----------------------------------------------

@pytest.mark.parametrize('status', ['Draft', 'WIP'])
def test_req02_an_unfinished_documents_link_does_not_count(client, pair, status_core, status):
    a, b = pair
    before = answered(client, BOTH)
    status_core.supersede(a, b)
    status_core.artifact_status[b] = status
    body = answered(client, BOTH)
    assert returned(body) == {a, b} and body['withheld'] == []
    # Exactly as if Core held no link: no key is added anywhere in the answer.
    volatile = ('ageSeconds',)
    assert ([{k: v for k, v in p.items() if k not in volatile} for p in body['passages']]
            == [{k: v for k, v in p.items() if k not in volatile} for p in before['passages']])
    assert body.keys() == before.keys()


@pytest.mark.parametrize('status', ['Ready for Audit', 'Audited', 'In Progress', 'Delivered', None])
def test_req02_a_finished_documents_link_counts_and_so_does_one_with_no_status(client, pair, status_core, status):
    a, b = pair
    status_core.supersede(a, b)
    status_core.artifact_status[b] = status
    body = answered(client, BOTH)
    assert returned(body) == {b} and named(body) == {a: [[b]]}


@pytest.mark.parametrize('error', [500, 404])
def test_req02_a_replacement_whose_record_cannot_be_read_counts(client, pair, status_core, error):
    a, b = pair
    status_core.supersede(a, b)
    status_core.artifact_errors[b] = error
    body = answered(client, BOTH)
    assert a not in returned(body)
    entry, = [w for w in body['withheld'] if w['reference']['artifactId'] == a]
    # REQ-03: the entry still names it, and says its status is unknown.
    assert entry['supersededBy'] == [b]
    assert 'superseded' in entry['reason'] and f'the status of {b} could not be read' in entry['reason']


def test_req02_a_document_linked_only_to_itself_is_returned(client, pair, status_core):
    a, b = pair
    status_core.supersede(a, a)
    body = answered(client, BOTH)
    assert returned(body) == {a, b} and body['withheld'] == []


def test_req02_one_counting_link_is_enough_and_only_it_is_named(client, pair, document, status_core):
    a, b = pair
    c = document(TEXT_C, 'Audited')
    index_once()
    status_core.artifact_status[b] = 'Draft'
    status_core.supersede(a, b)
    status_core.supersede(a, c)
    body = answered(client, BOTH)
    assert returned(body) == {b, c} and named(body) == {a: [[c]]}


# --- REQ-03: the withheld entry ----------------------------------------------------------

def test_req03_each_withheld_passage_has_its_own_entry_naming_every_replacement(client, document, status_core):
    filler = ' '.join(f'Paragraph filler number {n} about nothing.' for n in range(35))
    a = document(f'The quokka gateway retries three times. {filler}\n\nThe quokka gateway retries slowly. {filler}\n')
    b, c = document(TEXT_B), document(TEXT_C)
    index_once()
    units = set(IndexUnit.objects.filter(reference__artifactId=a).values_list('id', flat=True))
    assert len(units) >= 2
    status_core.supersede(a, c)
    status_core.supersede(a, b)
    body = answered(client, 'How often does the quokka gateway retry?')
    assert returned(body) == {b, c}
    assert {w['unitId'] for w in body['withheld']} == units and len(body['withheld']) == len(units)
    for entry in body['withheld']:
        assert set(entry) == {'unitId', 'class', 'reference', 'reason', 'supersededBy'}
        assert entry['supersededBy'] == [c, b]          # the order Core returns the links
        assert 'superseded' in entry['reason'] and 'could not be read' not in entry['reason']
    assert QueryLog.objects.get(id=body['queryId']).response['withheld'] == body['withheld']


def test_req03_a_document_both_superseded_and_out_of_date_has_one_entry_naming_its_replacement(client, pair,
                                                                                              status_core):
    a, b = pair
    status_core.artifacts[a] = (ExtractionRecord.objects.get(artifact_id=a).source_updated_at
                                + timedelta(minutes=1)).isoformat()
    # Only out of date: the entry has the four keys it always had.
    entry, = answered(client, BOTH)['withheld']
    assert set(entry) == {'unitId', 'class', 'reference', 'reason'} and 'not current' in entry['reason']
    status_core.supersede(a, b)
    entry, = answered(client, BOTH)['withheld']
    assert entry['supersededBy'] == [b] and 'not current' not in entry['reason']


# --- REQ-04: the answer follows Core's record at the time of the query -------------------

def test_req04_each_query_follows_the_link_and_the_status_with_no_re_indexing(client, pair, status_core):
    a, b = pair

    def ask_once():
        status_core.access_log.clear()
        body = answered(client, BOTH)
        reads = Counter(artifact for call, _, artifact in status_core.access_log if call == 'getArtifact')
        assert reads == {a: 1, b: 1}
        return body

    assert returned(ask_once()) == {a, b}
    status_core.supersede(a, b)
    status_core.artifact_status[b] = 'Draft'
    assert returned(ask_once()) == {a, b}
    status_core.artifact_status[b] = 'Ready for Audit'
    body = ask_once()
    assert returned(body) == {b} and named(body) == {a: [[b]]}
    status_core.artifact_status[b] = 'Draft'
    body = ask_once()
    assert returned(body) == {a, b} and body['withheld'] == []


def test_req04_with_core_unreachable_the_links_are_unknown_and_the_answer_says_so(client, pair, status_core, core):
    a, b = pair
    status_core.supersede(a, b)
    core.available = False
    body = answered(client, BOTH)
    assert returned(body) == {a, b} and body['statusUnavailable'] is True
    assert {p['sourceStatus']['state'] for p in body['passages']} == {'unavailable'}


def test_req04_a_replaced_files_old_passages_are_withheld_before_the_index_follows(client, pair, status_core,
                                                                                   redis_client):
    a, _ = pair
    old = set(IndexUnit.objects.filter(reference__artifactId=a).values_list('id', flat=True))
    assert returned(answered(client, ONLY_A)) == {a}
    new_at = ExtractionRecord.objects.get(artifact_id=a).source_updated_at + timedelta(minutes=5)
    status_core.artifacts[a] = new_at.isoformat()
    redis_client.xadd(stream(), upload_event(a, new_at, action='replaced'))

    def old_text_is_withheld():
        body = answered(client, ONLY_A)
        assert a not in returned(body) and body['incomplete'] is True
        assert {w['unitId'] for w in body['withheld'] if w['reference']['artifactId'] == a} == old
        assert all('supersededBy' not in w for w in body['withheld'])

    old_text_is_withheld()
    # Extracted anew, and not yet indexed: the index still marks the old units current.
    extraction(a, 'The pelican lamp is painted yellow.\n', updated_at=new_at)
    old_text_is_withheld()
