"""What derivation produces, and the registry of what produces it
(Ontology Profile REQ-06, REQ-07).

A **source** is one of derivation's inputs, followed by key: V6's extraction
records (``ExtractionSource``, keyed by artifact) are the first; Core's
document metadata registers as another. Each source reports a stamp per key
(``poll``); the driver derives a key whose stamp differs from the one it
last derived under, and removes what a key derived once the key is gone.
That comparison is both how a new extraction is followed and how Memory
catches up after downtime (REQ-07): the inputs themselves are read, so a
missed notification cannot leave a document underived.

A **document deriver** reads one document's current extraction and states
what the profile recognizes in it (Document Declarations, Specification
Semantics). ``ExtractionSource`` runs every registered document deriver on
each extraction it derives, and folds each deriver's ``context`` (what else
the deriver's output depends on, such as the document's type in Core) into
the stamp, so a change there re-derives the document too.

A **resolver** states what resolves *across* documents: a citation or a link
resolved against the documents currently derived. Resolvers run in every
derivation step over the whole parsed layer (``View``), so a change to one
document re-resolves every reference that passes through it in the same step
(REQ-07).

Every statement carries its source reference (Document Declarations REQ-07,
Specification Semantics REQ-06): the artifact's canonical id, the
extraction's source stamp and the line range, as V6 gives a library-file
unit (Corpus Indexing REQ-02); or, for what is read from Core, the artifact
and the Core field or link record.

The production registry is ``REGISTRY``. Tests build their own ``Registry``
and pass it to the driver.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from typing import Iterator, Optional, Protocol

from extraction.models import OUTCOME_EXTRACTED, ExtractionRecord


@dataclass(frozen=True)
class SourceReference:
    artifact_id: str
    updated_at: Optional[datetime] = None
    sha256: Optional[str] = None
    line_start: Optional[int] = None
    line_end: Optional[int] = None
    core_record: Optional[str] = None
    # The record form (Record Graph REQ-08): what a statement read from a
    # record names. ``owner`` is ``core`` or ``memory``; ``record_class`` and
    # ``record_id`` name the record the owner's direct read returns, and
    # ``record_field`` the field or link record in it (``parent_id``,
    # ``comments[<id>]``) the statement was read from. A document's reference
    # leaves all four unset.
    owner: Optional[str] = None
    record_class: Optional[str] = None
    record_id: Optional[str] = None
    record_field: Optional[str] = None

    def key(self) -> str:
        key = [self.artifact_id, self.updated_at.isoformat() if self.updated_at else None, self.sha256,
               self.line_start, self.line_end, self.core_record]
        if self.owner is not None:
            key += [self.owner, self.record_class, self.record_id, self.record_field]
        return json.dumps(key)


def record_reference(owner: str, record_class: str, record_id: str, record_field: str) -> SourceReference:
    """A statement read from a record: its owner, the record's class and
    identifier, and the field or link record read. ``core_record`` carries the
    same four as one string, so every query that returns a reference's Core
    record shows it."""
    return SourceReference('', core_record=f'{owner}:{record_class}:{record_id}#{record_field}', owner=owner,
                           record_class=record_class, record_id=record_id, record_field=record_field)


@dataclass(frozen=True)
class Statement:
    subject: object
    predicate: object
    object: object
    source: SourceReference


@dataclass(frozen=True)
class Diagnostic:
    """A deriver's diagnostic. ``level`` is a SHACL severity
    (``vocabulary.SH_VIOLATION`` for an error, ``SH_WARNING`` for a
    warning)."""
    code: str
    level: object
    message: str
    sources: tuple[SourceReference, ...]
    about: object = None
    identifier: Optional[str] = None


@dataclass
class Derivation:
    """What one key derives. ``internal`` statements are kept for resolvers
    and never served. ``stamp`` is the input stamp actually derived from,
    when the source read a newer input than its last poll reported."""
    statements: list[Statement] = field(default_factory=list)
    diagnostics: list[Diagnostic] = field(default_factory=list)
    internal: list[Statement] = field(default_factory=list)
    stamp: Optional[str] = None

    def extend(self, other: 'Derivation') -> None:
        self.statements.extend(other.statements)
        self.diagnostics.extend(other.diagnostics)
        self.internal.extend(other.internal)


@dataclass(frozen=True)
class Document:
    """An artifact's current extraction, as V6 recorded it (Artifact Text
    Extraction REQ-02). Derivation reads this, never the stored bytes."""
    artifact_id: str
    updated_at: datetime
    sha256: str
    text: str
    format: str
    original_filename: str


@dataclass(frozen=True)
class Poll:
    """A source's stamp for each key. ``complete``: every key is listed, so
    a derived key that is missing is gone."""
    stamps: dict
    complete: bool = True


class Source(Protocol):
    name: str

    def poll(self) -> Poll: ...

    def derive(self, key: str, profile) -> Optional[Derivation]:
        """What ``key`` derives now, or None when its input is gone."""


class DocumentDeriver(Protocol):
    name: str

    def derive(self, document: Document, profile) -> Derivation: ...

    def context(self, artifact_ids: list[str]) -> dict[str, str]:
        """What else this deriver's output for each artifact depends on, as
        a string that changes when it does."""


class Resolver(Protocol):
    name: str

    def resolve(self, view: 'View', profile) -> Derivation: ...


class View:
    """The parsed layer as the current step leaves it: every statement the
    sources derived, and their internal statements, each with its source
    reference. Resolvers read this, never the inferred layer, so what they
    resolve depends only on the inputs (REQ-06)."""

    def __init__(self, graphs):
        self._graphs = graphs

    def statements(self, predicate=None, *, internal: bool = False) -> Iterator[Statement]:
        for record in self._graphs.values():
            if record.kind != 'data' or (record.layer == 'internal') != internal or len(record.sources) != 1:
                continue
            for t in record.triples:
                if predicate is None or t.predicate == predicate:
                    yield Statement(t.subject, t.predicate, t.object, record.sources[0])


class Registry:
    def __init__(self):
        self.document_derivers: list[DocumentDeriver] = []
        self.resolvers: list[Resolver] = []
        self.sources: list[Source] = [ExtractionSource(self)]

    def register_source(self, source: Source) -> None:
        self.sources.append(source)

    def register_document_deriver(self, deriver: DocumentDeriver) -> None:
        self.document_derivers.append(deriver)

    def register_resolver(self, resolver: Resolver) -> None:
        self.resolvers.append(resolver)


class ExtractionSource:
    """V6's extraction records (Artifact Text Extraction REQ-02, REQ-03),
    keyed by artifact. A record is derived when it is new or its source
    stamp or outcome changed, that is, when V6 records a new current
    extraction; what the artifact's previous extraction derived is replaced
    (REQ-07). A failed extraction derives nothing. The records are read,
    never written (REQ-06)."""

    name = 'extraction'

    def __init__(self, registry: Registry):
        self.registry = registry

    def _contexts(self, ids: list[str]) -> list[tuple[str, dict]]:
        out = []
        for deriver in self.registry.document_derivers:
            context = getattr(deriver, 'context', None)
            out.append((deriver.name, context(ids) if context else {}))
        return out

    @staticmethod
    def _stamp(artifact_id, updated_at, sha256, outcome, contexts) -> str:
        derivers = ';'.join(f'{name}={ctx.get(artifact_id, "")}' for name, ctx in contexts)
        return f'{updated_at.isoformat()}|{sha256 or ""}|{outcome}|{derivers}'

    def poll(self) -> Poll:
        rows = [(str(a), u, s, o) for a, u, s, o in ExtractionRecord.objects.values_list(
            'artifact_id', 'source_updated_at', 'source_sha256', 'outcome')]
        contexts = self._contexts([row[0] for row in rows])
        return Poll({a: self._stamp(a, u, s, o, contexts) for a, u, s, o in rows}, complete=True)

    def derive(self, key: str, profile) -> Optional[Derivation]:
        record = ExtractionRecord.objects.filter(artifact_id=key).first()
        if record is None:
            return None
        stamp = self._stamp(key, record.source_updated_at, record.source_sha256, record.outcome,
                            self._contexts([key]))
        derivation = Derivation(stamp=stamp)
        if record.outcome != OUTCOME_EXTRACTED:
            return derivation
        document = Document(artifact_id=key, updated_at=record.source_updated_at, sha256=record.source_sha256,
                            text=record.text or '', format=record.format or '',
                            original_filename=record.original_filename)
        for deriver in self.registry.document_derivers:
            derivation.extend(deriver.derive(document, profile))
        return derivation


REGISTRY = Registry()
