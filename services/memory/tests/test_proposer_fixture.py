"""REQ-04's two fixture documents (tests/fixtures/proposal/), which gate G0's
proof proposes over: the entities the proof gives the model are the ones
Specification Semantics derives from the same text, so the proof's keep rule
judges a candidate against what production would hold."""

import json
from pathlib import Path

import pytest

from semantics import profile
from semantics.declarations import header
from semantics.specifications.structure import Patterns, parse

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'proposal'
MANIFEST = json.loads((FIXTURES / 'sources.json').read_text())
RECOGNITION = profile.load(profile.BUILT_IN).recognition
PATTERNS = Patterns(RECOGNITION.local_identifier_patterns, RECOGNITION.section_number_sign)


def test_the_fixture_is_two_documents():
    assert len(MANIFEST['sources']) == 2
    assert sorted(p.name for p in FIXTURES.glob('*.md')) == sorted(s['name'] for s in MANIFEST['sources'])


@pytest.mark.parametrize('source', MANIFEST['sources'], ids=lambda s: s['name'])
def test_each_documents_entities_are_the_ones_the_deriver_finds(source):
    text = (FIXTURES / source['name']).read_text()
    declared = header.read(text).fields[RECOGNITION.identifier_field].value
    assert declared == source['document_id']
    derived = [{'identity': f'{declared}#{e.local}', 'title': e.title} for e in parse(text, PATTERNS).entities]
    assert source['entities'] == derived


def test_the_documents_share_a_fact_a_proposal_can_quote_from_both():
    """The keep rule needs at least one candidate to keep (gate G0): the two
    documents state the same 90-day period, each in one line."""
    retention = (FIXTURES / 'retention.md').read_text()
    export = (FIXTURES / 'export.md').read_text()
    assert 'for 90 days after the session ends' in retention
    assert 'ended in the last 90 days' in export
