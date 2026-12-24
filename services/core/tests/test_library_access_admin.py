"""
v8.0 Agent Document Access, §4 error and edge cases, and REQ-13's last check:
Core's admin refuses to re-upload a ``source`` ``git`` record, naming the
working tree, and the record's ``path`` and the bytes Core serves are
unchanged (I-1). Driven through the admin's real change view.

The git record is written here as the library's merge will write it (piece
B, REQ-17): its ``path`` is the file's repo path under ``git/``.
"""

from __future__ import annotations

from django.utils import timezone

from artifacts.models import Artifact
from tests.artifacts_support import MARKDOWN_BYTES, admin_client, change_url, post_upload, read_events, upload
from tests.test_library_access_support import (  # noqa: F401 - fixtures
    committed_library_env, library_env, new_prd, read_bytes, record,
)

MAIN_BYTES = b'# Strategy\n\nAs merged to main.\n'


def _git_record(env) -> Artifact:
    repo_path = 'git/library/strategy/roadmap.md'
    (env.root / 'git' / 'library' / 'strategy').mkdir(parents=True)
    (env.root / repo_path).write_bytes(MAIN_BYTES)
    now = timezone.now()
    return Artifact.objects.create(file=repo_path, original_filename='roadmap.md', uploaded_by='library-import',
                                   source='git', latest_commit='a' * 40, created_at=now, updated_at=now)


def test_a_reupload_of_a_git_record_is_refused_naming_the_working_tree(committed_library_env):
    artifact = _git_record(committed_library_env)
    before = record(artifact.id)

    response = post_upload(admin_client(), content=b'# Replaced\n', filename='roadmap.md',
                           original_filename='roadmap.md', url=change_url(artifact.id))

    assert response.status_code == 200  # the form, redisplayed with the refusal
    errors = response.context['adminform'].form.errors.as_text()
    assert 'working tree' in errors
    after = record(artifact.id)
    assert (after['path'], after['updatedAt'], after['uploadedBy']) == (
        before['path'], before['updatedAt'], before['uploadedBy'])
    assert read_bytes(artifact.id) == MAIN_BYTES
    assert read_events(committed_library_env) == []


def test_a_git_record_still_takes_a_type_in_the_admin(library_env):
    artifact = _git_record(library_env)
    client = admin_client()

    response = client.post(change_url(artifact.id), {'original_filename': 'roadmap.md',
                                                     'document_type': 'Feature Specification',
                                                     'governing_prd': new_prd()})

    assert response.status_code == 302
    assert record(artifact.id)['documentType'] == 'Feature Specification'
    assert read_bytes(artifact.id) == MAIN_BYTES


def test_an_upload_and_an_agent_record_are_still_reuploaded(library_env):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='spec.md')
    Artifact.objects.filter(pk=artifact.pk).update(source='agent')

    response = post_upload(client, content=b'# v2\n', filename='spec.md', url=change_url(artifact.id))

    assert response.status_code == 302
    assert read_bytes(artifact.id) == b'# v2\n'


def test_the_change_view_shows_the_source(library_env):
    client = admin_client()
    artifact = upload(client, content=MARKDOWN_BYTES, filename='spec.md')
    page = client.get(change_url(artifact.id))
    assert page.status_code == 200
    assert b'upload' in page.content
    assert client.get('/django-admin/artifacts/artifact/').status_code == 200
