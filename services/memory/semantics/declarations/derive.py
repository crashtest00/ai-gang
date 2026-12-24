"""What Document Declarations derives (REQ-01 to REQ-04, REQ-06 to REQ-08).

Three registrations in the derivation driver's registry
(``semantics/derivation.py``):

``DeclarationDeriver`` (a document deriver)
    For a document Core types, the identifier, title and target version its
    extraction declares, each with the line it was read from. An untyped
    document derives nothing (REQ-03). An extraction Core's record has
    outrun, a replaced file's old text, derives nothing either, so its old
    declarations are withheld until the new extraction is derived (REQ-01).
    Its ``context`` is the document's type and whether its extraction is
    current, so the driver re-derives the document when either changes.

``CoreMetadataSource`` (a source)
    What is read from Core, keyed by artifact: a typed document's class
    memberships and ``dcterms:type`` link, the ``supersedes`` links it holds
    (REQ-04, REQ-08); one key for Core's table of types, a ``skos:Concept``
    for each row; and one key for the library, the count of files Core has
    no type for (REQ-03). It does not depend on any extraction: a file whose
    extraction failed is counted, and an untyped end of a link is a node
    named by its canonical id.

``DuplicateIdentifierResolver`` (a resolver)
    Two artifacts declaring one identifier: both stay recorded, each is
    marked ambiguous, and one ``duplicate-document-id`` diagnostic names
    them (REQ-06). It chooses neither.

Source references (REQ-07): a declaration's names the artifact, the
extraction's stamp and the header line. A statement read from Core names
the artifact and the Core field or link record (``artifact.document_type``,
``artifact_supersession:<link id>``); a type row's, which belongs to no
artifact, names the row (``document_type:<name>``) with an empty artifact id,
and the library count's names ``artifact library``.
"""

from __future__ import annotations

from collections import defaultdict
from typing import Optional
from urllib.parse import quote

from pyoxigraph import Literal, NamedNode

from extraction.models import ExtractionRecord
from ..derivation import (Derivation, Diagnostic, Document, Poll, SourceReference, Statement, View)
from ..vocabulary import AIG, RDF_TYPE, SH_VIOLATION, XSD_INTEGER, aig, digest
from . import header
from .core import ArtifactMeta, CoreMetadata, DocumentType

DCTERMS_TYPE = NamedNode('http://purl.org/dc/terms/type')
SKOS = 'http://www.w3.org/2004/02/skos/core#'
SKOS_CONCEPT = NamedNode(SKOS + 'Concept')
SKOS_PREF_LABEL = NamedNode(SKOS + 'prefLabel')
SKOS_IN_SCHEME = NamedNode(SKOS + 'inScheme')

DOCUMENT = aig('Document')
DOCUMENT_TYPES = aig('documentTypes')
DOCUMENT_IDENTIFIER = aig('documentIdentifier')
TITLE = aig('title')
TARGET_VERSION = aig('targetVersion')
SUPERSEDES = aig('supersedes')
LIBRARY = aig('library')
LIBRARY_CLASS = aig('Library')
UNTYPED_DOCUMENT_COUNT = aig('untypedDocumentCount')
AMBIGUOUS_IDENTIFIER = aig('ambiguousIdentifier')

TYPES_KEY = 'document-types'
LIBRARY_KEY = 'library'
DUPLICATE_ID = 'duplicate-document-id'

TYPE_FIELD = 'artifact.document_type'


def artifact_node(artifact_id: str) -> NamedNode:
    """A document, typed or not, is the artifact it was read from."""
    return NamedNode(f'urn:vertair:artifact:{artifact_id}')


def concept_node(type_name: str) -> NamedNode:
    """The ``skos:Concept`` for a row of Core's type table."""
    return NamedNode('urn:vertair:documentType:' + quote(type_name, safe=''))


# --- the document deriver -----------------------------------------------------

def _outrun(meta: Optional[ArtifactMeta], extracted_at) -> bool:
    """Core's record is newer than the extraction: the extraction is not
    current (Artifact Text Extraction REQ-03). A record Memory read as older
    than the extraction only means a notification has not been read yet."""
    return meta is not None and extracted_at is not None and meta.updated_at > extracted_at


class DeclarationDeriver:
    name = 'declarations'

    def __init__(self, core: CoreMetadata):
        self.core = core

    def context(self, artifact_ids: list[str]) -> dict[str, str]:
        self.core.ensure_loaded()
        stamps = {str(a): s for a, s in ExtractionRecord.objects.filter(artifact_id__in=artifact_ids)
                  .values_list('artifact_id', 'source_updated_at')}
        out = {}
        for artifact_id in artifact_ids:
            meta = self.core.artifact(artifact_id)
            state = 'stale' if _outrun(meta, stamps.get(artifact_id)) else 'current'
            out[artifact_id] = f'{(meta.document_type if meta else None) or ""}|{state}'
        return out

    def derive(self, document: Document, profile) -> Derivation:
        meta = self.core.artifact(document.artifact_id)
        out = Derivation()
        if meta is None or meta.document_type is None or _outrun(meta, document.updated_at):
            return out
        recognition = profile.recognition
        node = artifact_node(document.artifact_id)
        declared = header.read(document.text)

        def add(predicate, found):
            if found is not None:
                out.statements.append(Statement(node, predicate, Literal(found.value), SourceReference(
                    document.artifact_id, document.updated_at, document.sha256, found.line, found.line)))

        def field(name):
            return declared.fields.get(name) if name else None

        add(DOCUMENT_IDENTIFIER, field(recognition.identifier_field))
        add(TITLE, declared.heading if recognition.title_from_first_heading else field(recognition.title_field))
        add(TARGET_VERSION, field(recognition.target_version_field))
        return out


# --- Core's metadata as a source ----------------------------------------------

class CoreMetadataSource:
    name = 'core-metadata'

    def __init__(self, core: CoreMetadata):
        self.core = core

    @staticmethod
    def _stamp(meta: ArtifactMeta, types: dict[str, DocumentType]) -> str:
        row = types.get(meta.document_type) if meta.document_type else None
        return digest(meta.document_type or '', str(bool(row and row.is_specification)),
                      *[f'{link.id}>{link.other}' for link in meta.supersedes])

    def poll(self) -> Poll:
        self.core.ensure_loaded()
        types = self.core.types()
        stamps = {meta.artifact_id: self._stamp(meta, types) for meta in self.core.artifacts()
                  if meta.document_type or meta.supersedes}
        stamps[TYPES_KEY] = digest(*[f'{t.name}|{t.template}|{t.is_specification}' for t in
                                     sorted(types.values(), key=lambda t: t.name)])
        stamps[LIBRARY_KEY] = str(self.core.untyped_count())
        return Poll(stamps, complete=True)

    def derive(self, key: str, profile) -> Optional[Derivation]:
        if key == TYPES_KEY:
            return self._types()
        if key == LIBRARY_KEY:
            return self._library()
        meta = self.core.artifact(key)
        if meta is None or not (meta.document_type or meta.supersedes):
            return None
        types = self.core.types()
        out = Derivation(stamp=self._stamp(meta, types))
        node = artifact_node(key)
        if meta.document_type:
            ref = SourceReference(key, core_record=TYPE_FIELD)
            out.statements.append(Statement(node, RDF_TYPE, DOCUMENT, ref))
            row = types.get(meta.document_type)
            specification = profile.recognition.specification_class
            if row is not None and row.is_specification and specification is not None:
                out.statements.append(Statement(node, RDF_TYPE, specification, SourceReference(
                    key, core_record=f'document_type:{row.name}.specificationType')))
            out.statements.append(Statement(node, DCTERMS_TYPE, concept_node(meta.document_type), ref))
        for link in meta.supersedes:
            out.statements.append(Statement(node, SUPERSEDES, artifact_node(link.other), SourceReference(
                key, core_record=f'artifact_supersession:{link.id}')))
        return out

    def _types(self) -> Derivation:
        out = Derivation()
        rows = sorted(self.core.types().values(), key=lambda t: t.name)
        out.stamp = digest(*[f'{t.name}|{t.template}|{t.is_specification}' for t in rows])
        for row in rows:
            ref = SourceReference('', core_record=f'document_type:{row.name}')
            concept = concept_node(row.name)
            out.statements += [Statement(concept, RDF_TYPE, SKOS_CONCEPT, ref),
                               Statement(concept, SKOS_PREF_LABEL, Literal(row.name), ref),
                               Statement(concept, SKOS_IN_SCHEME, DOCUMENT_TYPES, ref)]
        return out

    def _library(self) -> Derivation:
        count = self.core.untyped_count()
        ref = SourceReference('', core_record='artifact library')
        return Derivation(stamp=str(count), statements=[
            Statement(LIBRARY, RDF_TYPE, LIBRARY_CLASS, ref),
            Statement(LIBRARY, UNTYPED_DOCUMENT_COUNT, Literal(str(count), datatype=XSD_INTEGER), ref)])


# --- two artifacts, one identifier --------------------------------------------

class DuplicateIdentifierResolver:
    name = 'duplicate-identifiers'

    def resolve(self, view: View, profile) -> Derivation:
        by_identifier = defaultdict(list)
        for st in view.statements(DOCUMENT_IDENTIFIER):
            by_identifier[st.object.value].append(st)
        out = Derivation()
        for identifier, declarations in sorted(by_identifier.items()):
            subjects = sorted({st.subject.value.rsplit(':', 1)[1] for st in declarations})
            if len(subjects) < 2:
                continue
            for st in declarations:
                out.statements.append(Statement(st.subject, AMBIGUOUS_IDENTIFIER, st.object, st.source))
            out.diagnostics.append(Diagnostic(
                code=DUPLICATE_ID, level=SH_VIOLATION,
                message=f'Artifacts {" and ".join(subjects)} declare the same document identifier {identifier}.',
                sources=tuple(st.source for st in declarations), identifier=identifier))
        return out
