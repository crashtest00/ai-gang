"""The PRD's acceptance criteria AC-02, AC-03, AC-04 and AC-07 (with AC-06
for AC-03's results), and Document Declarations REQ-02's "no way to set a
declaration", end to end: Core's upload and metadata call (the stub), V6's
real extraction, the production derivation registry and the real endpoint.

AC-03's "cite a requirement" is a citation of an entity (``A-ID#REQ-01``),
never of a document (build brief I-78, I-94).
"""

import urllib.parse

import pytest
from pyoxigraph import NamedNode

from extraction.models import ExtractionRecord
from index.embedding import pinned
from index.models import CLASS_PLATFORM, EMBEDDING_BYTES, SCOPE_PLATFORM, IndexUnit
from tests.test_semantics_acceptance_support import (  # noqa: F401 - fixtures
    PRD, SPECIFICATION, _production_cache_is_fresh, acc, acore, doc, ent, extracted, extractor, line_of, lines_at,
    spec, spool_dir, stream_clean)
from tests.test_semantics_query_support import http
from tests.test_semantics_specifications_support import fixture_text
from tests.extraction_support import PNG

pytestmark = pytest.mark.django_db(transaction=True)

AIG = 'urn:vertair:ontology:'
DC = 'http://purl.org/dc/terms/'


def values(layer, subject, predicate):
    return sorted(r['v'] for r in layer.rows(f'SELECT DISTINCT ?v WHERE {{ <{subject}> <{predicate}> ?v }}'))


def untyped_count(layer) -> int:
    return int(layer.run('untyped')[0]['count'])


# --- AC-02 (SUCCESS-02) ------------------------------------------------------------------------

def test_ac_02_a_typed_document_with_one_supersession_link_shows_exactly_those(acc, acore):
    new = acc.upload(spec('FEATURE-NEW', 'Feature New'), SPECIFICATION)
    old = acc.upload(spec('FEATURE-OLD', 'Feature Old'), SPECIFICATION)
    assert acore.call(new, supersedes=[old])[0] == 200
    acc.settle()

    assert values(acc, doc(new), DC + 'type') == ['urn:vertair:documentType:Feature%20Specification']
    assert values(acc, doc(new), AIG + 'supersedes') == [doc(old)]
    assert values(acc, doc(new), AIG + 'supersededBy') == []
    assert values(acc, doc(old), AIG + 'supersededBy') == [doc(new)]
    assert values(acc, doc(old), AIG + 'supersedes') == []
    assert acc.rows('SELECT DISTINCT ?s ?o WHERE { ?s aig:supersedes ?o }') == [{'s': doc(new), 'o': doc(old)}]
    # The documented ``get`` shows the other document as superseded, with the link's Core record as its source.
    rows = [r for r in acc.run('get', NamedNode(doc(old))) if r['predicate'] == AIG + 'supersededBy']
    assert [r['object'] for r in rows] == [doc(new)] and rows[0]['coreRecord'].startswith('artifact_supersession:')


def test_ac_02_a_type_outside_the_table_is_refused_and_nothing_is_derived_from_the_refusal(acc, acore):
    artifact = acc.upload(spec('FEATURE-X', 'Feature X'), None)
    status, reply = acore.call(artifact, type='Meeting Minutes')
    assert status == 400 and 'not a valid document type' in reply['error']
    acc.settle()
    assert not acc.ask('ASK { ?s dcterms:type <urn:vertair:documentType:Meeting%20Minutes> }')
    assert acc.rows(f'SELECT ?v WHERE {{ <{doc(artifact)}> dcterms:type ?v }}') == []


def test_ac_02_a_status_is_core_s_with_its_history_and_survives_editing_the_file(acc, acore):
    artifact = acc.upload(spec('FEATURE-S', 'Feature S'), SPECIFICATION)
    brief = acc.upload(spec('BRIEF-S', 'Brief S'), 'Build Brief')
    assert acore.call(artifact, status='Draft')[0] == 200
    assert acore.call(artifact, status='WIP')[0] == 200
    record = acore.record(artifact)
    assert record['status'] == 'WIP'
    assert [(h['previousStatus'], h['newStatus'], h['actor']) for h in record['statusHistory']] == [
        (None, 'Draft', 'admin'), ('Draft', 'WIP', 'admin')]
    assert acore.call(artifact, status='Ready for Audti')[0] == 400
    # A status is refused on a type that has none, and on an untyped document.
    assert acore.call(brief, status='Draft')[0] == 400
    untyped = acc.upload('# Plain\n', None)
    assert acore.call(untyped, status='Draft')[0] == 400
    # Editing the file (a re-upload) leaves the status unchanged.
    acc.reupload(artifact, spec('FEATURE-S', 'Feature S, edited'))
    assert acore.record(artifact)['status'] == 'WIP' and len(acore.record(artifact)['statusHistory']) == 2
    acc.settle()
    assert values(acc, doc(artifact), AIG + 'title') == ['Feature S, edited']
    # Retyping to a type with no status clears it, as a history entry.
    acore.type_as(artifact, 'Build Brief')
    record = acore.record(artifact)
    assert record['status'] is None and record['statusHistory'][-1]['previousStatus'] == 'WIP'


def test_ac_02_an_image_and_a_markdown_file_left_untyped_are_stored_handled_by_v6_and_counted(acc, acore):
    acc.settle()
    before = untyped_count(acc)
    image = acore.upload(PNG, 'photo.png')
    notes = acc.upload('# Meeting notes\n\n| Field | Value |\n| --- | --- |\n| Document ID | NOTES-1 |\n\nBody.\n',
                       None, 'notes.md')
    acc.extract(image)
    acc.settle()

    # Stored and retrievable, as before.
    assert acore.artifacts[image]['content'] == PNG
    assert acore.artifacts[notes]['content'].startswith(b'# Meeting notes')
    # V6 handles each as it did: the Markdown extracted, the image a visible failure.
    assert ExtractionRecord.objects.get(artifact_id=notes).outcome == 'extracted'
    failed = ExtractionRecord.objects.get(artifact_id=image)
    assert failed.outcome == 'failed' and 'unsupported format' in failed.failure_reason
    # No type, no declaration, no entity and no diagnostic for either; the count rises by two.
    for artifact in (image, notes):
        assert acc.rows(f'SELECT ?p ?o WHERE {{ <{doc(artifact)}> ?p ?o }}') == []
        assert not acc.ask(f'ASK {{ ?e aig:inDocument <{doc(artifact)}> }}')
        assert [r for r in acc.run('check') if r['artifact'] == artifact] == []
    assert not acc.ask('ASK { ?s aig:documentIdentifier "NOTES-1" }')
    assert untyped_count(acc) == before + 2


# --- AC-03 (SUCCESS-03) and AC-06 for it ----------------------------------------------------------------

CITED = spec('FEATURE-A', 'Feature A', '''## REQ-01 — Gateway routing
Routing lives in one place.
- **GOAL-01** — Keep routing together

## REQ-02 — Unrelated
Nothing here.
''')
CITING_B = spec('FEATURE-B', 'Feature B', '## REQ-05 — Consumer\nSee FEATURE-A#REQ-01 for the gateway.\n')
CITING_C = spec('FEATURE-C', 'Feature C', '## REQ-07 — Another consumer\nCites FEATURE-A#REQ-01 too.\n')
RETITLED = spec('FEATURE-A', 'Feature A', '''## REQ-02 — Unrelated
Nothing here.

## REQ-01 — Gateway routing and authentication, retitled
Routing lives in one place.
- **GOAL-01** — Keep routing together
''')


def cited_by(layer, entity='FEATURE-A#REQ-01'):
    return sorted((r['fromIdentity'], r['from'], r['artifact'], r['lineStart'], r['lineEnd'])
                  for r in layer.run('cited-by', entity))


def test_ac_03_a_requirement_cited_from_two_documents_keeps_its_identity_when_its_heading_is_retitled(acc):
    a = acc.upload(CITED)
    b, c = acc.upload(CITING_B), acc.upload(CITING_C)
    acc.settle()
    before = cited_by(acc)
    assert [(i, f) for i, f, *_ in before] == [('FEATURE-B#REQ-05', ent(b, 'REQ-05')),
                                               ('FEATURE-C#REQ-07', ent(c, 'REQ-07'))]
    identities = {r['v']: r['e'] for r in acc.rows(
        f'SELECT ?e ?v WHERE {{ ?e aig:inDocument <{doc(a)}> ; aig:identity ?v }}')}
    title = acc.rows(f'SELECT ?t WHERE {{ <{ent(a, "REQ-01")}> aig:title ?t }}')
    assert title == [{'t': 'Gateway routing'}]

    acc.reupload(a, RETITLED)       # one heading retitled, another moved within the document
    acc.settle()
    assert acc.rows(f'SELECT ?t WHERE {{ <{ent(a, "REQ-01")}> aig:title ?t }}') == [
        {'t': 'Gateway routing and authentication, retitled'}]
    assert {r['v']: r['e'] for r in acc.rows(
        f'SELECT ?e ?v WHERE {{ ?e aig:inDocument <{doc(a)}> ; aig:identity ?v }}')} == identities
    assert cited_by(acc) == before          # both citing entities, the same identities, nothing re-pointed
    assert acc.run('get', 'FEATURE-A#REQ-01')[0]['node'] == ent(a, 'REQ-01')


def test_ac_06_every_entity_and_relation_in_ac_03_s_results_is_supported_by_its_source(acc):
    a = acc.upload(CITED)
    b, c = acc.upload(CITING_B), acc.upload(CITING_C)
    acc.settle()
    checked = 0
    for row in acc.run('cited-by', 'FEATURE-A#REQ-01'):
        record = ExtractionRecord.objects.get(artifact_id=row['artifact'])
        assert row['artifact'] in (b, c)
        assert 'FEATURE-A#REQ-01' in lines_at(row)                      # the text at the range cites it
        assert row['sourceSha256'] == record.source_sha256
        checked += 1
    for row in acc.run('cites', 'FEATURE-B#REQ-05'):
        assert 'FEATURE-A#REQ-01' in lines_at(row)
        checked += 1
    for local in ('REQ-01', 'GOAL-01', 'REQ-02'):                     # the entities' own statements
        for row in acc.run('get', f'FEATURE-A#{local}'):
            if row['direction'] == 'from' and row['predicate'] in (AIG + 'localIdentifier', AIG + 'title'):
                assert local in lines_at(row)
                checked += 1
    for row in acc.run('children', 'FEATURE-A#REQ-01'):
        assert 'GOAL-01' in lines_at(row)
        checked += 1
    for row in acc.run('get', 'FEATURE-A'):                            # the document's declarations
        if row['predicate'] in (AIG + 'documentIdentifier', AIG + 'title', AIG + 'targetVersion'):
            assert row['object'] in lines_at(row)
            checked += 1
    assert checked >= 12


# --- AC-04 (SUCCESS-04) --------------------------------------------------------------------------------------

CORPUS_FILES = {
    'requirement.md': 'FEATURE-GATEWAY#REQ-04',
    'restate-cites-qualified.md': 'FEATURE-RESTATE-ONE#REQ-07',
    'restate-cites-link.md': 'FEATURE-RESTATE-TWO#REQ-09',
    'restate-silent-one.md': 'FEATURE-RESTATE-THREE#REQ-02',
    'restate-silent-two.md': 'FEATURE-RESTATE-FOUR#REQ-03',
    'discussion.md': 'FEATURE-DISCUSSION#REQ-05',
    'decoy-one.md': 'FEATURE-DECOY-ONE#REQ-01',
    'decoy-two.md': 'FEATURE-DECOY-TWO#REQ-01',
    'decoy-three.md': 'FEATURE-DECOY-THREE#REQ-01',
}
RESTATEMENTS = ['FEATURE-RESTATE-ONE#REQ-07', 'FEATURE-RESTATE-TWO#REQ-09', 'FEATURE-RESTATE-THREE#REQ-02',
                'FEATURE-RESTATE-FOUR#REQ-03']


def test_ac_04_the_four_restatements_of_a_requirement_rank_within_the_top_six_candidates(acc):
    for name in CORPUS_FILES:
        acc.upload(fixture_text('corpus/' + name), SPECIFICATION, name)
    acc.settle()
    ranked = []
    for row in acc.run('shares-sources', 'FEATURE-GATEWAY#REQ-04'):
        if row['otherIdentity'] not in ranked:
            ranked.append(row['otherIdentity'])
    for restatement in RESTATEMENTS:
        assert restatement in ranked[:6], (restatement, ranked)
    # The ranking is a candidate list: citations alone would find only two of the four.
    citing = {r['fromIdentity'] for r in acc.run('cited-by', 'FEATURE-GATEWAY#REQ-04')}
    assert len(citing & set(RESTATEMENTS)) == 2


# --- AC-07 (SUCCESS-07) ----------------------------------------------------------------------------------------------

def test_ac_07_every_statement_is_this_instance_s_and_the_query_and_result_are_recoverable(acc, acore):
    a = acc.upload(CITED)
    b = acc.upload(CITING_B)
    IndexUnit.objects.create(
        source_class=CLASS_PLATFORM, scope=SCOPE_PLATFORM, source_key='platform:strategy/x.md',
        reference={'commit': 'abc', 'path': 'strategy/x.md', 'lineStart': 1, 'lineEnd': 9, 'offset': 0, 'end': 99},
        text=spec('PLATFORM-DOC', 'Platform document', '## REQ-01 — Platform\n'),
        indexed_at=extracted_time(a), embedding=b'\0' * EMBEDDING_BYTES,
        embedding_model=pinned())
    acc.settle()

    text = ('PREFIX aig: <urn:vertair:ontology:>\nSELECT ?s ?artifact WHERE { GRAPH ?g { ?s ?p ?o } '
            '?g aig:sourceReference ?r . ?r aig:artifactId ?artifact }')
    reply = acc.sparql(text)
    sources = {r['artifact'] for r in reply.rows()}
    assert sources and sources <= set(acore.artifacts) | {''}      # only the project's own library (and Core's tables)
    assert not acc.ask('ASK { ?s ?p "PLATFORM-DOC" }') and not acc.ask('ASK { ?s ?p "Platform document" }')

    # The query and its result are recoverable afterward.
    recovered = http(f'{acc.url}/sparql/queries/{reply.record}')
    assert recovered.status == 200
    body = recovered.json
    assert body['text'] == text and body['resultCount'] == len(reply.rows()) and body['refusal'] is None
    assert body['response'] == reply.body.decode('utf-8') and body['incomplete'] is False

    # An update is refused with a reason and changes nothing; there is no scope or instance parameter to send.
    before = acc.quads()
    update = acc.sparql('INSERT DATA { <urn:x:a> <urn:x:b> "c" }', how='direct')
    assert update.status == 403 and 'read-only' in update.body.decode()
    for parameter in ('scope=platform', 'instance=other', 'project=other'):
        refused = http(f'{acc.url}/sparql?' + urllib.parse.urlencode({'query': 'ASK { ?s ?p ?o }'}) + '&' + parameter)
        assert refused.status == 400, parameter
    assert acc.quads() == before


def extracted_time(artifact):
    return ExtractionRecord.objects.get(artifact_id=artifact).extracted_at


# --- Document Declarations REQ-02 ----------------------------------------------------------------------------------------

def test_document_declarations_req_02_each_record_holds_what_its_document_declares_and_no_interface_sets_one(acc):
    full = acc.upload(spec('FEATURE-FULL', 'Feature Full'), SPECIFICATION)
    partial = acc.upload('| Field | Value |\n| --- | --- |\n| Document ID | FEATURE-PARTIAL |\n\nBody.\n',
                         SPECIFICATION)
    acc.settle()
    declared = ('documentIdentifier', 'title', 'targetVersion')
    assert [values(acc, doc(full), AIG + p) for p in declared] == [['FEATURE-FULL'], ['Feature Full'], ['7.0']]
    assert [values(acc, doc(partial), AIG + p) for p in declared] == [['FEATURE-PARTIAL'], [], []]

    before, held = acc.quads(), [values(acc, doc(partial), AIG + p) for p in declared]
    forms = []
    write = 'INSERT DATA { <%s> <urn:vertair:ontology:title> "Set by a caller" }' % doc(partial)
    delete = 'DELETE WHERE { <%s> ?p ?o }' % doc(full)
    for update in (write, delete, 'LOAD <http://example.org/x>', 'CLEAR ALL'):
        forms.append(acc.sparql(update, how='direct'))                       # sparql-query body is not even a query
        forms.append(acc.sparql(update, how='form'))
        forms.append(http(f'{acc.url}/sparql', method='POST', body=update.encode(),
                          content_type='application/sparql-update'))
        forms.append(http(f'{acc.url}/sparql', method='POST', body=urllib.parse.urlencode({'update': update}).encode(),
                          content_type='application/x-www-form-urlencoded'))
        forms.append(http(f'{acc.url}/sparql?' + urllib.parse.urlencode({'update': update}), method='POST'))
        forms.append(http(f'{acc.url}/sparql?' + urllib.parse.urlencode({'query': update})))
    for method in ('PUT', 'PATCH', 'DELETE'):
        forms.append(http(f'{acc.url}/sparql', method=method, body=write.encode(),
                          content_type='application/sparql-update'))
    forms.append(http(f'{acc.url}/sparql?graph=' + urllib.parse.quote(doc(partial)), method='PUT',
                      body=b'<urn:x:a> <urn:x:b> "c" .', content_type='text/turtle'))
    forms.append(http(f'{acc.url}/declarations', method='POST', body=b'{"title": "x"}',
                      content_type='application/json'))
    assert all(f.status in (400, 403, 404, 405) for f in forms), [f.status for f in forms]
    assert acc.quads() == before
    assert [values(acc, doc(partial), AIG + p) for p in declared] == held
    # A change arrives by re-uploading the document that declares it.
    acc.reupload(partial, spec('FEATURE-PARTIAL', 'Now titled'))
    acc.settle()
    assert [values(acc, doc(partial), AIG + p) for p in declared] == [['FEATURE-PARTIAL'], ['Now titled'], ['7.0']]
