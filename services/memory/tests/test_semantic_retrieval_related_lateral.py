"""Semantic Retrieval REQ-02 and REQ-09: ``related.rq``'s ``LATERAL`` form
(v7.2 pass 2, audit row 14) returns what its earlier form returned, and
costs a fraction of it.

``fixtures/related_one_optional_per_path.rq`` is the earlier text, as
``related.rq`` stood before the rewrite: one OPTIONAL per path and per
lookup, about 44 in a chain. Oxigraph planned that chain at a cost growing
about cubically with its length (some 70 ms per query on an empty store) and
evaluated its target-span block over the whole store, which on a loaded
deployment took the query past the route's 3 s limit.

Both texts run as the route runs them: written by ``selection.bind`` and sent
to the real semantic query interface (memory-semantics' endpoint over its
Oxigraph store) by ``interface.ask``, over the related tests' corpus
(tests/test_semantic_retrieval_support.py) grown with the shapes ``related``
reads: a comment, a delivery artifact and its ``aig:produced`` record, a
promoted fact whose evidence is a record location and which is about the
delivery, and an open assertion, which no path follows.
"""

import json
import time
from pathlib import Path

import pytest

from retrieval import interface, selection, seeds
from semantics.records.names import delivery_node, normalize_reference
from tests.test_semantic_retrieval_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, archive_api, checkout, core, corpus, deployment, layer, meta_core,
    redis_client)

pytestmark = pytest.mark.django_db(transaction=True)

EARLIER = Path(__file__).resolve().parent / 'fixtures' / 'related_one_optional_per_path.rq'
PREFIX = 'PREFIX aig: <urn:vertair:ontology:>\n'


def text(template: Path, seed_rows=(), passage_rows=()) -> str:
    """related's text from ``template``, written by the route's own binder."""
    shipped = selection.QUERY
    selection.QUERY = template
    try:
        return selection.bind(list(seed_rows), list(passage_rows))
    finally:
        selection.QUERY = shipped


def results(layer, query: str) -> dict:
    """The endpoint's SPARQL JSON, as sent to the route's interface."""
    response = layer.sparql(query, how='direct')
    assert response.status == 200, (response.status, response.body)
    return response.json


def column(layer, query: str, name: str) -> list[str]:
    return [row[name] for row in layer.sparql(PREFIX + query, how='direct').rows()]


@pytest.fixture
def grown(layer, corpus):
    """The corpus with every shape related.rq reads (see the module's docstring)."""
    W, R = corpus['W'], layer.entity(corpus['alpha'], 'REQ-04')
    comment = layer.comment(W, 'The gate radio relays every standby call to the dock office.')
    url = 'https://git.example.com/Acme/Yard/pull/9'
    layer.delivery(W, 'pull_request', url)
    layer.settle(index=False)
    pull = delivery_node('pull_request', normalize_reference(url)).value
    fact = layer.enter('The standby lane was built in one pull request.', [R, pull],
                       [{'owner': 'core', 'recordClass': 'work_item', 'recordId': W,
                         'recordField': f'comments[{comment}].body'}])
    assert fact.status == 201, fact.body
    assert layer.promote(fact.json['id']).status == 200
    held = layer.enter('The dock office answers within a minute.', [R, layer.entity(corpus['beta'], 'REQ-07')],
                       [{'artifactId': corpus['beta'], 'lineStart': 40, 'lineEnd': 40}])
    assert held.status == 201, held.body
    layer.settle(index=False)
    return dict(corpus, comment=comment, pull=pull, promoted=fact.json['id'], open=held.json['id'])


def seed_sets(layer, grown) -> list[tuple[str, list, list]]:
    """(name, seed rows, passage rows): every work item, identity, document
    identifier, record and produced record the store holds, each alone;
    windows over every document; an unresolved seed; and a mixed set."""
    work_items = column(layer, 'SELECT DISTINCT ?w WHERE { ?w a aig:WorkItem } ORDER BY ?w', 'w')
    identities = column(layer, 'SELECT DISTINCT ?i WHERE { ?x aig:identity ?i } ORDER BY ?i', 'i')
    documents = column(layer, 'SELECT DISTINCT ?i WHERE { ?x aig:documentIdentifier ?i } ORDER BY ?i', 'i')
    records = column(layer, 'SELECT DISTINCT ?x WHERE { ?x a ?t FILTER(?t IN (aig:Comment, aig:PullRequest, '
                            'aig:Commit, aig:CIBuild, aig:Deployment, aig:Session, aig:A2ATask, aig:A2AMessage, '
                            'aig:Claim)) } ORDER BY ?x', 'x')
    produced = column(layer, 'SELECT DISTINCT ?c WHERE { ?g aig:sourceReference ?s . ?s aig:coreRecord ?c . '
                             'GRAPH ?g { ?p aig:produced ?d } } ORDER BY ?c', 'c')
    lines = layer.sparql(PREFIX + 'SELECT ?d (MAX(?l) AS ?n) WHERE { ?x aig:inDocument ?d ; aig:line ?l } '
                                  'GROUP BY ?d ORDER BY ?d', how='direct').rows()
    # The fixture must hold each shape, or the comparison below proves less than it says.
    assert work_items and identities and documents and produced, (work_items, identities, documents, produced)
    assert grown['pull'] in records and any(grown['comment'] in r for r in records), records

    def literal(value):
        return json.dumps(value, ensure_ascii=False)

    sets = [(f'work item {w}', [seeds.Seed(f'<{w}>', 'workItemId')], []) for w in work_items]
    sets += [(f'identity {i}', [seeds.Seed(literal(i), 'question')], []) for i in identities]
    sets += [(f'document {i}', [seeds.Seed(literal(i), 'question')], []) for i in documents]
    sets += [(f'record {x}', [seeds.Seed(f'<{x}>', 'ranking')], []) for x in records]
    sets += [(f'produced {c}', [seeds.Seed(literal(c), 'ranking')], []) for c in produced]
    for row in lines:
        last = int(row['n'])
        windows = [seeds.Seed(literal(f'unit:{k}'), 'ranking', (f"<{row['d']}>", start, start + (k % 3) * 3), k)
                   for k, start in enumerate(range(1, last + 8, 4))]
        sets.append((f"passages {row['d']}", [], windows))
    notes = f"<urn:vertair:artifact:{grown['notes']}>"
    sets.append(('untyped passage', [], [seeds.Seed('"unit:n"', 'ranking', (notes, 3, 8), 1)]))
    sets.append(('unresolved', [seeds.work_item('00000000-0000-4000-8000-000000000000'),
                                seeds.Seed('"FEATURE-NONE#REQ-01"', 'question')], []))
    alpha = f"<urn:vertair:artifact:{grown['alpha']}>"
    sets.append(('mixed', [seeds.work_item(grown['W']), seeds.Seed('"FEATURE-DELTA"', 'question'),
                           seeds.Seed(f"<{grown['pull']}>", 'ranking'), seeds.Seed(literal(produced[0]), 'random'),
                           seeds.work_item('00000000-0000-4000-8000-000000000000')],
                 [seeds.Seed('"unit:m"', 'ranking', (alpha, 25, 25), 7)]))
    return sets


def test_the_lateral_form_returns_the_earlier_forms_rows_columns_and_order(layer, grown):
    sets = seed_sets(layer, grown)
    empty = []
    for name, seed_rows, passage_rows in sets:
        now = results(layer, text(selection.QUERY, seed_rows, passage_rows))
        before = results(layer, text(EARLIER, seed_rows, passage_rows))
        # The same variables, and the same rows with the same terms (datatypes included) in the same order:
        # related.rq's ORDER BY does not order every column, and the route reads the rows in the order sent.
        assert now['head'] == before['head'], name
        assert now['results']['bindings'] == before['results']['bindings'], name
        if not now['results']['bindings']:
            empty.append(name)
    print('related.rq: %d seed sets compared; empty in both: %s' % (len(sets), empty))
    assert 'unresolved' in empty and 'untyped passage' in empty, empty
    assert not [name for name in empty if name.split(' ')[0] in ('work', 'identity', 'document', 'produced',
                                                                 'passages', 'mixed')], empty
    # And the route's own client reads the same rows from the shipped text.
    W = [seeds.work_item(grown['W'])]
    assert interface.ask(text(selection.QUERY, W)).rows == interface.ask(text(EARLIER, W)).rows
    shapes = {(row['rel1'], row.get('rel2')) for row in interface.ask(text(selection.QUERY, W)).rows
              if row['hops'] >= 1}
    assert {('implements', 'cited-by'), ('implements', 'promoted-fact'), ('implements', 'evidence')} <= shapes


# The cost guard. Both texts answer the same seeds in the interface's own query process (``Served.run``, which
# every /sparql request runs its query through), interleaved, each case's best of ROUNDS; machine speed and
# load scale both alike and cancel out of the ratio. It is timed there rather than at the HTTP route because
# the route adds, to every query alike, the derivation-state signal (a poll of every source) and the query
# record, about 0.1 s here, which would only dilute the ratio. Measured on the build host (v7.2 pass 2): the
# earlier text took 6-8.5x the LATERAL text's time in-process over the evaluation set's served store (about 120
# against 17 ms for each of the seven deployment query texts), and 4.8x through the endpoint's query process
# (279 against 58 ms); over this corpus 6.0-6.2x in five runs (49-52 against 304-312 ms for the three cases).
# With the earlier text shipped as related.rq, this test measured 1.0 and failed. MIN_RATIO sits well under
# every measurement and well over 1.
MIN_RATIO = 2.5
ROUNDS = 7


def test_the_lateral_form_costs_a_fraction_of_the_one_optional_per_path_form(layer, grown):
    served = layer.endpoint.served
    alpha = f"<urn:vertair:artifact:{grown['alpha']}>"
    cases = [([seeds.work_item(grown['W'])], []),
             (seeds.from_question('What cites FEATURE-ALPHA#REQ-04 and FEATURE-DELTA?'), []),
             ([seeds.work_item(grown['W'])], [seeds.Seed('"unit:1"', 'ranking', (alpha, 18, 30), 1),
                                              seeds.Seed('"unit:2"', 'ranking', (alpha, 1, 3), 2)])]
    texts = {form: [text(template, s, p) for s, p in cases]
             for form, template in (('now', selection.QUERY), ('before', EARLIER))}
    best, bodies = {}, {}
    for _ in range(ROUNDS):
        for form, queries in texts.items():
            for i, query in enumerate(queries):
                started = time.perf_counter()
                outcome = served.run(query, time_limit=30, result_limit=10_000)
                elapsed = time.perf_counter() - started
                assert outcome.ok and outcome.count, (form, i, outcome)
                best[form, i] = min(best.get((form, i), elapsed), elapsed)
                bodies[form, i] = outcome.body
    assert all(bodies['now', i] == bodies['before', i] for i in range(len(cases)))
    now = sum(best['now', i] for i in range(len(cases)))
    before = sum(best['before', i] for i in range(len(cases)))
    print(f'related.rq in the query process: LATERAL {now * 1000:.1f} ms, one OPTIONAL per path '
          f'{before * 1000:.1f} ms, ratio {before / now:.1f} (bound {MIN_RATIO})')
    assert before >= MIN_RATIO * now, (now, before)
