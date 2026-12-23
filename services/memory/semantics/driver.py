"""The derivation driver: the store's one writer (Ontology Profile REQ-05,
REQ-06, REQ-07, REQ-09).

**One step.** ``Semantics.step`` compares every source's stamps with the
stamps it last derived under, derives each changed key, removes what a gone
key derived, then — over the whole store as that leaves it — runs every
resolver, materializes OWL 2 RL without equality, and validates the result
against the profile's SHACL shapes. All of it is written in one atomic
store transaction, so a query sees the store before the step or after it,
and after it the store holds what a rebuild over the same inputs holds
(REQ-07). Derivation reads its inputs and writes only the store (REQ-06).

**The layout.** Statements live in named graphs ``urn:vertair:semantics:
graph:<id>``, one per source reference (and per inferred statement's
justification, and per diagnostic). Each graph's metadata is in its
companion ``urn:vertair:semantics:meta:<id>``: ``aig:category
aig:DerivedFact`` and ``aig:sourceReference`` nodes, each with the
artifact's id, the extraction's stamp and the line range (or the Core
record); and, for an inferred statement, ``aig:inferredBy`` the rule and
``aig:premise`` each premise, as an ``rdf:subject``/``rdf:predicate``/
``rdf:object`` node. An inferred statement's source references are its
premises', followed back to the parsed facts (REQ-09). Those two graph
families are the corpus the query interface serves. ``urn:vertair:semantics:
internal`` (the driver's bookkeeping: each graph's layer and owner, each
key's stamp, the profile digest) and ``urn:vertair:semantics:stash:*`` (what
derivers keep for resolvers) are not.

**A changed profile.** The store keeps the digest of the profile it was
derived under (build brief I-75). ``Semantics.open`` rebuilds when it
differs, so a release that changes the profile re-derives everything, as a
rebuild does. Derivation never runs on a schedule or at query time: a key is
derived only when its stamp changes.

**Claims.** A source whose ``layer`` is ``claim`` (the assertion record,
``semantics.assertions``) writes statements that are not derived facts: each
graph's metadata carries the category its assertion node states, not
``aig:DerivedFact``, and its statements are never given to a resolver, to
inference or to SHACL validation, so no claim changes a derived statement or
a diagnostic (Assertions REQ-08, REQ-10; build brief I-20). A step whose
changed keys are all claims therefore leaves the derived layers as they are,
and ``write_claims`` runs such a step at once for an assertion call, under
the same lock as every step, so the call returns once its node is in the
store (build brief I-31).

**Lag.** ``status`` reports whether the store may be incomplete, and why,
from the sources' current stamps: keys not yet derived, keys whose
derivation failed, and, for a source that has a ``pending`` method, what its
owners hold that the source has not read yet (the record source, Record Graph
REQ-09). It is what the query interface reports (Semantic Query
Interface REQ-08).
"""

from __future__ import annotations

import json
import logging
import threading
import time
from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import datetime, timezone

from pyoxigraph import Literal, NamedNode, Quad, Triple

from . import shacl
from .derivation import Derivation, SourceReference, View
from .inference import materialize
from .vocabulary import (ABOUT, ARTIFACT_ID, CATEGORY, CODE, CONSTRAINT, CORE_RECORD, DERIVED_FACT, DIAGNOSTIC,
                         I_KEY, I_OWNER, I_PROFILE_DIGEST, I_STAMP, INFERRED_BY, INTERNAL_GRAPH,
                         LEVEL, LINE_END, LINE_START, LOCAL_IDENTIFIER, MESSAGE, PATH, PREMISE, RDF_OBJECT,
                         RDF_PREDICATE, RDF_SUBJECT, RDF_TYPE, RECORD_CLASS, RECORD_FIELD, RECORD_ID, SEMANTICS,
                         SHAPE, SH_VIOLATION, SOURCE_OWNER, SOURCE_REFERENCE, SOURCE_REFERENCE_CLASS,
                         SOURCE_SHA256, SOURCE_UPDATED_AT, STATE_NODE, VALUE, XSD_DATETIME, XSD_INTEGER, digest)

log = logging.getLogger('memory.semantics')

PARSED, INTERNAL, RESOLVED, INFERRED, VALIDATION = 'parsed', 'internal', 'resolved', 'inferred', 'validation'
CLAIM = 'claim'
DATA, DIAGNOSTICS = 'data', 'diagnostic'
_ASSERTED = (PARSED, INTERNAL, RESOLVED, CLAIM)
# The most inputs one step derives, so a long catch-up is written in
# transactions of bounded size; the loop runs the next step at once.
STEP_KEYS = 100


@dataclass(frozen=True)
class Graph:
    """One named graph the driver writes, with everything needed to write
    and remove it."""
    iri: NamedNode
    layer: str
    owner: str
    kind: str
    triples: tuple
    sources: tuple = ()          # SourceReference, for graphs that own them
    meta: tuple = ()             # metadata triples, written to the meta graph

    @property
    def meta_iri(self) -> NamedNode:
        return _companion(self.iri)

    def bookkeeping(self) -> list[Quad]:
        return [Quad(self.iri, I_OWNER, Literal(json.dumps([self.layer, self.kind, self.owner])), INTERNAL_GRAPH)]

    def quads(self) -> list[Quad]:
        meta = self.meta_iri
        return ([Quad(t.subject, t.predicate, t.object, self.iri) for t in self.triples]
                + [Quad(t.subject, t.predicate, t.object, meta) for t in self.meta] + self.bookkeeping())


def _companion(iri: NamedNode) -> NamedNode:
    for family, meta in ((f'{SEMANTICS}graph:', f'{SEMANTICS}meta:'),
                         (f'{SEMANTICS}stash:', f'{SEMANTICS}stash-meta:')):
        if iri.value.startswith(family):
            return NamedNode(meta + iri.value[len(family):])
    raise ValueError(iri)


def _term_key(term) -> str:
    return str(term)


def _triple_key(t) -> str:
    return f'{t.subject} {t.predicate} {t.object}'


def _reference_node(graph: NamedNode, ref: SourceReference) -> NamedNode:
    return NamedNode(f'{SEMANTICS}source:{digest(graph.value, ref.key())}')


def _reference_triples(node: NamedNode, ref: SourceReference) -> list[Triple]:
    out = [Triple(node, RDF_TYPE, SOURCE_REFERENCE_CLASS), Triple(node, ARTIFACT_ID, Literal(ref.artifact_id))]
    if ref.updated_at is not None:
        out.append(Triple(node, SOURCE_UPDATED_AT, Literal(ref.updated_at.isoformat(), datatype=XSD_DATETIME)))
    if ref.sha256 is not None:
        out.append(Triple(node, SOURCE_SHA256, Literal(ref.sha256)))
    if ref.line_start is not None:
        out.append(Triple(node, LINE_START, Literal(str(ref.line_start), datatype=XSD_INTEGER)))
    if ref.line_end is not None:
        out.append(Triple(node, LINE_END, Literal(str(ref.line_end), datatype=XSD_INTEGER)))
    if ref.core_record is not None:
        out.append(Triple(node, CORE_RECORD, Literal(ref.core_record)))
    for predicate, value in ((SOURCE_OWNER, ref.owner), (RECORD_CLASS, ref.record_class), (RECORD_ID, ref.record_id),
                             (RECORD_FIELD, ref.record_field)):
        if value is not None:
            out.append(Triple(node, predicate, Literal(value)))
    return out


def _reference_from(store, node, meta) -> SourceReference:
    values = {q.predicate: q.object for q in store.quads_for_pattern(node, None, None, meta)}

    def text(p):
        return values[p].value if p in values else None

    def number(p):
        return int(values[p].value) if p in values else None

    updated = text(SOURCE_UPDATED_AT)
    return SourceReference(artifact_id=text(ARTIFACT_ID),
                           updated_at=datetime.fromisoformat(updated) if updated else None,
                           sha256=text(SOURCE_SHA256), line_start=number(LINE_START), line_end=number(LINE_END),
                           core_record=text(CORE_RECORD), owner=text(SOURCE_OWNER),
                           record_class=text(RECORD_CLASS), record_id=text(RECORD_ID),
                           record_field=text(RECORD_FIELD))


def _owned_graph(layer: str, owner: str, kind: str, triples, sources) -> Graph:
    """A graph whose source references are its own (parsed, stashed or
    resolved statements, or a deriver's diagnostic). Its name is a digest of
    its whole content, so an unchanged result keeps its graph."""
    triples = tuple(sorted(set(triples), key=_triple_key))
    sources = tuple(sorted(set(sources), key=lambda r: r.key()))
    family = 'stash' if layer == INTERNAL else 'graph'
    iri = NamedNode(f'{SEMANTICS}{family}:' + digest(layer, owner, kind, *[r.key() for r in sources],
                                                     *[_triple_key(t) for t in triples]))
    category = DERIVED_FACT
    if layer == CLAIM:   # a claim's graph carries the category its node states (Assertions REQ-08)
        category = next((t.object for t in triples if t.predicate == CATEGORY), DERIVED_FACT)
    meta = [Triple(iri, CATEGORY, category)]
    for ref in sources:
        node = _reference_node(iri, ref)
        meta.append(Triple(iri, SOURCE_REFERENCE, node))
        meta.extend(_reference_triples(node, ref))
    return Graph(iri, layer, owner, kind, triples, sources, tuple(meta))


def _diagnostic_triples(node, code, level, message, about=None, identifier=None, shape=None, constraint=None,
                        path=None, value=None) -> list[Triple]:
    out = [Triple(node, RDF_TYPE, DIAGNOSTIC), Triple(node, CODE, Literal(code)), Triple(node, LEVEL, level),
           Triple(node, MESSAGE, Literal(message))]
    for predicate, term in ((ABOUT, about), (SHAPE, shape), (CONSTRAINT, constraint), (PATH, path), (VALUE, value)):
        if term is not None:
            out.append(Triple(node, predicate, term))
    if identifier is not None:
        out.append(Triple(node, LOCAL_IDENTIFIER, Literal(identifier)))
    return out


def graphs_for(owner: str, layer: str, derivation: Derivation) -> list[Graph]:
    """The graphs one key's (or one resolver's) derivation is written as."""
    out = []
    for stash, statements in ((False, derivation.statements), (True, derivation.internal)):
        by_source = defaultdict(list)
        for st in statements:
            by_source[st.source].append(Triple(st.subject, st.predicate, st.object))
        for ref, triples in by_source.items():
            out.append(_owned_graph(INTERNAL if stash else layer, owner, DATA, triples, (ref,)))
    for d in derivation.diagnostics:
        node = NamedNode(f'{SEMANTICS}diagnostic:' + digest(owner, d.code, d.message, str(d.about),
                                                            str(d.identifier), *[r.key() for r in d.sources]))
        out.append(_owned_graph(layer, owner, DIAGNOSTICS, _diagnostic_triples(
            node, d.code, d.level, d.message, about=d.about, identifier=d.identifier), d.sources))
    return out


class Semantics:
    """The derived store and its one writer."""

    def __init__(self, store, profile, registry):
        self.store = store
        self.profile = profile
        self.registry = registry
        self._lock = threading.RLock()        # one step at a time
        self._state = threading.Lock()        # the stamps and failures, read by status()
        self.failures: dict = {}       # (source, key) -> (stamp, reason)
        self.last_step: dict = {}
        self._load()

    @classmethod
    def open(cls, store, profile, registry) -> 'Semantics':
        """The store as the driver left it, rebuilt first when it was derived
        under a different profile, or never (build brief I-75)."""
        semantics = cls(store, profile, registry)
        if semantics.profile_digest != profile.digest:
            log.info('the store was derived under profile %s, not %s: rebuilding',
                     semantics.profile_digest or '(none)', profile.digest)
            semantics.rebuild()
        return semantics

    # --- the cache of what the store holds ----------------------------------

    def _load(self):
        self.graphs: dict = {}                     # asserted layers: iri -> Graph
        self.derived: dict = defaultdict(set)      # derived layers: layer -> {iri}
        self.derived_bookkeeping: dict = {}        # iri -> Graph (bookkeeping only)
        self.owned: dict = defaultdict(set)        # owner -> {iri}
        self.stamps: dict = {}                     # (source, key) -> stamp
        self.profile_digest = None
        rows = defaultdict(dict)
        for q in self.store.quads_for_pattern(None, None, None, INTERNAL_GRAPH):
            if q.subject == STATE_NODE and q.predicate == I_PROFILE_DIGEST:
                self.profile_digest = q.object.value
            else:
                rows[q.subject][q.predicate] = q.object.value
        for subject, values in rows.items():
            if I_KEY in values:
                source, key = json.loads(values[I_KEY])
                self.stamps[(source, key)] = values.get(I_STAMP, '')
            elif I_OWNER in values:
                layer, kind, owner = json.loads(values[I_OWNER])
                shell = Graph(subject, layer, owner, kind, ())
                if layer in _ASSERTED:
                    meta = shell.meta_iri
                    triples = tuple(Triple(q.subject, q.predicate, q.object)
                                    for q in self.store.quads_for_pattern(None, None, None, subject))
                    nodes = [q.object for q in self.store.quads_for_pattern(subject, SOURCE_REFERENCE, None, meta)]
                    sources = tuple(_reference_from(self.store, node, meta) for node in nodes)
                    self.graphs[subject] = Graph(subject, layer, owner, kind, triples, sources)
                else:
                    self.derived[layer].add(subject)
                    self.derived_bookkeeping[subject] = shell
                self.owned[owner].add(subject)

    # --- comparing stamps -----------------------------------------------------

    def _compare(self, polls):
        with self._state:
            stamps, failures = dict(self.stamps), dict(self.failures)
        work, removals = [], []
        for source in self.registry.sources:
            if source.name not in polls:
                continue
            poll = polls[source.name]
            for key, stamp in sorted(poll.stamps.items()):
                if stamps.get((source.name, key)) == stamp:
                    continue
                failed = failures.get((source.name, key))
                if failed is not None and failed[0] == stamp:
                    continue
                work.append((source, key, stamp))
            if poll.complete:
                removals += [(source.name, key) for (name, key) in stamps
                             if name == source.name and key not in poll.stamps]
        return work, sorted(removals)

    def _poll(self, only=None):
        return {source.name: source.poll() for source in self.registry.sources
                if only is None or source.name in only}

    def _claim_sources(self) -> set:
        return {source.name for source in self.registry.sources if getattr(source, 'layer', PARSED) == CLAIM}

    # --- one step -------------------------------------------------------------

    def step(self) -> dict:
        """Derive what is behind (at most ``STEP_KEYS`` inputs), re-resolve,
        re-infer and re-validate, and write it in one transaction. Returns
        what was done; the next step takes the rest."""
        return self._step(limit=STEP_KEYS, bulk=False)

    def write_claims(self) -> dict:
        """Write what the claim sources hold now, at once: an assertion
        call's step, serialized with derivation by the one lock."""
        return self._step(limit=None, bulk=False, only=self._claim_sources())

    def _step(self, *, limit, bulk, only=None) -> dict:
        with self._lock:
            started = time.monotonic()
            work, removals = self._compare(self._poll(only))
            if limit is not None:
                work = work[:limit]
            if not work and not removals:
                return {'derived': 0, 'removed': 0, 'failed': 0}
            new_graphs: dict = {}
            dropped: set = set()
            stamps_set: dict = {}
            stamps_dropped: list = []
            failed = 0
            for source, key, stamp in work:
                owner = f'{source.name}:{key}'
                try:
                    derivation = source.derive(key, self.profile)
                except Exception as err:  # noqa: BLE001 - one key's failure never stops the others
                    log.exception('deriving %s failed', owner)
                    with self._state:
                        self.failures[(source.name, key)] = (stamp, f'{type(err).__name__}: {err}')
                    failed += 1
                    continue
                with self._state:
                    self.failures.pop((source.name, key), None)
                dropped |= self.owned.get(owner, set())
                if derivation is None:
                    stamps_dropped.append((source.name, key))
                    continue
                for graph in graphs_for(owner, getattr(source, 'layer', PARSED), derivation):
                    new_graphs[graph.iri] = graph
                stamps_set[(source.name, key)] = derivation.stamp or stamp
            for name, key in removals:
                dropped |= self.owned.get(f'{name}:{key}', set())
                stamps_dropped.append((name, key))
            if not stamps_set and not stamps_dropped:
                return {'derived': 0, 'removed': 0, 'failed': failed}

            asserted = {iri: g for iri, g in self.graphs.items() if iri not in dropped and g.layer != RESOLVED}
            asserted.update(new_graphs)
            claims = self._claim_sources()
            if all(source.name in claims for source, _key, _stamp in work) and all(
                    name in claims for name, _key in removals):
                derived_layers = self._current_layers()   # claims are no premise: nothing derived changes
            else:
                derived_layers = self._derive_layers(asserted)
            self._write(asserted, derived_layers, stamps_set, stamps_dropped, bulk=bulk)
            self.last_step = {
                'derived': len(stamps_set), 'removed': len(stamps_dropped), 'failed': failed,
                'seconds': round(time.monotonic() - started, 3),
                'at': datetime.now(timezone.utc).isoformat(),
            }
            return dict(self.last_step)

    def rebuild(self) -> dict:
        """Drop the store and derive it again from the inputs alone
        (REQ-06)."""
        with self._lock:
            self.store.clear()
            self.store.flush()
            with self._state:
                self.failures.clear()
            self._load()
            result = self._step(limit=None, bulk=True)
            if self.profile_digest != self.profile.digest:  # nothing to derive: record the profile anyway
                self._write({}, {RESOLVED: {}, INFERRED: {}, VALIDATION: {}}, {}, [])
                self.last_step = {**result, 'at': datetime.now(timezone.utc).isoformat()}
            return result

    # --- resolution, inference and validation, over the whole store ---------

    def _current_layers(self) -> dict:
        return {RESOLVED: {iri: g for iri, g in self.graphs.items() if g.layer == RESOLVED},
                INFERRED: {iri: self.derived_bookkeeping[iri] for iri in self.derived[INFERRED]},
                VALIDATION: {iri: self.derived_bookkeeping[iri] for iri in self.derived[VALIDATION]}}

    def _derive_layers(self, parsed: dict) -> dict:
        # A claim is never read by a resolver, inference or validation
        # (Assertions REQ-10; build brief I-20).
        parsed = {iri: g for iri, g in parsed.items() if g.layer != CLAIM}
        resolved: dict = {}
        if self.registry.resolvers:
            view = View(parsed)
            for resolver in self.registry.resolvers:
                derivation = resolver.resolve(view, self.profile)
                for graph in graphs_for(f'resolver:{resolver.name}', RESOLVED, derivation):
                    resolved[graph.iri] = graph

        sources = defaultdict(set)   # triple -> {source reference node}
        for graph in list(parsed.values()) + list(resolved.values()):
            if graph.kind != DATA or graph.layer == INTERNAL:
                continue
            nodes = [_reference_node(graph.iri, ref) for ref in graph.sources]
            for t in graph.triples:
                sources[t].update(nodes)
        asserted_triples = list(sources)
        inferred, clashes = materialize(self.profile.rules, asserted_triples)

        changed = True
        while changed:
            changed = False
            for item in inferred:
                found = set().union(*(sources.get(p, set()) for p in item.premises)) if item.premises else set()
                current = sources[item.triple]
                if not found <= current:
                    current |= found
                    changed = True

        inferred_graphs: dict = {}
        for item in inferred:
            refs = sorted(set().union(*(sources.get(p, set()) for p in item.premises)) if item.premises else set(),
                          key=_term_key)
            iri = NamedNode(f'{SEMANTICS}graph:' + digest(INFERRED, _triple_key(item.triple), item.rule,
                                                          *[_triple_key(p) for p in item.premises],
                                                          *[r.value for r in refs]))
            meta = [Triple(iri, CATEGORY, DERIVED_FACT), Triple(iri, INFERRED_BY, Literal(item.rule))]
            for n, premise in enumerate(item.premises):
                node = NamedNode(f'{SEMANTICS}premise:{iri.value.rsplit(":", 1)[1]}:{n}')
                meta += [Triple(iri, PREMISE, node), Triple(node, RDF_SUBJECT, premise.subject),
                         Triple(node, RDF_PREDICATE, premise.predicate), Triple(node, RDF_OBJECT, premise.object)]
            meta += [Triple(iri, SOURCE_REFERENCE, r) for r in refs]
            inferred_graphs[iri] = Graph(iri, INFERRED, 'inference', DATA, (item.triple,), (), tuple(meta))

        validation: dict = {}
        for clash in clashes:
            refs = set().union(*(sources.get(p, set()) for p in clash.premises)) if clash.premises else set()
            about = clash.premises[0].subject if clash.premises else None
            graph = self._diagnostic_graph('owl-rl', 'inconsistency', SH_VIOLATION,
                                           f'OWL 2 RL rule {clash.rule} finds these statements inconsistent: '
                                           + '; '.join(_triple_key(p) for p in clash.premises), refs, about=about)
            validation[graph.iri] = graph
        if self.profile.has_shapes:
            by_subject = defaultdict(list)
            for t in sources:
                by_subject[t.subject].append(t)
            for result in shacl.validate(self.profile.shapes_graph(), list(sources)):
                refs = self._shacl_sources(result, by_subject, sources)
                message = result.message or f'violates the shape {result.shape}'
                graph = self._diagnostic_graph('shacl', 'shacl', result.severity, message, refs, about=result.focus,
                                               shape=result.shape, constraint=result.constraint, path=result.path,
                                               value=result.value)
                validation[graph.iri] = graph
        return {RESOLVED: resolved, INFERRED: inferred_graphs, VALIDATION: validation}

    @staticmethod
    def _shacl_sources(result, by_subject, sources) -> set:
        """The source references of the statements a result is about: the
        statement it names, else the focus node's statements on its path,
        else every statement about the focus node."""
        candidates = by_subject.get(result.focus, [])
        for match in (
            lambda t: t.predicate == result.path and t.object == result.value,
            lambda t: t.predicate == result.path,
            lambda t: True,
        ):
            found = [t for t in candidates if match(t)]
            if found:
                return set().union(*(sources[t] for t in found))
        return set()

    @staticmethod
    def _diagnostic_graph(owner, code, level, message, refs, **terms) -> Graph:
        refs = sorted(refs, key=_term_key)
        name = digest(owner, code, str(level), message, *[str(v) for v in terms.values()], *[r.value for r in refs])
        node = NamedNode(f'{SEMANTICS}diagnostic:{name}')
        iri = NamedNode(f'{SEMANTICS}graph:{name}')
        meta = [Triple(iri, CATEGORY, DERIVED_FACT)] + [Triple(iri, SOURCE_REFERENCE, r) for r in refs]
        return Graph(iri, VALIDATION, owner, DIAGNOSTICS, tuple(_diagnostic_triples(node, code, level, message,
                                                                                   **terms)), (), tuple(meta))

    # --- the write ------------------------------------------------------------

    def _write(self, asserted: dict, derived_layers: dict, stamps_set: dict, stamps_dropped: list, *,
               bulk: bool = False) -> None:
        """Write a step in one transaction. ``bulk``: the store was just
        cleared, so the statements are loaded in bulk (not transactionally,
        and in far less memory) and the stamps and profile digest after them,
        in one transaction: a rebuild cut short leaves no digest, and the
        next start rebuilds again."""
        before_asserted = set(self.graphs)
        after = dict(asserted)
        after.update(derived_layers[RESOLVED])
        drop = [self.graphs[iri] for iri in before_asserted - set(after)]
        add = [g for iri, g in after.items() if iri not in before_asserted]
        for layer in (INFERRED, VALIDATION):
            wanted = derived_layers[layer]
            drop += [self.derived_bookkeeping[iri] for iri in self.derived[layer] - set(wanted)]
            add += [g for iri, g in wanted.items() if iri not in self.derived[layer]]

        delete_internal: list[Quad] = []
        extra: list[Quad] = []
        for graph in drop:
            delete_internal += graph.bookkeeping()
        for key in list(stamps_set) + list(stamps_dropped):
            node = NamedNode(f'{SEMANTICS}key:' + digest(*key))
            if key in self.stamps:
                delete_internal += [Quad(node, I_KEY, Literal(json.dumps(list(key))), INTERNAL_GRAPH),
                                    Quad(node, I_STAMP, Literal(self.stamps[key]), INTERNAL_GRAPH)]
            if key in stamps_set:
                extra += [Quad(node, I_KEY, Literal(json.dumps(list(key))), INTERNAL_GRAPH),
                           Quad(node, I_STAMP, Literal(stamps_set[key]), INTERNAL_GRAPH)]
        if self.profile_digest != self.profile.digest:
            if self.profile_digest is not None:
                delete_internal.append(Quad(STATE_NODE, I_PROFILE_DIGEST, Literal(self.profile_digest), INTERNAL_GRAPH))
            extra.append(Quad(STATE_NODE, I_PROFILE_DIGEST, Literal(self.profile.digest), INTERNAL_GRAPH))

        def insert():
            for graph in add:
                yield from graph.quads()
            yield from extra

        if bulk and not drop and not delete_internal:
            self.store.bulk_extend(q for graph in add for q in graph.quads())
            self.store.extend(extra)
        elif not drop and not delete_internal:
            self.store.extend(insert())   # one transaction
        else:
            operations = []
            for graph in drop:
                operations.append(f'DROP SILENT GRAPH {graph.iri} ; DROP SILENT GRAPH {graph.meta_iri}')
            if delete_internal:
                operations.append('DELETE DATA { ' + _quads_text(delete_internal) + ' }')
            if add or extra:
                operations.append('INSERT DATA { ' + _quads_text(insert()) + ' }')
            self.store.update(' ;\n'.join(operations))   # one transaction

        # The cache follows the store.
        for graph in drop:
            if graph.layer in _ASSERTED:
                self.graphs.pop(graph.iri, None)
            else:
                self.derived[graph.layer].discard(graph.iri)
                self.derived_bookkeeping.pop(graph.iri, None)
            self.owned[graph.owner].discard(graph.iri)
        for graph in add:
            if graph.layer in _ASSERTED:
                self.graphs[graph.iri] = replace(graph, meta=())   # the metadata is in the store
            else:
                self.derived[graph.layer].add(graph.iri)
                self.derived_bookkeeping[graph.iri] = Graph(graph.iri, graph.layer, graph.owner, graph.kind, ())
            self.owned[graph.owner].add(graph.iri)
        with self._state:
            for key in stamps_dropped:
                self.stamps.pop(key, None)
            self.stamps.update(stamps_set)
        self.profile_digest = self.profile.digest

    # --- lag ------------------------------------------------------------------

    def status(self) -> dict:
        """Whether the store may be incomplete now, and why (REQ-07;
        Semantic Query Interface REQ-08). Computed from the sources' current
        stamps, so it holds while derivation is behind or stopped."""
        polls = self._poll()
        work, removals = self._compare(polls)
        with self._state:
            failures = sorted((f'{name}:{key}', reason) for (name, key), (stamp, reason) in self.failures.items()
                              if polls[name].stamps.get(key) == stamp)
        behind = defaultdict(int)
        for source, _key, _stamp in work:
            behind[source.name] += 1
        for name, _key in removals:
            behind[name] += 1
        reasons = [f'{name}: {count} input(s) not derived yet' for name, count in sorted(behind.items())]
        # A source whose owner holds changes not yet read into its inputs
        # (Record Graph REQ-09): the record source's owners are asked, so
        # the signal holds while derivation, or the follow, is stopped.
        for source in self.registry.sources:
            pending = getattr(source, 'pending', None)
            if pending is not None:
                reasons += pending()
        if failures:
            reasons.append(f'{len(failures)} input(s) failed to derive')
        return {
            'incomplete': bool(reasons),
            'reasons': reasons,
            'behind': dict(behind),
            'failures': [{'input': key, 'reason': reason} for key, reason in failures],
            'lastStep': dict(self.last_step),
            'profileDigest': self.profile_digest,
        }


def _quads_text(quads) -> str:
    by_graph = defaultdict(list)
    for q in quads:
        by_graph[q.graph_name].append(f'{q.subject} {q.predicate} {q.object} .')
    return ' '.join(f'GRAPH {graph} {{ ' + ' '.join(lines) + ' }' for graph, lines in by_graph.items())


def open_store(path, profile_directory, registry, *, rebuild: bool = False) -> Semantics:
    """Load the profile from ``profile_directory`` — refusing before the
    store is touched, so nothing is derived from a refused profile (REQ-01)
    — then open the store at ``path`` and bring it to that profile."""
    from pyoxigraph import Store

    from .profile import load

    loaded = load(profile_directory)
    store = Store(str(path))
    if rebuild:
        semantics = Semantics(store, loaded, registry)
        semantics.rebuild()
        return semantics
    return Semantics.open(store, loaded, registry)
