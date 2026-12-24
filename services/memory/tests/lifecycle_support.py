"""Shared helpers for the lifecycle tests (test_lifecycle_*.py): test profiles
run through the same loader as Vertair's, and the view read through the real
route with the loaded profile a test names."""

import json
import re
import shutil
from pathlib import Path

from django.test import Client

from lifecycle import views
from semantics import profile
from tests.semantics_support import BASE, write_profile

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'lifecycle'


def fixture_text(name: str) -> str:
    return (FIXTURES / f'{name}.ttl').read_text()


def fixture_profile(tmp_path: Path, name: str) -> Path:
    """A small valid profile (the recognition Vertair's conventions need) whose
    lifecycle is the named fixture's."""
    return write_profile(tmp_path / name, ontology=BASE, lifecycle=fixture_text(name))


def built_in_copy(tmp_path: Path, name: str = 'copy') -> Path:
    directory = tmp_path / name
    shutil.copytree(profile.BUILT_IN, directory)
    return directory


def remove_step(directory: Path, number: int) -> None:
    """Delete one lifecycle step's whole statement from the copy's ontology."""
    path = directory / 'ontology.ttl'
    text = path.read_text()
    pattern = re.compile(rf'^aig:lifecycleStep{number} a aig:LifecycleStep ;.*?\.\n', re.MULTILINE | re.DOTALL)
    assert pattern.search(text)
    path.write_text(pattern.sub('', text, count=1))


def serve(monkeypatch, directory) -> Client:
    """A client whose ``GET /lifecycle`` reads the profile loaded from ``directory``."""
    loaded = profile.load(directory)
    monkeypatch.setattr(views, 'built_in', lambda: loaded)
    return Client()


def read_view(client: Client) -> dict:
    response = client.get('/lifecycle')
    assert response.status_code == 200
    return json.loads(response.content)
