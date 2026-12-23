"""The record graph's entities, relations and source references (Record Graph
REQ-02, REQ-03, REQ-05's Memory half, REQ-07's ``trace``, REQ-08), derived
by the real driver, store and endpoint from records read over HTTP.
"""

import re

import pytest
from pyoxigraph import NamedNode

from tests.test_semantics_query_support import documented
from tests.test_semantics_records_support import (  # noqa: F401 - fixtures
    PR_NORMALIZED, PR_URL, SHA, SQUASH, _production_cache_is_fresh, aig, meta_core, records_env, rlayer,
    stream_client)

pytestmark = pytest.mark.django_db(transaction=True)

WI = 'urn:vertair:work-item:'


def _types(layer, iri):
    return {r['t'] for r in layer.rows(f'SELECT ?t WHERE {{ <{iri}> a ?t }}')}


def _sources(layer, s, p, o):
    """The (owner, class, id, field) of each source reference of one statement."""
    rows = layer.rows(f'''SELECT ?owner ?class ?id ?field WHERE {{
        GRAPH ?g {{ <{s}> aig:{p} <{o}> }} ?g aig:sourceReference ?r .
        ?r aig:sourceOwner ?owner ; aig:recordClass ?class ; aig:recordId ?id ; aig:recordField ?field }}''')
    return {(r['owner'], r['class'], r['id'], r['field']) for r in rows}


def _seed(rlayer):
    """A work item with every record class: a parent, a link, a specification
    link to the fixture document, an informing artifact, a comment, a Task of
    two messages (one naming an archived session) and one association of each
    kind, the commit paired with its pull request."""
    core, archive = rlayer.loopback, rlayer.archive
    document = rlayer.upload_fixture()
    parent, other = core.work_item(), core.work_item()
    wi = core.work_item(parent=parent, spec=(document, 'REQ-03'))
    link = core.link(wi, other, 'blocks')
    informing = rlayer.core.upload('Build Brief')
    inform = core.inform(wi, informing)
    comment = core.comment(wi)
    session = archive.session(prs=[PR_URL], commits=[SQUASH[:7]])
    task = core.task(wi, [('msg-1', session), ('msg-2', None)])
    rows = {
        'pull_request': core.artifact(wi, 'pull_request', PR_NORMALIZED),
        'commit': core.artifact(wi, 'commit', SQUASH, pull_request_ref=PR_NORMALIZED),
        'ci_build': core.artifact(wi, 'ci_build', 'https://ci.example/job/app/12'),
        'deployment': core.artifact(wi, 'deployment', 'https://deploy.example/beta/4'),
        'marker': core.artifact(wi, 'implementation_complete', SHA),
    }
    rlayer.settle()
    return dict(informing=informing, document=document, parent=parent, other=other, wi=wi, link=link, inform=inform, comment=comment,
                session=session, task=task, rows=rows)


# --- REQ-02: one entity per record, named by its identifier ---------------------------

def test_each_record_is_one_entity_of_its_class_found_by_its_identifier(rlayer):
    s = _seed(rlayer)
    expected = {
        s['wi']: ('WorkItem', WI + s['wi']),
        s['comment']: ('Comment', f'urn:vertair:comment:{s["comment"]}'),
        s['task']: ('A2ATask', f'urn:vertair:a2a-task:{s["task"]}'),
        'msg-1': ('A2AMessage', 'urn:vertair:a2a-message:msg-1'),
        PR_NORMALIZED: ('PullRequest', f'urn:vertair:pull-request:{PR_NORMALIZED}'),
        SQUASH: ('Commit', f'urn:vertair:commit:{SQUASH}'),
        'https://ci.example/job/app/12': ('CIBuild', 'urn:vertair:ci-build:https://ci.example/job/app/12'),
        'https://deploy.example/beta/4': ('Deployment', 'urn:vertair:deployment:https://deploy.example/beta/4'),
        s['session']: ('Session', f'urn:vertair:session:{s["session"]}'),
    }
    for identifier, (cls, iri) in expected.items():
        rows = rlayer.run('get', identifier)
        nodes = {r['node'] for r in rows}
        assert nodes == {iri}, (identifier, nodes)
        assert aig(cls) in {r['object'] for r in rows if r['predicate'].endswith('#type')}, cls
    for cls in ('PullRequest', 'Commit', 'CIBuild', 'Deployment'):   # the four are delivery artifacts
        assert aig('DeliveryArtifact') in _types(rlayer, expected[{
            'PullRequest': PR_NORMALIZED, 'Commit': SQUASH, 'CIBuild': 'https://ci.example/job/app/12',
            'Deployment': 'https://deploy.example/beta/4'}[cls]][1])
    assert aig('Entity') in _types(rlayer, WI + s['wi'])


def test_a_pull_request_recorded_on_two_work_items_is_one_entity(rlayer):
    core = rlayer.loopback
    a, b = core.work_item(), core.work_item()
    core.artifact(a, 'pull_request', PR_NORMALIZED)
    core.artifact(b, 'pull_request', PR_URL)       # as an agent passed it: Core normalizes it, Memory does too
    rlayer.settle()
    pr = f'urn:vertair:pull-request:{PR_NORMALIZED}'
    assert {r['node'] for r in rlayer.run('get', PR_NORMALIZED)} == {pr}
    produced = rlayer.rows(f'SELECT ?w WHERE {{ ?w aig:produced <{pr}> }}')
    assert {r['w'] for r in produced} == {WI + a, WI + b}


def test_a_completion_marker_is_no_entity(rlayer):
    s = _seed(rlayer)
    assert rlayer.run('get', SHA) == []
    assert rlayer.rows(f'SELECT ?s WHERE {{ ?s ?p ?o . FILTER(CONTAINS(STR(?s), "{SHA}") || CONTAINS(STR(?o), "{SHA}")) }}') == []
    assert rlayer.objects(WI + s['wi'], 'produced') == {
        f'urn:vertair:pull-request:{PR_NORMALIZED}', f'urn:vertair:commit:{SQUASH}',
        'urn:vertair:ci-build:https://ci.example/job/app/12', 'urn:vertair:deployment:https://deploy.example/beta/4'}


def test_a_commit_association_that_is_not_a_full_hash_is_named_by_its_reference(rlayer):
    core = rlayer.loopback
    wi = core.work_item()
    core.artifact(wi, 'commit', 'v7.0.1')
    rlayer.settle()
    assert {r['node'] for r in rlayer.run('get', 'v7.0.1')} == {'urn:vertair:commit:v7.0.1'}


# --- REQ-03: links are relations --------------------------------------------------------

def test_every_record_link_is_one_relation_from_the_right_subject_to_the_right_object(rlayer):
    s = _seed(rlayer)
    wi = WI + s['wi']
    doc = f'urn:vertair:artifact:{s["document"]}'
    requirement = f'{doc}#REQ-03'
    expected = {
        ('implements', wi, requirement), ('specificationArtifact', wi, doc),
        ('parentWorkItem', wi, WI + s['parent']), ('linkedWorkItem', wi, WI + s['other']),
        ('informedBy', wi, f'urn:vertair:artifact:{s["informing"]}'),
        ('hasComment', wi, f'urn:vertair:comment:{s["comment"]}'),
        ('hasTask', wi, f'urn:vertair:a2a-task:{s["task"]}'),
        ('hasMessage', f'urn:vertair:a2a-task:{s["task"]}', 'urn:vertair:a2a-message:msg-1'),
        ('hasMessage', f'urn:vertair:a2a-task:{s["task"]}', 'urn:vertair:a2a-message:msg-2'),
        ('produced', wi, f'urn:vertair:pull-request:{PR_NORMALIZED}'),
        ('produced', wi, f'urn:vertair:commit:{SQUASH}'),
        ('produced', wi, 'urn:vertair:ci-build:https://ci.example/job/app/12'),
        ('produced', wi, 'urn:vertair:deployment:https://deploy.example/beta/4'),
    }
    for predicate, subject, obj in sorted(expected):
        found = rlayer.rows(f'SELECT DISTINCT ?g WHERE {{ GRAPH ?g {{ <{subject}> aig:{predicate} <{obj}> }} '
                            f'?g aig:category aig:DerivedFact . FILTER NOT EXISTS {{ ?g aig:inferredBy ?r }} }}')
        assert len(found) == 1, (predicate, subject, obj, found)
    # the requirement entity is implementedBy the work item (inferred from the inverse)
    assert rlayer.objects(requirement, 'implementedBy') == {wi}
    assert rlayer.objects(f'urn:vertair:comment:{s["comment"]}', 'commentOn') == {wi}
    assert rlayer.objects(f'urn:vertair:commit:{SQUASH}', 'producedBy') == {wi}


def test_a_work_item_link_records_its_type_on_the_relation(rlayer):
    s = _seed(rlayer)
    rows = rlayer.rows(f'''SELECT ?t WHERE {{ ?r rdf:subject <{WI + s["wi"]}> ; rdf:predicate aig:linkedWorkItem ;
                             rdf:object <{WI + s["other"]}> ; aig:linkType ?t }}''')
    assert [r['t'] for r in rows] == ['blocks']
    # recorded once, by the work item the link starts from: not again from the other end
    assert rlayer.objects(WI + s['other'], 'linkedWorkItem') == set()


def test_a_task_with_no_work_item_is_an_entity_with_no_hastask_relation(rlayer):
    task = rlayer.loopback.task(None, [('orphan-msg', None)])
    rlayer.settle()
    iri = f'urn:vertair:a2a-task:{task}'
    assert aig('A2ATask') in _types(rlayer, iri)
    assert rlayer.rows(f'SELECT ?w WHERE {{ ?w aig:hasTask <{iri}> }}') == []
    assert rlayer.objects(iri, 'hasMessage') == {'urn:vertair:a2a-message:orphan-msg'}


# --- REQ-05's Memory half: aig:mergedAs ---------------------------------------------------

def test_a_pull_request_is_mergedas_the_commit_paired_with_it_and_an_unpaired_commit_is_not(rlayer):
    core = rlayer.loopback
    wi = core.work_item()
    core.artifact(wi, 'pull_request', PR_NORMALIZED)
    core.artifact(wi, 'commit', SQUASH, pull_request_ref=PR_URL)    # normalized as Core normalizes it
    core.artifact(wi, 'commit', SHA)                                # an admin-added commit: no pull request
    rlayer.settle()
    pr = f'urn:vertair:pull-request:{PR_NORMALIZED}'
    assert rlayer.objects(pr, 'mergedAs') == {f'urn:vertair:commit:{SQUASH}'}
    assert rlayer.rows(f'SELECT ?p WHERE {{ ?p aig:mergedAs <urn:vertair:commit:{SHA}> }}') == []
    assert f'urn:vertair:commit:{SHA}' in rlayer.objects(WI + wi, 'produced')


# --- REQ-08: every statement resolves to its source -----------------------------------------

def _holds(layer, owner, cls, record_id, field) -> bool:
    """Whether the owner's direct read of the one record holds a statement at
    ``field``: Core's work-item read with its full record, its A2A Task read,
    or memory-api's manifest read (REQ-08)."""
    core, archive = layer.loopback, layer.archive
    if (owner, cls) == ('core', 'work_item'):
        wi = core.work_items.get(record_id)
        if wi is None:
            return False
        full = core._full(wi)
        if field in ('id', 'parent_id'):
            return bool(full[field] or field == 'id')
        match = re.fullmatch(r'(comments|artifacts|links|artifact_links)\[([^\]]+)\](?:\.(\w+))?', field)
        if match:
            rows = {r['id']: r for r in full[match.group(1)]}
            row = rows.get(match.group(2))
            return row is not None and (match.group(3) is None or bool(row.get(match.group(3))))
        return field.startswith('specification_link') and full['specification_link'] is not None
    if (owner, cls) == ('core', 'a2a_task'):
        task = core.tasks.get(record_id)
        if task is None:
            return False
        match = re.fullmatch(r'messages\[([^\]]+)\](\.metadata\.sessionId)?', field)
        if match:
            message = next((m for m in task['messages'] if m['messageId'] == match.group(1)), None)
            return message is not None and (not match.group(2) or bool(message['metadata'].get('sessionId')))
        return field == 'id' or (field == 'workItemId' and bool(task['workItemId']))
    if (owner, cls) == ('memory', 'session'):
        manifest = archive.sessions.get(record_id, {}).get('manifest')
        if manifest is None:
            return False
        match = re.fullmatch(r'(pull_requests|commits)\[([^\]]+)\]', field)
        if match:
            urls = [p['url'] for p in manifest['pull_requests']]
            held = [c['hash'] for c in manifest['commits']] if match.group(1) == 'commits' else urls
            return any(h.lower() == match.group(2).lower() or h.lower().rstrip('/') == match.group(2).lower()
                       for h in held)
        return field == 'session_id'
    return False


def test_every_trace_statement_resolves_through_its_owners_direct_read(rlayer):
    s = _seed(rlayer)
    rows = rlayer.trace(WI + s['wi'])
    assert rows
    for row in rows:
        reference = (row['sourceOwner'], row['recordClass'], row['recordId'], row['recordField'])
        assert _holds(rlayer, *reference), (row['relation'], row['to'], reference)
        assert row['coreRecord'] == '%s:%s:%s#%s' % reference
    # every statement in the whole record graph does, not only those trace returns
    every = rlayer.rows('''SELECT DISTINCT ?owner ?class ?id ?field WHERE { ?r aig:sourceOwner ?owner ;
                           aig:recordClass ?class ; aig:recordId ?id ; aig:recordField ?field }''')
    assert every
    for row in every:
        assert _holds(rlayer, row['owner'], row['class'], row['id'], row['field']), row


def test_a_relation_read_from_two_records_carries_a_reference_to_each(rlayer):
    s = _seed(rlayer)
    pr = f'urn:vertair:pull-request:{PR_NORMALIZED}'
    sources = _sources(rlayer, pr, 'openedBySession', f'urn:vertair:session:{s["session"]}')
    assert {(o, c) for o, c, _i, _f in sources} == {('core', 'work_item'), ('memory', 'session')}
    message = 'urn:vertair:a2a-message:msg-1'
    sent = _sources(rlayer, message, 'sentBySession', f'urn:vertair:session:{s["session"]}')
    assert {(o, c) for o, c, _i, _f in sent} == {('core', 'a2a_task'), ('memory', 'session')}


def test_a_delivery_artifact_relation_names_its_row_and_a_comment_names_its_id(rlayer):
    s = _seed(rlayer)
    produced = _sources(rlayer, WI + s['wi'], 'produced', f'urn:vertair:commit:{SQUASH}')
    assert produced == {('core', 'work_item', s['wi'], f'artifacts[{s["rows"]["commit"]}]')}
    has_comment = _sources(rlayer, WI + s['wi'], 'hasComment', f'urn:vertair:comment:{s["comment"]}')
    assert has_comment == {('core', 'work_item', s['wi'], f'comments[{s["comment"]}]')}
    merged = _sources(rlayer, f'urn:vertair:pull-request:{PR_NORMALIZED}', 'mergedAs', f'urn:vertair:commit:{SQUASH}')
    assert merged == {('core', 'work_item', s['wi'], f'artifacts[{s["rows"]["commit"]}].pull_request_ref')}


def test_an_inferred_statement_carries_its_premises_references(rlayer):
    s = _seed(rlayer)
    requirement = f'urn:vertair:artifact:{s["document"]}#REQ-03'
    rows = rlayer.rows(f'''SELECT ?class ?id ?field WHERE {{
        GRAPH ?g {{ <{requirement}> aig:implementedBy <{WI + s["wi"]}> }} ?g aig:inferredBy ?rule .
        ?g aig:sourceReference ?r . ?r aig:recordClass ?class ; aig:recordId ?id ; aig:recordField ?field }}''')
    assert {(r['class'], r['id'], r['field']) for r in rows} == {('work_item', s['wi'], 'specification_link')}


# --- REQ-07: trace -----------------------------------------------------------------------

def test_trace_follows_a_work_item_to_its_requirement_pull_request_commit_and_session(rlayer):
    s = _seed(rlayer)
    for entity in (WI + s['wi'], s['wi']):          # by IRI and by identifier
        rows = rlayer.trace(entity)
        reached = {(r['relation'], r['to']) for r in rows}
        wi, doc, session = WI + s['wi'], f'urn:vertair:artifact:{s["document"]}', f'urn:vertair:session:{s["session"]}'
        assert {(aig('implements'), f'{doc}#REQ-03'), (aig('specificationArtifact'), doc),
                (aig('hasComment'), f'urn:vertair:comment:{s["comment"]}'),
                (aig('hasTask'), f'urn:vertair:a2a-task:{s["task"]}'),
                (aig('hasMessage'), 'urn:vertair:a2a-message:msg-1'),
                (aig('hasMessage'), 'urn:vertair:a2a-message:msg-2'),
                (aig('produced'), f'urn:vertair:pull-request:{PR_NORMALIZED}'),
                (aig('produced'), f'urn:vertair:commit:{SQUASH}'),
                (aig('produced'), 'urn:vertair:ci-build:https://ci.example/job/app/12'),
                (aig('produced'), 'urn:vertair:deployment:https://deploy.example/beta/4'),
                (aig('mergedAs'), f'urn:vertair:commit:{SQUASH}'),
                (aig('sentBySession'), session), (aig('openedBySession'), session),
                (aig('committedBySession'), session)} <= reached, reached
        assert {r['node'] for r in rows} == {wi}
        for row in rows:
            assert row['category'] == aig('DerivedFact')
            assert row['source'].startswith('urn:vertair:semantics:source:'), row
    # the relations it does not follow stay out: a work item's parent, links, informing artifacts
    relations = {r['relation'] for r in rows}
    assert not relations & {aig('parentWorkItem'), aig('linkedWorkItem'), aig('informedBy'), aig('implementedBy')}


def test_trace_marks_each_row_with_the_requirements_document_and_the_class_it_reached(rlayer):
    s = _seed(rlayer)
    rows = rlayer.trace(WI + s['wi'])
    by_to = {r['to']: r for r in rows if r.get('toClass')}
    doc = f'urn:vertair:artifact:{s["document"]}'
    assert by_to[doc]['toClass'] == aig('Document')
    assert by_to[f'urn:vertair:commit:{SQUASH}']['toClass'] == aig('Commit')
    assert by_to[f'urn:vertair:session:{s["session"]}']['toClass'] == aig('Session')
    assert by_to[f'{doc}#REQ-03']['toIdentity'] == 'FEATURE-FIXTURE#REQ-03'


def test_trace_from_a_work_item_with_nothing_reached_is_empty_and_a_non_work_item_returns_nothing(rlayer):
    lone = rlayer.loopback.work_item()
    rlayer.settle()
    assert rlayer.trace(WI + lone) == []
    assert rlayer.trace('no-such-identifier') == []


def test_the_trace_file_ships_beside_the_others(rlayer):
    assert 'aig:mergedAs' in documented('trace')
