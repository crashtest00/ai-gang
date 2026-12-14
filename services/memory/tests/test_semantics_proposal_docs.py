"""docs/ClaudeInstructions.md lists what the code serves (build brief gate 4):
every route in the endpoint's route table and every named question's file,
and the proposal settings and their defaults."""

from pathlib import Path

from django.conf import settings

from semantics.query.endpoint import ROUTES

REPO = Path(__file__).resolve().parents[3]
DOC = (REPO / 'docs' / 'ClaudeInstructions.md').read_text()
QUERIES = Path(__file__).resolve().parents[1] / 'semantics' / 'queries'


def _shown(pattern: str) -> str:
    """A route's regular expression as the document writes the path."""
    path = pattern.lstrip('^').rstrip('$')
    return (path.replace('(\\d+)', '<id>').replace('([0-9a-f-]{36})', '<run id>'))


def test_every_route_the_endpoint_serves_is_in_the_documentation():
    for method, pattern, _handler, _relayed in ROUTES:
        shown = _shown(pattern.pattern)
        assert shown.startswith('/'), shown
        flat = ' '.join(DOC.replace('`', '').split())
        assert f'{method} {shown}' in flat, f'{method} {shown} is not in docs/ClaudeInstructions.md'


def test_every_named_question_is_in_the_documentation():
    named = sorted(p.stem for p in QUERIES.glob('*.rq'))
    section = DOC[DOC.index('The named questions ship as SPARQL files'):]
    listed = section[:section.index('For example')]
    for name in named:
        assert f'`{name}`' in listed, name


def test_the_documented_proposal_settings_are_the_ones_settings_reads():
    assert 'MEMORY_PROPOSER_TIMEOUT_SECONDS` (default 3000)' in DOC
    assert settings.MEMORY_PROPOSER_TIMEOUT_SECONDS == 3000
