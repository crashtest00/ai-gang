"""Ontology Profile REQ-02's acceptance through Memory's fixed parsers.

"Take two test profiles that differ only in their recognition declarations,
such as a renamed identifier field and a different identifier pattern.
Confirm that they produce different derived statements from the same
corpus."

Each pair of test profiles is Vertair's built-in profile, copied, and the
same copy with one recognition declaration changed. The same small corpus is
derived under each by the production derivers: the registrations
``declarations.register`` and ``specifications.register`` make (the two calls
``SemanticsConfig.ready`` makes on ``derivation.REGISTRY``), the real driver
and store, and Core's metadata read over HTTP from track 3's ``MetaCore``
stub. No test deriver is involved.
"""

import shutil

import pytest

from semantics import declarations, driver, profile, specifications
from semantics.declarations.core import CoreMetadata
from semantics.derivation import Registry
from tests.semantics_support import close, record, select
from tests.test_semantics_declarations_support import _production_cache_is_fresh, meta_core  # noqa: F401 - fixtures

pytestmark = pytest.mark.django_db(transaction=True)

FEATURE = 'Feature Specification'

# Two documents, one carrying its identifier under Vertair's field name and
# one under another; each defines one requirement-style item and one
# rule-style item.
UNDER_DOCUMENT_ID = '''# Probe under Document ID

| Field | Value |
| --- | --- |
| Document ID | PROBE-ONE |
| Target version | 7.0 |

## REQ-01 — A requirement-style item

Text.

## RULE-01 — A rule-style item

Text.
'''

UNDER_DOC_REF = '''# Probe under Doc Ref

| Field | Value |
| --- | --- |
| Doc Ref | PROBE-TWO |
| Target version | 7.0 |

## REQ-02 — Another requirement-style item

Text.
'''

BUILT_IN_LOCAL_IDENTIFIERS = '''    rec:localIdentifier "REQ-[0-9]+[A-Za-z]?" ,
                        "GOAL-[0-9]+[A-Za-z]?" ,
                        "SUCCESS-[0-9]+[A-Za-z]?" ,
                        "AC-[0-9]+[A-Za-z]?" ,
                        "OQ-[0-9]+[A-Za-z]?" ,
                        "INV-[0-9]+[A-Za-z]?" ;'''


def _profile(directory, *replacements):
    """A copy of the built-in profile, with ``replacements`` (old, new) made
    in its recognition file only."""
    shutil.copytree(profile.BUILT_IN, directory)
    path = directory / 'recognition.ttl'
    text = path.read_text()
    for old, new in replacements:
        assert text.count(old) == 1, old
        text = text.replace(old, new)
    path.write_text(text)
    for other in sorted(profile.BUILT_IN.glob('*.ttl')):
        if other.name != 'recognition.ttl':
            assert (directory / other.name).read_bytes() == other.read_bytes()
    profile.load(directory)   # loads whole
    return directory


def _derive(store_path, profile_dir):
    """Derive the corpus under ``profile_dir`` as memory-semantics does, and
    return every (artifact, predicate local name, value) the two questions
    below read."""
    cache = CoreMetadata()
    registry = Registry()
    declarations.register(registry, cache)
    specifications.register(registry, cache)
    cache.catch_up()
    semantics = driver.open_store(store_path, profile_dir, registry)
    try:
        while semantics.step().get('derived'):
            pass
        identifiers = {(r['doc'], r['v']) for r in select(semantics.store, '''
            PREFIX aig: <urn:vertair:ontology:>
            SELECT ?doc ?v WHERE { ?doc aig:documentIdentifier ?v }''')}
        locals_ = {(r['doc'], r['v']) for r in select(semantics.store, '''
            PREFIX aig: <urn:vertair:ontology:>
            SELECT ?doc ?v WHERE { ?e aig:inDocument ?doc ; aig:localIdentifier ?v }''')}
        return identifiers, locals_
    finally:
        close(semantics)


@pytest.fixture
def corpus(meta_core):
    one = meta_core.upload(FEATURE)
    record(one, UNDER_DOCUMENT_ID, filename='under-document-id.md')
    two = meta_core.upload(FEATURE)
    record(two, UNDER_DOC_REF, filename='under-doc-ref.md')
    return f'urn:vertair:artifact:{one}', f'urn:vertair:artifact:{two}'


def test_a_renamed_identifier_field_records_the_identifier_only_under_the_field_it_names(tmp_path, corpus):
    one, two = corpus
    built_in = _profile(tmp_path / 'built-in')
    renamed = _profile(tmp_path / 'renamed', ('rec:identifierField "Document ID"', 'rec:identifierField "Doc Ref"'))

    identifiers, _ = _derive(tmp_path / 'store-built-in', built_in)
    renamed_identifiers, _ = _derive(tmp_path / 'store-renamed', renamed)

    assert identifiers == {(one, 'PROBE-ONE')}
    assert renamed_identifiers == {(two, 'PROBE-TWO')}


def test_a_different_local_identifier_pattern_recognizes_entities_only_under_the_pattern_it_names(tmp_path, corpus):
    one, two = corpus
    built_in = _profile(tmp_path / 'built-in')
    rules = _profile(tmp_path / 'rules', (BUILT_IN_LOCAL_IDENTIFIERS, '    rec:localIdentifier "RULE-[0-9]+" ;'))

    _, built_in_locals = _derive(tmp_path / 'store-built-in', built_in)
    _, rule_locals = _derive(tmp_path / 'store-rules', rules)

    assert built_in_locals == {(one, 'REQ-01'), (two, 'REQ-02')}
    assert rule_locals == {(one, 'RULE-01')}
