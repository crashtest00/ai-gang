"""Specification Semantics (strategy/v7.0/features/specification-semantics.md):
what each stored document's text defines, cites and names.

    structure.py   entities, identity and the define-versus-mention rule,
                   the owner of each line, headings' anchors
    citations.py   the four citation forms and repository paths, as raw
                   candidates
    derive.py      the document deriver: entities, paths, declared path and
                   the diagnostics one document settles
    resolve.py     the resolver: citations and links resolved across
                   documents, their form, and the diagnostics that need
                   other documents

``register`` adds the deriver and the resolver to the derivation driver's
registry, reading Core's metadata through the same cache Document
Declarations uses.
"""

from ..declarations import CORE
from ..declarations.core import CoreMetadata
from .derive import SpecificationDeriver
from .resolve import SpecificationResolver


def register(registry, core: CoreMetadata = CORE) -> None:
    """Register Specification Semantics' deriver and resolver on ``registry``."""
    registry.register_document_deriver(SpecificationDeriver(core))
    registry.register_resolver(SpecificationResolver())
