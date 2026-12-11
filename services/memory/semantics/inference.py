"""OWL 2 RL materialization without equality (Ontology Profile REQ-09).

``Rules`` compiles the profile's schema (its classes, properties and class
expressions) once, at load: the subclass and subproperty hierarchies are
closed (OWL 2 RL's scm-sco, scm-eqc, scm-spo, scm-eqp, scm-dom2, scm-rng2),
and each class expression is indexed by what it applies to.

``materialize`` then applies OWL 2 RL's data rules to the derived
statements, to a fixpoint:

    cax-sco cax-eqc1/2 cls-int1 cls-int2 cls-uni cls-svf1 cls-svf2 cls-avf
    cls-hv1 cls-hv2 cls-oo prp-dom prp-rng prp-spo1 prp-spo2 prp-eqp1/2
    prp-inv1/2 prp-symp prp-trp

and records an inconsistency, never a rejection (REQ-05; build brief
I-109), for cax-dw cax-adc cls-com cls-nothing2 cls-maxc1 cls-maxqc1
cls-maxqc2 prp-irp prp-asyp prp-pdw prp-adp prp-npa1 prp-npa2.

Not applied, by design: the equality rules (eq-*, prp-fp, prp-ifp, prp-key,
cls-maxc2, cls-maxqc3, cls-maxqc4). REQ-09 excludes them, so no
``owl:sameAs`` is ever inferred, and the loader refuses any profile that
would need one. Not applied either: the datatype rules (dt-*), whose
conclusions are about literals (``"1" rdf:type xsd:integer``), which RDF
cannot hold as subjects.

**Every justification is kept** (build brief I-35). A statement entailed
along two paths keeps both: each rule instance whose premises hold is
recorded once, whichever order the statements arrived in, so an
incremental derivation and a rebuild hold the same justifications. A
statement about one of the profile's own blank class expressions (``x
rdf:type [ owl:onProperty … ]``) is an intermediate step, never stored: a
stored statement inferred through one lists the intermediate's own
premises (one premise set for each way it rests on stored statements),
and the rule names both steps.
"""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass

from pyoxigraph import BlankNode, Literal, NamedNode, Triple

from .vocabulary import OWL, RDF, RDF_TYPE, RDFS


def _o(name):
    return NamedNode(OWL + name)


SUBCLASS_OF, SUBPROPERTY_OF = NamedNode(RDFS + 'subClassOf'), NamedNode(RDFS + 'subPropertyOf')
DOMAIN, RANGE = NamedNode(RDFS + 'domain'), NamedNode(RDFS + 'range')
FIRST, REST, NIL = NamedNode(RDF + 'first'), NamedNode(RDF + 'rest'), NamedNode(RDF + 'nil')
THING, NOTHING = _o('Thing'), _o('Nothing')
# A bound on the premise sets one stored statement can rest on through the
# profile's blank class expressions.
_MAX_ALTERNATIVES = 256


@dataclass(frozen=True)
class Justification:
    rule: str
    premises: tuple[Triple, ...]


@dataclass(frozen=True)
class Inferred:
    """A stored inferred statement under one justification."""
    triple: Triple
    rule: str
    premises: tuple[Triple, ...]


@dataclass(frozen=True)
class Inconsistency:
    rule: str
    premises: tuple[Triple, ...]


def _key(triple: Triple) -> str:
    return f'{triple.subject} {triple.predicate} {triple.object}'


class Rules:
    """The profile's schema, compiled for the data rules."""

    def __init__(self, triples):
        by_sp = defaultdict(list)
        for t in triples:
            by_sp[(t.subject, t.predicate)].append(t.object)

        def one(s, p):
            found = by_sp.get((s, p))
            return found[0] if found else None

        def items(head):
            out, node, guard = [], head, 0
            while node is not None and node != NIL and guard < 10_000:
                first = one(node, FIRST)
                if first is None:
                    break
                out.append(first)
                node, guard = one(node, REST), guard + 1
            return out

        self.profile_blanks = frozenset(t.subject for t in triples if isinstance(t.subject, BlankNode)) | \
            frozenset(t.object for t in triples if isinstance(t.object, BlankNode))

        sub_edges, eq_class = defaultdict(set), defaultdict(set)
        prop_edges, eq_prop = defaultdict(set), defaultdict(set)
        self.domains, self.ranges = defaultdict(set), defaultdict(set)
        self.inverses = defaultdict(dict)   # p -> {q: rule}
        self.symmetric, self.transitive, self.asymmetric, self.irreflexive = set(), set(), set(), set()
        self.disjoint_classes = defaultdict(dict)  # c -> {d: rule}
        self.disjoint_props = defaultdict(dict)    # p -> {q: rule}
        self.chains = defaultdict(list)            # p -> [(chain tuple, q)]
        self.svf_by_property = defaultdict(list)   # p -> [(restriction, filler)]
        self.svf_by_filler = defaultdict(list)     # filler -> [(restriction, p)]
        self.avf_by_class = defaultdict(list)      # restriction -> [(p, filler)]
        self.avf_by_property = defaultdict(list)   # p -> [(restriction, filler)]
        self.hv_by_class = {}                      # restriction -> (p, v)
        self.hv_by_pv = defaultdict(list)          # (p, v) -> [restriction]
        self.maxc0_by_class, self.maxc0_by_property = {}, defaultdict(list)
        self.maxqc0_by_class, self.maxqc0_by_property = {}, defaultdict(list)
        self.maxqc0_by_filler = defaultdict(list)
        self.intersections = {}                    # class -> [members]
        self.in_intersections = defaultdict(list)  # member -> [class]
        self.in_unions = defaultdict(list)         # member -> [class]
        self.complements = defaultdict(set)
        self.one_of = []                           # (class, individual)
        self.negative = []                         # (rule, s, p, o)

        for t in triples:
            s, p, o = t.subject, t.predicate, t.object
            if p == SUBCLASS_OF:
                sub_edges[s].add(o)
            elif p == _o('equivalentClass'):
                eq_class[s].add(o)
                eq_class[o].add(s)
            elif p == SUBPROPERTY_OF:
                prop_edges[s].add(o)
            elif p == _o('equivalentProperty'):
                eq_prop[s].add(o)
                eq_prop[o].add(s)
            elif p == DOMAIN:
                self.domains[s].add(o)
            elif p == RANGE:
                self.ranges[s].add(o)
            elif p == _o('inverseOf'):
                self.inverses[s][o] = 'prp-inv1'
                self.inverses[o][s] = 'prp-inv2'
            elif p == RDF_TYPE and o == _o('SymmetricProperty'):
                self.symmetric.add(s)
            elif p == RDF_TYPE and o == _o('TransitiveProperty'):
                self.transitive.add(s)
            elif p == RDF_TYPE and o == _o('AsymmetricProperty'):
                self.asymmetric.add(s)
            elif p == RDF_TYPE and o == _o('IrreflexiveProperty'):
                self.irreflexive.add(s)
            elif p == _o('disjointWith'):
                self.disjoint_classes[s][o] = 'cax-dw'
                self.disjoint_classes[o][s] = 'cax-dw'
            elif p == _o('propertyDisjointWith'):
                self.disjoint_props[s][o] = 'prp-pdw'
                self.disjoint_props[o][s] = 'prp-pdw'
            elif p == _o('propertyChainAxiom'):
                chain = tuple(items(o))
                if chain:
                    for prop in set(chain):
                        self.chains[prop].append((chain, s))
            elif p == _o('intersectionOf'):
                members = items(o)
                self.intersections[s] = members
                for m in members:
                    self.in_intersections[m].append(s)
            elif p == _o('unionOf'):
                for m in items(o):
                    self.in_unions[m].append(s)
            elif p == _o('complementOf'):
                self.complements[s].add(o)
                self.complements[o].add(s)
            elif p == _o('oneOf'):
                for individual in items(o):
                    self.one_of.append((s, individual))
            elif p == _o('members') and one(s, RDF_TYPE) in (_o('AllDisjointClasses'), _o('AllDisjointProperties')):
                members = items(o)
                kind = one(s, RDF_TYPE)
                for a in members:
                    for b in members:
                        if a != b:
                            if kind == _o('AllDisjointClasses'):
                                self.disjoint_classes[a][b] = 'cax-adc'
                            else:
                                self.disjoint_props[a][b] = 'prp-adp'
            elif p == _o('sourceIndividual'):
                prop, target, value = one(s, _o('assertionProperty')), one(s, _o('targetIndividual')), \
                    one(s, _o('targetValue'))
                if prop is not None and target is not None:
                    self.negative.append(('prp-npa1', o, prop, target))
                elif prop is not None and value is not None:
                    self.negative.append(('prp-npa2', o, prop, value))

        # Restrictions (any node with owl:onProperty, build brief I-25).
        for (s, p), objects in list(by_sp.items()):
            if p != _o('onProperty'):
                continue
            prop = objects[0]
            if one(s, _o('someValuesFrom')) is not None:
                filler = one(s, _o('someValuesFrom'))
                self.svf_by_property[prop].append((s, filler))
                self.svf_by_filler[filler].append((s, prop))
            if one(s, _o('allValuesFrom')) is not None:
                filler = one(s, _o('allValuesFrom'))
                self.avf_by_class[s].append((prop, filler))
                self.avf_by_property[prop].append((s, filler))
            if one(s, _o('hasValue')) is not None:
                value = one(s, _o('hasValue'))
                self.hv_by_class[s] = (prop, value)
                self.hv_by_pv[(prop, value)].append(s)
            if _zero(one(s, _o('maxCardinality'))):
                self.maxc0_by_class[s] = prop
                self.maxc0_by_property[prop].append(s)
            if _zero(one(s, _o('maxQualifiedCardinality'))):
                filler = one(s, _o('onClass')) or one(s, _o('onDataRange')) or THING
                self.maxqc0_by_class[s] = (prop, filler)
                self.maxqc0_by_property[prop].append((s, filler))
                self.maxqc0_by_filler[filler].append((s, prop))

        # The closed hierarchies: each class's strict superclasses with the
        # rule that applies (cax-eqc where only equivalences lead there).
        self.superclasses = {}
        for c in set(sub_edges) | set(eq_class):
            self.superclasses[c] = _closure(c, sub_edges, eq_class, 'cax-sco', 'cax-eqc1')
        self.superproperties = {}
        for prop in set(prop_edges) | set(eq_prop):
            self.superproperties[prop] = _closure(prop, prop_edges, eq_prop, 'prp-spo1', 'prp-eqp1')
        # scm-dom2 / scm-rng2: a property's domain and range hold for its
        # subproperties too.
        for prop, supers in self.superproperties.items():
            for sup in supers:
                self.domains[prop] |= self.domains.get(sup, set())
                self.ranges[prop] |= self.ranges.get(sup, set())


def _zero(term) -> bool:
    return isinstance(term, Literal) and term.value.strip() == '0'


def _closure(start, edges, equivalences, edge_rule, eq_rule) -> dict:
    """Every node reachable from ``start`` (excluding itself) with the rule
    reaching it: ``eq_rule`` when only equivalences lead there."""
    best = {}
    queue = deque([(start, True)])
    seen = {(start, True)}
    while queue:
        node, only_eq = queue.popleft()
        for nxt, via_eq in [(n, True) for n in equivalences.get(node, ())] + [(n, False) for n in edges.get(node, ())]:
            flag = only_eq and via_eq
            if nxt != start and (nxt not in best or (best[nxt] == eq_rule and not flag)):
                best[nxt] = eq_rule if flag else edge_rule
            if (nxt, flag) not in seen:
                seen.add((nxt, flag))
                queue.append((nxt, flag))
    return best


def materialize(rules: Rules, asserted) -> tuple[list[Inferred], list[Inconsistency]]:
    """Every OWL 2 RL entailment (without equality) of ``asserted`` (an
    iterable of ``Triple``) under ``rules``: the stored inferred statements,
    each under every one of its justifications, and the inconsistencies
    found."""
    engine = _Engine(rules)
    for triple in sorted(set(asserted), key=_key):
        engine.know(triple)
    for cls, individual in rules.one_of:
        engine.emit('cls-oo', Triple(individual, RDF_TYPE, cls), ())
    engine.run()
    return engine.results()


class _Engine:
    def __init__(self, rules: Rules):
        self.r = rules
        self.known: set = set()
        self.facts: set = set()
        self.sp = defaultdict(set)
        self.po = defaultdict(set)
        self.queue = deque()
        self.justifications = defaultdict(set)   # triple -> {Justification}
        self.inconsistencies: set = set()

    def know(self, triple):
        if triple not in self.known:
            self.known.add(triple)
            self.queue.append(triple)

    def emit(self, rule, conclusion, premises):
        if conclusion in premises:
            return
        if isinstance(conclusion.subject, Literal):
            return
        self.justifications[conclusion].add(Justification(rule, tuple(sorted(set(premises), key=_key))))
        self.know(conclusion)

    def clash(self, rule, premises):
        self.inconsistencies.add(Inconsistency(rule, tuple(sorted(set(premises), key=_key))))

    def has(self, s, p, o) -> bool:
        return Triple(s, p, o) in self.facts

    def run(self):
        while self.queue:
            t = self.queue.popleft()
            self.facts.add(t)
            self.sp[(t.subject, t.predicate)].add(t.object)
            self.po[(t.predicate, t.object)].add(t.subject)
            if t.predicate == RDF_TYPE:
                self._type(t)
            else:
                self._property(t)

    def _type(self, t):
        r, s, c = self.r, t.subject, t.object
        for d, rule in r.superclasses.get(c, {}).items():
            self.emit(rule, Triple(s, RDF_TYPE, d), (t,))
        for m in r.intersections.get(c, ()):
            self.emit('cls-int2', Triple(s, RDF_TYPE, m), (t,))
        for i in r.in_intersections.get(c, ()):
            members = r.intersections[i]
            if all(self.has(s, RDF_TYPE, m) for m in members):
                self.emit('cls-int1', Triple(s, RDF_TYPE, i), tuple(Triple(s, RDF_TYPE, m) for m in members))
        for u in r.in_unions.get(c, ()):
            self.emit('cls-uni', Triple(s, RDF_TYPE, u), (t,))
        for restriction, prop in r.svf_by_filler.get(c, ()):
            for u in list(self.po.get((prop, s), ())):
                self.emit('cls-svf1', Triple(u, RDF_TYPE, restriction), (Triple(u, prop, s), t))
        for prop, filler in r.avf_by_class.get(c, ()):
            for y in list(self.sp.get((s, prop), ())):
                if not isinstance(y, Literal):
                    self.emit('cls-avf', Triple(y, RDF_TYPE, filler), (t, Triple(s, prop, y)))
        if c in r.hv_by_class:
            prop, value = r.hv_by_class[c]
            self.emit('cls-hv1', Triple(s, prop, value), (t,))
        if c in r.maxc0_by_class:
            prop = r.maxc0_by_class[c]
            for y in list(self.sp.get((s, prop), ())):
                self.clash('cls-maxc1', (t, Triple(s, prop, y)))
        if c in r.maxqc0_by_class:
            prop, filler = r.maxqc0_by_class[c]
            for y in list(self.sp.get((s, prop), ())):
                if filler == THING:
                    self.clash('cls-maxqc2', (t, Triple(s, prop, y)))
                elif self.has(y, RDF_TYPE, filler):
                    self.clash('cls-maxqc1', (t, Triple(s, prop, y), Triple(y, RDF_TYPE, filler)))
        for restriction, prop in r.maxqc0_by_filler.get(c, ()):
            for x in list(self.po.get((prop, s), ())):
                if self.has(x, RDF_TYPE, restriction):
                    self.clash('cls-maxqc1', (Triple(x, RDF_TYPE, restriction), Triple(x, prop, s), t))
        for d, rule in r.disjoint_classes.get(c, {}).items():
            if self.has(s, RDF_TYPE, d):
                self.clash(rule, (t, Triple(s, RDF_TYPE, d)))
        for d in r.complements.get(c, ()):
            if self.has(s, RDF_TYPE, d):
                self.clash('cls-com', (t, Triple(s, RDF_TYPE, d)))
        if c == NOTHING:
            self.clash('cls-nothing2', (t,))

    def _property(self, t):
        r, s, p, o = self.r, t.subject, t.predicate, t.object
        literal = isinstance(o, Literal)
        for q, rule in r.superproperties.get(p, {}).items():
            self.emit(rule, Triple(s, q, o), (t,))
        for d in r.domains.get(p, ()):
            self.emit('prp-dom', Triple(s, RDF_TYPE, d), (t,))
        if not literal:
            for d in r.ranges.get(p, ()):
                self.emit('prp-rng', Triple(o, RDF_TYPE, d), (t,))
            for q, rule in r.inverses.get(p, {}).items():
                self.emit(rule, Triple(o, q, s), (t,))
            if p in r.symmetric:
                self.emit('prp-symp', Triple(o, p, s), (t,))
        if p in r.transitive and not literal:
            for z in list(self.sp.get((o, p), ())):
                self.emit('prp-trp', Triple(s, p, z), (t, Triple(o, p, z)))
            for x in list(self.po.get((p, s), ())):
                self.emit('prp-trp', Triple(x, p, o), (Triple(x, p, s), t))
        for chain, q in r.chains.get(p, ()):
            for i, link in enumerate(chain):
                if link == p:
                    for path in self._paths(chain, i, t):
                        self.emit('prp-spo2', Triple(path[0].subject, q, path[-1].object), path)
        for restriction, filler in r.svf_by_property.get(p, ()):
            if filler == THING:
                self.emit('cls-svf2', Triple(s, RDF_TYPE, restriction), (t,))
            elif literal:
                if o.datatype == filler:
                    self.emit('cls-svf1', Triple(s, RDF_TYPE, restriction), (t,))
            elif self.has(o, RDF_TYPE, filler):
                self.emit('cls-svf1', Triple(s, RDF_TYPE, restriction), (t, Triple(o, RDF_TYPE, filler)))
        if not literal:
            for restriction, filler in r.avf_by_property.get(p, ()):
                if self.has(s, RDF_TYPE, restriction):
                    self.emit('cls-avf', Triple(o, RDF_TYPE, filler), (Triple(s, RDF_TYPE, restriction), t))
        for restriction in r.hv_by_pv.get((p, o), ()):
            self.emit('cls-hv2', Triple(s, RDF_TYPE, restriction), (t,))
        for restriction in r.maxc0_by_property.get(p, ()):
            if self.has(s, RDF_TYPE, restriction):
                self.clash('cls-maxc1', (Triple(s, RDF_TYPE, restriction), t))
        for restriction, filler in r.maxqc0_by_property.get(p, ()):
            if self.has(s, RDF_TYPE, restriction):
                if filler == THING:
                    self.clash('cls-maxqc2', (Triple(s, RDF_TYPE, restriction), t))
                elif not literal and self.has(o, RDF_TYPE, filler):
                    self.clash('cls-maxqc1', (Triple(s, RDF_TYPE, restriction), t, Triple(o, RDF_TYPE, filler)))
        if p in r.irreflexive and s == o:
            self.clash('prp-irp', (t,))
        if p in r.asymmetric and not literal and self.has(o, p, s):
            self.clash('prp-asyp', (t, Triple(o, p, s)))
        for q, rule in r.disjoint_props.get(p, {}).items():
            if self.has(s, q, o):
                self.clash(rule, (t, Triple(s, q, o)))
        for rule, ns, np_, no in r.negative:
            if (ns, np_, no) == (s, p, o):
                self.clash(rule, (t,))

    def _paths(self, chain, i, t):
        """Every path matching ``chain`` whose ``i``th link is ``t``."""
        lefts = [[t]]
        for k in range(i - 1, -1, -1):
            lefts = [[Triple(x, chain[k], path[0].subject)] + path
                     for path in lefts for x in list(self.po.get((chain[k], path[0].subject), ()))]
        paths = lefts
        for k in range(i + 1, len(chain)):
            paths = [path + [Triple(path[-1].object, chain[k], y)]
                     for path in paths if not isinstance(path[-1].object, Literal)
                     for y in list(self.sp.get((path[-1].object, chain[k]), ()))]
        return [tuple(path) for path in paths]

    # --- results -----------------------------------------------------------

    def _intermediate(self, triple) -> bool:
        blanks = self.r.profile_blanks
        return triple.subject in blanks or triple.object in blanks

    def _alternatives(self, premises, stack=()) -> list[tuple[frozenset, frozenset]]:
        """The ways ``premises`` rest on stored statements: each intermediate
        premise replaced by the premises of one of its own justifications.
        Each alternative is (stored premises, rules of the intermediate
        steps). A path through a cycle of intermediates is not one."""
        alternatives = [(frozenset(), frozenset())]
        for p in premises:
            if not self._intermediate(p):
                options = [(frozenset((p,)), frozenset())]
            elif p in stack:
                return []
            else:
                options = []
                for j in sorted(self.justifications.get(p, ()), key=lambda j: (j.rule, [_key(x) for x in j.premises])):
                    options += [(stored, rules | {j.rule})
                                for stored, rules in self._alternatives(j.premises, stack + (p,))]
            combined = {(a | b, r | q) for a, r in alternatives for b, q in options}
            alternatives = sorted(combined, key=lambda alt: (sorted(_key(x) for x in alt[0]), sorted(alt[1])))
            alternatives = alternatives[:_MAX_ALTERNATIVES]
            if not alternatives:
                return []
        return alternatives

    def results(self):
        inferred = set()
        for triple, justifications in self.justifications.items():
            if self._intermediate(triple):
                continue
            for j in justifications:
                for premises, via in self._alternatives(j.premises):
                    if triple in premises:
                        continue   # it rests on itself
                    rule = j.rule if not via else f'{j.rule} via {"+".join(sorted(via))}'
                    inferred.add(Inferred(triple, rule, tuple(sorted(premises, key=_key))))
        clashes = set()
        for c in self.inconsistencies:
            for premises, via in self._alternatives(c.premises):
                rule = c.rule if not via else f'{c.rule} via {"+".join(sorted(via))}'
                clashes.add(Inconsistency(rule, tuple(sorted(premises, key=_key))))
        order = lambda x: (_key(x.triple), x.rule, [_key(p) for p in x.premises])  # noqa: E731
        return sorted(inferred, key=order), sorted(clashes, key=lambda c: (c.rule, [_key(p) for p in c.premises]))
