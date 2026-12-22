"""Semantic Retrieval REQ-06: only derived and promoted facts select; no
unpromoted or rejected assertion selects a passage, seeds a selection,
appears in a path or reaches a result. Assertions are entered, promoted and
rejected through memory-semantics' real routes, as Core relays a person's
call, and retrieval runs through the real route, interface and index
(tests/test_semantic_retrieval_support.py).

The prompt half of REQ-06's check (W's prompt through ScrumMaster's three
dispatch paths) is ScrumMaster's and the live campaign's: a prompt holds only
what this route returns, so a claim that no result holds is in no prompt."""

import json

import pytest

from retrieval.models import QueryLog
from tests.retrieval_evalset import QUESTIONS
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, answered, archive_api, checkout, core, corpus, deployment, layer, meta_core,
    redis_client, related_units, unit_lines)

pytestmark = pytest.mark.django_db(transaction=True)

NOTHING = next(q.text for q in QUESTIONS if not q.relevant)
# Each claim's distinctive token occurs in no corpus document or record.
CLAIMS = ('Standby trailers are logged by the zephyrine clerk.',
          'Standby trailers are photographed by the quillwort camera.',
          'Standby trailers are weighed on the marrowfat scale.')
TOKENS = ('zephyrine', 'quillwort', 'marrowfat')
# notes.md's three paragraphs, which nothing else relates (untyped, no entity).
EVIDENCE = ((3, 8), (10, 15), (17, 22))


def test_req06_only_the_promoted_facts_evidence_is_selected_and_no_claim_reaches_a_result(client, layer, corpus):
    W, R = corpus['W'], layer.entity(corpus['alpha'], 'REQ-04')
    ids = []
    for claim, (first, last) in zip(CLAIMS, EVIDENCE):
        entered = layer.enter(claim, [R], [{'artifactId': corpus['notes'], 'lineStart': first, 'lineEnd': last}])
        assert entered.status == 201, entered.body
        ids.append(entered.json['id'])
    assert layer.promote(ids[0]).status == 200
    assert layer.reject(ids[1], 'not observed').status == 200
    layer.settle()                     # the third stays open, an assertion

    for question in (NOTHING, 'Where do standby trailers wait, and who logs them?'):
        body = answered(client, question, workItemId=W, limit=50)
        notes = {u: paths for u, paths in related_units(body).items() if unit_lines(u)[0] == corpus['notes']}
        selected = {unit_lines(u)[1:]: paths for u, paths in notes.items()}
        # Only the first assertion's evidence, through a path whose last step is a promoted fact.
        assert set(selected) == {(1, 9)}, selected
        for paths in selected.values():
            for path in paths:
                assert path['steps'][-1]['category'] == 'promoted fact'
                assert path['steps'][-1]['entity'] == f'urn:vertair:assertion:{ids[0]}'
        # No path reaches the second or third assertion, or names any assertion's category.
        text = json.dumps(body)
        for unwanted in ids[1:]:
            assert f'urn:vertair:assertion:{unwanted}"' not in text
        assert '"category": "assertion"' not in text
        # No result, and no recorded query, holds any claim's text or token.
        logged = json.dumps(QueryLog.objects.get(pk=body['queryId']).response)
        for claim, token in zip(CLAIMS, TOKENS):
            assert claim not in text and token not in text
            assert claim not in logged and token not in logged
