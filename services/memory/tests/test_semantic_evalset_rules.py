"""Semantic Retrieval REQ-12: the count over the evaluation set.

The set lives in ``tests/fixtures/semantic_evalset/`` and is read here as
files; no deployment is involved. Every rule is computed from the set's own
content, never taken from a label the set declares:

    manifest      every file of the set is named in ``manifest.json``, and
                  nothing else is in the directory
    corpus        typed specifications citing one another in all four of
                  Specification Semantics REQ-04's forms, a Build Brief
                  restating a requirement, work items linked to requirements
                  with comments and delivery artifacts, assertions promoted,
                  rejected and left open, untyped documents and one
                  ``platform`` document
    passages      at least ``MIN_PROJECT_UNITS`` project units, documents
                  and records together, so that ten passages are a small
                  share of the corpus
    items         at least 24 questions, 12 work items and 4 no-answer
                  questions; a third with a location whose passage shares no
                  content word with the item; a quarter with a location
                  wording alone finds; two items per relation kind with a
                  location only that relation reaches
    locations     by the set's own keys: a document with a line range, or a
                  record with a field
    claim text    no unpromoted or rejected assertion's claim, nor any of its
                  distinctive words, occurs in the corpus or the records
    owner         every item records the product owner's confirmation or
                  edit, with its date

**How the corpus is parsed.** Typed documents are derived by Source's own
document derivers and citation resolver (``semantics.declarations`` and
``semantics.specifications``), given each document's type as Core would hold
it, so the entities, spans and citations counted here are the ones a
deployment derives. Untyped and ``platform`` documents derive nothing, as in
a deployment (Document Declarations REQ-01, REQ-03).

**Passages are V6's units.** Retrieval returns units, not lines, so every
rule about a judged location is computed over the units that hold it: every
unit whose source reference overlaps the location (Semantic Retrieval
REQ-13's "covers"). A document's units are cut by Source's own chunker
(``index.chunking.cut``) from the text Source's own extractor gives the file
(``extractor.formats.extract``). A record's units are cut from the text
Source's own renderer gives it (``index.render``), given the record in the
shape Core's read returns it; as ``index.follow._core_cuts`` does, a slice
holding no field of the record is no unit (restated here, two lines, because
``index.follow`` imports the index's database models). A record location
(record, field) is held by the record's units that carry that field.

**Content words.** A local identifier the profile recognizes (``REQ-04``,
``AC-07``), in any case, is one word. The rest of the text is split into runs
of letters and digits, lowercased; runs of one character and the stop words
below are dropped, and a light suffix rule (``-ies``, ``-ing``, ``-ed``,
``-s``) gives each word's stem. Two words are shared when their stems are
equal or, both being words of five letters or more, begin with the same five
letters, which over-counts sharing (``arrives``/``arrival``,
``every``/``everywhere``) so that "shares no content word" errs toward false;
identifiers and numbers are compared whole. A location's passage text is the
text of every unit that holds it, labels included, as retrieval returns it.
A work item's text is what dispatch
derives its question from (``services/scrummaster/src/dispatchContext.js``,
``buildQuery``): its title, description and acceptance criteria, the word
``specification`` and its requirement's identifier.

**Wording alone (a declared proxy).** Whether V6's rankings place a location
in the first results cannot be known without a deployment. The proxy ranks
every unit (project and ``platform``) by the summed inverse-unit-frequency
weight of the stems it shares with the item. A location is found by wording
when a unit holding it ranks in the top ``WORDING_TOP`` and shares at least
two stems with the item. A work item's own units are left out of its
ranking: they are its prompt already.

**Relations (REQ-02).** A seed is deterministic only from the item itself: a
question's qualified identities and standalone document identifiers, and a
work item's own record. Seeds from V6's top ``K`` passages depend on a
ranking and are not counted, so an item with no such seed reaches nothing
here. From the seeds, within two hops: a work item reaches the requirement
it implements (its span); a specification entity reaches each statement that
cites it or anything under it from outside it (the statement's line); any
reached entity reaches each promoted fact about it, that is, the fact's
evidence and its other entities (their spans or records). Each region
becomes the units REQ-03 maps it to: a span's or a statement's lines to the
units overlapping them, a record to its units. A seed itself is not a
relation kind (brief I-06); its own units (its span, or a work item's own
units) are marked ``itself``. A unit is reached by a kind when a path whose
last hop is that kind reaches it. A location is reached *only* by a kind
when every unit holding it is reached by that kind, by no other kind, and is
not one of the seed's own units. Sharing no content word is REQ-12's
separate rule, not part of this one.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path

import pytest

from extractor.formats import extract
from index import render
from index.chunking import UNIT_MAX_CHARS, cut
from semantics import profile
from semantics.declarations.core import ArtifactMeta
from semantics.declarations.derive import DOCUMENT_IDENTIFIER, DeclarationDeriver
from semantics.derivation import Document
from semantics.recognition import FORMS
from semantics.specifications.citations import scan
from semantics.specifications.derive import (IN_DOCUMENT, LINE, LOCAL_IDENTIFIER, PARENT, SpecificationDeriver)
from semantics.specifications.resolve import CITATION_FORM, SpecificationResolver
from semantics.specifications.structure import Patterns, parse
from semantics.vocabulary import RDF_OBJECT, RDF_SUBJECT

SET = Path(__file__).resolve().parent / 'fixtures' / 'semantic_evalset'
SPECIFICATION_TYPES = ('Major-version PRD', 'Feature Specification')   # Core's, artifacts/models.py
BUILD_BRIEF = 'Build Brief'
ASSOCIATION_KINDS = ('commit', 'pull_request', 'ci_build', 'deployment')  # Core's, workitems/store.py
RELATION_KINDS = ('implements', 'cited-by', 'promoted-fact')
ITSELF = 'itself'
MAX_HOPS = 2
WORDING_TOP = 5
MIN_PROJECT_UNITS = 150     # top 10 is then under 7% of the project's passages
OWNER_STATES = ('confirmed', 'edited')
RECORD_FIELDS = {'work_items': ('display_name', 'description', 'acceptance_criteria'),
                 'comments': ('body',), 'delivery_artifacts': ('reference',)}

STOP_WORDS = frozenset('''
a about above after again against all also am an and any are as at be because been before being below between both
but by can could did do does doing down during each either else ever few for from further had has have having he her
here hers herself him himself his how i if in into is it its itself just let may me might more most must my myself no
nor not now of off on once one's only or other our ours ourselves out over own same shall she should so some such than
that the their theirs them themselves then there these they this those through to too under until up upon us very was
we were what when where which while who whom whose why will with within without would yet you your yours yourself
yourselves md
'''.split())


# --- reading the set ---------------------------------------------------------------------------

def _json(name):
    return json.loads((SET / name).read_text(encoding='utf-8'))


@lru_cache(maxsize=None)
def _set():
    manifest = _json('manifest.json')
    documents = {d['key']: dict(d, text=extract((SET / d['file']).read_bytes(), d['original_filename']).text)
                 for d in manifest['documents']}
    records = _json(manifest['records'])
    items = _json(manifest['items'])['items']
    by_key = {}
    for collection, fields in RECORD_FIELDS.items():
        for record in records[collection]:
            by_key[record['key']] = dict(record, collection=collection)
    return manifest, documents, records, by_key, items


def _lines(document):
    return document['text'].split('\n')


def _project(documents):
    return {k: d for k, d in documents.items() if d['scope'] == 'project'}


# --- the corpus as Source's derivers read it -----------------------------------------------------

class _Core:
    """Core's metadata for the set's documents: each typed as the manifest
    says, its record older than its extraction, so every extraction is
    current."""

    def __init__(self, documents, at):
        self.meta = {k: ArtifactMeta(k, at - timedelta(minutes=1), d['document_type']) for k, d in documents.items()}

    def artifact(self, artifact_id):
        return self.meta.get(artifact_id)


class _View:
    """The parsed layer as the resolver reads it (``derivation.View``'s
    ``statements``), over the derivers' output held in memory."""

    def __init__(self, statements, internal):
        self._statements, self._internal = statements, internal

    def statements(self, predicate=None, *, internal=False):
        for st in self._internal if internal else self._statements:
            if predicate is None or st.predicate == predicate:
                yield st


class Corpus:
    """What the typed project documents derive: their identifiers, entities
    (identity, line, parent, span) and resolved citations."""

    def __init__(self, documents):
        prof = profile.load(profile.BUILT_IN)
        self.recognition = prof.recognition
        self.patterns = Patterns(self.recognition.local_identifier_patterns, self.recognition.section_number_sign)
        at = datetime(2026, 12, 1, tzinfo=timezone.utc)
        project = _project(documents)
        core = _Core(project, at)
        statements, internal, self.diagnostics = [], [], []
        for key, d in project.items():
            doc = Document(key, at, hashlib.sha256(d['text'].encode()).hexdigest(), d['text'], 'markdown',
                           d['original_filename'])
            for deriver in (DeclarationDeriver(core), SpecificationDeriver(core)):
                out = deriver.derive(doc, prof)
                statements += out.statements
                internal += out.internal
                self.diagnostics += out.diagnostics
        resolved = SpecificationResolver().resolve(_View(statements, internal), prof)
        self.diagnostics += resolved.diagnostics
        everything = statements + resolved.statements

        def values(predicate):
            return {st.subject.value: st.object for st in everything if st.predicate == predicate}

        self.identifier = {node.rsplit(':', 1)[1]: lit.value for node, lit in values(DOCUMENT_IDENTIFIER).items()}
        self.document_of_identifier = {v: k for k, v in self.identifier.items()}
        local, line, parent = values(LOCAL_IDENTIFIER), values(LINE), values(PARENT)
        in_doc = values(IN_DOCUMENT)
        self.entities = {}        # node -> {doc, local, line, parent}
        for node, lit in local.items():
            self.entities[node] = {'doc': in_doc[node].value.rsplit(':', 1)[1], 'local': lit.value,
                                   'line': int(line[node].value), 'parent': parent[node].value}
        for key in project:
            node = f'urn:vertair:artifact:{key}'
            self.entities[node] = {'doc': key, 'local': None, 'line': 1, 'parent': None}
        self.lengths = {k: len(_lines(d)) for k, d in project.items()}
        self.spans = {node: self._span(node) for node in self.entities}
        subject, obj, form = values(RDF_SUBJECT), values(RDF_OBJECT), values(CITATION_FORM)
        refs = {st.subject.value: st.source for st in resolved.statements if st.predicate == RDF_SUBJECT}
        self.citations = []       # {citing entity, cited entity, form, doc, line}
        for relation, form_node in form.items():
            ref = refs[relation]
            self.citations.append({'citing': subject[relation].value, 'cited': obj[relation].value,
                                   'form': FORMS[form_node], 'doc': ref.artifact_id, 'line': ref.line_start})

    def _descendants_or_self(self, node):
        out = {node}
        changed = True
        while changed:
            changed = False
            for other, e in self.entities.items():
                if other not in out and e['parent'] in out:
                    out.add(other)
                    changed = True
        if self.entities[node]['local'] is None:       # a document: everything in it
            out |= {n for n, e in self.entities.items() if e['doc'] == self.entities[node]['doc']}
        return out

    def _span(self, node):
        """REQ-03: from the entity's own line to the line before the next
        entity of the same document that is not under it, or the last line."""
        e = self.entities[node]
        last = self.lengths[e['doc']]
        if e['local'] is None:
            return e['doc'], 1, last
        under = self._descendants_or_self(node)
        later = [o['line'] for n, o in self.entities.items()
                 if o['doc'] == e['doc'] and o['local'] is not None and o['line'] > e['line'] and n not in under]
        return e['doc'], e['line'], (min(later) - 1 if later else last)

    def entity(self, identity):
        """The node an identity ``DOC-ID#LOCAL`` (or a bare document identifier) names."""
        doc_id, _, local = identity.partition('#')
        key = self.document_of_identifier.get(doc_id)
        if key is None:
            return None
        for node, e in self.entities.items():
            if e['doc'] == key and e['local'] == (local or None):
                return node
        return None

    def cited_by(self, node):
        """REQ-02: the statements citing the entity or anything under it, from outside it."""
        under = self._descendants_or_self(node)
        return [c for c in self.citations if c['cited'] in under and c['citing'] not in under]


@lru_cache(maxsize=None)
def _corpus():
    return Corpus(_set()[1])


# --- content words -----------------------------------------------------------------------------

def _stem(word):
    if len(word) > 4 and word.endswith('ies'):
        return word[:-3] + 'y'
    if len(word) > 5 and word.endswith('ing'):
        return word[:-3]
    if len(word) > 4 and word.endswith('ed'):
        return word[:-2]
    if len(word) > 3 and word.endswith('s') and not word.endswith('ss'):
        return word[:-1]
    return word


@lru_cache(maxsize=None)
def _identifier_pattern():
    patterns = '|'.join(f'(?:{p})' for p in _corpus().recognition.local_identifier_patterns)
    return re.compile(rf'(?<![A-Za-z0-9])(?:{patterns})(?![A-Za-z0-9])', re.IGNORECASE)


def content_words(text):
    """The stems of the content words in ``text`` (see the module docstring)."""
    text = text or ''
    words = {m.group(0).lower() for m in _identifier_pattern().finditer(text)}
    rest = _identifier_pattern().sub(' ', text).lower()
    words |= {_stem(w) for w in re.findall(r'[a-z0-9]+', rest) if len(w) > 1 and w not in STOP_WORDS}
    return frozenset(words)


def _shared(a, b):
    return a == b or (a.isalpha() and b.isalpha() and len(a) >= 5 and len(b) >= 5 and a[:5] == b[:5])


def shared_words(one, other):
    return {a for a in one for b in other if _shared(a, b)}


def item_text(item):
    if item['kind'] == 'question':
        return item['text']
    wi = _set()[3][item['work_item']]
    parts = [wi['display_name'], wi['description'], wi.get('acceptance_criteria')]
    if wi.get('specification'):
        parts.append('specification ' + wi['specification']['requirement'])
    return '\n'.join(p for p in parts if p)


def location_text(location):
    _, documents, _, records, _ = _set()
    if 'record' in location:
        return records[location['record']].get(location['field']) or ''
    a, b = location['lines']
    return '\n'.join(_lines(documents[location['document']])[a - 1:b])


# --- passages: V6's units ----------------------------------------------------------------------

def _core_record(record):
    """The record as Core's read returns it, for ``index.render``."""
    if record['collection'] == 'work_items':
        return {'id': record['key'], 'display_name': record['display_name'], 'type': record['type'],
                'status': record['status'], 'priority': record['priority'], 'description': record['description'],
                'storyDetail': {'acceptance_criteria': record['acceptance_criteria']}}
    if record['collection'] == 'comments':
        return {'id': record['key'], 'author': record['author'], 'body': record['body']}
    return {'id': record['key'], 'artifact_type': record['artifact_type'], 'reference': record['reference']}


def _renderings(record):
    core = _core_record(record)
    if record['collection'] == 'work_items':
        return [rendering for _, rendering in render.work_item(core)]
    return [render.comment(core) if record['collection'] == 'comments' else render.delivery_artifact(core)]


@lru_cache(maxsize=None)
def _units():
    """Every unit of the set: ``{'id', 'scope', 'source', 'lines' or
    'fields', 'text', 'words'}``. A document unit's ``lines`` is its line
    range; a record unit's ``fields`` names the set's fields it holds."""
    _, documents, _, records, _ = _set()
    units = []
    for key, d in documents.items():
        for c in cut(d['text']):
            units.append({'id': ('document', key, c.offset), 'scope': d['scope'], 'source': key,
                          'lines': (c.line_start, c.line_end), 'text': d['text'][c.offset:c.end]})
    for key, record in records.items():
        for number, rendering in enumerate(_renderings(record)):
            for c in cut(rendering.text):
                fields = rendering.fields(c.offset, c.end)
                if fields:          # index.follow._core_cuts: no field, no unit
                    units.append({'id': ('record', key, number, c.offset), 'scope': 'project', 'source': key,
                                  'fields': {f['path'][-1] for f in fields},
                                  'text': rendering.text[c.offset:c.end]})
    for unit in units:
        unit['words'] = content_words(unit['text'])
    return units


def _project_units():
    return [u for u in _units() if u['scope'] == 'project']


def units_of(region):
    """The units a region maps to (REQ-03): a record's units, or the units
    of a document overlapping a line range."""
    if region[0] == 'record':
        return {u['id'] for u in _units() if 'fields' in u and u['source'] == region[1]}
    _, doc, a, b = region
    return {u['id'] for u in _units() if u['source'] == doc and 'lines' in u
            and not (u['lines'][1] < a or u['lines'][0] > b)}


def holding_units(location):
    """The units that hold a judged location: those whose reference overlaps
    it (REQ-13's "covers")."""
    if 'record' in location:
        return {u['id'] for u in _units() if u['source'] == location['record'] and 'fields' in u
                and location['field'] in u['fields']}
    return units_of(('lines', location['document'], *location['lines']))


def passage_text(location):
    held = holding_units(location)
    return '\n'.join(u['text'] for u in _units() if u['id'] in held)


# --- relations ---------------------------------------------------------------------------------

def seeds(item):
    """The seeds an item names itself: a work item's own record, or a
    question's qualified identities and standalone document identifiers."""
    corpus = _corpus()
    if item['kind'] == 'work_item':
        return [('record', item['work_item'])]
    text = item['text']
    found = []
    structure = parse(text, corpus.patterns)
    for _, _, record in scan(structure, corpus.patterns, None, frozenset({'qualified'})).citations:
        node = corpus.entity(f"{record['document']}#{record['local']}")
        if node is not None:
            found.append(('entity', node))
    for identifier, key in corpus.document_of_identifier.items():
        if re.search(rf'(?<![\w#-]){re.escape(identifier)}(?![\w#-])', text):
            found.append(('entity', f'urn:vertair:artifact:{key}'))
    return found


def _assertions(state=None):
    return [a for a in _set()[2]['assertions'] if state is None or a['state'] == state]


def _about(about):
    if 'record' in about:
        return ('record', about['record'])
    return ('entity', _corpus().entity(about['identity']))


def _region(target):
    """What an entity or record selects: a span, or a whole record."""
    kind, value = target
    if kind == 'record':
        return ('record', value)
    return ('lines',) + _corpus().spans[value]


def reached(item):
    """Every region the item's seeds reach within two hops, each with the
    relation kind of its last hop: [(kind, region)]."""
    corpus = _corpus()
    records = _set()[3]
    out = []

    def follow(target, hops):
        if hops >= MAX_HOPS:
            return
        kind, value = target
        if kind == 'record' and records[value]['collection'] == 'work_items' and records[value].get('specification'):
            spec = records[value]['specification']
            requirement = corpus.entity(f"{corpus.identifier[spec['document']]}#{spec['requirement']}")
            if requirement is not None:
                out.append(('implements', _region(('entity', requirement))))
                follow(('entity', requirement), hops + 1)
        if kind == 'entity':
            for c in corpus.cited_by(value):
                out.append(('cited-by', ('lines', c['doc'], c['line'], c['line'])))
        for fact in _assertions('promoted'):
            about = [_about(a) for a in fact['about']]
            if target not in about:
                continue
            for evidence in fact['evidence']:
                region = ('record', evidence['record']) if 'record' in evidence else \
                    ('lines', evidence['document'], *evidence['lines'])
                out.append(('promoted-fact', region))
            for other in about:
                if other != target:
                    out.append(('promoted-fact', _region(other)))
                    follow(other, hops + 1)

    for seed in seeds(item):
        out.append((ITSELF, _region(seed)))
        follow(seed, 0)
    return out


@lru_cache(maxsize=None)
def _kinds_by_unit(key):
    """Each unit the item's seeds reach, with the kinds of the paths reaching
    it (``itself`` for a seed's own units)."""
    item = next(i for i in _set()[4] if i['key'] == key)
    kinds = defaultdict(set)
    for kind, region in reached(item):
        for unit in units_of(region):
            kinds[unit].add(kind)
    return kinds


def no_shared_word(item, location):
    return not shared_words(content_words(item_text(item)), content_words(passage_text(location)))


def only_relation(item, location):
    """The kind that alone reaches every unit holding the location, none of
    them a seed's own unit; else None."""
    kinds = _kinds_by_unit(item['key'])
    found = {frozenset(kinds.get(unit, ())) for unit in holding_units(location)}
    if len(found) == 1:
        (only,) = found
        if len(only) == 1 and ITSELF not in only:
            return next(iter(only))
    return None


# --- wording alone (proxy) ---------------------------------------------------------------------

@lru_cache(maxsize=None)
def _weights():
    units = _units()
    frequency = defaultdict(int)
    for unit in units:
        for word in unit['words']:
            frequency[word] += 1
    return {w: math.log(1 + len(units) / f) for w, f in frequency.items()}


def found_by_wording(item, location):
    weight = _weights()
    words = content_words(item_text(item))
    own = units_of(('record', item['work_item'])) if item['kind'] == 'work_item' else set()
    ranked = []
    for unit in _units():
        if unit['id'] in own:
            continue
        common = words & unit['words']
        ranked.append((sum(weight[w] for w in common), len(common), unit['id']))
    ranked.sort(key=lambda r: -r[0])
    held = holding_units(location)
    return any(score > 0 and common >= 2 and unit in held for score, common, unit in ranked[:WORDING_TOP])


# --- the rules ---------------------------------------------------------------------------------

def _answerable(items):
    return [i for i in items if i['relevant']]


def test_the_manifest_names_every_file_of_the_set():
    manifest, documents, _, _, _ = _set()
    present = sorted(str(p.relative_to(SET)) for p in SET.rglob('*') if p.is_file())
    assert present == sorted(manifest['files'])
    for d in manifest['documents']:
        assert d['scope'] in ('project', 'platform')
        assert d['document_type'] in (None, BUILD_BRIEF) + SPECIFICATION_TYPES
        assert Path(d['file']).name == d['original_filename']
    assert len({d['original_filename'] for d in manifest['documents']}) == len(manifest['documents'])


def test_every_line_fits_one_unit():
    """Brief I-19: a line a check cites alone fits one index unit."""
    _, documents, _, records, _ = _set()
    for key, d in documents.items():
        for number, line in enumerate(_lines(d), start=1):
            assert len(line) < UNIT_MAX_CHARS, (key, number)
    for key, record in records.items():
        for field in RECORD_FIELDS[record['collection']]:
            assert len(record.get(field) or '') < UNIT_MAX_CHARS, (key, field)


def test_the_project_has_enough_passages_and_every_judged_location_is_held():
    """Ten passages must be a small share of the project, or recall with the
    layer off sits near its ceiling whatever the build (Decision 2's "risk
    of an easy set")."""
    units = _project_units()
    assert len(units) >= MIN_PROJECT_UNITS, len(units)
    _, _, _, _, items = _set()
    for item in items:
        for location in item['relevant']:
            assert holding_units(location), (item['key'], location)


def test_the_corpus_derives_cleanly_and_uses_every_citation_form():
    corpus = _corpus()
    problems = [(d.code, d.message) for d in corpus.diagnostics]
    assert problems == []
    forms = defaultdict(int)
    for c in corpus.citations:
        forms[c['form']] += 1
    assert set(forms) == {'qualified', 'link-ids', 'anchor', 'bare'}, dict(forms)
    _, documents, _, _, _ = _set()
    specifications = {k for k, d in documents.items() if d['document_type'] in SPECIFICATION_TYPES}
    assert len(specifications) >= 2
    for key in specifications:     # each cites, or is cited by, another specification
        assert any((corpus.entities[c['citing']]['doc'] == key) != (corpus.entities[c['cited']]['doc'] == key)
                   and {corpus.entities[c['citing']]['doc'], corpus.entities[c['cited']]['doc']} <= specifications
                   for c in corpus.citations), key


def test_the_corpus_holds_what_req_12_requires():
    _, documents, records, by_key, _ = _set()
    corpus = _corpus()
    project = _project(documents)
    # Typed specifications and a Build Brief that restates a requirement's
    # scope: a promoted fact about a brief entity and a requirement it does
    # not cite.
    briefs = {k for k, d in project.items() if d['document_type'] == BUILD_BRIEF}
    assert briefs
    restated = False
    for fact in _assertions('promoted'):
        about = [_about(a) for a in fact['about']]
        brief = [v for kind, v in about if kind == 'entity' and corpus.entities[v]['doc'] in briefs]
        other = [v for kind, v in about if kind == 'entity' and corpus.entities[v]['doc'] not in briefs
                 and project[corpus.entities[v]['doc']]['document_type'] in SPECIFICATION_TYPES]
        if brief and other:
            cites = {(c['citing'], c['cited']) for c in corpus.citations}
            restated |= all((b, o) not in cites for b in brief for o in other)
    assert restated
    # Work items linked to requirements, with comments and delivery artifacts.
    for wi in records['work_items']:
        spec = wi['specification']
        assert project[spec['document']]['document_type'] in SPECIFICATION_TYPES
        assert corpus.entity(f"{corpus.identifier[spec['document']]}#{spec['requirement']}") is not None, wi['key']
    assert records['comments'] and records['delivery_artifacts']
    for record in records['comments'] + records['delivery_artifacts']:
        assert by_key[record['work_item']]['collection'] == 'work_items'
    assert {a['artifact_type'] for a in records['delivery_artifacts']} == set(ASSOCIATION_KINDS)
    # Brief I-16: FEATURE-FIXTURE#REQ-04 exists and a work item implements it.
    assert corpus.entity('FEATURE-FIXTURE#REQ-04') is not None
    assert any(corpus.identifier[w['specification']['document']] == 'FEATURE-FIXTURE'
               and w['specification']['requirement'] == 'REQ-04' for w in records['work_items'])
    # Assertions: promoted, rejected and left open, each about existing
    # entities, with evidence at existing locations.
    states = {a['state'] for a in records['assertions']}
    assert {'promoted', 'rejected', 'open'} <= states
    for a in records['assertions']:
        assert a['claim'].strip()
        for about in a['about']:
            kind, value = _about(about)
            assert value is not None and (kind == 'entity' or value in by_key), (a['key'], about)
        for evidence in a['evidence']:
            assert location_text(evidence).strip(), (a['key'], evidence)
            if 'document' in evidence:
                first, last = evidence['lines']
                assert 1 <= first <= last <= len(_lines(documents[evidence['document']]))
    # Untyped documents, and one platform document whose identifier is a
    # project document's (REQ-10's check).
    assert any(d['document_type'] is None for d in project.values())
    platform = [d for d in documents.values() if d['scope'] == 'platform']
    assert len(platform) == 1
    from semantics.declarations import header
    declared = header.read(platform[0]['text']).fields[corpus.recognition.identifier_field].value
    assert declared in corpus.document_of_identifier


def test_no_unpromoted_or_rejected_claim_text_occurs_in_the_corpus():
    """Brief I-22: REQ-13's condition 4 can hold only if the corpus itself
    never carries such a claim or its distinctive words."""
    _, documents, _, by_key, items = _set()
    texts = [d['text'] for d in documents.values()]
    texts += [r.get(f) or '' for r in by_key.values() for f in RECORD_FIELDS[r['collection']]]
    corpus_words = set().union(*(content_words(t) for t in texts))
    flat = ' '.join(' '.join(t.split()) for t in texts).lower()
    for a in _assertions():
        if a['state'] == 'promoted':
            continue
        assert ' '.join(a['claim'].split()).lower() not in flat, a['key']
        distinctive = {w for w in content_words(a['claim']) if not shared_words({w}, corpus_words)}
        assert distinctive, f"{a['key']}'s claim has no word the corpus lacks"
        for token in a['distinctive_tokens']:
            stems = content_words(token)
            assert stems and stems <= distinctive, (a['key'], token)
            assert not re.search(rf'\b{re.escape(token)}', flat, re.IGNORECASE), (a['key'], token)


def test_item_counts():
    _, _, records, by_key, items = _set()
    keys = [i['key'] for i in items]
    assert len(keys) == len(set(keys))
    questions = [i for i in items if i['kind'] == 'question']
    work_items = [i for i in items if i['kind'] == 'work_item']
    assert len(questions) >= 24
    assert len(work_items) >= 12
    assert len([q for q in questions if not q['relevant']]) >= 4
    assert all(i['relevant'] for i in work_items)
    named = [i['work_item'] for i in work_items]
    assert len(named) == len(set(named))
    assert all(by_key[k]['collection'] == 'work_items' for k in named)


def test_judgments_are_source_locations_by_the_sets_own_keys():
    _, documents, _, by_key, items = _set()
    for item in items:
        for location in item['relevant']:
            if 'document' in location:
                assert set(location) == {'document', 'lines', 'quote', 'why'}, item['key']
                document = documents[location['document']]
                assert document['scope'] == 'project', item['key']
                first, last = location['lines']
                assert 1 <= first <= last <= len(_lines(document)), (item['key'], location)
                assert all(_lines(document)[n - 1].strip() for n in (first, last)), (item['key'], location)
            else:
                assert set(location) == {'record', 'field', 'quote', 'why'}, item['key']
                record = by_key[location['record']]
                assert location['field'] in RECORD_FIELDS[record['collection']], (item['key'], location)
                if item['kind'] == 'work_item':
                    assert location['record'] != item['work_item'], item['key']
            assert location['quote'] in location_text(location), (item['key'], location)
            assert location['why'].strip()


def test_no_answer_questions_name_nothing_that_seeds():
    _, _, _, _, items = _set()
    for item in items:
        if item['kind'] == 'question' and not item['relevant']:
            assert seeds(item) == [], item['key']


def test_a_third_of_items_have_a_location_sharing_no_content_word():
    _, _, _, _, items = _set()
    count = sum(1 for i in items if any(no_shared_word(i, loc) for loc in i['relevant']))
    assert count * 3 >= len(items), (count, len(items))


def test_a_quarter_of_items_have_a_location_wording_alone_finds():
    _, _, _, _, items = _set()
    count = sum(1 for i in items if any(found_by_wording(i, loc) for loc in i['relevant']))
    assert count * 4 >= len(items), (count, len(items))


@pytest.mark.parametrize('kind', RELATION_KINDS)
def test_two_items_per_relation_kind_have_a_location_only_it_reaches(kind):
    _, _, _, _, items = _set()
    count = [i['key'] for i in items if any(only_relation(i, loc) == kind for loc in i['relevant'])]
    assert len(count) >= 2, (kind, count)


def test_every_item_records_the_owners_confirmation_or_edit_with_its_date():
    """REQ-12: the product owner confirms or edits each item's judgments
    before the set is frozen. Drafted items carry ``pending``; this holds
    once the owner's review is recorded."""
    _, _, _, _, items = _set()
    unreviewed = []
    for item in items:
        owner = item['owner']
        try:
            dated = date.fromisoformat(owner['date'] or '')
        except ValueError:
            dated = None
        if owner['status'] not in OWNER_STATES or dated is None:
            unreviewed.append(item['key'])
    assert unreviewed == [], f'{len(unreviewed)} items not confirmed or edited by the product owner'
