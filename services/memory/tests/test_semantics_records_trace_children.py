"""``trace`` follows a work item's direct children (Know 2, track M4:
REQ-01 to REQ-04), derived by the real driver, store and endpoint from records
read over HTTP, with the claims entered through the real assertion routes.

The comparison of REQ-03 runs the query file of ``c813655``, kept here as
``TRACE_AT_C813655``, and the shipped one over the same store.
"""

import json
import re
from pathlib import Path

import pytest
from pyoxigraph import NamedNode

from tests.test_semantics_assertions_support import (  # noqa: F401 - fixtures
    WI, _production_cache_is_fresh, alayer, assertions_env, entity_iri, evidence, meta_core)
from tests.test_semantics_query_support import bind, documented
from tests.test_semantics_records_support import PR_NORMALIZED, PR_URL, SQUASH, aig

pytestmark = pytest.mark.django_db(transaction=True)

REPO = Path(__file__).resolve().parents[3]
SHARED = 'b' * 40           # a commit the story and a subtask, or two subtasks, both record
OWN = 'd' * 40              # a commit only the grandchild records
PARENT = aig('parentWorkItem')
ABOUT = aig('about')

TRACE_AT_C813655 = '''# trace — everything a work item's links reach, in one result: the
# requirement it implements and that requirement's document; its comments, its
# A2A Tasks and their messages; its delivery artifacts, with each pull
# request's merge commit; and every session related to any of those
# (Record Graph REQ-07). Each row is one statement and one source reference:
# the relation that reached ?to from ?from, the statement's category and
# where it was read from.
#
# Parameter: $entity, as in get.rq: the work item's IRI
# (<urn:vertair:work-item:…>), or its identifier as a string literal.
#
# It follows only these relations of the record graph (REQ-03), from the work
# item: aig:implements, aig:specificationArtifact (the requirement's
# document), aig:hasComment, aig:hasTask, aig:produced; then from a Task
# aig:hasMessage, from a pull request aig:mergedAs, and from a message, a
# pull request or a commit the session relations aig:sentBySession,
# aig:openedBySession and aig:committedBySession. Nothing is followed from
# anything it reaches beyond those. It does not follow a work item's parent,
# links or informing artifacts, which reach other work items.
#
# ?linkType and ?ambiguous come from the relation's own node, when it has
# one: ?ambiguous is "true" on a commit's session relation that more than one
# session matches. A source reference of a record names ?sourceOwner (core or
# memory), ?recordClass, ?recordId and ?recordField, and ?coreRecord holds the
# four as one string. An inferred statement (?inferredBy) carries the source
# references of the statements it was inferred from; trace follows none.
#
# The assertions and promoted facts about the work item and each entity
# reached are returned beside these rows (Assertions REQ-08), and followed no
# further: such a row's ?relation is aig:about, its ?from the entity, its ?to
# the claim (?toClass aig:Claim) with its ?claimText, and its ?category
# aig:Assertion or aig:PromotedFact; its source reference is the assertion
# record (?sourceOwner memory, ?recordClass assertion). The assertions query
# gives a claim's evidence.
PREFIX aig: <urn:vertair:ontology:>
PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>

SELECT DISTINCT ?node ?from ?fromIdentity ?relation ?to ?toClass ?toIdentity ?linkType ?ambiguous ?category
       ?claimText ?inferredBy ?source ?artifact ?sourceUpdatedAt ?sourceSha256 ?lineStart ?lineEnd ?coreRecord
       ?sourceOwner ?recordClass ?recordId ?recordField
WHERE {
  { BIND($entity AS ?node) FILTER(isIRI(?node)) }
  UNION { ?node aig:identity $entity }
  ?node rdf:type aig:WorkItem .
  {
    ?node ((aig:hasTask|aig:produced)/(aig:hasMessage|aig:mergedAs)?)? ?from .
    GRAPH ?g { ?from ?relation ?to }
    FILTER(?relation IN (aig:implements, aig:specificationArtifact, aig:hasComment, aig:hasTask, aig:produced,
                         aig:hasMessage, aig:mergedAs, aig:sentBySession, aig:openedBySession,
                         aig:committedBySession))
    OPTIONAL { ?g aig:inferredBy ?inferredBy }
    OPTIONAL { ?to aig:identity ?toIdentity }
    OPTIONAL {
      ?to rdf:type ?toClass
      FILTER(?toClass IN (aig:Document, aig:Section, aig:Item, aig:Comment, aig:A2ATask, aig:A2AMessage,
                          aig:PullRequest, aig:Commit, aig:CIBuild, aig:Deployment, aig:Session))
    }
    OPTIONAL {
      ?rel rdf:subject ?from ; rdf:predicate ?relation ; rdf:object ?to .
      OPTIONAL { ?rel aig:linkType ?linkType }
      OPTIONAL { ?rel aig:ambiguous ?ambiguous }
    }
  } UNION {
    # The work item and every entity the relations above reach.
    ?node (((aig:hasTask|aig:produced)/(aig:hasMessage|aig:mergedAs)?)?/(aig:implements|aig:specificationArtifact
           |aig:hasComment|aig:hasTask|aig:produced|aig:hasMessage|aig:mergedAs|aig:sentBySession
           |aig:openedBySession|aig:committedBySession)?) ?from .
    GRAPH ?g { ?to rdf:type aig:Claim ; aig:about ?from ; aig:claimText ?claimText }
    BIND(aig:about AS ?relation) BIND(aig:Claim AS ?toClass)
  }
  ?g aig:category ?category .
  OPTIONAL { ?from aig:identity ?fromIdentity }
  OPTIONAL {
    ?g aig:sourceReference ?source .
    OPTIONAL { ?source aig:artifactId ?artifact }
    OPTIONAL { ?source aig:sourceUpdatedAt ?sourceUpdatedAt }
    OPTIONAL { ?source aig:sourceSha256 ?sourceSha256 }
    OPTIONAL { ?source aig:lineStart ?lineStart }
    OPTIONAL { ?source aig:lineEnd ?lineEnd }
    OPTIONAL { ?source aig:coreRecord ?coreRecord }
    OPTIONAL { ?source aig:sourceOwner ?sourceOwner }
    OPTIONAL { ?source aig:recordClass ?recordClass }
    OPTIONAL { ?source aig:recordId ?recordId }
    OPTIONAL { ?source aig:recordField ?recordField }
  }
}
ORDER BY ?node ?from ?relation ?to ?source
'''


def _term(entity):
    return NamedNode(entity) if entity.startswith('urn:') else entity


def _old_trace(layer, entity) -> list[dict]:
    return layer.sparql(bind(TRACE_AT_C813655, _term(entity)), how='direct').rows()


def _canonical(rows) -> list[str]:
    return sorted(json.dumps(r, sort_keys=True) for r in rows)


def _read(rows) -> list[dict]:
    """The rows of statements read from a record. A delivery's ``produced`` is
    also a second statement, inferred from its inverse, and trace gives each
    statement its own row."""
    return [r for r in rows if not r.get('inferredBy')]


def _seed(alayer, *, grandchild=False):
    """Story S with subtask T, as REQ-01 sets it: T implements the fixture's
    REQ-03, and has a pull request with its merge commit and the session that
    opened it, and an assertion about its requirement. S has a comment of its
    own, a second subtask T2 has one too, and S, T and T2 all record the commit
    SHARED. A story L has no subtasks and a comment. With ``grandchild``, T
    has a child U with a comment and a commit of its own."""
    core, archive = alayer.loopback, alayer.archive
    document = alayer.upload_fixture()
    story = core.work_item()
    subtask = core.work_item(parent=story, spec=(document, 'REQ-03'))
    sibling = core.work_item(parent=story)
    lone = core.work_item()
    session = archive.session(prs=[PR_URL], commits=[SQUASH[:7]])
    core.artifact(subtask, 'pull_request', PR_NORMALIZED)
    core.artifact(subtask, 'commit', SQUASH, pull_request_ref=PR_NORMALIZED)
    for wi in (story, subtask, sibling):
        core.artifact(wi, 'commit', SHARED)
    comments = {name: core.comment(wi) for name, wi in
                (('story', story), ('sibling', sibling), ('lone', lone))}
    s = dict(document=document, story=story, subtask=subtask, sibling=sibling, lone=lone, session=session,
             comments=comments, requirement=entity_iri(document, 'REQ-03'))
    if grandchild:
        s['grandchild'] = core.work_item(parent=subtask)
        comments['grandchild'] = core.comment(s['grandchild'])
        core.artifact(s['grandchild'], 'commit', OWN)
    alayer.settle()
    assert alayer.objects(WI + subtask, 'implements') == {s['requirement']}
    assert alayer.objects(WI + subtask, 'parentWorkItem') == {WI + story}
    claim = alayer.enter('REQ-03 names services/memory/semantics/specifications/derive.py.',
                         [s['requirement']], [evidence(document, 30)])
    assert claim.status in (200, 201), (claim.status, claim.body)
    s['claim'] = claim.json['iri']
    alayer.settle()
    return s


# --- REQ-03 first: it catches a query that loses its start item -----------------------------

def test_an_item_without_children_traces_as_at_c813655_with_through_listed_and_never_bound(alayer):
    s = _seed(alayer)
    for wi in (s['subtask'], s['lone']):
        for entity in (WI + wi, wi):                # by IRI and by identifier
            new = alayer.sparql(documented('trace', _term(entity)), how='direct')
            assert 'through' in new.json['head']['vars']
            rows = new.rows()
            assert rows, entity
            assert not [r for r in rows if 'through' in r], entity
            assert _canonical(rows) == _canonical(_old_trace(alayer, entity)), entity
            assert {r['node'] for r in rows} == {WI + wi}


def test_a_childs_trace_holds_none_of_its_parents_or_siblings_rows(alayer):
    s = _seed(alayer)
    rows = alayer.trace(WI + s['subtask'])
    reached = {r['to'] for r in rows} | {r['from'] for r in rows}
    for name in ('story', 'sibling'):
        assert f'urn:vertair:comment:{s["comments"][name]}' not in reached, name
    assert not {WI + s['story'], WI + s['sibling']} & reached
    # its own record of the shared commit, read once, from itself
    shared = [r for r in rows if r['to'] == f'urn:vertair:commit:{SHARED}']
    assert [(r['from'], r.get('through')) for r in _read(shared)] == [(WI + s['subtask'], None)]


# --- REQ-01 ---------------------------------------------------------------------------------

def test_trace_on_a_story_reaches_its_subtasks_pull_request_merge_commit_session_requirement_and_claim(alayer):
    s = _seed(alayer)
    story, subtask = WI + s['story'], WI + s['subtask']
    pr, commit = f'urn:vertair:pull-request:{PR_NORMALIZED}', f'urn:vertair:commit:{SQUASH}'
    session = f'urn:vertair:session:{s["session"]}'
    for entity in (story, s['story']):              # by IRI and by identifier
        rows = alayer.trace(entity)
        reached = {(r['from'], r['relation'], r['to']) for r in rows}
        assert {(subtask, aig('produced'), pr), (pr, aig('mergedAs'), commit),
                (pr, aig('openedBySession'), session), (commit, aig('committedBySession'), session),
                (subtask, aig('implements'), s['requirement']),
                (s['requirement'], ABOUT, s['claim'])} <= reached, reached
        assert not [r for r in rows if r['relation'] == PARENT]
        assert {r['node'] for r in rows} == {story}


# --- REQ-02 ---------------------------------------------------------------------------------

def test_each_row_reached_through_a_subtask_names_it_and_the_storys_own_rows_name_none(alayer):
    s = _seed(alayer)
    story, subtask, sibling = WI + s['story'], WI + s['subtask'], WI + s['sibling']
    rows = alayer.trace(story)
    assert {r['node'] for r in rows} == {story}
    assert {r.get('through') for r in rows} == {None, subtask, sibling}
    for row in rows:
        if row['from'] == story:
            assert 'through' not in row, row
        if row['from'] in (subtask, s['requirement'], f'urn:vertair:pull-request:{PR_NORMALIZED}'):
            assert row.get('through') == subtask, row
        if row['from'] == sibling:
            assert row.get('through') == sibling, row
    own = [r for r in rows if r['to'] == f'urn:vertair:comment:{s["comments"]["story"]}']
    assert own and all('through' not in r for r in own)
    claim = [r for r in rows if r['to'] == s['claim']]
    assert [r['through'] for r in claim] == [subtask]
    assert s['subtask'] in subtask                   # the child's IRI holds its work item id


def test_a_commit_reached_two_ways_gives_one_row_for_each(alayer):
    s = _seed(alayer)
    story, subtask, sibling = WI + s['story'], WI + s['subtask'], WI + s['sibling']
    rows = alayer.trace(story)
    shared = [r for r in rows if r['relation'] == aig('produced') and r['to'] == f'urn:vertair:commit:{SHARED}']
    ways = sorted((r['from'], r.get('through') or '') for r in _read(shared))
    assert ways == sorted([(story, ''), (subtask, subtask), (sibling, sibling)]), ways
    # the story and one subtask: one row with ?through and one without
    assert len([w for w in ways if w[1] == '']) == 1
    # two subtasks: each is named on its own row
    assert {w[1] for w in ways if w[1]} == {subtask, sibling}


# --- REQ-03: one level only -----------------------------------------------------------------

def test_trace_on_a_story_reaches_nothing_through_a_grandchild(alayer):
    s = _seed(alayer, grandchild=True)
    grandchild = WI + s['grandchild']
    rows = alayer.trace(WI + s['story'])
    assert rows
    assert not [r for r in rows if r.get('through') == grandchild]
    reached = {r['to'] for r in rows} | {r['from'] for r in rows}
    assert grandchild not in reached
    assert f'urn:vertair:comment:{s["comments"]["grandchild"]}' not in reached
    assert f'urn:vertair:commit:{OWN}' not in reached
    # a subtask with a child of its own shows that child's rows, one level down and labelled
    rows = alayer.trace(WI + s['subtask'])
    own = [r for r in rows if r['to'] == f'urn:vertair:commit:{OWN}']
    assert [(r['from'], r['through'], r['node']) for r in _read(own)] == [(grandchild, grandchild, WI + s['subtask'])]


# --- REQ-04 ---------------------------------------------------------------------------------

def test_the_trace_header_and_the_agents_description_name_the_direct_children_and_through():
    header = '\n'.join(line for line in documented('trace').splitlines() if line.startswith('#'))
    flat = ' '.join(header.replace('#', ' ').split())
    assert 'direct children' in flat and '?through' in flat
    assert "does not follow a work item's parent, links or informing artifacts" in flat
    guide = ' '.join((REPO / 'docs' / 'ClaudeInstructions.md').read_text().split())
    sentence = re.search(r'`trace` on a work item also returns[^.]*\.', guide)
    assert sentence, 'docs/ClaudeInstructions.md does not describe the step down'
    assert 'direct children' in sentence.group(0) and '`?through`' in sentence.group(0)
