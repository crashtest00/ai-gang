"""Document Declarations' Memory half through the real derivation path
(REQ-01 to REQ-04, REQ-06 to REQ-08): extraction records and Core's metadata
(over HTTP) in, ``Semantics.step`` over the built-in profile, the store out."""

import pytest
from pyoxigraph import Literal, NamedNode

from extraction.models import OUTCOME_FAILED
from index.embedding import pinned
from index.models import CLASS_PLATFORM, SCOPE_PLATFORM, IndexUnit
from index.models import EMBEDDING_BYTES
from semantics.vocabulary import AIG
from tests.semantics_support import doc_iri, has, later, new_id, record, statements
from tests.test_semantics_declarations_support import (  # noqa: F401 - fixtures
    HEADER, SIX_TYPES, _production_cache_is_fresh, declared, layer, meta_core)

pytestmark = pytest.mark.django_db

IDENT = 'urn:vertair:ontology:documentIdentifier'


def _typed(meta_core, layer, doc_type='Feature Specification', identifier='FEATURE-X', title='Feature X',
           version='7.0', **kwargs):
    artifact = meta_core.upload(doc_type)
    record(artifact, HEADER.format(title=title, identifier=identifier, version=version), **kwargs)
    layer.cache.catch_up()
    return artifact


# --- REQ-01, REQ-02, REQ-07: what a typed document declares, with where from ----

def test_a_typed_documents_declarations_are_recorded_against_the_extractions_stamp(meta_core, layer):
    artifact = _typed(meta_core, layer)
    layer.settle()
    assert declared(layer, artifact, 'documentIdentifier') == ['FEATURE-X']
    assert declared(layer, artifact, 'title') == ['Feature X']
    assert declared(layer, artifact, 'targetVersion') == ['7.0']
    rows = layer.query(f'''
        SELECT ?p ?updated ?sha ?start ?end ?category WHERE {{
          GRAPH ?g {{ <urn:vertair:artifact:{artifact}> ?p ?o }}
          ?g aig:category ?category ; aig:sourceReference ?r .
          ?r aig:artifactId "{artifact}" ; aig:sourceUpdatedAt ?updated ; aig:sourceSha256 ?sha ;
             aig:lineStart ?start ; aig:lineEnd ?end
          FILTER(?p IN (aig:documentIdentifier, aig:title, aig:targetVersion)) }}''')
    by_predicate = {r['p'].rsplit(':', 1)[1]: (r['start'], r['end']) for r in rows}
    assert by_predicate == {'documentIdentifier': ('5', '5'), 'title': ('1', '1'), 'targetVersion': ('6', '6')}
    assert {r['updated'] for r in rows} == {'2026-12-01T09:00:00Z'} and {r['sha'] for r in rows} == {'f' * 64}


def test_every_reference_leads_to_the_extracted_line_that_declares_it(meta_core, layer):
    artifact = _typed(meta_core, layer)
    layer.settle()
    from extraction.models import ExtractionRecord
    lines = ExtractionRecord.objects.get(artifact_id=artifact).text.split('\n')
    rows = layer.query(f'''
        SELECT ?o ?start WHERE {{
          GRAPH ?g {{ <urn:vertair:artifact:{artifact}> ?p ?o }} ?g aig:sourceReference ?r .
          ?r aig:lineStart ?start
          FILTER(?p IN (aig:documentIdentifier, aig:title, aig:targetVersion)) }}''')
    assert len(rows) == 3
    for row in rows:
        assert row['o'] in lines[int(row['start']) - 1]


def test_a_document_holds_exactly_what_it_declares(meta_core, layer):
    full = _typed(meta_core, layer, identifier='FULL-ID')
    partial = meta_core.upload('Feature Specification')
    record(partial, '| Field | Value |\n| --- | --- |\n| Document ID | ONLY-ID |\n')
    layer.cache.catch_up()
    layer.settle()
    assert declared(layer, partial, 'documentIdentifier') == ['ONLY-ID']
    assert declared(layer, partial, 'title') == []
    assert declared(layer, partial, 'targetVersion') == []
    assert declared(layer, full, 'targetVersion') == ['7.0']


# --- REQ-03: an untyped document is unaffected, and counted --------------------

def test_an_untyped_file_derives_nothing_records_no_diagnostic_and_is_counted(meta_core, layer):
    before = meta_core.upload()
    layer.cache.catch_up()
    layer.settle()
    assert layer.query('SELECT ?n WHERE { aig:library aig:untypedDocumentCount ?n }') == [{'n': '1'}]
    image, markdown = meta_core.upload(), meta_core.upload()
    record(markdown, HEADER.format(title='Notes', identifier='NOTES-1', version='7.0'))
    record(image, '', outcome=OUTCOME_FAILED)                      # an image: V6 records a failed extraction
    layer.cache.catch_up()
    layer.settle()
    assert layer.query('SELECT ?n WHERE { aig:library aig:untypedDocumentCount ?n }') == [{'n': '3'}]
    mentioned = {s for s, _, o in statements(layer.store) if image in s or markdown in s or before in s}
    assert mentioned == set()
    assert layer.query('SELECT ?d WHERE { ?d a aig:Diagnostic }') == []


def test_typing_a_file_removes_it_from_the_count_and_derives_its_declarations(meta_core, layer):
    artifact = meta_core.upload()
    record(artifact, HEADER.format(title='T', identifier='LATE-ID', version='7.0'))
    layer.cache.catch_up()
    layer.settle()
    assert declared(layer, artifact, 'documentIdentifier') == []
    meta_core.set_type(artifact, 'Feature Specification')
    layer.cache.refresh_artifact(artifact)
    layer.settle()
    assert declared(layer, artifact, 'documentIdentifier') == ['LATE-ID']
    assert layer.query('SELECT ?n WHERE { aig:library aig:untypedDocumentCount ?n }') == [{'n': '0'}]


def test_retyping_to_none_withdraws_the_declarations_and_the_type(meta_core, layer):
    artifact = _typed(meta_core, layer)
    layer.settle()
    meta_core.set_type(artifact, None)
    layer.cache.refresh_artifact(artifact)
    layer.settle()
    assert [s for s in statements(layer.store) if artifact in s[0]] == []


# --- REQ-01: only the project's library -------------------------------------------

def test_nothing_is_derived_from_a_platform_scope_document(meta_core, layer):
    IndexUnit.objects.create(
        source_class=CLASS_PLATFORM, scope=SCOPE_PLATFORM, source_key='platform:strategy/x.md',
        reference={'commit': 'abc', 'path': 'strategy/x.md', 'lineStart': 1, 'lineEnd': 9, 'offset': 0, 'end': 99},
        text=HEADER.format(title='Platform', identifier='PLATFORM-ID', version='7.0'),
        indexed_at=later(), embedding=b'\0' * EMBEDDING_BYTES, embedding_model=pinned())
    layer.cache.catch_up()
    layer.settle()
    assert not any('PLATFORM' in s[2] or 'Platform' in s[2] for s in statements(layer.store))


# --- REQ-01: a replaced file's old declarations are withheld ---------------------

def test_a_reuploaded_documents_old_identifier_is_not_returned_until_the_new_one_is_derived(meta_core, layer):
    artifact = _typed(meta_core, layer, identifier='OLD-ID')
    layer.settle()
    assert declared(layer, artifact, 'documentIdentifier') == ['OLD-ID']
    new_stamp = meta_core.reupload(artifact)
    layer.cache.refresh_artifact(artifact)          # what Core's artifact.uploaded event does
    layer.settle()                                    # V6 has not re-extracted yet
    assert declared(layer, artifact, 'documentIdentifier') == []
    assert declared(layer, artifact, 'title') == []
    record(artifact, HEADER.format(title='Feature X', identifier='NEW-ID', version='7.0'), updated_at=new_stamp)
    layer.settle()
    assert declared(layer, artifact, 'documentIdentifier') == ['NEW-ID']


def test_an_extraction_newer_than_what_memory_last_read_is_current(meta_core, layer):
    """A re-extraction can be read before the upload event that caused it
    (or when the event was lost): Core's record is then not older than the
    extraction, and the extraction is derived."""
    artifact = _typed(meta_core, layer, identifier='OLD-ID')
    layer.settle()
    new_stamp = meta_core.reupload(artifact)                     # Memory has not read this yet
    record(artifact, HEADER.format(title='Feature X', identifier='NEW-ID', version='7.0'), updated_at=new_stamp)
    layer.settle()
    assert declared(layer, artifact, 'documentIdentifier') == ['NEW-ID']


# --- REQ-08: the type, as Core holds it ---------------------------------------------

def test_a_typed_document_links_to_its_rows_concept_whatever_its_text_names(meta_core, layer):
    artifact = meta_core.upload('Major-version PRD')
    record(artifact, '# A notes file\n\nNo type named here.\n')
    layer.cache.catch_up()
    layer.settle()
    rows = layer.query(f'''SELECT ?label ?scheme WHERE {{
        <urn:vertair:artifact:{artifact}> dcterms:type ?c . ?c skos:prefLabel ?label ; skos:inScheme ?scheme }}''')
    assert rows == [{'label': 'Major-version PRD', 'scheme': 'urn:vertair:ontology:documentTypes'}]


def test_a_typed_document_with_no_extraction_still_has_its_type(meta_core, layer):
    artifact = meta_core.upload('Build Brief')
    layer.cache.catch_up()
    layer.settle()
    assert layer.query(f'SELECT ?c WHERE {{ <urn:vertair:artifact:{artifact}> dcterms:type ?c }}')


def test_every_row_of_cores_table_is_a_concept_in_one_scheme_with_its_own_source(meta_core, layer):
    layer.cache.catch_up()
    layer.settle()
    rows = layer.query('''SELECT ?label ?core WHERE {
        ?c a skos:Concept ; skos:prefLabel ?label ; skos:inScheme aig:documentTypes .
        GRAPH ?g { ?c skos:prefLabel ?label } ?g aig:sourceReference ?r . ?r aig:coreRecord ?core }''')
    assert {r['label']: r['core'] for r in rows} == {n: f'document_type:{n}' for n, _, _ in SIX_TYPES}


def test_a_document_is_a_specification_document_only_if_its_row_is_a_specification_type(meta_core, layer):
    spec, brief = meta_core.upload('Feature Specification'), meta_core.upload('Build Brief')
    layer.cache.catch_up()
    layer.settle()
    members = {r['d'] for r in layer.query('SELECT ?d WHERE { ?d a aig:SpecificationDocument }')}
    assert members == {f'urn:vertair:artifact:{spec}'}
    typed = {r['d'] for r in layer.query('SELECT ?d WHERE { ?d a aig:Document }')}
    assert typed == {f'urn:vertair:artifact:{spec}', f'urn:vertair:artifact:{brief}'}
    # The class statement names the type row's flag it derives from, not the artifact's own field.
    refs = layer.query(f'''SELECT ?a ?core WHERE {{
        GRAPH ?g {{ <urn:vertair:artifact:{spec}> a aig:SpecificationDocument }}
        ?g aig:sourceReference ?r . ?r aig:artifactId ?a ; aig:coreRecord ?core }}''')
    assert refs == [{'a': spec, 'core': 'document_type:Feature Specification.specificationType'}]


def test_a_new_type_row_becomes_a_concept_and_a_document_of_it_is_no_specification(meta_core, layer):
    layer.cache.catch_up()
    layer.settle()
    meta_core.add_type('Runbook')
    layer.cache.refresh_types()
    artifact = meta_core.upload('Runbook')
    layer.cache.refresh_artifact(artifact)
    layer.settle()
    assert layer.query(f'''SELECT ?l WHERE {{ <urn:vertair:artifact:{artifact}> dcterms:type ?c . ?c skos:prefLabel ?l }}''') \
        == [{'l': 'Runbook'}]
    assert layer.query('SELECT ?d WHERE { ?d a aig:SpecificationDocument }') == []


def test_type_statements_carry_the_artifact_and_the_core_field(meta_core, layer):
    artifact = meta_core.upload('Test Plan')
    layer.cache.catch_up()
    layer.settle()
    rows = layer.query(f'''SELECT ?a ?core WHERE {{
        GRAPH ?g {{ <urn:vertair:artifact:{artifact}> dcterms:type ?c }}
        ?g aig:sourceReference ?r . ?r aig:artifactId ?a ; aig:coreRecord ?core }}''')
    assert rows == [{'a': artifact, 'core': 'artifact.document_type'}]


# --- REQ-04: supersession ----------------------------------------------------------

def test_a_link_is_a_supersedes_relation_and_the_reverse_is_inferred(meta_core, layer):
    a, b = meta_core.upload('Feature Specification'), meta_core.upload('Feature Specification')
    link = meta_core.supersede(b, a)
    layer.cache.catch_up()
    layer.settle()
    assert has(layer.store, doc_iri(b), NamedNode(AIG + 'supersedes'), doc_iri(a))
    assert layer.query(f'SELECT ?x WHERE {{ <urn:vertair:artifact:{a}> aig:supersededBy ?x }}') \
        == [{'x': f'urn:vertair:artifact:{b}'}]
    rows = layer.query(f'''SELECT ?a ?core WHERE {{
        GRAPH ?g {{ <urn:vertair:artifact:{b}> aig:supersedes <urn:vertair:artifact:{a}> }}
        ?g aig:sourceReference ?r . ?r aig:artifactId ?a ; aig:coreRecord ?core
        FILTER NOT EXISTS {{ ?g aig:inferredBy ?rule }} }}''')
    assert rows == [{'a': b, 'core': f'artifact_supersession:{link}'}]


def test_an_untyped_end_of_a_link_is_a_node_named_by_its_canonical_id(meta_core, layer):
    untyped, typed = meta_core.upload(), meta_core.upload('Feature Specification')
    meta_core.supersede(untyped, typed)
    meta_core.supersede(typed, untyped)
    layer.cache.catch_up()
    layer.settle()
    assert has(layer.store, doc_iri(untyped), NamedNode(AIG + 'supersedes'), doc_iri(typed))
    assert has(layer.store, doc_iri(typed), NamedNode(AIG + 'supersedes'), doc_iri(untyped))
    assert not any('Document' in s[2] for s in statements(layer.store) if s[0] == f'urn:vertair:artifact:{untyped}'
                   and 'type' in s[1])


def test_a_link_added_later_is_derived_without_rederiving_the_rest(meta_core, layer):
    a, b = meta_core.upload('Feature Specification'), meta_core.upload('Feature Specification')
    layer.cache.catch_up()
    layer.settle()
    meta_core.supersede(b, a)
    layer.cache.refresh_artifact(b)
    assert layer.semantics.step()['derived'] == 1
    assert has(layer.store, doc_iri(b), NamedNode(AIG + 'supersedes'), doc_iri(a))


# --- REQ-06: two documents, one identifier ------------------------------------------

def test_two_artifacts_declaring_one_identifier_are_both_recorded_ambiguous_and_diagnosed(meta_core, layer):
    first = _typed(meta_core, layer, identifier='SAME-ID')
    second = _typed(meta_core, layer, identifier='SAME-ID', title='Other')
    third = _typed(meta_core, layer, identifier='UNIQUE-ID')
    layer.settle()
    assert declared(layer, first, 'documentIdentifier') == ['SAME-ID']
    assert declared(layer, second, 'documentIdentifier') == ['SAME-ID']
    assert declared(layer, first, 'ambiguousIdentifier') == ['SAME-ID']
    assert declared(layer, second, 'ambiguousIdentifier') == ['SAME-ID']
    assert declared(layer, third, 'ambiguousIdentifier') == []
    diagnostics = layer.query('''SELECT ?m ?level ?id WHERE { ?d a aig:Diagnostic ; aig:code "duplicate-document-id" ;
        aig:message ?m ; aig:level ?level ; aig:localIdentifier ?id }''')
    assert len(diagnostics) == 1
    assert first in diagnostics[0]['m'] and second in diagnostics[0]['m'] and third not in diagnostics[0]['m']
    assert diagnostics[0]['level'] == 'http://www.w3.org/ns/shacl#Violation'
    sources = {r['a'] for r in layer.query('''SELECT ?a WHERE { ?g aig:category aig:DerivedFact ; aig:sourceReference ?r .
        ?r aig:artifactId ?a . GRAPH ?g { ?d a aig:Diagnostic ; aig:code "duplicate-document-id" } }''')}
    assert sources == {first, second}


def test_the_duplicate_is_withdrawn_when_one_artifact_changes_its_identifier(meta_core, layer):
    first = _typed(meta_core, layer, identifier='SAME-ID')
    second = _typed(meta_core, layer, identifier='SAME-ID')
    layer.settle()
    stamp = meta_core.reupload(second)
    layer.cache.refresh_artifact(second)
    record(second, HEADER.format(title='Feature X', identifier='NEW-ID', version='7.0'), updated_at=stamp)
    layer.settle()
    assert layer.query('SELECT ?d WHERE { ?d a aig:Diagnostic ; aig:code "duplicate-document-id" }') == []
    assert declared(layer, first, 'ambiguousIdentifier') == []
