"""The profile loader (Ontology Profile REQ-01, REQ-02, REQ-10).

The profile is a directory of Turtle files. AI Gang's is ``BUILT_IN``
(``semantics/profile/``), shipped with Memory as data; nothing in a
deployment selects, replaces or extends it (PRD §7.1, §9). ``load`` takes
the directory as its argument so a test can run a test profile through the
same loader; production passes ``BUILT_IN`` and nothing else.

The profile is loaded whole or not at all. ``load`` raises
``ProfileRefused`` when any file fails to parse, or the profile:

- uses a term in the recognition namespace that REQ-02 does not define, or
  declares recognition the fixed parsers cannot read;
- uses an OWL construct outside OWL 2 RL, including one OWL 2 RL allows
  only on the other side of ``rdfs:subClassOf``; a "must have" or "at most"
  rule is pointed to SHACL;
- uses an equality construct REQ-09 excludes (``owl:sameAs`` in any
  position of a statement,
  ``owl:FunctionalProperty``, ``owl:InverseFunctionalProperty``,
  ``owl:hasKey``, a maximum cardinality of one);
- imports anything but one of its own files (REQ-10). An import is never
  fetched; an IRI no file of the profile declares as its ontology is
  refused;
- breaks one of the lifecycle rules R1 to R7 (Lifecycle Profile REQ-05;
  ``_Checker._check_lifecycle``), each named with the file, line and reason.

Each problem names the construct, the file, the line and the reason. A
restriction is recognised by ``owl:onProperty``, with or without
``a owl:Restriction`` (build brief I-25).
"""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass, field
from pathlib import Path

from pyoxigraph import BlankNode, Literal, NamedNode

from . import recognition, turtle
from .inference import Rules
from .vocabulary import (AIG, LIFECYCLE_CHECK, LIFECYCLE_DOCUMENT, LIFECYCLE_INVOCATION,
                         LIFECYCLE_MECHANICAL_CHECK_WORK, LIFECYCLE_MODEL, LIFECYCLE_ORDER, LIFECYCLE_PRODUCES,
                         LIFECYCLE_REQUIRED_SECTION, LIFECYCLE_STEP, LIFECYCLE_STORIES_PER, LIFECYCLE_VERSION,
                         LIFECYCLE_WORK, LIFECYCLE_WORK_KINDS, OWL, RDF, RDF_TYPE, RDFS, REC, SH, XSD, XSD_INTEGER)

BUILT_IN = Path(__file__).resolve().parent / 'profile'

_PREFIXES = {OWL: 'owl', RDFS: 'rdfs', RDF: 'rdf', REC: 'rec', AIG: 'aig', SH: 'sh', XSD: 'xsd'}


_XSD_STRING = NamedNode(XSD + 'string')
_STEP_PROPERTIES = frozenset((LIFECYCLE_ORDER, LIFECYCLE_PRODUCES, LIFECYCLE_STORIES_PER, LIFECYCLE_REQUIRED_SECTION,
                              LIFECYCLE_WORK, LIFECYCLE_CHECK, LIFECYCLE_MODEL))


def _o(name):
    return NamedNode(OWL + name)


SUBCLASS_OF = NamedNode(RDFS + 'subClassOf')
DOMAIN = NamedNode(RDFS + 'domain')
RANGE = NamedNode(RDFS + 'range')
FIRST = NamedNode(RDF + 'first')
REST = NamedNode(RDF + 'rest')
NIL = NamedNode(RDF + 'nil')
THING, NOTHING = _o('Thing'), _o('Nothing')
ON_PROPERTY, SOME, ALL, HAS_VALUE = _o('onProperty'), _o('someValuesFrom'), _o('allValuesFrom'), _o('hasValue')
MAX_CARD, MAX_QCARD, ON_CLASS, ON_DATA_RANGE = (_o('maxCardinality'), _o('maxQualifiedCardinality'), _o('onClass'),
                                                _o('onDataRange'))
MIN_CARD, CARD, QCARD, MIN_QCARD = (_o('minCardinality'), _o('cardinality'), _o('qualifiedCardinality'),
                                    _o('minQualifiedCardinality'))
INTERSECTION, UNION, COMPLEMENT, ONE_OF = _o('intersectionOf'), _o('unionOf'), _o('complementOf'), _o('oneOf')
EQUIVALENT_CLASS, DISJOINT_WITH = _o('equivalentClass'), _o('disjointWith')
ALL_DISJOINT_CLASSES, MEMBERS = _o('AllDisjointClasses'), _o('members')
IMPORTS, ONTOLOGY = _o('imports'), _o('Ontology')
SAME_AS, HAS_KEY = _o('sameAs'), _o('hasKey')
FUNCTIONAL, INVERSE_FUNCTIONAL = _o('FunctionalProperty'), _o('InverseFunctionalProperty')

# OWL's vocabulary that OWL 2 RL admits. Equality constructs are refused
# separately, with REQ-09's reason; any other owl: term is outside OWL 2 RL.
_RL_OWL = {OWL + name for name in (
    'Ontology imports versionIRI priorVersion backwardCompatibleWith incompatibleWith versionInfo deprecated '
    'Class Thing Nothing ObjectProperty DatatypeProperty AnnotationProperty OntologyProperty NamedIndividual '
    'Restriction onProperty someValuesFrom allValuesFrom hasValue maxCardinality maxQualifiedCardinality onClass '
    'onDataRange intersectionOf unionOf complementOf oneOf equivalentClass disjointWith AllDisjointClasses members '
    'inverseOf equivalentProperty propertyDisjointWith AllDisjointProperties propertyChainAxiom TransitiveProperty '
    'SymmetricProperty AsymmetricProperty IrreflexiveProperty NegativePropertyAssertion sourceIndividual '
    'assertionProperty targetIndividual targetValue differentFrom AllDifferent distinctMembers Axiom '
    'annotatedSource annotatedProperty annotatedTarget rational real DataRange').split()}

_SHACL_MUST = ('This is a "must have" rule, which OWL 2 RL cannot materialize: write it as a SHACL shape '
               '(sh:minCount on a property shape, or sh:qualifiedValueShape with sh:qualifiedMinCount), where such '
               'checks belong (REQ-05).')
_SHACL_AT_MOST = ('This is an "at most" rule: write it as a SHACL shape (sh:maxCount on a property shape, or '
                  'sh:qualifiedValueShape with sh:qualifiedMaxCount), where such checks belong (REQ-05).')
_EQUALITY = ('REQ-09 excludes OWL 2 RL\'s equality rules, so no owl:sameAs is ever inferred and no two entities '
             'are merged (Document Declarations REQ-06).')


@dataclass(frozen=True)
class Problem:
    file: str
    line: int
    construct: str
    reason: str

    def __str__(self):
        return f'{self.file}:{self.line}: {self.construct} — {self.reason}'


class ProfileRefused(Exception):
    """The profile was refused; nothing may be derived from it."""

    def __init__(self, problems: list[Problem]):
        self.problems = sorted(problems, key=lambda p: (p.file, p.line, p.construct))
        super().__init__('the ontology profile was refused:\n' + '\n'.join(f'  {p}' for p in self.problems))


@dataclass(frozen=True, eq=False)
class Profile:
    """A profile that loaded whole. Only ``load`` makes one."""
    files: tuple[str, ...]
    digest: str
    triples: tuple
    recognition: recognition.Recognition
    rules: Rules
    has_shapes: bool
    _rdflib: list = field(default_factory=list, repr=False)

    def shapes_graph(self):
        """The profile as an rdflib graph, for SHACL validation (built once)."""
        if not self._rdflib:
            from .shacl import to_rdflib_graph
            self._rdflib.append(to_rdflib_graph(self.triples))
        return self._rdflib[0]


def load(directory) -> Profile:
    """Load every ``*.ttl`` file in ``directory`` as one profile, or raise
    ``ProfileRefused`` naming every problem found."""
    directory = Path(directory)
    paths = sorted(directory.glob('*.ttl'))
    problems: list[Problem] = []
    if not paths:
        raise ProfileRefused([Problem(str(directory), 0, 'profile', 'the profile directory holds no Turtle file')])
    located: dict = {}  # triple -> (file name, turtle.Statement, prefix map)
    sha = hashlib.sha256()
    for path in paths:
        source = path.read_bytes()
        sha.update(path.name.encode() + b'\x00' + source + b'\x00')
        text = source.decode('utf-8')
        try:
            statements = turtle.read(text, path.name)
        except turtle.TurtleError as err:
            problems.append(Problem(path.name, err.line, 'Turtle syntax', f'the file does not parse: {err.reason}'))
            continue
        prefixes = _prefix_map(text)
        for statement in statements:
            for triple in statement.triples:
                located.setdefault(triple, (path.name, statement, prefixes))
    if problems:
        raise ProfileRefused(problems)

    triples = tuple(located)
    checker = _Checker(triples, located)
    checker.check()
    recog, recognition_problems = recognition.read(triples)
    for triple, problem in recognition_problems:
        checker.refuse(triple, 'o' if isinstance(triple.object, NamedNode) else 'p', problem.term, problem.reason)
    if checker.problems:
        raise ProfileRefused(checker.problems)
    return Profile(files=tuple(p.name for p in paths), digest=sha.hexdigest(), triples=triples, recognition=recog,
                   rules=Rules(triples), has_shapes=any(_is_shacl(t) for t in triples))


def _is_shacl(triple) -> bool:
    return any(isinstance(term, NamedNode) and term.value.startswith(SH)
               for term in (triple.predicate, triple.object))


def _prefix_map(text: str) -> dict[str, str]:
    found = re.findall(r'(?:@prefix|PREFIX)\s+([A-Za-z0-9_\-.]*):\s*<([^>]*)>', text, flags=re.IGNORECASE)
    return {prefix: namespace for prefix, namespace in found}


def short(term) -> str:
    if isinstance(term, NamedNode):
        for namespace, prefix in _PREFIXES.items():
            if term.value.startswith(namespace):
                return f'{prefix}:{term.value[len(namespace):]}'
        return f'<{term.value}>'
    if isinstance(term, BlankNode):
        return '[ ]'
    return str(term)


class _Checker:
    def __init__(self, triples, located):
        self.triples = triples
        self.located = located
        self.problems: list[Problem] = []
        self._seen: set = set()
        self.by_subject: dict = {}
        for t in triples:
            self.by_subject.setdefault(t.subject, []).append(t)

    # --- reporting -----------------------------------------------------------

    def refuse(self, triple, focus: str, construct: str, reason: str):
        name, statement, prefixes = self.located[triple]
        term = {'s': triple.subject, 'p': triple.predicate, 'o': triple.object}[focus]
        tokens = []
        if isinstance(term, NamedNode):
            tokens.append(f'<{term.value}>')
            tokens += [f'{prefix}:{term.value[len(ns):]}' for prefix, ns in prefixes.items()
                       if term.value.startswith(ns) and term.value != ns]
            if term == RDF_TYPE:
                tokens.append(' a ')
        line = statement.line_of(*tokens)
        key = (name, line, construct, reason)
        if key not in self._seen:
            self._seen.add(key)
            self.problems.append(Problem(name, line, construct, reason))

    def values(self, node, predicate):
        return [t for t in self.by_subject.get(node, ()) if t.predicate == predicate]

    def value(self, node, predicate):
        found = self.values(node, predicate)
        return found[0] if found else None

    def list_items(self, head) -> list:
        items, node, guard = [], head, 0
        while node != NIL and guard < 10_000:
            first, rest = self.value(node, FIRST), self.value(node, REST)
            if first is None or rest is None:
                break
            items.append(first.object)
            node, guard = rest.object, guard + 1
        return items

    # --- the checks ------------------------------------------------------------

    def check(self):
        ontologies = {t.subject for t in self.triples if t.predicate == RDF_TYPE and t.object == ONTOLOGY}
        for t in self.triples:
            self._check_terms(t)
            if t.predicate == IMPORTS and t.object not in ontologies:
                self.refuse(t, 'o', f'owl:imports {short(t.object)}',
                            'the import names no file of this profile. A profile holds every file it uses among '
                            'its own files, and loading it never fetches a vocabulary over the network (REQ-10).')
            self._check_equality(t)
            self._check_cardinality(t)
        for t in self.triples:
            self._check_positions(t)
        self._check_lifecycle()

    # --- the lifecycle rules R1 to R7 (Lifecycle Profile REQ-05) ---------------

    def _lifecycle_refuse(self, triple, focus, rule, reason):
        self.refuse(triple, focus, f'{rule} {short(triple.predicate)}', reason)

    @staticmethod
    def _is_string(term) -> bool:
        return isinstance(term, Literal) and term.language is None and term.datatype == _XSD_STRING

    def _check_lifecycle(self):
        steps = [t.subject for t in self.triples
                 if t.predicate == RDF_TYPE and t.object == LIFECYCLE_STEP]
        step_set = set(steps)
        for t in self.triples:
            if t.predicate in _STEP_PROPERTIES and t.subject not in step_set:
                self._lifecycle_refuse(t, 'p', 'R6', f'{short(t.predicate)} is a property of an aig:LifecycleStep, '
                                       'and this subject is not declared one (a step is "a aig:LifecycleStep")')
            elif t.predicate == LIFECYCLE_INVOCATION and t.subject in step_set:
                self._lifecycle_refuse(t, 'p', 'R6', 'aig:invocation is a property of a check, not of a step; a step '
                                       'lists its checks with aig:check')
        seen_orders: dict = {}
        for step in dict.fromkeys(steps):
            self._check_step(step, seen_orders)
        for owner in dict.fromkeys(t.subject for t in self.triples if t.predicate == LIFECYCLE_INVOCATION):
            self._check_text_values(owner, LIFECYCLE_INVOCATION, 'R5', 'aig:invocation')

    def _check_text_values(self, node, predicate, empty_rule, name, single=True):
        found = self.values(node, predicate)
        for t in found:
            if not self._is_string(t.object):
                self._lifecycle_refuse(t, 'p', 'R6', f'{name} takes a string')
            elif t.object.value == '':
                self._lifecycle_refuse(t, 'p', empty_rule, f'{name} is an empty string')
        if single and len(found) > 1:
            self._lifecycle_refuse(found[1], 'p', 'R6', f'{name} takes one value; it is given {len(found)} times')
        return found

    def _check_step(self, step, seen_orders):
        type_triple = next(t for t in self.by_subject[step] if t.predicate == RDF_TYPE and t.object == LIFECYCLE_STEP)
        # R7: a step is named by an IRI; its IRI is its stable identity (Lifecycle Profile REQ-03).
        if isinstance(step, BlankNode):
            self.refuse(type_triple, 'o', 'R7 a', 'a step is a blank node; an aig:LifecycleStep is named by an IRI, '
                        'because its IRI is its stable identity')
        # R1: the order.
        orders = self.values(step, LIFECYCLE_ORDER)
        if not orders:
            self.refuse(type_triple, 'o', 'R1 aig:order', 'the step has no aig:order; a step\'s order is a positive '
                        'integer, unique in the profile')
        for t in orders:
            n = _integer(t.object) if isinstance(t.object, Literal) and t.object.datatype == XSD_INTEGER else None
            if n is None or n < 1:
                self._lifecycle_refuse(t, 'p', 'R1', 'aig:order is not a positive integer')
            elif n in seen_orders:
                self._lifecycle_refuse(t, 'p', 'R1', f'aig:order {n} is already the order of another step; an '
                                       'order is unique in the profile')
            else:
                seen_orders[n] = step
        if len(orders) > 1:
            self._lifecycle_refuse(orders[1], 'p', 'R6', f'aig:order takes one value; it is given {len(orders)} times')
        # R2: storiesPer.
        stories = self.values(step, LIFECYCLE_STORIES_PER)
        produces = self.values(step, LIFECYCLE_PRODUCES)
        if not stories:
            self.refuse(type_triple, 'o', 'R2 aig:storiesPer', 'the step has no aig:storiesPer; it is aig:Version '
                        'or aig:Document')
        for t in stories:
            if t.object not in (LIFECYCLE_VERSION, LIFECYCLE_DOCUMENT):
                self._lifecycle_refuse(t, 'p', 'R6', 'aig:storiesPer takes aig:Version or aig:Document')
            elif t.object == LIFECYCLE_DOCUMENT and not produces:
                self._lifecycle_refuse(t, 'p', 'R2', 'aig:storiesPer aig:Document needs aig:produces: one story '
                                       'per document of a produced type')
        if len(stories) > 1:
            self._lifecycle_refuse(stories[1], 'p', 'R6',
                                   f'aig:storiesPer takes one value; it is given {len(stories)} times')
        # R3: produces and requiredSection.
        self._check_text_values(step, LIFECYCLE_PRODUCES, 'R3', 'aig:produces', single=False)
        sections = self._check_text_values(step, LIFECYCLE_REQUIRED_SECTION, 'R3', 'aig:requiredSection',
                                           single=False)
        if sections and not produces:
            self._lifecycle_refuse(sections[0], 'p', 'R3', 'aig:requiredSection needs aig:produces: a section is '
                                   'required of a produced type')
        # R4: work and checks.
        work = self.values(step, LIFECYCLE_WORK)
        for t in work:
            if t.object not in LIFECYCLE_WORK_KINDS:
                self._lifecycle_refuse(t, 'p', 'R4', 'aig:work takes one of aig:DraftWork, aig:AdjudicateWork, '
                                       'aig:ClaimCheckWork, aig:MechanicalCheckWork, aig:AuditPassWork')
        listed = self.values(step, LIFECYCLE_CHECK)
        for t in listed:
            if isinstance(t.object, Literal):
                self._lifecycle_refuse(t, 'p', 'R6', 'aig:check names a check individual, not a literal')
        if listed and not any(t.object == LIFECYCLE_MECHANICAL_CHECK_WORK for t in work):
            self._lifecycle_refuse(listed[0], 'p', 'R4', 'the step lists aig:check values and no '
                                   'aig:MechanicalCheckWork among its aig:work')
        # R5: the model.
        self._check_text_values(step, LIFECYCLE_MODEL, 'R5', 'aig:model')

    def _check_terms(self, t):
        for term in (t.subject, t.predicate, t.object):
            if not isinstance(term, NamedNode):
                continue
            if term.value.startswith(REC) and term.value not in recognition.TERMS:
                self.refuse(t, 's' if term == t.subject else 'p' if term == t.predicate else 'o', short(term),
                            'not a term of the recognition vocabulary (REQ-02). Fixed parsers interpret only the '
                            'terms it defines; see semantics/recognition.py.')
            elif (term.value.startswith(OWL) and term.value not in _RL_OWL
                  and term not in (SAME_AS, HAS_KEY, FUNCTIONAL, INVERSE_FUNCTIONAL)
                  and term not in (MIN_CARD, CARD, QCARD, MIN_QCARD)):
                self.refuse(t, 's' if term == t.subject else 'p' if term == t.predicate else 'o', short(term),
                            'outside OWL 2 RL: Memory materializes OWL 2 RL entailments only (REQ-09), and this '
                            'construct has no OWL 2 RL rule.')

    def _check_equality(self, t):
        if t.predicate == SAME_AS:
            self.refuse(t, 'p', 'owl:sameAs', f'an equality construct. {_EQUALITY}')
        for focus, term in (('s', t.subject), ('o', t.object)):
            if term == SAME_AS:
                self.refuse(t, focus, 'owl:sameAs', f'an equality construct: a profile statement that names '
                            f'owl:sameAs (as a subproperty or equivalent property, an inverse, a chain\'s '
                            f'target or a restriction\'s property) would have inference store owl:sameAs '
                            f'statements. {_EQUALITY}')
        if t.predicate == HAS_KEY:
            self.refuse(t, 'p', 'owl:hasKey', f'an equality construct: two individuals sharing a key would be '
                        f'concluded the same. {_EQUALITY} To report such a case instead, write a SHACL shape.')
        elif t.predicate == RDF_TYPE and t.object == FUNCTIONAL:
            self.refuse(t, 'o', 'owl:FunctionalProperty', f'an equality construct: two values of the property '
                        f'would be concluded the same. {_EQUALITY} {_SHACL_AT_MOST}')
        elif t.predicate == RDF_TYPE and t.object == INVERSE_FUNCTIONAL:
            self.refuse(t, 'o', 'owl:InverseFunctionalProperty', f'an equality construct: two subjects sharing a '
                        f'value would be concluded the same. {_EQUALITY} To report two subjects sharing a value, '
                        f'write a SHACL shape (sh:inversePath with sh:maxCount 1).')

    def _check_cardinality(self, t):
        if t.predicate in (MIN_CARD, CARD, QCARD, MIN_QCARD):
            self.refuse(t, 'p', short(t.predicate), f'outside OWL 2 RL. {_SHACL_MUST}')
        elif t.predicate in (MAX_CARD, MAX_QCARD):
            n = _integer(t.object)
            if n == 1:
                self.refuse(t, 'p', f'{short(t.predicate)} 1', f'an equality construct: a maximum of one value '
                            f'concludes that two values are the same. {_EQUALITY} {_SHACL_AT_MOST}')
            elif n != 0:
                self.refuse(t, 'p', f'{short(t.predicate)} {t.object.value if isinstance(t.object, Literal) else ""}'
                            .strip(), f'outside OWL 2 RL, which admits a maximum cardinality of 0 only (1 being an '
                            f'equality construct). {_SHACL_AT_MOST}')

    def _check_positions(self, t):
        p = t.predicate
        if p == SUBCLASS_OF:
            self.sub(t.subject, t)
            self.sup(t.object, t)
        elif p == EQUIVALENT_CLASS:
            self.equiv(t.subject, t)
            self.equiv(t.object, t)
        elif p == DISJOINT_WITH:
            self.sub(t.subject, t)
            self.sub(t.object, t)
        elif p == MEMBERS and any(x.predicate == RDF_TYPE and x.object == ALL_DISJOINT_CLASSES
                                  for x in self.by_subject.get(t.subject, ())):
            for member in self.list_items(t.object):
                self.sub(member, t)
        elif p in (DOMAIN, RANGE):
            self.sup(t.object, t)
        elif p == RDF_TYPE and self._is_expression(t.object):
            self.sup(t.object, t)
        elif isinstance(t.subject, NamedNode) and p in (INTERSECTION, UNION, COMPLEMENT, ONE_OF):
            # A named class defined by a constructor is equivalent to it.
            self.equiv(t.subject, t, defining=True)

    def _is_expression(self, node) -> bool:
        return any(x.predicate in (ON_PROPERTY, INTERSECTION, UNION, COMPLEMENT, ONE_OF)
                   for x in self.by_subject.get(node, ()))

    def _restriction(self, node):
        """(the triple carrying its kind, the kind) for a restriction —
        any node with owl:onProperty (I-25) — else None."""
        if self.value(node, ON_PROPERTY) is None:
            return None
        for predicate in (SOME, ALL, HAS_VALUE, MAX_CARD, MAX_QCARD, MIN_CARD, CARD, QCARD, MIN_QCARD):
            found = self.value(node, predicate)
            if found is not None:
                return found, predicate
        return self.value(node, ON_PROPERTY), None

    def _named(self, node, position, origin):
        if node == THING and position in ('sub', 'super', 'equiv'):
            side = {'sub': 'subclass', 'super': 'superclass', 'equiv': 'equivalence'}[position]
            self.refuse(origin, 'o' if origin.object == THING else 's', 'owl:Thing',
                        f'OWL 2 RL does not admit owl:Thing on the {side} side.')

    def sub(self, node, origin):
        if isinstance(node, Literal):
            return
        r = self._restriction(node)
        if r is not None:
            triple, kind = r
            if kind == SOME:
                filler = triple.object
                if filler != THING:
                    self.sub(filler, triple)
            elif kind == HAS_VALUE:
                pass
            elif kind == ALL:
                self.refuse(triple, 'p', 'owl:allValuesFrom on the subclass side',
                            'outside OWL 2 RL: owl:allValuesFrom is admitted only on the superclass side of '
                            'rdfs:subClassOf.')
            elif kind in (MAX_CARD, MAX_QCARD):
                self.refuse(triple, 'p', f'{short(kind)} on the subclass side',
                            f'outside OWL 2 RL: a maximum cardinality is admitted only on the superclass side. '
                            f'{_SHACL_AT_MOST}')
            return
        for constructor in (INTERSECTION, UNION):
            found = self.value(node, constructor)
            if found is not None and isinstance(node, BlankNode):
                for member in self.list_items(found.object):
                    self.sub(member, found)
        found = self.value(node, COMPLEMENT)
        if found is not None and isinstance(node, BlankNode):
            self.refuse(found, 'p', 'owl:complementOf on the subclass side',
                        'outside OWL 2 RL: owl:complementOf is admitted only on the superclass side.')
        if isinstance(node, NamedNode):
            self._named(node, 'sub', origin)

    def sup(self, node, origin):
        if isinstance(node, Literal):
            return
        r = self._restriction(node)
        if r is not None:
            triple, kind = r
            if kind == SOME:
                self.refuse(triple, 'p', 'owl:someValuesFrom on the superclass side',
                            f'outside OWL 2 RL: owl:someValuesFrom is admitted only on the subclass side of '
                            f'rdfs:subClassOf. {_SHACL_MUST}')
            elif kind == ALL:
                self.sup(triple.object, triple)
            elif kind == MAX_QCARD:
                on_class = self.value(node, ON_CLASS)
                if on_class is not None and on_class.object != THING:
                    self.sub(on_class.object, on_class)
            return
        found = self.value(node, INTERSECTION)
        if found is not None and isinstance(node, BlankNode):
            for member in self.list_items(found.object):
                self.sup(member, found)
        found = self.value(node, COMPLEMENT)
        if found is not None and isinstance(node, BlankNode):
            self.sub(found.object, found)
        for constructor, name in ((UNION, 'owl:unionOf'), (ONE_OF, 'owl:oneOf')):
            found = self.value(node, constructor)
            if found is not None and isinstance(node, BlankNode):
                self.refuse(found, 'p', f'{name} on the superclass side',
                            f'outside OWL 2 RL: {name} is admitted only on the subclass side.')
        if isinstance(node, NamedNode):
            self._named(node, 'super', origin)

    def equiv(self, node, origin, defining=False):
        if isinstance(node, Literal):
            return
        r = self._restriction(node)
        if r is not None:
            triple, kind = r
            if kind == SOME:
                self.refuse(triple, 'p', 'owl:someValuesFrom in an equivalence',
                            f'outside OWL 2 RL: an equivalence holds in both directions, and owl:someValuesFrom is '
                            f'admitted only on the subclass side. {_SHACL_MUST}')
            elif kind == ALL:
                self.refuse(triple, 'p', 'owl:allValuesFrom in an equivalence',
                            'outside OWL 2 RL: an equivalence holds in both directions, and owl:allValuesFrom is '
                            'admitted only on the superclass side.')
            return
        if isinstance(node, BlankNode) or defining:
            found = self.value(node, INTERSECTION)
            if found is not None:
                for member in self.list_items(found.object):
                    self.equiv(member, found)
            for constructor, name in ((UNION, 'owl:unionOf'), (COMPLEMENT, 'owl:complementOf'),
                                      (ONE_OF, 'owl:oneOf')):
                found = self.value(node, constructor)
                if found is not None:
                    self.refuse(found, 'p', f'{name} in an equivalence',
                                f'outside OWL 2 RL: an equivalence holds in both directions, and {name} is '
                                f'admitted on one side of rdfs:subClassOf only.')
        if isinstance(node, NamedNode) and not defining:
            self._named(node, 'equiv', origin)


def _integer(term):
    if isinstance(term, Literal):
        try:
            return int(term.value)
        except ValueError:
            return None
    return None
