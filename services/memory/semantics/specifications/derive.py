"""What one document's text defines (Specification Semantics REQ-01 to
REQ-03, REQ-05 to REQ-07's document-local half).

``SpecificationDeriver`` is a document deriver. For each document Core types
(and whose extraction is current, as Document Declarations' deriver
decides) it states:

- each entity, a section or an item that defines a local identifier, with its
  type, title, local identifier, identity (``<document identifier>#<local>``),
  document, parent and line, each on a source reference naming the line;
- the repository paths each entity's own text names;
- the document's own declared path, and, for a document that declares no
  identifier, its canonical id as its identity;
- the diagnostics a document alone settles: ``duplicate-id`` and
  ``missing-document-id``.

What can be resolved only against other documents (citations and links) is
kept as internal statements, which ``resolve.SpecificationResolver`` resolves
over the whole parsed layer in every step. Internal statements are never
served; a rebuild derives the same ones.

An entity is the artifact's node plus ``#`` and its local identifier:
``urn:vertair:artifact:<id>#REQ-04``. The identity, not the node's name,
carries the document identifier, so a document whose identifier changes
keeps its nodes and changes its identities.
"""

from __future__ import annotations

import json

from pyoxigraph import Literal, NamedNode

from ..declarations import header
from ..declarations.derive import DeclarationDeriver, _outrun, artifact_node
from ..derivation import Derivation, Diagnostic, Document, SourceReference, Statement
from ..vocabulary import (RDF_TYPE, SEMANTICS, SH_VIOLATION, SH_WARNING, XSD_INTEGER, aig)
from .citations import scan
from .structure import Patterns, parse

SECTION, ITEM = aig('Section'), aig('Item')
TITLE, LOCAL_IDENTIFIER, IDENTITY = aig('title'), aig('localIdentifier'), aig('identity')
IN_DOCUMENT, PARENT, LINE, NAMES_PATH = aig('inDocument'), aig('parent'), aig('line'), aig('namesPath')
DECLARED_PATH = aig('declaredPath')

# Internal statements, for the resolver only (never served).
SPEC = SEMANTICS + 'spec:'
SPEC_FILE = NamedNode(SPEC + 'originalFilename')       # document -> its extraction's original filename
SPEC_CITATION = NamedNode(SPEC + 'citation')           # citing entity -> JSON record of one citation candidate
SPEC_ANCHOR = NamedNode(SPEC + 'anchor')               # heading -> its GitHub anchor
SPEC_HEADING_IN = NamedNode(SPEC + 'headingIn')        # heading -> its document

DUPLICATE_ID = 'duplicate-id'
MISSING_DOCUMENT_ID = 'missing-document-id'


def entity_node(artifact_id: str, local: str) -> NamedNode:
    return NamedNode(f'urn:vertair:artifact:{artifact_id}#{local}')


def heading_node(artifact_id: str, line: int) -> NamedNode:
    """A heading that defines no identifier is not an entity; its anchor still
    resolves, to nothing."""
    return NamedNode(f'{SPEC}heading:{artifact_id}:{line}')


class SpecificationDeriver:
    name = 'specifications'

    def __init__(self, core):
        self.core = core
        self._scope = DeclarationDeriver(core)

    def context(self, artifact_ids: list[str]) -> dict[str, str]:
        """What this deriver's output depends on besides the text: whether
        Core types the document and its extraction is current, as Document
        Declarations reads it."""
        return self._scope.context(artifact_ids)

    def derive(self, document: Document, profile) -> Derivation:
        meta = self.core.artifact(document.artifact_id)
        out = Derivation()
        if meta is None or meta.document_type is None or _outrun(meta, document.updated_at):
            return out
        recognition = profile.recognition
        artifact = document.artifact_id
        doc = artifact_node(artifact)

        def ref(line: int) -> SourceReference:
            return SourceReference(artifact, document.updated_at, document.sha256, line, line)

        def state(subject, predicate, value, line):
            out.statements.append(Statement(subject, predicate, value, ref(line)))

        declared = header.read(document.text)
        found = declared.fields.get(recognition.identifier_field) if recognition.identifier_field else None
        key = found.value if found else artifact
        state(doc, LINE, Literal('1', datatype=XSD_INTEGER), 1)
        if found is None:
            state(doc, IDENTITY, Literal(artifact), 1)
            out.diagnostics.append(Diagnostic(
                code=MISSING_DOCUMENT_ID, level=SH_WARNING, about=doc, sources=(ref(1),),
                message='The document declares no document identifier, so its entities are identified by its '
                        'artifact id.'))
        path = declared.fields.get(recognition.path_field) if recognition.path_field else None
        if path is not None:
            state(doc, DECLARED_PATH, Literal(path.value), path.line)
        out.internal.append(Statement(doc, SPEC_FILE, Literal(document.original_filename or ''), ref(1)))

        patterns = Patterns(recognition.local_identifier_patterns, recognition.section_number_sign)
        structure = parse(document.text, patterns)
        nodes = [entity_node(artifact, e.local) for e in structure.entities]
        for entity, node in zip(structure.entities, nodes):
            state(node, RDF_TYPE, SECTION if entity.kind == 'section' else ITEM, entity.line)
            state(node, LOCAL_IDENTIFIER, Literal(entity.local), entity.line)
            state(node, IDENTITY, Literal(f'{key}#{entity.local}'), entity.line)
            state(node, IN_DOCUMENT, doc, entity.line)
            state(node, PARENT, nodes[entity.parent] if entity.parent is not None else doc, entity.line)
            state(node, LINE, Literal(str(entity.line), datatype=XSD_INTEGER), entity.line)
            if entity.title:
                state(node, TITLE, Literal(entity.title), entity.line)
        defined: dict[str, list[int]] = {}
        for entity in structure.entities:
            defined.setdefault(entity.local, []).append(entity.line)
        for local, lines in sorted(defined.items()):
            if len(lines) > 1:
                out.diagnostics.append(Diagnostic(
                    code=DUPLICATE_ID, level=SH_VIOLATION, about=entity_node(artifact, local), identifier=local,
                    sources=tuple(ref(line) for line in lines),
                    message=f'{local} is defined on lines {", ".join(map(str, lines))} of the same document.'))
        for line, anchor, index in structure.anchors:
            heading = nodes[index] if index is not None else heading_node(artifact, line)
            out.internal.append(Statement(heading, SPEC_ANCHOR, Literal(anchor), ref(line)))
            out.internal.append(Statement(heading, SPEC_HEADING_IN, doc, ref(line)))

        candidates = scan(structure, patterns, recognition.repository_path_pattern, recognition.citation_forms)

        def owner(index):
            return nodes[index] if index is not None else doc

        for line, index, record in candidates.citations:
            out.internal.append(Statement(owner(index), SPEC_CITATION,
                                          Literal(json.dumps(record, sort_keys=True)), ref(line)))
        for line, index, path_text in candidates.paths:
            state(owner(index), NAMES_PATH, Literal(path_text), line)
        return out
