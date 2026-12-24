"""Ontology Profile's acceptance checks, end to end: REQ-03 (Vertair's
profile), REQ-05 (SHACL reports, never gates), REQ-09 (OWL 2 RL without
equality) and REQ-10 (the Dublin Core mappings).

Each check runs a document through Core's upload (the stub), V6's real
extraction, the production derivation registry and the real endpoint, and
reads the result through SPARQL. A check that needs a profile other than
Vertair's runs a test profile (the built-in files plus one more) through the
same loader, because a deployment has no way to load one (PRD §9).

Build brief I-78 and I-94: no citation form resolves to a document entity,
and supersession is a Core link. "B cites A" is therefore written as B
citing an entity of A (``A-ID#REQ-01``), and supersession is added through
Core's call.
"""

import socket
import urllib.request

import pytest
from extraction.models import ExtractionRecord
from index import follow
from index.models import IndexSource, IndexUnit
from semantics import profile
from tests.test_semantics_acceptance_support import (  # noqa: F401 - fixtures
    FRESHNESS_BOUND_SECONDS, PRD, SPECIFICATION, _production_cache_is_fresh, acc, acc_with, acore, doc, ent,
    extractor, line_of, sources, spec, spool_dir, stream_clean)

pytestmark = pytest.mark.django_db(transaction=True)

DC = 'http://purl.org/dc/terms/'
AIG = 'urn:vertair:ontology:'
TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'


def values(layer, subject, predicate):
    return sorted(r['v'] for r in layer.rows(f'SELECT ?v WHERE {{ <{subject}> <{predicate}> ?v }}'))


# --- REQ-03: Vertair's profile -------------------------------------------------------------

PRD_FIXTURE = '''# Fixture Product Requirements

| Field | Value |
| --- | --- |
| Document ID | PRD-FIXTURE |
| Target version | 9.1 |

## 1. Overview

The fixture states two goals.

## 5. Goals

- **GOAL-01 — Keep the store in one place:** Reads and writes go through
  `services/alpha/store.py` and `services/alpha/api.py:213-241`.
- **GOAL-02 — Queue work once:** Jobs are queued only by `services/beta/queue.py`.
'''


def test_req_03_a_prd_fixture_typed_major_version_prd_is_recorded_with_its_goals_and_paths(acc):
    artifact = acc.upload(PRD_FIXTURE, PRD, 'prd.md')
    acc.settle()
    document = doc(artifact)

    assert values(acc, document, AIG + 'documentIdentifier') == ['PRD-FIXTURE']
    assert values(acc, document, AIG + 'title') == ['Fixture Product Requirements']
    assert values(acc, document, AIG + 'targetVersion') == ['9.1']

    goals = {r['local']: r['goal'] for r in acc.rows(
        f'SELECT ?local ?goal WHERE {{ ?goal aig:inDocument <{document}> ; aig:localIdentifier ?local '
        'FILTER(STRSTARTS(?local, "GOAL-")) }')}
    assert sorted(goals) == ['GOAL-01', 'GOAL-02']
    assert goals['GOAL-01'] == ent(artifact, 'GOAL-01')
    # The paths a goal names are recorded against that goal; a line suffix is not part of a path.
    assert values(acc, goals['GOAL-01'], AIG + 'namesPath') == ['services/alpha/api.py', 'services/alpha/store.py']
    assert values(acc, goals['GOAL-02'], AIG + 'namesPath') == ['services/beta/queue.py']
    assert values(acc, document, AIG + 'namesPath') == []

    # The document is a member of the specification-document class; its type is Core's row.
    assert acc.ask(f'ASK {{ <{document}> a aig:SpecificationDocument }}')
    assert values(acc, document, DC + 'type') == ['urn:vertair:documentType:Major-version%20PRD']


def test_req_03_a_document_core_types_with_no_specification_type_is_not_in_the_class(acc):
    artifact = acc.upload(PRD_FIXTURE, 'Build Brief', 'brief.md')
    acc.settle()
    assert not acc.ask(f'ASK {{ <{doc(artifact)}> a aig:SpecificationDocument }}')
    assert values(acc, doc(artifact), AIG + 'documentIdentifier') == ['PRD-FIXTURE']


# --- REQ-05: SHACL reports; it never gates --------------------------------------------------

TITLE_SHAPE = '''
aig:TitlePatternShape a sh:NodeShape ;
    sh:targetClass aig:Document ;
    sh:property [ sh:path aig:title ; sh:pattern "^Specification: " ;
                  sh:message "A title starts with 'Specification: '." ] .
'''


def _index_rows(artifact_id):
    """V6's indexing of one library file as it stands, read without indexing
    it again: its index units, every stored column (the row ids and the time
    each was written included, so a rewrite of identical units shows), and
    its index source row."""
    key = f'artifact:{artifact_id}'
    units = list(IndexUnit.objects.filter(source_key=key).order_by('position').values(
        'id', 'source_class', 'scope', 'source_key', 'work_item_id', 'reference', 'text', 'position', 'current',
        'written_at', 'indexed_at', 'embedding'))
    return units, list(IndexSource.objects.filter(source_key=key).values())


def test_req_05_a_title_that_breaks_the_shape_is_a_diagnostic_and_nothing_else_is_withheld(acc_with, acore):
    layer = acc_with(TITLE_SHAPE)
    text = spec('FEATURE-PLAIN', 'A plain title', '## REQ-01 — Kept\nScope: `services/alpha/kept.py`.\n')
    good = spec('FEATURE-GOOD', 'Specification: a good title')
    plain = layer.upload(text)
    layer.upload(good)
    stored_before = acore.artifacts[plain]['content']
    extraction_before = ExtractionRecord.objects.filter(artifact_id=plain).values().get()
    # V6 indexes the file before anything is derived from it.
    follow.index_library_file(plain)
    index_before = _index_rows(plain)
    assert index_before[0] and index_before[1]
    layer.settle()

    diagnostics = layer.run('check')
    assert [(r['code'], r['shape'], r['about'], r['path'], r['value'], r['artifact'], r['lineStart'])
            for r in diagnostics] == [
        ('shacl', AIG + 'TitlePatternShape', doc(plain), AIG + 'title', 'A plain title', plain, '1')]
    assert all(r['category'] == AIG + 'DerivedFact' and r['lineEnd'] == r['lineStart'] for r in diagnostics)
    assert diagnostics[0]['level'] == 'http://www.w3.org/ns/shacl#Violation'

    # The document's other declarations and entities are recorded, the title too.
    assert values(layer, doc(plain), AIG + 'documentIdentifier') == ['FEATURE-PLAIN']
    assert values(layer, doc(plain), AIG + 'targetVersion') == ['7.0']
    assert values(layer, doc(plain), AIG + 'title') == ['A plain title']
    assert values(layer, ent(plain, 'REQ-01'), AIG + 'namesPath') == ['services/alpha/kept.py']

    # The file is stored and retrievable through Core's route, and V6's record and index of it are unchanged.
    with urllib.request.urlopen(f'{acore.url}/artifacts/{plain}', timeout=30) as served:
        assert served.read() == stored_before == text.encode()
    assert ExtractionRecord.objects.filter(artifact_id=plain).values().get() == extraction_before
    # Read as derivation left it: indexing again here would rewrite the rows
    # (index/store.py replace_units) and hide any change derivation made.
    assert _index_rows(plain) == index_before


# --- REQ-09: OWL 2 RL without equality -----------------------------------------------------------

def _chain(layer):
    """B's REQ-01 cites A's REQ-01 and C's REQ-01 cites B's REQ-01 (I-78, I-94:
    a citation resolves to an entity, never to a document)."""
    texts = {
        'A': spec('FEATURE-A', 'Feature A', '## REQ-01 — The cited requirement\nIt says one thing.\n'),
        'B': spec('FEATURE-B', 'Feature B', '## REQ-01 — Cites A\nSee FEATURE-A#REQ-01 for it.\n'),
        'C': spec('FEATURE-C', 'Feature C', '## REQ-01 — Cites B\nSee FEATURE-B#REQ-01 for it.\n'),
    }
    ids = {name: layer.upload(text) for name, text in texts.items()}
    layer.settle()
    return ids, texts


def test_req_09_an_inverse_is_inferred_and_carries_its_premises_source_references(acc_with):
    layer = acc_with('aig:citedBy a owl:ObjectProperty ; owl:inverseOf aig:cites .\n')
    ids, texts = _chain(layer)
    a, b, c = (ent(ids[n], 'REQ-01') for n in 'ABC')
    cited_by = AIG + 'citedBy'
    assert layer.ask(f'ASK {{ <{a}> aig:citedBy <{b}> }}')
    assert layer.ask(f'ASK {{ <{b}> aig:citedBy <{c}> }}')
    assert not layer.ask(f'ASK {{ <{a}> aig:citedBy <{c}> }}')

    # The inferred statement carries its one premise's reference: the line in B (C) that cites.
    (artifact, line, by), = sources(layer, a, cited_by, b)
    assert (artifact, line) == (ids['B'], line_of(texts['B'], 'See FEATURE-A#REQ-01'))
    assert by is not None and by.startswith('prp-inv')
    (artifact, line, by), = sources(layer, b, cited_by, c)
    assert (artifact, line) == (ids['C'], line_of(texts['C'], 'See FEATURE-B#REQ-01'))
    # ...which is the same reference the parsed statement it came from carries.
    assert {s[:2] for s in sources(layer, b, AIG + 'cites', a)} == {(ids['B'], line_of(texts['B'], 'See FEATURE-A'))}


def test_req_09_a_transitive_citation_is_inferred_with_both_premises_references(acc_with):
    layer = acc_with('aig:cites a owl:TransitiveProperty .\n')
    ids, texts = _chain(layer)
    a, b, c = (ent(ids[n], 'REQ-01') for n in 'ABC')
    assert layer.ask(f'ASK {{ <{c}> aig:cites <{a}> }}')
    found = sources(layer, c, AIG + 'cites', a)
    assert {s[:2] for s in found} == {(ids['B'], line_of(texts['B'], 'See FEATURE-A')),
                                      (ids['C'], line_of(texts['C'], 'See FEATURE-B'))}
    assert {s[2] for s in found} == {'prp-trp'}
    # The asserted citations keep their own single reference and are not marked inferred.
    assert {s[2] for s in sources(layer, b, AIG + 'cites', a)} == {None}


def test_req_09_two_documents_declaring_one_identifier_stay_two_with_no_same_as(acc):
    one = acc.upload(spec('FEATURE-TWIN', 'Twin one', '## REQ-01 — Left\nSee FEATURE-TWIN#REQ-01.\n'))
    two = acc.upload(spec('FEATURE-TWIN', 'Twin two', '## REQ-01 — Right\n'))
    acc.settle()
    assert acc.rows('SELECT ?s ?o WHERE { ?s <http://www.w3.org/2002/07/owl#sameAs> ?o }') == []
    assert not [q for q in acc.store if 'sameAs' in str(q.predicate)]
    assert values(acc, doc(one), AIG + 'title') == ['Twin one']
    assert values(acc, doc(two), AIG + 'title') == ['Twin two']
    assert values(acc, doc(one), AIG + 'documentIdentifier') == values(acc, doc(two), AIG + 'documentIdentifier')
    assert acc.ask(f'ASK {{ <{doc(one)}> a aig:Document . <{doc(two)}> a aig:Document }}')
    # Both are reported, and resolving the identifier returns both, marked ambiguous.
    duplicate = [r for r in acc.run('check') if r['code'] == 'duplicate-document-id']
    assert duplicate and {one, two} <= set(' '.join(r['message'] for r in duplicate).replace(',', ' ').split())
    resolved = acc.run('get', 'FEATURE-TWIN')
    assert {r['node'] for r in resolved} == {doc(one), doc(two)}
    assert {r['ambiguous'] for r in resolved} == {'true'}


# --- REQ-10: the Dublin Core mappings -------------------------------------------------------------

def test_req_10_a_dublin_core_only_query_returns_what_the_derived_terms_do_with_the_same_sources(acc, acore):
    a = acc.upload(spec('FEATURE-A', 'Feature A', '## REQ-01 — Cited\nIt says one thing.\n'))
    old = acc.upload(spec('FEATURE-OLD', 'Feature Old'))
    b_text = spec('FEATURE-B', 'Feature B', '## REQ-01 — Cites A\nSee FEATURE-A#REQ-01 for it.\n')
    b = acc.upload(b_text)
    status, _ = acore.call(b, supersedes=[old])        # supersession is a Core link (I-94)
    assert status == 200
    acc.settle()

    references = acc.rows('SELECT ?s ?o WHERE { ?s dcterms:references ?o }')
    assert references == [{'s': ent(b, 'REQ-01'), 'o': ent(a, 'REQ-01')}]
    replaces = acc.rows('SELECT ?s ?o WHERE { ?s dcterms:replaces ?o }')
    assert replaces == [{'s': doc(b), 'o': doc(old)}]
    assert acc.rows('SELECT ?s ?v WHERE { ?s dcterms:identifier ?v } ORDER BY ?v') == [
        {'s': doc(a), 'v': 'FEATURE-A'}, {'s': doc(b), 'v': 'FEATURE-B'}, {'s': doc(old), 'v': 'FEATURE-OLD'}]
    assert {r['v'] for r in acc.rows('SELECT ?v WHERE { ?s dcterms:title ?v }')} >= {'Feature A', 'Feature B',
                                                                                       'Feature Old'}

    # Each standard statement carries the references of the derived statement it came from.
    cites = sources(acc, ent(b, 'REQ-01'), AIG + 'cites', ent(a, 'REQ-01'))
    standard = sources(acc, ent(b, 'REQ-01'), DC + 'references', ent(a, 'REQ-01'))
    assert {s[:2] for s in standard} == {s[:2] for s in cites} == {(b, line_of(b_text, 'See FEATURE-A'))}
    # The whole reference is the same: artifact, Core record, source stamp and lines.
    full_cites = _full_references(acc, ent(b, 'REQ-01'), AIG + 'cites', ent(a, 'REQ-01'))
    assert full_cites and _full_references(acc, ent(b, 'REQ-01'), DC + 'references', ent(a, 'REQ-01')) == full_cites
    assert {s[2] for s in standard} == {'prp-spo1'}
    asserted = sources(acc, doc(b), AIG + 'supersedes', doc(old))
    assert {s[:2] for s in sources(acc, doc(b), DC + 'replaces', doc(old))} == {s[:2] for s in asserted}
    full_supersedes = _full_references(acc, doc(b), AIG + 'supersedes', doc(old))
    assert full_supersedes and _full_references(acc, doc(b), DC + 'replaces', doc(old)) == full_supersedes
    assert asserted and all(s[0] == b for s in asserted)

    # Over the same corpus, dcterms:references and aig:cites name the same citing pairs.
    assert acc.rows('SELECT DISTINCT ?s ?o WHERE { ?s dcterms:references ?o } ORDER BY ?s ?o') == acc.rows(
        'SELECT DISTINCT ?s ?o WHERE { ?s aig:cites ?o } ORDER BY ?s ?o')


def _full_references(layer, s, p, o) -> set:
    """Every source reference of the statement ``<s> <p> <o>`` with all its
    properties, ignoring only the inference rule a graph may carry."""
    names = ('artifactId', 'coreRecord', 'sourceSha256', 'sourceUpdatedAt', 'lineStart', 'lineEnd')
    rows = layer.rows(f'''SELECT {' '.join('?' + n for n in names)} WHERE {{
      GRAPH ?g {{ <{s}> <{p}> <{o}> }} ?g aig:sourceReference ?r . ?r aig:artifactId ?artifactId .
      {' '.join(f'OPTIONAL {{ ?r aig:{n} ?{n} }}' for n in names[1:])} }}''')
    return {tuple(r.get(n) for n in names) for r in rows}


def test_req_10_the_loader_refuses_a_remote_import_and_no_request_leaves_the_deployment(tmp_path, monkeypatch):
    from tests.test_semantics_acceptance_support import make_profile
    directory = make_profile(tmp_path, '<urn:test:remote> a owl:Ontology ; owl:imports <http://purl.org/dc/terms/> .\n')
    connections = []
    monkeypatch.setattr(socket.socket, 'connect', lambda self, address: connections.append(address))
    monkeypatch.setattr(socket.socket, 'connect_ex', lambda self, address: connections.append(address) or 0)
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: connections.append(a) or [])
    with pytest.raises(profile.ProfileRefused) as refused:
        profile.load(directory)
    (problem,) = refused.value.problems
    assert problem.file == 'test-extra.ttl' and problem.line == 7
    assert problem.construct == 'owl:imports <http://purl.org/dc/terms/>'
    assert 'loading it never fetches' in problem.reason
    assert connections == []


def test_req_10_the_shipped_profile_loads_without_a_network_request(monkeypatch):
    connections = []
    monkeypatch.setattr(socket.socket, 'connect', lambda self, address: connections.append(address))
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *a, **k: connections.append(a) or [])
    loaded = profile.load(profile.BUILT_IN)
    assert loaded.digest and connections == []
