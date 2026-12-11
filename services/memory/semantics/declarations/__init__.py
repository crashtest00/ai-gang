"""Document Declarations, Memory's half (strategy/v7.0/features/
document-declarations.md): what a stored document is, read from Core's
metadata and from the header the document itself declares.

    core.py     Core's artifact records and valid-types table, as Memory
                last read them: catch-up at start, then notifications
    header.py   a document's header table and title, read from V6's extracted
                text
    derive.py   the three registrations: the document deriver (declarations),
                the source of Core's metadata (type, supersession, the type
                concepts, the untyped count) and the duplicate-identifier
                resolver
    events.py   the consumer of Core's metadata notifications

``register`` adds them to the derivation driver's registry; ``CORE`` is the
one cache of Core's metadata the production registry, ``run_semantics``'s
consumer and catch-up share.
"""

from .core import CoreMetadata
from .derive import CoreMetadataSource, DeclarationDeriver, DuplicateIdentifierResolver

CORE = CoreMetadata()


def register(registry, core: CoreMetadata = CORE) -> None:
    """Register Document Declarations' derivers on ``registry``, reading
    Core's metadata through ``core``."""
    registry.register_source(CoreMetadataSource(core))
    registry.register_document_deriver(DeclarationDeriver(core))
    registry.register_resolver(DuplicateIdentifierResolver())
