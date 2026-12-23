"""The semantic store's performance proof (Ontology Profile §5; build brief
§2, "Track 2 — the performance proof"; gate G1). Not collected by the suite;
run it by name, under the suite lock, from services/memory:

    flock /tmp/v4-wis-suite.lock timeout 30m ./run_tests.sh -q tests/semantics_bench.py -s -p no:cacheprovider

It builds a synthetic corpus of Vertair's own size — Management's
specification corpus at dev 16a4e3f by spec-index.py: 591 Markdown files,
3,006 entities and 5,693 relations — as V6 extraction records in the test
database, and measures, under Vertair's built-in profile:

1. **A full rebuild**: every document derived, cross-document citations
   resolved, OWL 2 RL materialized and SHACL-validated, written to an
   on-disk Oxigraph store (``Semantics.rebuild``).
2. **One document's derivation with inference**: one document re-extracted
   with changed text (a retitle, a new section, a moved citation), then one
   derivation step — derive, re-resolve, re-infer, re-validate the whole
   store and write it (``Semantics.step``), as memory-semantics does. Gate
   G1 compares this with V6's 60 s freshness bound. Repeated five times.
3. **SPARQL queries shaped like the documented ones** (Semantic Query
   Interface REQ-07): ``get``, ``children``, ``cites``, ``cited-by``,
   ``shares-sources`` and ``check``, each over 25 entities, with category and
   source reference projected as REQ-05 requires.

and reports the process's peak resident memory (gate G1: it must fit beside
Memory's other containers on an ``s-2vcpu-2gb`` droplet) and the store's
size on disk. Results are printed as one JSON object.

Tracks 3 and 5 write the production parsers, so the corpus is derived here
by a bench deriver and resolver that state what they will: each document's
declarations; each section and item with its type, title, local identifier,
identity, document, parent, line and the repository paths it names; and
each qualified citation, kept by the deriver and resolved across documents
by the resolver in every step.
"""

import json
import os
import random
import re
import resource
import statistics
import subprocess
import time
import uuid
from datetime import datetime, timedelta, timezone as dt_timezone

import pytest
from pyoxigraph import Literal, NamedNode

from extraction.models import OUTCOME_EXTRACTED, ExtractionRecord
from semantics import driver, profile
from semantics.derivation import Derivation, Registry, SourceReference, Statement
from semantics.vocabulary import AIG, RDF_TYPE

pytestmark = pytest.mark.django_db

DOCUMENTS, ENTITIES, RELATIONS = 591, 3_006, 5_693
NS = uuid.UUID('5d0c7f4e-7a6b-4e0f-9b1e-70c0f1a2b3c4')
STAMP = datetime(2026, 12, 1, 9, 0, tzinfo=dt_timezone.utc)


def aig(name):
    return NamedNode(AIG + name)


TITLE, IDENTIFIER, VERSION, LOCAL, IDENTITY = (aig('title'), aig('documentIdentifier'), aig('targetVersion'),
                                               aig('localIdentifier'), aig('identity'))
IN_DOCUMENT, PARENT, LINE, NAMES_PATH, CITES = (aig('inDocument'), aig('parent'), aig('line'), aig('namesPath'),
                                                aig('cites'))
RAW = NamedNode('urn:vertair:bench:citation')


# --- The synthetic corpus ---------------------------------------------------------

def _corpus(rng):
    """591 documents, 2,415 sections and items (3,006 entities with the
    documents) and 5,693 distinct entity-to-entity citations."""
    services, packages = ['core', 'memory', 'scrummaster'], ['artifacts', 'index', 'semantics', 'workitems']
    paths = [f'services/{rng.choice(services)}/{rng.choice(packages)}/module_{n:03d}.py' for n in range(400)]
    per_doc = [4] * DOCUMENTS
    for i in rng.sample(range(DOCUMENTS), ENTITIES - DOCUMENTS - 4 * DOCUMENTS):
        per_doc[i] += 1
    docs = []
    for d in range(DOCUMENTS):
        entities = []
        for e in range(per_doc[d]):
            kind = 'section' if e % 3 != 2 else 'item'
            local = f'REQ-{e + 1:02d}' if kind == 'section' else f'GOAL-{e + 1:02d}'
            entities.append({'kind': kind, 'local': local, 'paths': rng.sample(paths, 3), 'cites': []})
        docs.append({'id': f'DOC-{d:04d}', 'artifact': str(uuid.uuid5(NS, f'doc-{d}')), 'entities': entities})
    targets = [(d, e) for d, doc in enumerate(docs) for e in range(len(doc['entities']))]
    pairs = set()
    while len(pairs) < RELATIONS:
        source, target = rng.choice(targets), rng.choice(targets)
        if source[0] != target[0]:
            pairs.add((source, target))
    for (sd, se), (td, te) in sorted(pairs):
        docs[sd]['entities'][se]['cites'].append(f"{docs[td]['id']}#{docs[td]['entities'][te]['local']}")
    return docs


def _markdown(doc, retitle=''):
    lines = [f"# Synthetic specification {doc['id']}{retitle}", '', '| Field | Value |', '| --- | --- |',
             f"| Document ID | {doc['id']} |", '| Target version | 7.0 |', '']
    for entity in doc['entities']:
        if entity['kind'] == 'section':
            lines += [f"## {entity['local']} — A requirement about {entity['paths'][0]}", '']
        else:
            lines += [f"- **{entity['local']}** — A goal naming {entity['paths'][0]}"]
        lines.append('Scope: ' + ', '.join(f'`{p}`' for p in entity['paths']) + '.')
        for citation in entity['cites']:
            lines.append(f'See {citation} for the requirement this restates.')
        lines.append('')
    return '\n'.join(lines) + '\n'


# --- The bench's deriver and resolver ------------------------------------------------

HEADING = re.compile(r'^## (\S+) — (.+)$')
ITEM = re.compile(r'^- \*\*(\S+)\*\* — (.+)$')
FIELD = re.compile(r'^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|$')
QUALIFIED = re.compile(r'\b([A-Z]+-[0-9]+)#((?:REQ|GOAL)-[0-9]+)\b')


class BenchDeriver:
    name = 'bench-markdown'

    def derive(self, document, loaded):
        recognition = loaded.recognition
        doc = NamedNode(f'urn:vertair:artifact:{document.artifact_id}')
        out = Derivation()
        path = re.compile(recognition.repository_path_pattern)

        def ref(line):
            return SourceReference(document.artifact_id, document.updated_at, document.sha256, line, line)

        out.statements.append(Statement(doc, RDF_TYPE, recognition.specification_class, ref(1)))
        identifier, current = None, doc
        for number, line in enumerate(document.text.split('\n'), start=1):
            if number == 1 and line.startswith('# '):
                out.statements.append(Statement(doc, TITLE, Literal(line[2:]), ref(1)))
                continue
            field = FIELD.match(line)
            if field and field.group(1) == recognition.identifier_field:
                identifier = field.group(2)
                out.statements.append(Statement(doc, IDENTIFIER, Literal(identifier), ref(number)))
            elif field and field.group(1) == recognition.target_version_field:
                out.statements.append(Statement(doc, VERSION, Literal(field.group(2)), ref(number)))
            match = HEADING.match(line) or ITEM.match(line)
            if match:
                local, title = match.groups()
                current = NamedNode(f'{doc.value}#{local}')
                kind = aig('Section') if line.startswith('#') else aig('Item')
                for predicate, value in ((RDF_TYPE, kind), (TITLE, Literal(title)), (LOCAL, Literal(local)),
                                         (IDENTITY, Literal(f'{identifier}#{local}')), (IN_DOCUMENT, doc),
                                         (PARENT, doc), (LINE, Literal(str(number)))):
                    out.statements.append(Statement(current, predicate, value, ref(number)))
            if current != doc:
                for named in path.findall(line):
                    out.statements.append(Statement(current, NAMES_PATH, Literal(named), ref(number)))
                for target_doc, target_local in QUALIFIED.findall(line):
                    out.internal.append(Statement(current, RAW, Literal(f'{target_doc}#{target_local}'),
                                                  ref(number)))
        return out


class BenchResolver:
    name = 'bench-citations'

    def resolve(self, view, loaded):
        by_identity = {}
        for st in view.statements(IDENTITY):
            by_identity.setdefault(st.object.value, []).append(st.subject)
        out = Derivation()
        for st in view.statements(RAW, internal=True):
            for target in by_identity.get(st.object.value, ()):
                out.statements.append(Statement(st.subject, CITES, target, st.source))
        return out


# --- The documented queries' shapes ---------------------------------------------------

PREFIX = 'PREFIX aig: <urn:vertair:ontology:>\n'
SOURCE = '?g aig:category ?category ; aig:sourceReference ?r . ?r aig:artifactId ?artifact ; aig:lineStart ?line .'
QUERIES = {
    'get': PREFIX + 'SELECT ?p ?v ?category ?artifact ?line WHERE { GRAPH ?g { <ENTITY> ?p ?v } ' + SOURCE + ' }',
    'children': PREFIX + 'SELECT ?child ?title ?category ?artifact ?line WHERE { '
                + 'GRAPH ?g { ?child aig:parent <PARENT> } '
                + '?child aig:title ?title . ' + SOURCE + ' }',
    'cites': PREFIX + 'SELECT ?from ?to ?category ?artifact ?line WHERE { '
             + '{ BIND(<ENTITY> AS ?from) } UNION { ?from aig:parent <ENTITY> } '
             + 'GRAPH ?g { ?from aig:cites ?to } ' + SOURCE + ' }',
    'cited-by': PREFIX + 'SELECT ?from ?to ?category ?artifact ?line WHERE { '
                + '{ BIND(<ENTITY> AS ?to) } UNION { ?to aig:parent <ENTITY> } '
                + 'GRAPH ?g { ?from aig:cites ?to } FILTER NOT EXISTS { ?from aig:parent <ENTITY> } '
                + 'FILTER (?from != <ENTITY>) ' + SOURCE + ' }',
    'shares-sources': PREFIX + 'SELECT ?other (COUNT(DISTINCT ?path) AS ?shared) '
                      + '(GROUP_CONCAT(DISTINCT ?path) AS ?paths) '
                      + 'WHERE { <ENTITY> aig:namesPath ?path . ?other aig:namesPath ?path . '
                      + 'FILTER (?other != <ENTITY>) } GROUP BY ?other HAVING (COUNT(DISTINCT ?path) >= 2) '
                      + 'ORDER BY DESC(?shared) ?other',
    'check': PREFIX + 'SELECT ?level (COUNT(?d) AS ?n) WHERE { ?d a aig:Diagnostic ; aig:level ?level } '
             + 'GROUP BY ?level',
}


def _peak_mb():
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 1)


def _du_mb(path):
    out = subprocess.run(['du', '-sk', str(path)], capture_output=True, text=True, check=True).stdout
    return round(int(out.split()[0]) / 1024, 1)


def test_semantic_store_at_vertairs_size(tmp_path):
    rng = random.Random(7_000)
    docs = _corpus(rng)
    texts = {doc['artifact']: _markdown(doc) for doc in docs}
    ExtractionRecord.objects.bulk_create([ExtractionRecord(
        artifact_id=artifact, source_updated_at=STAMP, source_sha256='e' * 64, outcome=OUTCOME_EXTRACTED,
        format='text/markdown', text=text, original_filename=f'{artifact}.md', extracted_at=STAMP)
        for artifact, text in texts.items()])
    registry = Registry()
    registry.register_document_deriver(BenchDeriver())
    registry.register_resolver(BenchResolver())
    rss_before = _peak_mb()

    started = time.monotonic()
    semantics = driver.open_store(tmp_path / 'store', profile.BUILT_IN, registry, rebuild=True)
    rebuild_seconds = time.monotonic() - started

    def count(query):
        return int(next(iter(semantics.store.query(query, use_default_graph_as_union=True)))[0].value)

    entities = count(PREFIX + 'SELECT (COUNT(DISTINCT ?e) AS ?n) WHERE { ?e a aig:Entity }')
    relations = count(PREFIX + 'SELECT (COUNT(*) AS ?n) WHERE { SELECT DISTINCT ?a ?b WHERE { ?a aig:cites ?b } }')
    assert (len(docs), entities, relations) == (DOCUMENTS, ENTITIES, RELATIONS)
    totals = {'quads': len(semantics.store), 'graphs': len(list(semantics.store.named_graphs())),
              'statementGraphs': len(semantics.graphs) + sum(len(v) for v in semantics.derived.values())}

    # One document's derivation with inference, five times.
    steps = []
    for n in range(5):
        doc = docs[rng.randrange(DOCUMENTS)]
        doc['entities'].append({'kind': 'section', 'local': f'REQ-{90 + n}', 'paths': rng.sample(
            [p for d in docs[:20] for e in d['entities'] for p in e['paths']], 3),
            'cites': [f"{docs[rng.randrange(DOCUMENTS)]['id']}#REQ-01"]})
        ExtractionRecord.objects.filter(artifact_id=doc['artifact']).update(
            text=_markdown(doc, retitle=f' (revision {n + 1})'), source_updated_at=STAMP + timedelta(minutes=n + 1))
        started = time.monotonic()
        done = semantics.step()
        steps.append(time.monotonic() - started)
        assert done['derived'] == 1 and semantics.status()['incomplete'] is False

    # The documented queries' shapes, over 25 entities each.
    sample = [NamedNode(f"urn:vertair:artifact:{doc['artifact']}#{doc['entities'][0]['local']}")
              for doc in rng.sample(docs, 25)]
    parents = [NamedNode(f"urn:vertair:artifact:{doc['artifact']}") for doc in rng.sample(docs, 25)]
    queries = {}
    for name, text in QUERIES.items():
        times, rows = [], []
        for entity, parent in zip(sample, parents):
            query = text.replace('<ENTITY>', str(entity)).replace('<PARENT>', str(parent))
            started = time.monotonic()
            result = list(semantics.store.query(query, use_default_graph_as_union=True))
            times.append((time.monotonic() - started) * 1000)
            rows.append(len(result))
        queries[name] = {'medianMs': round(statistics.median(times), 1), 'maxMs': round(max(times), 1),
                         'meanRows': round(statistics.mean(rows), 1)}
    assert queries['cited-by']['meanRows'] > 0 and queries['shares-sources']['meanRows'] > 0

    semantics.store.flush()
    report = {
        'corpus': {'documents': DOCUMENTS, 'entities': entities, 'relations': relations,
                   'markdownBytes': sum(len(t) for t in texts.values())},
        'store': {**totals, 'diskMb': _du_mb(tmp_path / 'store')},
        'fullRebuildSeconds': round(rebuild_seconds, 2),
        'oneDocumentStepSeconds': {'median': round(statistics.median(steps), 2), 'max': round(max(steps), 2),
                                   'each': [round(s, 2) for s in steps]},
        'queries': queries,
        'peakRssMb': _peak_mb(),
        'peakRssBeforeDerivationMb': rss_before,
        'cpuCount': os.cpu_count(),
    }
    print('\nSEMANTICS_BENCH ' + json.dumps(report, indent=2))
