"""Specification Semantics end to end (REQ-01 to REQ-04, REQ-06, REQ-07):
fixture documents typed in Core, derived by the registry the production
process registers, and read back through the documented queries over the
real endpoint. Nothing here doubles a function the requirements name."""

import re

import pytest

from extraction.models import ExtractionRecord
from semantics import declarations, derivation, driver, profile
from semantics.specifications.derive import SpecificationDeriver
from semantics.specifications.resolve import SpecificationResolver
from tests.semantics_support import close, record, select, statements
from tests.test_semantics_query_support import entity_iri
from tests.test_semantics_specifications_support import (  # noqa: F401 - fixtures
    AIG, FEATURE, REC, SpecLayer, _production_cache_is_fresh, fixture_text, meta_core, spec)

pytestmark = pytest.mark.django_db(transaction=True)

FORMS = {REC + 'Qualified': 'qualified', REC + 'LinkIds': 'link-ids', REC + 'Anchor': 'anchor', REC + 'Bare': 'bare'}


def line_of(name, needle):
    """The 1-based line of a fixture that contains ``needle``."""
    lines = [i for i, text in enumerate((fixture_text(name)).split('\n'), start=1) if needle in text]
    assert len(lines) == 1, (name, needle, lines)
    return lines[0]


def defines(local, text):
    """The text at a range defines ``local``: a heading or item led by it, or a numbered heading."""
    if local.startswith('§'):
        return re.search(rf'^#+\s+{re.escape(local[1:])}\.?\s', text) is not None
    return local in text


def locals_in(layer, artifact):
    return sorted(r['v'] for r in layer.rows(
        f'SELECT ?v WHERE {{ ?e aig:inDocument <urn:vertair:artifact:{artifact}> ; aig:localIdentifier ?v }}'))


def children(layer, entity):
    return sorted(r['identity'] for r in layer.run('children', entity))


def relations(layer, query, entity):
    """(citing identity, cited identity, form) of a ``cites`` or ``cited-by`` result."""
    return sorted({(r['fromIdentity'], r['toIdentity'], FORMS[r['form']]) for r in layer.run(query, entity)})


# --- the registrations are the production path's --------------------------------------

def test_the_production_registry_holds_the_deriver_and_the_resolver():
    assert any(isinstance(d, SpecificationDeriver) for d in derivation.REGISTRY.document_derivers)
    assert any(isinstance(r, SpecificationResolver) for r in derivation.REGISTRY.resolvers)


def test_the_production_registry_derives_entities_and_a_citation_across_documents(tmp_path, meta_core):
    """The registry ``SemanticsConfig.ready`` fills, driven as ``run_semantics`` drives it."""
    fixture = meta_core.upload(FEATURE)
    record(fixture, fixture_text('fixture.md'), filename='fixture.md')
    citing = meta_core.upload(FEATURE)
    record(citing, fixture_text('citing.md'), filename='citing.md')
    declarations.CORE.catch_up()
    semantics = driver.open_store(tmp_path / 'store', profile.BUILT_IN, derivation.REGISTRY)
    try:
        while semantics.step().get('derived'):
            pass
        rows = {tuple(sorted(r.items())) for r in select(
            semantics.store, 'PREFIX aig: <urn:vertair:ontology:> SELECT ?from ?to WHERE { GRAPH ?g { ?from aig:cites ?to } }')}
        assert (('from', entity_iri(citing, 'REQ-01').value), ('to', entity_iri(fixture, 'REQ-03').value)) in rows
    finally:
        close(semantics)


# --- REQ-01: three kinds of entity ----------------------------------------------------

def test_the_children_of_each_entity_are_exactly_what_the_markdown_nests_under_it(spec):
    spec.upload('fixture.md')
    spec.settle()
    assert children(spec, 'FEATURE-FIXTURE') == ['FEATURE-FIXTURE#§1', 'FEATURE-FIXTURE#§2', 'FEATURE-FIXTURE#§3']
    assert children(spec, 'FEATURE-FIXTURE#§1') == []
    assert children(spec, 'FEATURE-FIXTURE#§2') == ['FEATURE-FIXTURE#REQ-01', 'FEATURE-FIXTURE#REQ-02',
                                                    'FEATURE-FIXTURE#REQ-03']
    assert children(spec, 'FEATURE-FIXTURE#REQ-01') == ['FEATURE-FIXTURE#AC-01', 'FEATURE-FIXTURE#GOAL-01']
    for leaf in ('REQ-02', 'REQ-03', 'GOAL-01', 'AC-01', '§3'):
        assert children(spec, f'FEATURE-FIXTURE#{leaf}') == []


def test_a_heading_and_an_item_inside_a_code_fence_are_not_entities(spec):
    artifact = spec.upload('fixture.md')
    spec.settle()
    found = locals_in(spec, artifact)
    assert 'REQ-99' not in found and 'AC-99' not in found
    assert found == sorted(['§1', '§2', '§3', 'REQ-01', 'REQ-02', 'REQ-03', 'GOAL-01', 'AC-01'])
    assert spec.run('get', 'FEATURE-FIXTURE#REQ-99') == []


def test_each_entity_records_its_document_line_title_parent_and_kind(spec):
    artifact = spec.upload('fixture.md')
    spec.settle()
    row = {r['predicate']: r['object'] for r in spec.run('get', 'FEATURE-FIXTURE#GOAL-01')
           if r['direction'] == 'from'}
    types = {r['object'] for r in spec.run('get', 'FEATURE-FIXTURE#GOAL-01')
             if r['predicate'] == 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'}
    assert AIG + 'Item' in types and AIG + 'Section' not in types
    assert row[AIG + 'inDocument'] == f'urn:vertair:artifact:{artifact}'
    assert row[AIG + 'parent'] == entity_iri(artifact, 'REQ-01').value
    assert row[AIG + 'line'] == str(line_of('fixture.md', 'GOAL-01'))
    assert row[AIG + 'title'] == 'Keep entities in one place'
    section = {r['predicate']: r['object'] for r in spec.run('get', 'FEATURE-FIXTURE#REQ-01')
               if r['direction'] == 'from'}
    assert AIG + 'Section' in {r['object'] for r in spec.run('get', 'FEATURE-FIXTURE#REQ-01')
                               if r['predicate'] == 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'}
    assert section[AIG + 'parent'] == entity_iri(artifact, '§2').value
    assert section[AIG + 'title'] == 'Entities'
    document = {r['predicate']: r['object'] for r in spec.run('get', 'FEATURE-FIXTURE') if r['direction'] == 'from'}
    assert document[AIG + 'line'] == '1'


def test_an_unidentified_heading_is_not_an_entity_and_its_text_belongs_to_the_enclosing_one(spec):
    artifact = spec.upload('fixture.md')
    spec.settle()
    assert 'Notes on REQ-01 without an identifier' not in [r['title'] for r in spec.run('children', 'FEATURE-FIXTURE#REQ-01')]


def test_an_untyped_document_derives_no_entities(spec):
    artifact = spec.upload('fixture.md', doc_type=None)
    spec.settle()
    assert spec.rows(f'SELECT ?e WHERE {{ ?e aig:inDocument <urn:vertair:artifact:{artifact}> }}') == []


# --- REQ-02: identity -----------------------------------------------------------------

def test_an_identity_resolves_to_the_heading_that_defines_it_and_survives_a_retitle(spec):
    artifact = spec.upload('fixture.md')
    spec.settle()
    before = {r['node'] for r in spec.run('get', 'FEATURE-FIXTURE#REQ-03')}
    assert before == {entity_iri(artifact, 'REQ-03').value}
    assert {r['object'] for r in spec.run('get', 'FEATURE-FIXTURE#REQ-03') if r['predicate'] == AIG + 'title'} \
        == {'Citations'}
    spec.reupload(artifact, 'fixture-retitled.md')
    spec.settle()
    after = spec.run('get', 'FEATURE-FIXTURE#REQ-03')
    assert {r['node'] for r in after} == before
    assert {r['object'] for r in after if r['predicate'] == AIG + 'title'} == \
        {'Citations, retitled and moved above REQ-01'}


@pytest.mark.parametrize('mentioned', ['REQ-17', 'REQ-18', 'REQ-19', 'REQ-20', 'SR-20', 'BF-01', 'AC-02'])
def test_a_heading_or_item_that_mentions_an_identifier_defines_none(spec, mentioned):
    spec.upload('fixture.md')
    spec.settle()
    assert spec.run('get', f'FEATURE-FIXTURE#{mentioned}') == []


def test_a_document_that_declares_no_identifier_is_identified_by_its_artifact_id(spec):
    artifact = spec.upload('no-identifier.md')
    spec.settle()
    rows = spec.run('get', artifact + '#REQ-01')
    assert {r['node'] for r in rows} == {entity_iri(artifact, 'REQ-01').value}
    assert {r['object'] for r in spec.run('get', artifact) if r['predicate'] == AIG + 'identity'} == {artifact}


# --- REQ-03: identity survives a re-upload under the same artifact id ------------------

def test_every_identifier_resolves_to_the_same_identity_after_a_retitle_a_move_and_an_edit(spec):
    artifact = spec.upload('fixture.md')
    spec.settle()
    ids = ['REQ-01', 'REQ-02', 'REQ-03', 'GOAL-01', 'AC-01', '§1', '§2']

    def identities():
        return {i: sorted({r['object'] for r in spec.run('get', f'FEATURE-FIXTURE#{i}')
                           if r['predicate'] == AIG + 'identity'}) for i in ids}

    def lines():
        return {i: {r['object'] for r in spec.run('get', f'FEATURE-FIXTURE#{i}') if r['predicate'] == AIG + 'line'}
                for i in ids}

    before_identities, before_lines = identities(), lines()
    assert all(v == [f'FEATURE-FIXTURE#{i}'] for i, v in before_identities.items())
    spec.reupload(artifact, 'fixture-retitled.md', filename='fixture.md')
    spec.settle()
    assert identities() == before_identities
    assert lines()['REQ-03'] != before_lines['REQ-03']           # it moved
    assert {r['object'] for r in spec.run('get', 'FEATURE-FIXTURE#§1') if r['predicate'] == AIG + 'title'} \
        == {'Objective, reworded'}
    assert spec.run('get', 'FEATURE-FIXTURE#§3') == []           # an entity the edit removed is gone


def test_a_citation_of_an_identity_still_resolves_after_the_target_is_retitled_and_moved(spec):
    fixture = spec.upload('fixture.md')
    citing = spec.upload('citing.md')
    spec.settle()
    first = relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-03')
    spec.reupload(fixture, 'fixture-retitled.md', filename='fixture.md')
    spec.settle()
    after = relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-03')
    # The anchor names the old title, so it no longer matches a heading; the identity-based forms hold.
    assert {r for r in first if r[2] != 'anchor'} == {r for r in after if r[2] != 'anchor'}
    assert not any(r[2] == 'anchor' for r in after)


# --- REQ-04: four citation forms ------------------------------------------------------

def test_each_of_the_four_forms_yields_a_cites_relation_of_its_kind(spec):
    fixture = spec.upload('fixture.md')
    citing = spec.upload('citing.md')
    spec.settle()
    expected = {
        ('FEATURE-CITING#REQ-01', 'FEATURE-FIXTURE#REQ-03', 'qualified'),
        ('FEATURE-CITING#REQ-01', 'FEATURE-FIXTURE#REQ-02', 'link-ids'),
        ('FEATURE-CITING#REQ-01', 'FEATURE-FIXTURE#REQ-03', 'link-ids'),
        ('FEATURE-CITING#REQ-01', 'FEATURE-FIXTURE#REQ-03', 'anchor'),
        ('FEATURE-CITING#REQ-01', 'FEATURE-CITING#REQ-03', 'bare'),
        ('FEATURE-CITING#REQ-03', 'FEATURE-CITING#REQ-01', 'bare'),
    }
    assert set(relations(spec, 'cites', 'FEATURE-CITING#REQ-01')) | set(
        relations(spec, 'cites', 'FEATURE-CITING#REQ-03')) == expected


def test_the_relations_that_cite_a_target_include_each_form_through_the_cited_by_query(spec):
    spec.upload('fixture.md')
    spec.upload('citing.md')
    spec.settle()
    got = relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-03')
    assert got == sorted([('FEATURE-CITING#REQ-01', 'FEATURE-FIXTURE#REQ-03', f) for f in
                          ('anchor', 'link-ids', 'qualified')])
    assert relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-02') == [
        ('FEATURE-CITING#REQ-01', 'FEATURE-FIXTURE#REQ-02', 'link-ids')]
    assert relations(spec, 'cited-by', 'FEATURE-CITING#REQ-03') == [
        ('FEATURE-CITING#REQ-01', 'FEATURE-CITING#REQ-03', 'bare')]


def test_a_relation_is_attributed_to_the_innermost_identified_entity_that_contains_the_citation(spec):
    spec.upload('citing.md')
    spec.settle()
    froms = {r['fromIdentity'] for r in spec.run('cites', 'FEATURE-CITING#REQ-03')}
    assert froms == {'FEATURE-CITING#REQ-03'}                    # REQ-03's own bare citation, not its parent's
    lines = {r['lineStart'] for r in spec.run('cites', 'FEATURE-CITING#REQ-03')}
    assert lines == {str(line_of('citing.md', 'A bare REQ-01 here'))}


def test_unlinked_prose_and_an_unknown_prefix_derive_no_citation(spec):
    spec.upload('fixture.md')
    spec.upload('diagnostics.md')
    spec.settle()
    assert relations(spec, 'cites', 'FEATURE-DIAGNOSTICS#REQ-02') == []


def test_a_bare_identifier_cites_only_inside_its_own_document(spec):
    spec.upload('fixture.md')
    spec.upload('diagnostics.md')       # says REQ-03 bare; has no REQ-03; FEATURE-FIXTURE does
    spec.settle()
    assert relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-03') == []


def test_a_fenced_citation_is_not_a_citation(spec):
    spec.upload('fixture.md')           # its fence cites FEATURE-FIXTURE#REQ-01
    spec.settle()
    assert relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-01') == []


# --- link resolution: declared path, then unique file name (I-36) ----------------------

def prds(spec):
    one = spec.upload('prd-v1.md', filename='PRD.md')
    two = spec.upload('prd-v2.md', filename='PRD.md')
    return one, two


def test_a_link_from_a_document_with_a_declared_path_resolves_by_path_to_the_prd_its_relative_link_names(spec):
    one, two = prds(spec)
    spec.upload('links-with-path.md', filename='links.md')
    spec.settle()
    assert relations(spec, 'cites', 'FEATURE-LINKS-WITH-PATH#REQ-01') == [
        ('FEATURE-LINKS-WITH-PATH#REQ-01', 'PRD-V2#REQ-01', 'link-ids')]
    assert relations(spec, 'cited-by', 'PRD-V1#REQ-01') == []
    assert [r for r in spec.diagnostics() if r['code'] == 'unresolved-link'] == []


def test_the_same_link_from_a_document_with_no_declared_path_reports_unresolved_link_naming_both(spec):
    one, two = prds(spec)
    citing = spec.upload('links-without-path.md', filename='links.md')
    spec.settle()
    assert relations(spec, 'cites', 'FEATURE-LINKS-WITHOUT-PATH#REQ-01') == []
    found = [r for r in spec.diagnostics() if r['code'] == 'unresolved-link']
    assert len(found) == 1
    assert one in found[0]['message'] and two in found[0]['message']
    assert 'PRD-V1' in found[0]['message'] and 'PRD-V2' in found[0]['message']
    assert found[0]['artifact'] == citing
    assert found[0]['lineStart'] == str(line_of('links-without-path.md', 'Governed by'))


def test_a_link_resolves_by_the_extraction_records_filename_not_cores(spec):
    """Core's record (the stub's ``originalFilename``) says ``f.md`` for every
    artifact; the extraction record's name is the one that resolves."""
    fixture = spec.upload('fixture.md')
    spec.upload('citing.md')
    spec.settle()
    assert relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-02') != []
    spec.reupload(fixture, 'fixture.md', filename='renamed.md')
    spec.settle()
    assert relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-02') == []
    assert any(r['code'] == 'unresolved-link' for r in spec.diagnostics())
    assert relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-03') == [
        ('FEATURE-CITING#REQ-01', 'FEATURE-FIXTURE#REQ-03', 'qualified')]


def test_a_citation_re_resolves_in_the_step_that_adds_its_target(spec):
    spec.upload('citing.md')
    spec.settle()
    assert any(r['code'] == 'unresolved-link' for r in spec.diagnostics())
    spec.upload('fixture.md')
    spec.settle()
    assert not any(r['code'] == 'unresolved-link' for r in spec.diagnostics())
    assert len(relations(spec, 'cited-by', 'FEATURE-FIXTURE#REQ-03')) == 3


def test_a_rebuild_resolves_exactly_as_derivation_did(spec):
    spec.upload('fixture.md')
    spec.upload('citing.md')
    spec.upload('diagnostics.md')
    spec.upload('links-with-path.md', filename='links.md')
    prds(spec)
    spec.settle()
    before = statements(spec.store)
    assert before
    spec.semantics.rebuild()
    spec.endpoint.sync()
    assert statements(spec.store) == before


# --- REQ-06: every entity and relation resolves to its source -------------------------

def test_every_entity_relation_and_path_resolves_to_the_text_that_defines_or_contains_it(spec):
    ids = {name: spec.upload(name) for name in ('fixture.md', 'citing.md', 'diagnostics.md')}
    spec.settle()
    texts = {a: ExtractionRecord.objects.get(artifact_id=a).text.split('\n') for a in ids.values()}
    identity = {r['e']: r['i'] for r in spec.rows(
        'SELECT ?e ?i WHERE { ?e aig:identity ?i }')}
    local = {r['e']: r['l'] for r in spec.rows('SELECT ?e ?l WHERE { ?e aig:localIdentifier ?l }')}
    rows = spec.rows('''SELECT ?s ?p ?o ?artifact ?start ?end ?updated ?sha WHERE {
        GRAPH ?g { ?s ?p ?o } ?g aig:sourceReference ?r .
        ?r aig:artifactId ?artifact ; aig:lineStart ?start ; aig:lineEnd ?end ;
           aig:sourceUpdatedAt ?updated ; aig:sourceSha256 ?sha .
        FILTER(?p IN (aig:localIdentifier, aig:identity, aig:title, aig:parent, aig:inDocument, aig:line,
                      aig:cites, aig:namesPath)) }''')
    seen = set()
    for r in rows:
        assert r['artifact'] in texts, r
        assert r['sha'] == 'f' * 64
        start, end = int(r['start']), int(r['end'])
        assert 1 <= start <= end <= len(texts[r['artifact']]), r
        text = '\n'.join(texts[r['artifact']][start - 1:end])
        seen.add(r['p'])
        if r['p'] in (AIG + 'localIdentifier',):
            assert defines(r['o'], text), r                            # the range defines the identifier
        elif r['p'] == AIG + 'namesPath':
            assert r['o'] in text, r
        elif r['p'] == AIG + 'cites':
            target = local.get(r['o']) or identity.get(r['o'], '')
            assert target.lower() in text.lower() or target.split('#')[-1].lower() in text.lower(), (r, text)
        elif r['p'] == AIG + 'title':
            assert r['o'].split(' (')[0].strip() in text, (r, text)
        elif r['p'] == AIG + 'line':
            assert r['o'] == r['start'], r
        elif r['p'] in (AIG + 'parent', AIG + 'inDocument', AIG + 'identity') and r['s'] in local:
            assert defines(local[r['s']], text), (r, text)
    assert {AIG + 'localIdentifier', AIG + 'cites', AIG + 'namesPath', AIG + 'parent', AIG + 'identity'} <= seen


# --- REQ-07: diagnostics --------------------------------------------------------------

def diagnostics_by_code(spec):
    out = {}
    for r in spec.diagnostics():
        out.setdefault(r['code'], []).append(r)
    return out


def test_a_fixture_holding_each_condition_produces_each_diagnostic_at_its_line(spec):
    spec.upload('fixture.md')
    diag = spec.upload('diagnostics.md')
    nameless = spec.upload('no-identifier.md')
    spec.settle()
    found = diagnostics_by_code(spec)
    SH = 'http://www.w3.org/ns/shacl#'

    duplicate = found['duplicate-id']
    assert [(r['level'], r['artifact'], r['lineStart'], r['localIdentifier']) for r in duplicate] == [
        (SH + 'Violation', diag, str(n), 'REQ-01') for n in
        sorted([line_of('diagnostics.md', 'First definition'), line_of('diagnostics.md', 'Second definition')])]

    refs = sorted(found['unresolved-reference'], key=lambda r: int(r['lineStart']))
    assert [(r['level'], r['lineStart'], r['localIdentifier']) for r in refs] == [
        (SH + 'Violation', str(line_of('diagnostics.md', 'FEATURE-FIXTURE#REQ-55')), 'REQ-55'),
        (SH + 'Warning', str(line_of('diagnostics.md', 'fixture.md) REQ-56')), 'REQ-56')]

    assert [(r['level'], r['lineStart']) for r in found['broken-anchor']] == [
        (SH + 'Warning', str(line_of('diagnostics.md', 'no-such-heading')))]
    assert [(r['level'], r['lineStart']) for r in found['unresolved-link']] == [
        (SH + 'Warning', str(line_of('diagnostics.md', 'gone.md')))]
    assert [(r['level'], r['artifact'], r['lineStart']) for r in found['missing-document-id']] == [
        (SH + 'Warning', nameless, '1')]


def test_an_unknown_prefix_and_a_bare_identifier_the_document_lacks_report_nothing(spec):
    spec.upload('diagnostics.md')
    spec.settle()
    unresolved = [r for r in spec.diagnostics() if r['code'] == 'unresolved-reference']
    assert all('NO-SUCH-DOCUMENT' not in r['message'] and 'REQ-03' not in r['message'] for r in unresolved)


def test_a_diagnostic_is_withdrawn_when_the_condition_is_fixed(spec):
    diag = spec.upload('diagnostics.md')
    spec.settle()
    assert 'duplicate-id' in diagnostics_by_code(spec)
    record(diag, fixture_text('diagnostics.md').replace('## REQ-01 — Second definition', '## REQ-04 — Second'),
           updated_at=spec.core.reupload(diag), filename='diagnostics.md')
    spec.settle()
    assert 'duplicate-id' not in diagnostics_by_code(spec)
