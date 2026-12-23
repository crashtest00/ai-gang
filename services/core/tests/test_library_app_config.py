"""
v8.0 Agent Document Access, piece B — the deployment the ``library`` app
needs, read from the files that define it: git in Core's image (REQ-02),
the ``library-reconcile`` container from Core's image with ``main``
read-only and nothing else of the library (REQ-19, REQ-02), its interval
setting, the routes, and no vendor name in the app (I-11).
"""

from __future__ import annotations

import re
from pathlib import Path

from django.conf import settings
from django.urls import resolve

from tests.test_library_access_compose import _mounts, _services

CORE = Path(__file__).resolve().parents[1]


def test_cores_image_installs_git():
    (line,) = [l for l in (CORE / 'Dockerfile').read_text().splitlines() if 'apt-get install' in l]
    assert 'git' in line.split()


def test_library_reconcile_runs_the_command_from_cores_image_with_main_read_only():
    block = _services()['library-reconcile']
    assert re.search(r'^    build: \.$', block, re.M)
    assert re.search(r'^    command: python manage\.py library_reconcile$', block, re.M)
    assert _mounts(block) == ['library-main:/var/lib/vertair/artifacts/git:ro']
    assert re.search(r'^      - ARTIFACT_ROOT=/var/lib/vertair/artifacts$', block, re.M)


def test_the_interval_is_a_setting_with_a_provisional_60_and_documented():
    assert settings.LIBRARY_RECONCILE_SECONDS == 60
    assert re.search(r'^# LIBRARY_RECONCILE_SECONDS=60$', (CORE / '.env.example').read_text(), re.M)


def test_the_library_app_is_installed_and_routed_under_api():
    assert 'library' in settings.INSTALLED_APPS
    for path, view in (('/api/me', 'me'), ('/api/documents', 'list_documents'),
                       ('/api/documents/git/library/strategy/a.md', 'document'),
                       ('/api/documents/3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77/status', 'document_status'),
                       ('/api/merge', 'merge')):
        assert resolve(path).func.__name__ == view, path


def test_no_vendor_name_in_the_library_app():
    owned = sorted((CORE / 'library').rglob('*.py'))
    hits = [f'{p.name}:{n}' for p in owned for n, line in enumerate(p.read_text().splitlines(), 1)
            if re.search(r'claude|anthropic', line, re.I)]
    assert hits == []
