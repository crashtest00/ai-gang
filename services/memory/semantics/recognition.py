"""The recognition vocabulary (Ontology Profile REQ-02).

A profile says how each of its terms is found in a document by declaring a
``rec:Recognition`` node with the properties below, in Turtle. Memory's
fixed parsers interpret those declarations; a profile holds no code, and
these terms are the whole vocabulary: the loader refuses a profile that
uses any other term in this namespace (REQ-01).

    A profile declares            by
    ----------------------------  ----------------------------------------
    the document identifier       rec:identifierField "<header field>"
    a title                       rec:titleField "<header field>", or
                                  rec:titleSource rec:FirstLevelOneHeading
                                  (the first level-one heading outside a
                                  fenced code block)
    a target version              rec:targetVersionField "<header field>"
    the specification-document    rec:specificationClass <class>: the class
      class                       whose members are the documents Core types
                                  with a specification type
    a local identifier            rec:localIdentifier "<pattern>": a regular
                                  expression a heading's or list item's
                                  leading token must match in full; and
                                  rec:sectionNumberSign "§": a numbered
                                  heading's section number, with that sign,
                                  is a local identifier too
    a citation form               rec:citationForm rec:Qualified,
                                  rec:LinkIds, rec:Anchor or rec:Bare (the
                                  four kinds Specification Semantics REQ-04
                                  implements)
    a repository path             rec:repositoryPath "<pattern>": a regular
                                  expression for the paths an entity names
    the document's own path       rec:pathField "<header field>"

A pattern is a regular expression (Python's ``re`` syntax), data that the
fixed parsers match with, not code they run.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

from pyoxigraph import Literal, NamedNode

from .vocabulary import REC

RECOGNITION = NamedNode(REC + 'Recognition')
CITATION_FORM = NamedNode(REC + 'CitationForm')
FIRST_LEVEL_ONE_HEADING = NamedNode(REC + 'FirstLevelOneHeading')

IDENTIFIER_FIELD = NamedNode(REC + 'identifierField')
TITLE_FIELD = NamedNode(REC + 'titleField')
TITLE_SOURCE = NamedNode(REC + 'titleSource')
TARGET_VERSION_FIELD = NamedNode(REC + 'targetVersionField')
SPECIFICATION_CLASS = NamedNode(REC + 'specificationClass')
LOCAL_IDENTIFIER = NamedNode(REC + 'localIdentifier')
SECTION_NUMBER_SIGN = NamedNode(REC + 'sectionNumberSign')
CITATION_FORM_PROPERTY = NamedNode(REC + 'citationForm')
REPOSITORY_PATH = NamedNode(REC + 'repositoryPath')
PATH_FIELD = NamedNode(REC + 'pathField')

# The four citation forms, by the names Specification Semantics REQ-04 uses.
FORMS = {
    NamedNode(REC + 'Qualified'): 'qualified',
    NamedNode(REC + 'LinkIds'): 'link-ids',
    NamedNode(REC + 'Anchor'): 'anchor',
    NamedNode(REC + 'Bare'): 'bare',
}

_LITERAL_ONCE = {IDENTIFIER_FIELD, TITLE_FIELD, TARGET_VERSION_FIELD, SECTION_NUMBER_SIGN, REPOSITORY_PATH,
                 PATH_FIELD}
_PATTERNS = {LOCAL_IDENTIFIER, REPOSITORY_PATH}
PROPERTIES = _LITERAL_ONCE | {TITLE_SOURCE, SPECIFICATION_CLASS, LOCAL_IDENTIFIER, CITATION_FORM_PROPERTY}

# Every term the vocabulary defines. A profile that uses any other IRI in
# the rec: namespace is refused (REQ-01).
TERMS = frozenset(term.value for term in PROPERTIES | {RECOGNITION, CITATION_FORM, FIRST_LEVEL_ONE_HEADING}
                  | set(FORMS))


@dataclass(frozen=True)
class Recognition:
    """A profile's recognition declarations, as the fixed parsers read
    them. A value the profile does not declare is None (or empty)."""
    identifier_field: str | None = None
    title_field: str | None = None
    title_from_first_heading: bool = False
    target_version_field: str | None = None
    specification_class: NamedNode | None = None
    local_identifier_patterns: tuple[str, ...] = ()
    section_number_sign: str | None = None
    citation_forms: frozenset[str] = frozenset()
    repository_path_pattern: str | None = None
    path_field: str | None = None


class RecognitionProblem(Exception):
    def __init__(self, term: str, reason: str):
        super().__init__(reason)
        self.term = term
        self.reason = reason


def read(triples) -> tuple[Recognition, list[tuple[object, RecognitionProblem]]]:
    """The profile's ``Recognition`` and the problems found in its
    declarations, each with the triple it was found on."""
    problems: list[tuple[object, RecognitionProblem]] = []
    declaring = [t for t in triples if t.predicate in PROPERTIES]
    subjects = {t.subject for t in declaring}
    if len(subjects) > 1:
        extra = sorted(declaring, key=lambda t: str(t.subject))[-1]
        problems.append((extra, RecognitionProblem(
            _short(extra.predicate), 'the profile declares recognition on more than one node; one rec:Recognition '
            'node carries every declaration')))
        return Recognition(), problems
    values: dict = {}
    for t in declaring:
        values.setdefault(t.predicate, []).append(t)
    for predicate, found in values.items():
        if predicate in _LITERAL_ONCE and len(found) > 1:
            problems.append((found[1], RecognitionProblem(
                _short(predicate), f'{_short(predicate)} is declared {len(found)} times; it takes one value')))
        for t in found:
            literal_wanted = predicate in _LITERAL_ONCE or predicate == LOCAL_IDENTIFIER
            if literal_wanted and not isinstance(t.object, Literal):
                problems.append((t, RecognitionProblem(_short(predicate), f'{_short(predicate)} takes a literal')))
            elif predicate in _PATTERNS and isinstance(t.object, Literal):
                try:
                    re.compile(t.object.value)
                except re.error as err:
                    problems.append((t, RecognitionProblem(
                        _short(predicate), f'{_short(predicate)} is not a valid regular expression ({err})')))
            elif predicate == CITATION_FORM_PROPERTY and t.object not in FORMS:
                problems.append((t, RecognitionProblem(
                    _short(t.object), 'rec:citationForm names one of rec:Qualified, rec:LinkIds, rec:Anchor, '
                    'rec:Bare')))
            elif predicate == TITLE_SOURCE and t.object != FIRST_LEVEL_ONE_HEADING:
                problems.append((t, RecognitionProblem(
                    _short(t.object), 'rec:titleSource takes rec:FirstLevelOneHeading')))
            elif predicate == SPECIFICATION_CLASS and not isinstance(t.object, NamedNode):
                problems.append((t, RecognitionProblem(_short(predicate), 'rec:specificationClass names a class IRI')))
    if TITLE_FIELD in values and TITLE_SOURCE in values:
        problems.append((values[TITLE_SOURCE][0], RecognitionProblem(
            _short(TITLE_SOURCE), 'a title is declared both by a header field and by the first heading')))
    if problems:
        return Recognition(), problems

    def one(predicate):
        found = values.get(predicate)
        return found[0].object.value if found else None

    spec = values.get(SPECIFICATION_CLASS)
    return Recognition(
        identifier_field=one(IDENTIFIER_FIELD),
        title_field=one(TITLE_FIELD),
        title_from_first_heading=TITLE_SOURCE in values,
        target_version_field=one(TARGET_VERSION_FIELD),
        specification_class=spec[0].object if spec else None,
        local_identifier_patterns=tuple(sorted(t.object.value for t in values.get(LOCAL_IDENTIFIER, []))),
        section_number_sign=one(SECTION_NUMBER_SIGN),
        citation_forms=frozenset(FORMS[t.object] for t in values.get(CITATION_FORM_PROPERTY, [])),
        repository_path_pattern=one(REPOSITORY_PATH),
        path_field=one(PATH_FIELD),
    ), []


def _short(term: NamedNode) -> str:
    return 'rec:' + term.value[len(REC):] if term.value.startswith(REC) else str(term)
