"""REQ-05 and AC-04: paths named, and restatement candidates.

The Source test corpus (``fixtures/semantics/specifications/corpus/``) is
written for Source to the shape of the V5 replay: one requirement,
FEATURE-GATEWAY's REQ-04, whose scope is restated in four documents. Two
restatements cite it (one by a qualified citation, one by link and
identifiers) and two do not. One more document discusses it, citing it
and naming two of its paths, and is not a restatement. Three decoys name
two, two and one of its paths for their own reasons.

Known ranks, by paths shared with REQ-04's four:

    rank  document                    shares  cites REQ-04
    1-2   restate-cites-qualified        4        yes
          restate-silent-one            4        no
    3-4   restate-cites-link            3        yes
          restate-silent-two            3        no
    5-7   discussion, decoy-one,        2        discussion only
          decoy-two
    -     decoy-three                   1        (below the default N of 2)
"""

import pytest

from tests.test_semantics_specifications_support import (  # noqa: F401 - fixtures
    _production_cache_is_fresh, meta_core, spec)

pytestmark = pytest.mark.django_db(transaction=True)

CORPUS = 'corpus/'
PATHS = ['services/core/gateway/auth.py', 'services/core/gateway/rate_limit.py', 'services/core/gateway/routes.py',
         'services/memory/index/store.py']
UPLOADS = {   # fixture -> (the file name it is stored under, the entity that restates)
    'requirement.md': ('requirement.md', 'FEATURE-GATEWAY#REQ-04'),
    'restate-cites-qualified.md': ('restate-cites-qualified.md', 'FEATURE-RESTATE-ONE#REQ-07'),
    'restate-cites-link.md': ('restate-cites-link.md', 'FEATURE-RESTATE-TWO#REQ-09'),
    'restate-silent-one.md': ('restate-silent-one.md', 'FEATURE-RESTATE-THREE#REQ-02'),
    'restate-silent-two.md': ('restate-silent-two.md', 'FEATURE-RESTATE-FOUR#REQ-03'),
    'discussion.md': ('discussion.md', 'FEATURE-DISCUSSION#REQ-05'),
    'decoy-one.md': ('decoy-one.md', 'FEATURE-DECOY-ONE#REQ-01'),
    'decoy-two.md': ('decoy-two.md', 'FEATURE-DECOY-TWO#REQ-01'),
    'decoy-three.md': ('decoy-three.md', 'FEATURE-DECOY-THREE#REQ-01'),
}
RESTATEMENTS = ['FEATURE-RESTATE-ONE#REQ-07', 'FEATURE-RESTATE-TWO#REQ-09', 'FEATURE-RESTATE-THREE#REQ-02',
                'FEATURE-RESTATE-FOUR#REQ-03']


@pytest.fixture
def corpus(spec):
    for name, (filename, _) in UPLOADS.items():
        spec.upload(CORPUS + name, filename=filename)
    spec.settle()
    return spec


def ranking(layer):
    """The candidates ``shares-sources`` ranks for REQ-04, in order, with
    the paths each shares."""
    out = {}
    for row in layer.run('shares-sources', 'FEATURE-GATEWAY#REQ-04'):
        out.setdefault(row['otherIdentity'], (int(row['shared']), set()))[1].add(row['path'])
    return list(out.items())


def test_an_entity_records_the_paths_its_own_text_names_and_a_fenced_path_is_not_named(spec):
    spec.upload('fixture.md')
    spec.settle()
    named = {r['p'] for r in spec.rows('SELECT ?p WHERE { ?e aig:identity "FEATURE-FIXTURE#REQ-03" ; '
                                       'aig:namesPath ?p }')}
    assert named == {'services/memory/semantics/specifications/derive.py',
                     'services/memory/semantics/specifications/resolve.py'}
    assert spec.rows('SELECT ?e WHERE { ?e aig:namesPath "services/core/artifacts/models.py" }') == []


def test_a_line_suffix_and_a_link_target_are_not_part_of_a_named_path(spec):
    text = ('# T\n\n| Field | Value |\n| --- | --- |\n| Document ID | FEATURE-PATHS |\n\n## REQ-01 — Paths\n'
            'See `services/core/artifacts/models.py:213-241` and [the feature](features/other.md).\n')
    spec.upload('x.md', text=text)
    spec.settle()
    assert [r['p'] for r in spec.rows('SELECT ?p WHERE { ?e aig:identity "FEATURE-PATHS#REQ-01" ; '
                                      'aig:namesPath ?p }')] == ['services/core/artifacts/models.py']


def test_the_four_restatements_rank_within_the_top_six_candidates(corpus):
    ranked = ranking(corpus)
    top_six = [identity for identity, _ in ranked[:6]]
    for restatement in RESTATEMENTS:
        assert restatement in top_six, (restatement, top_six)


def test_the_ranking_puts_the_most_shared_first_and_lists_the_shared_paths(corpus):
    ranked = ranking(corpus)
    shares = [(identity, count) for identity, (count, _) in ranked]
    assert [count for _, count in shares] == [4, 4, 3, 3, 2, 2, 2]
    assert {i for i, _ in shares[:2]} == {'FEATURE-RESTATE-ONE#REQ-07', 'FEATURE-RESTATE-THREE#REQ-02'}
    assert {i for i, _ in shares[2:4]} == {'FEATURE-RESTATE-TWO#REQ-09', 'FEATURE-RESTATE-FOUR#REQ-03'}
    assert {i for i, _ in shares[4:]} == {'FEATURE-DISCUSSION#REQ-05', 'FEATURE-DECOY-ONE#REQ-01',
                                          'FEATURE-DECOY-TWO#REQ-01'}
    paths = dict(ranked)
    assert paths['FEATURE-RESTATE-ONE#REQ-07'][1] == set(PATHS)
    assert paths['FEATURE-RESTATE-TWO#REQ-09'][1] == {PATHS[0], PATHS[2], PATHS[3]}
    assert paths['FEATURE-DISCUSSION#REQ-05'][1] == {PATHS[0], PATHS[2]}


def test_a_candidate_naming_fewer_than_two_of_the_paths_is_not_ranked_and_the_entity_is_not_its_own_candidate(corpus):
    identities = [identity for identity, _ in ranking(corpus)]
    assert 'FEATURE-DECOY-THREE#REQ-01' not in identities
    assert 'FEATURE-GATEWAY#REQ-04' not in identities


def test_citations_alone_find_only_the_restatements_that_cite_the_requirement(corpus):
    citing = {r['fromIdentity'] for r in corpus.run('cited-by', 'FEATURE-GATEWAY#REQ-04')}
    assert citing == {'FEATURE-RESTATE-ONE#REQ-07', 'FEATURE-RESTATE-TWO#REQ-09', 'FEATURE-DISCUSSION#REQ-05'}
    assert not citing & {'FEATURE-RESTATE-THREE#REQ-02', 'FEATURE-RESTATE-FOUR#REQ-03'}


def test_the_ranking_is_a_candidate_list_and_derives_no_relation(corpus):
    for silent in ('FEATURE-RESTATE-THREE#REQ-02', 'FEATURE-RESTATE-FOUR#REQ-03'):
        assert corpus.rows(f'SELECT ?x WHERE {{ ?e aig:identity "{silent}" . ?e aig:cites ?x }}') == []
