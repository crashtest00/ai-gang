"""What resolves across documents (Specification Semantics REQ-04, REQ-07).

``SpecificationResolver`` runs in every derivation step over the whole parsed
layer, so a change to one document re-resolves every citation that passes
through it in the same step (Ontology Profile REQ-07).

A qualified citation's document part must match a known document
identifier (a document with none is known by its artifact's canonical id);
an unknown prefix is not a citation. A link is resolved by the document's
declared path first, then by a unique original filename on the current
extraction record (never Core's editable field, so a rebuild resolves
exactly as derivation did); otherwise it resolves to nothing and
``unresolved-link`` names every candidate.

A relation records its form on a node of its own: ``rdf:subject`` and
``rdf:object`` name its two ends and ``aig:citationForm`` one of the
recognition forms, so a query can say which form derived a relation.
"""

from __future__ import annotations

import json
import posixpath
from collections import defaultdict

from pyoxigraph import Literal, NamedNode

from ..derivation import Derivation, Diagnostic, SourceReference, Statement, View
from ..recognition import FORMS
from ..vocabulary import RDF_OBJECT, RDF_SUBJECT, SH_VIOLATION, SH_WARNING, aig, digest
from .derive import (DECLARED_PATH, IN_DOCUMENT, LOCAL_IDENTIFIER, SPEC_ANCHOR, SPEC_CITATION, SPEC_FILE,
                     SPEC_HEADING_IN)

CITES = aig('cites')
CITATION_FORM = aig('citationForm')
DOCUMENT_IDENTIFIER = aig('documentIdentifier')

UNRESOLVED_REFERENCE = 'unresolved-reference'
BROKEN_ANCHOR = 'broken-anchor'
UNRESOLVED_LINK = 'unresolved-link'

_FORM_NODE = {name: node for node, name in FORMS.items()}


def _normalize(path: str) -> str | None:
    path = posixpath.normpath(path.strip().lstrip('/'))
    return None if path.startswith('..') or path == '.' else path


class _Library:
    """The documents currently derived, as the resolver reads them."""

    def __init__(self, view: View):
        self.filename: dict[NamedNode, str] = {}
        self.identifier: dict[NamedNode, str] = {}
        self.declared_path: dict[NamedNode, str] = {}
        self.entities: dict[NamedNode, dict[str, list[NamedNode]]] = defaultdict(lambda: defaultdict(list))
        self.anchors: dict[NamedNode, dict[str, NamedNode]] = defaultdict(dict)
        for st in view.statements(SPEC_FILE, internal=True):
            self.filename[st.subject] = st.object.value
        for st in view.statements(DOCUMENT_IDENTIFIER):
            self.identifier.setdefault(st.subject, st.object.value)
        for st in view.statements(DECLARED_PATH):
            normalized = _normalize(st.object.value)
            if normalized:
                self.declared_path.setdefault(st.subject, normalized)
        local, document = {}, {}
        for st in view.statements(LOCAL_IDENTIFIER):
            local[st.subject] = st.object.value
        for st in view.statements(IN_DOCUMENT):
            document[st.subject] = st.object
        self.entity_nodes = set(local)
        for node, value in local.items():
            if node in document:
                self.entities[document[node]][value].append(node)
        heading_in = {st.subject: st.object for st in view.statements(SPEC_HEADING_IN, internal=True)}
        for st in view.statements(SPEC_ANCHOR, internal=True):
            if st.subject in heading_in:
                self.anchors[heading_in[st.subject]].setdefault(st.object.value, st.subject)
        self.by_key: dict[str, list[NamedNode]] = defaultdict(list)
        for doc in self.filename:
            self.by_key[self.identifier.get(doc) or doc.value.rsplit(':', 1)[1]].append(doc)

    def label(self, doc: NamedNode) -> str:
        return self.identifier.get(doc) or doc.value.rsplit(':', 1)[1]

    def link_target(self, citing: NamedNode, href: str):
        """(documents, candidates): the one document a link resolves to, else
        none and every candidate the link's file name matched."""
        if not href:
            return [citing], []
        own = self.declared_path.get(citing)
        if own is not None:
            resolved = _normalize(href) if href.startswith('/') else _normalize(posixpath.join(posixpath.dirname(own), href))
            matches = sorted((d for d, p in self.declared_path.items() if p == resolved), key=lambda d: d.value) \
                if resolved else []
            if len(matches) == 1:
                return matches, []
            if matches:
                return [], matches
        name = posixpath.basename(href)
        matches = sorted((d for d, f in self.filename.items() if f and posixpath.basename(f) == name),
                         key=lambda d: d.value)
        return (matches, []) if len(matches) == 1 else ([], matches)


class SpecificationResolver:
    name = 'specification-citations'

    def resolve(self, view: View, profile) -> Derivation:
        library = _Library(view)
        out = Derivation()
        seen: set = set()

        def cite(source, target, form: str, ref: SourceReference):
            if source == target or (source, target, form, ref) in seen:
                return
            seen.add((source, target, form, ref))
            relation = NamedNode('urn:aigang:citation:' + digest(source.value, target.value, form, ref.key()))
            out.statements += [Statement(source, CITES, target, ref),
                               Statement(relation, RDF_SUBJECT, source, ref),
                               Statement(relation, RDF_OBJECT, target, ref),
                               Statement(relation, CITATION_FORM, _FORM_NODE[form], ref)]

        def report(code, level, message, source, ref, identifier=None):
            out.diagnostics.append(Diagnostic(code=code, level=level, message=message, sources=(ref,),
                                              about=source, identifier=identifier))

        for st in sorted(view.statements(SPEC_CITATION, internal=True),
                         key=lambda s: (s.source.artifact_id, s.source.line_start or 0, s.object.value)):
            record, source, ref = json.loads(st.object.value), st.subject, st.source
            citing = NamedNode('urn:aigang:artifact:' + ref.artifact_id)
            if record['form'] == 'bare':
                for target in library.entities[citing].get(record['local'], ()):
                    cite(source, target, 'bare', ref)
            elif record['form'] == 'qualified':
                documents = library.by_key.get(record['document'], [])
                found = [t for d in documents for t in library.entities[d].get(record['local'], ())]
                for target in found:
                    cite(source, target, 'qualified', ref)
                if documents and not found:
                    report(UNRESOLVED_REFERENCE, SH_VIOLATION,
                           f'{record["document"]} has no section {record["local"]}.', source, ref, record['local'])
            else:
                self._link(library, record, source, citing, ref, cite, report)
        return out

    @staticmethod
    def _link(library, record, source, citing, ref, cite, report):
        href = record['href']
        documents, candidates = library.link_target(citing, href)
        if not documents:
            named = ', '.join(f'{library.label(d)} ({d.value.rsplit(":", 1)[1]})' for d in candidates)
            report(UNRESOLVED_LINK, SH_WARNING,
                   f'The link to {href} matches ' + (f'more than one document: {named}.' if candidates
                                                     else 'no document.'), source, ref)
            return
        for document in documents:
            for local in record['locals']:
                targets = library.entities[document].get(local, ())
                for target in targets:
                    cite(source, target, 'link-ids', ref)
                if not targets:
                    report(UNRESOLVED_REFERENCE, SH_WARNING, f'{href} has no section {local}.', source, ref, local)
            fragment = record.get('fragment')
            if fragment is not None:
                heading = library.anchors[document].get(fragment)
                if heading is None:
                    report(BROKEN_ANCHOR, SH_WARNING, f'{href} has no heading with the anchor #{fragment}.',
                           source, ref)
                elif heading in library.entity_nodes:
                    cite(source, heading, 'anchor', ref)
