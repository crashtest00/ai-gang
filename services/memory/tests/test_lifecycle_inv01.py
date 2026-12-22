"""Lifecycle Profile INV-01: nothing in the lifecycle rejects, alters or leaves
unindexed a stored file. A required section a document lacks changes no file
and no indexing.

Run through Memory's real indexing path (``manage.py run_indexer`` over a
library file's extraction record, Core stubbed), as the corpus index tests do."""

import pytest
from django.test import Client

from index.models import PendingArtifact
from index.status import index_status
from tests.index_support import (  # noqa: F401 - fixtures
    archive_api, checkout, core, extraction, index_once, redis_client, search, upload_event,
)
from tests.lifecycle_support import read_view

pytestmark = pytest.mark.django_db(transaction=True)

ARTIFACTS = 'vertair:artifacts:events'


def test_inv01_a_prd_missing_a_required_section_is_stored_and_indexed_unchanged(core, redis_client, archive_api,
                                                                                 checkout):
    required = {s for step in read_view(Client())['steps'] for s in step['requiredSections']}
    assert required, 'the lifecycle profile marks no section required'
    prd_steps = [s for s in read_view(Client())['steps'] if s['requiredSections']]
    section = prd_steps[0]['requiredSections'][0]

    # A PRD that carries none of the required sections (one distinctive fact only).
    text = '# Heliotrope PRD\n\nThe marmoset gateway retries four times.\n'
    assert not any(s.lower() in text.lower() for s in required)

    index_once()
    artifact_id, at = extraction(text=text)
    redis_client.xadd(ARTIFACTS, upload_event(artifact_id, at))
    index_once()

    found = search('marmoset gateway')
    assert found, f'the file lacking {section!r} was left unindexed'
    assert all(u.current for u in found)
    assert ''.join(u.text for u in sorted(found, key=lambda u: u.position)).strip() == text.strip()
    assert not PendingArtifact.objects.exists()           # nothing refused or left awaiting
    assert not index_status()['incomplete']
