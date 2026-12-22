"""
Automatic Collaboration REQ-02 condition 3: Core's recognition of comment
threads agrees with the comment-threads module on the skill's fixtures F1 to
F8. The fixtures' bytes and the module's results on them are committed in
``tests/fixtures/automatic_collaboration/``; the conformance folder's
``automatic-collaboration.test.js`` fails when either is not what the module's
oracle produces, so this test cannot pass against a stale copy.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from library import threads
from workitems import registry

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'automatic_collaboration'
NAMES = [f'F{i}' for i in range(1, 9)]
ORACLE = json.loads((FIXTURES / 'oracle_results.json').read_text())


def fixture_text(name: str) -> str:
    return (FIXTURES / f'{name}.md').read_bytes().decode('utf-8')


@pytest.mark.parametrize('name', NAMES)
def test_core_reads_the_threads_the_module_reads(name):
    expected = ORACLE[name]['threads']
    found = [{'id': t.id, 'ordinal': t.ordinal, 'status': t.status, 'authors': list(t.authors)}
             for t in threads.parse_threads(fixture_text(name))]
    assert found == expected


def test_the_crlf_fixture_holds_no_thread_in_the_module_and_none_in_core():
    assert ORACLE['F7'] == {'crlf': True, 'threads': []}
    assert b'\r\n' in (FIXTURES / 'F7.md').read_bytes()
    assert threads.parse_threads(fixture_text('F7')) == []


def test_every_fixture_is_covered_and_the_set_is_the_modules_f1_to_f8():
    assert sorted(ORACLE) == sorted(NAMES)
    assert sorted(p.stem for p in FIXTURES.glob('F*.md')) == sorted(NAMES)


@pytest.fixture
def catalog():
    registry.load()
    assert registry.get_agent('refinement-agent') and registry.get_agent('backend-agent')


def test_a_waiting_thread_is_open_with_a_persons_last_message(catalog):
    f1 = threads.parse_threads(fixture_text('F1'))
    # a1 is open and its last author `agent-a:s-0` names no catalog agent, so it is a person's
    assert [(t.id, threads.is_waiting(t)) for t in f1] == [('a1', True), ('b2', False)]
    assert threads.is_agent_author('backend-agent:s1') and not threads.is_agent_author('agent-a:s-0')
    assert not threads.is_agent_author('backend-agent') and not threads.is_agent_author(':s1')


def test_a_thread_with_no_message_is_not_waiting():
    doc = '[💬](#md-thread-e1)\n\n<!--\n@thread e1\n@status open\n\n-->\n'
    (empty,) = threads.parse_threads(doc)
    assert empty.authors == () and not threads.is_waiting(empty)
