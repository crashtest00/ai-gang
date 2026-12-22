"""Ontology Profile REQ-05: SHACL reports; it never gates.

The acceptance check: under a test profile whose shape requires a title
matching a fixed pattern, a document whose title does not match gets a
diagnostic naming the shape, the subject and the source reference; its other
declarations are recorded; and the file's V6 record is unchanged. A
diagnostic's level is its shape's severity (build brief I-109), validation
runs over inferred statements too (REQ-09), and an OWL 2 RL inconsistency is
recorded the same way, never acted on.
"""

import pytest
from pyoxigraph import Literal

from extraction.models import ExtractionRecord
from semantics import profile
from semantics.vocabulary import SH
from tests.semantics_support import (AIG_IDENTIFIER, AIG_TARGET_VERSION, AIG_TITLE, BASE, close, doc_iri, document,
                                     has, later, make_registry, new_id, open_semantics, record, select, write_profile)

pytestmark = pytest.mark.django_db

TITLE_SHAPE = '''
aig:TitleShape a sh:NodeShape ;
    sh:targetClass aig:Document ;
    sh:property [ sh:path aig:title ; sh:pattern "^Specification: " ; {severity}
                  sh:message "A title starts with 'Specification: '." ] .
'''

DIAGNOSTICS = '''
    PREFIX aig: <urn:vertair:ontology:>
    SELECT ?d ?code ?level ?shape ?about ?path ?value ?message ?artifact ?line ?category WHERE {
      GRAPH ?g { ?d a aig:Diagnostic ; aig:code ?code ; aig:level ?level ; aig:message ?message .
                 OPTIONAL { ?d aig:shape ?shape } OPTIONAL { ?d aig:about ?about }
                 OPTIONAL { ?d aig:path ?path } OPTIONAL { ?d aig:value ?value } }
      ?g aig:category ?category ; aig:sourceReference ?r .
      ?r aig:artifactId ?artifact . OPTIONAL { ?r aig:lineStart ?line }
    } ORDER BY ?code ?line'''


def _record_values(artifact_id):
    return ExtractionRecord.objects.filter(artifact_id=artifact_id).values().get()


def test_a_shape_violation_is_a_diagnostic_and_nothing_is_withheld(tmp_path):
    good, bad = new_id(), new_id()
    record(good, document('GOOD-ID', 'Specification: good', '7.0'))
    record(bad, document('BAD-ID', 'A plain title', '7.0'))
    before = _record_values(bad)
    directory = write_profile(tmp_path / 'p', base=BASE + TITLE_SHAPE.format(severity=''))
    store = open_semantics(tmp_path / 'store', directory, make_registry()).store

    rows = select(store, DIAGNOSTICS)
    assert rows == [{
        'd': rows[0]['d'], 'code': 'shacl', 'level': SH + 'Violation', 'shape': 'urn:vertair:ontology:TitleShape',
        'about': doc_iri(bad).value, 'path': 'urn:vertair:ontology:title', 'value': 'A plain title',
        'message': "A title starts with 'Specification: '.", 'artifact': bad, 'line': '1',
        'category': 'urn:vertair:ontology:DerivedFact'}]
    # Every declaration is recorded, the violating one included.
    assert has(store, doc_iri(bad), AIG_TITLE, Literal('A plain title'))
    assert has(store, doc_iri(bad), AIG_IDENTIFIER, Literal('BAD-ID'))
    assert has(store, doc_iri(bad), AIG_TARGET_VERSION, Literal('7.0'))
    # The file's V6 record is untouched.
    assert _record_values(bad) == before


def test_the_diagnostic_goes_when_the_document_is_fixed(tmp_path):
    artifact = new_id()
    record(artifact, document('BAD-ID', 'A plain title'))
    semantics = open_semantics(tmp_path / 'store', write_profile(
        tmp_path / 'p', base=BASE + TITLE_SHAPE.format(severity='')), make_registry())
    assert len(select(semantics.store, DIAGNOSTICS)) == 1
    record(artifact, document('BAD-ID', 'Specification: fixed'), updated_at=later())
    semantics.step()
    assert select(semantics.store, DIAGNOSTICS) == []
    close(semantics)


@pytest.mark.parametrize('severity, level', [
    ('sh:severity sh:Warning ;', 'Warning'), ('sh:severity sh:Info ;', 'Info'), ('', 'Violation')])
def test_a_diagnostics_level_is_its_shapes_severity(tmp_path, severity, level):
    record(new_id(), document('BAD-ID', 'A plain title'))
    store = open_semantics(tmp_path / 'store', write_profile(
        tmp_path / 'p', base=BASE + TITLE_SHAPE.format(severity=severity)), make_registry()).store
    assert [r['level'] for r in select(store, DIAGNOSTICS)] == [SH + level]


def test_validation_runs_over_inferred_statements(tmp_path):
    artifact = new_id()
    record(artifact, document(None, 'Untitled'))
    shape = '''
aig:Document rdfs:subClassOf aig:Entity .
aig:EntityShape a sh:NodeShape ; sh:targetClass aig:Entity ;
    sh:property [ sh:path aig:documentIdentifier ; sh:minCount 1 ] .
'''
    store = open_semantics(tmp_path / 'store', write_profile(tmp_path / 'p', base=BASE + shape),
                           make_registry()).store
    rows = select(store, DIAGNOSTICS)
    # aig:Entity is inferred, never parsed; the reference is the statement
    # it was inferred from (the document's type, line 1).
    assert [(r['about'], r['shape'], r['artifact'], r['line']) for r in rows] == [
        (doc_iri(artifact).value, 'urn:vertair:ontology:EntityShape', artifact, '1')]


def test_an_owl_inconsistency_is_a_diagnostic_and_every_statement_stays(tmp_path):
    artifact = new_id()
    record(artifact, document('X-ID', 'Doc X'))
    extra = 'aig:Draft a owl:Class .\naig:Document owl:disjointWith aig:Draft .\naig:title rdfs:domain aig:Draft .\n'
    store = open_semantics(tmp_path / 'store', write_profile(tmp_path / 'p', base=BASE + extra),
                           make_registry()).store
    rows = select(store, DIAGNOSTICS)
    assert {(r['code'], r['level'], r['about'], r['artifact'], r['line']) for r in rows} == {
        ('inconsistency', SH + 'Violation', doc_iri(artifact).value, artifact, '1')}
    assert 'cax-dw' in rows[0]['message']
    assert has(store, doc_iri(artifact), AIG_TITLE, Literal('Doc X'))
    assert has(store, doc_iri(artifact), AIG_IDENTIFIER, Literal('X-ID'))


def test_vertairs_shapes_report_a_second_declaration(tmp_path):
    artifact = new_id()
    text = document('ONE-ID', 'Doc') + '| Document ID | TWO-ID |\n'
    record(artifact, text)

    class TwoIdentifiers:
        name = 'two'

        def derive(self, doc, loaded):
            from semantics.derivation import Derivation, SourceReference, Statement
            ref = SourceReference(doc.artifact_id, doc.updated_at, doc.sha256, 8, 8)
            return Derivation(statements=[Statement(doc_iri(doc.artifact_id), AIG_IDENTIFIER, Literal('TWO-ID'), ref)])

    registry = make_registry()
    registry.register_document_deriver(TwoIdentifiers())
    store = open_semantics(tmp_path / 'store', profile.BUILT_IN, registry).store
    rows = select(store, DIAGNOSTICS)
    assert {(r['level'], r['message'], r['line']) for r in rows} == {
        (SH + 'Warning', 'The document declares more than one document identifier.', '5'),
        (SH + 'Warning', 'The document declares more than one document identifier.', '8')}
