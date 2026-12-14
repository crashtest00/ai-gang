"""The client for ``memory-proposer`` (Assertions REQ-04, REQ-05).

Two calls, both to the address ``memory/settings.py`` names, so the suite
points them at a stand-in that serves the same HTTP API:

``availability``
    ``GET <MEMORY_PROPOSER_STATUS_URL>``, the status reporter's one JSON
    object (``proposer/reporter.py``). Returned in the form the availability
    read serves: ``available``, ``state``, ``reason``, ``capacity``,
    ``error``, ``model``, ``runtime`` and ``decoding``. A reporter that does
    not answer, or answers something that is not that object, is reported
    unavailable with reason ``proposer-unreachable`` and what went wrong in
    ``error``; a model still loading is unavailable with reason ``loading``.
    Neither is one of the reporter's two reasons (``insufficient-capacity``,
    ``model-failed``); a stopped or killed container has no reporter to say
    either (build brief I-13).

``complete``
    ``POST <MEMORY_PROPOSER_URL>/v1/chat/completions`` with the prompt, the
    output constrained to the candidates schema, decoded as the reporter's
    ``decoding`` says (temperature 0 and the fixed seed). Bounded by
    ``MEMORY_PROPOSER_TIMEOUT_SECONDS``; a runtime that never answers ends
    in ``ProposerError`` when the bound passes, and so does one that answers
    an error, or nothing.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path

from django.conf import settings

UNREACHABLE = 'proposer-unreachable'
LOADING = 'loading'
STATUS_TIMEOUT_SECONDS = 10

# The proposer's prompt template, candidate schema and decoding settings are
# files of ``proposer/`` (gate G0's), which the Memory image carries beside
# this package: they are read from there, not copied.
PROPOSER_DIR = Path(settings.BASE_DIR) / 'proposer'


class ProposerError(Exception):
    """The runtime did not return a usable answer."""


def prompt_template() -> str:
    return (PROPOSER_DIR / 'prompt.txt').read_text()


def schema() -> dict:
    body = json.loads((PROPOSER_DIR / 'candidates.schema.json').read_text())
    body.pop('$comment', None)
    return body


def default_decoding() -> dict:
    return json.loads((PROPOSER_DIR / 'decoding.json').read_text())


def availability() -> dict:
    url = settings.MEMORY_PROPOSER_STATUS_URL
    try:
        with urllib.request.urlopen(url, timeout=STATUS_TIMEOUT_SECONDS) as response:
            body = json.load(response)
        if not isinstance(body, dict) or body.get('state') not in ('loading', 'available', 'unavailable'):
            raise ValueError('not the status reporter\'s object')
    except (urllib.error.URLError, OSError, ValueError) as err:
        return {'available': False, 'state': 'unavailable', 'reason': UNREACHABLE, 'capacity': None,
                'error': f'GET {url}: {err}', 'model': None, 'runtime': None, 'decoding': None}
    state = body['state']
    reason = body.get('reason')
    if state == 'loading':
        reason = LOADING
    return {'available': state == 'available', 'state': state, 'reason': None if state == 'available' else reason,
            'capacity': body.get('capacity'), 'error': body.get('error'), 'model': body.get('model'),
            'runtime': body.get('runtime'), 'decoding': body.get('decoding')}


def complete(prompt: str, decoding: dict) -> str:
    """The model's raw answer to ``prompt``. Raises ``ProposerError``."""
    body = {
        'messages': [{'role': 'user', 'content': prompt}],
        'temperature': decoding['temperature'],
        'seed': decoding['seed'],
        'max_tokens': decoding['max_tokens'],
        'response_format': {'type': 'json_schema', 'json_schema': {'name': 'candidates', 'schema': schema()}},
    }
    url = f'{settings.MEMORY_PROPOSER_URL}/v1/chat/completions'
    request = urllib.request.Request(url, data=json.dumps(body).encode(),
                                     headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(request, timeout=settings.MEMORY_PROPOSER_TIMEOUT_SECONDS) as response:
            answer = json.load(response)
        content = answer['choices'][0]['message']['content']
    except urllib.error.HTTPError as err:
        raise ProposerError(f'POST {url}: HTTP {err.code}: {err.read(500).decode("utf-8", "replace")}') from None
    except (urllib.error.URLError, OSError, ValueError, KeyError, IndexError, TypeError) as err:
        raise ProposerError(f'POST {url}: {type(err).__name__}: {err}') from None
    if not isinstance(content, str) or not content.strip():
        raise ProposerError(f'POST {url}: the runtime answered without output')
    return content
