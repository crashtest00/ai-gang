"""
v7.0 Document Declarations, Core's half — REQ-04 (supersession links),
REQ-05 (status, history, latest commit, the authenticated call), REQ-08
(the valid-types table and the artifact's type).

Everything is driven through the real surfaces: the authenticated HTTP call
(``POST /artifacts/<id>/metadata``), the admin's change view, the record
read, and the database itself where a test says the DATABASE refuses.
"""

from __future__ import annotations

import importlib
import json

import pytest
from django.apps import apps
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, transaction
from django.test import Client

from artifacts.models import Artifact, ArtifactSupersession, DocumentType
from tests.artifacts_support import (  # noqa: F401 - artifact_env is a fixture
    MARKDOWN_BYTES, admin_client, artifact_env, change_url, give_second_factor, post_upload, retrieve_url, upload,
)
from tests.test_library_access_support import new_prd

SEEDED_TYPES = [
    ('Build Brief', 'TEMPLATE-BUILD-BRIEF.md', False),
    ('Decision Record', '', False),
    ('Design System', '', False),
    ('Doc-vs-Code Audit', 'TEMPLATE-AUDIT.md', False),
    ('Feature Specification', 'TEMPLATE-FEATURE.md', True),
    ('Major-version PRD', 'TEMPLATE-PRD.md', True),
    ('Parked Item', '', False),
    ('Post-mortem', '', False),
    ('Release Brief', '', False),
    ('Release Notes', '', False),
    ('Research', '', False),
    ('Shovel Ready Audit', '', False),
    ('Squash list', 'TEMPLATE-BUGFIXES.md', False),
    ('Test Plan', 'TEMPLATE-E2E-TEST.md', False),
]


@pytest.fixture
def types(db):
    """The seeded rows. A transactional test elsewhere in the suite
    truncates every table on teardown, seed rows included, so run the seed
    migrations' own functions against the live registry (idempotent)."""
    for name in ('0003_seed_document_types', '0006_seed_more_document_types'):
        importlib.import_module(f'artifacts.migrations.{name}').seed(apps, None)


def metadata_url(artifact_id) -> str:
    return f'/artifacts/{artifact_id}/metadata'


def call(client, artifact, **body):
    return client.post(metadata_url(artifact.id), data=json.dumps(body), content_type='application/json')


def record(artifact) -> dict:
    return json.loads(Client().get(retrieve_url(artifact.id), {'record': 'true'}).content)


def new_artifact(client=None, filename='spec.md'):
    return upload(client or admin_client(), content=MARKDOWN_BYTES, filename=filename)


@pytest.fixture
def env(artifact_env, types):
    return artifact_env


# --------------------------------------------------------------------- REQ-08

def test_the_valid_types_are_the_seeded_rows_of_the_table(env):
    rows = sorted((t.name, t.template, t.is_specification) for t in DocumentType.objects.all())
    assert rows == SEEDED_TYPES


def test_seeding_again_keeps_a_template_a_deployment_named(env):
    DocumentType.objects.filter(name='Research').update(template='TEMPLATE-RESEARCH.md')
    importlib.import_module('artifacts.migrations.0006_seed_more_document_types').seed(apps, None)
    assert DocumentType.objects.get(name='Research').template == 'TEMPLATE-RESEARCH.md'


def test_the_valid_types_read_serves_the_whole_table_unauthenticated(env):
    DocumentType.objects.create(name='Memo', template='TEMPLATE-MEMO.md')  # an unused row is still served

    response = Client().get('/artifacts/document-types')

    assert response.status_code == 200
    served = json.loads(response.content)['documentTypes']
    assert [(t['name'], t['template'], t['specificationType']) for t in served] == sorted(
        SEEDED_TYPES + [('Memo', 'TEMPLATE-MEMO.md', False)])


def test_the_database_refuses_a_type_that_is_not_in_the_table(env):
    artifact = new_artifact()
    with pytest.raises(IntegrityError), transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute('SET CONSTRAINTS ALL IMMEDIATE')
            cursor.execute('UPDATE artifact SET document_type = %s WHERE id = %s', ['Not A Type', str(artifact.id)])


def test_the_database_fixes_the_specification_flag_per_row(env):
    """ck_document_type_specification_fixed: only the two named types are
    specification types, and neither can lose the flag."""
    with pytest.raises(IntegrityError), transaction.atomic():
        DocumentType.objects.create(name='Memo', template='t.md', is_specification=True)
    with pytest.raises(IntegrityError), transaction.atomic():
        DocumentType.objects.filter(name='Build Brief').update(is_specification=True)
    with pytest.raises(IntegrityError), transaction.atomic():
        DocumentType.objects.filter(name='Major-version PRD').update(is_specification=False)


def test_a_type_row_a_document_names_cannot_be_removed(env):
    artifact = new_artifact()
    assert call(admin_client('typist'), artifact, type='Build Brief').status_code == 200

    with pytest.raises(IntegrityError), transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute('SET CONSTRAINTS ALL IMMEDIATE')
            cursor.execute("DELETE FROM document_type WHERE name = 'Build Brief'")


def test_the_admin_offers_the_types_as_a_single_choice_and_sets_one(env):
    client = admin_client()
    artifact = new_artifact(client)

    page = client.get(change_url(artifact.id))
    field = page.context['adminform'].form.fields['document_type']
    offered = [str(value) for value, _label in field.choices if value]
    assert sorted(offered) == sorted(name for name, _t, _s in SEEDED_TYPES)

    response = client.post(change_url(artifact.id), {'original_filename': 'spec.md', 'document_type': 'Test Plan'})
    assert response.status_code == 302
    assert record(artifact)['documentType'] == 'Test Plan'


def test_a_type_added_as_a_row_is_settable_and_holds_no_status(env):
    """REQ-08's acceptance: add a type as a row (admin), set it on a
    document, and a status is refused on it. The admin does not offer the
    specification flag."""
    client = admin_client()
    page = client.get('/django-admin/artifacts/documenttype/add/')
    assert 'is_specification' not in page.context['adminform'].form.fields
    response = client.post('/django-admin/artifacts/documenttype/add/', {'name': 'Memo', 'template': 'TEMPLATE-MEMO.md'})
    assert response.status_code == 302
    assert DocumentType.objects.get(name='Memo').is_specification is False

    artifact = new_artifact(client)
    assert call(client, artifact, type='Memo').status_code == 200
    assert record(artifact)['documentType'] == 'Memo'
    refused = call(client, artifact, status='Draft')
    assert refused.status_code == 400
    assert record(artifact)['status'] is None


def test_an_unknown_type_is_refused_by_the_call_and_changes_nothing(env):
    client = admin_client()
    artifact = new_artifact(client)

    response = call(client, artifact, type='Memo')

    assert response.status_code == 400
    assert record(artifact)['documentType'] is None


# --------------------------------------------------------------------- REQ-05

def test_set_a_status_and_read_it_back_with_actor_time_and_previous_value(env):
    client = admin_client('curator')
    artifact = new_artifact(client)
    assert call(client, artifact, type='Feature Specification', governingPrd=new_prd(),
                status='Draft').status_code == 200
    assert call(client, artifact, status='WIP').status_code == 200

    rec = record(artifact)

    assert rec['documentType'] == 'Feature Specification'
    assert rec['status'] == 'WIP'
    history = rec['statusHistory']
    assert [(h['previousStatus'], h['newStatus'], h['actor']) for h in history] == [
        (None, 'Draft', 'curator'), ('Draft', 'WIP', 'curator')]
    assert all(h['changedAt'] for h in history)
    assert rec['latestCommit'] is None


@pytest.mark.parametrize('status', ['Draft', 'WIP', 'Ready for Audit'])
def test_each_status_a_person_may_set_is_accepted(env, status):
    # Definition Work Tracking REQ-10 narrowed this from all six: a person's
    # admin session sets only these three; Audited, In Progress and Delivered
    # are refused 403 (test_definition_work_tracking_status.py).
    client = admin_client()
    artifact = new_artifact(client)
    call(client, artifact, type='Major-version PRD')
    assert call(client, artifact, status=status).status_code == 200
    assert record(artifact)['status'] == status


def test_a_misspelled_status_is_refused_and_the_record_is_unchanged(env):
    client = admin_client()
    artifact = new_artifact(client)
    call(client, artifact, type='Feature Specification', governingPrd=new_prd(), status='Draft')

    response = call(client, artifact, status='Ready for Audti')

    assert response.status_code == 400
    assert record(artifact)['status'] == 'Draft'


def test_the_database_refuses_a_status_outside_the_six(env):
    """ck_artifact_status — not the call's check: a raw UPDATE."""
    artifact = new_artifact()
    with pytest.raises(IntegrityError), transaction.atomic():
        with connection.cursor() as cursor:
            cursor.execute('UPDATE artifact SET status = %s WHERE id = %s', ['Ready for Audti', str(artifact.id)])


def test_a_status_is_refused_on_a_build_brief_and_on_an_untyped_document(env):
    client = admin_client()
    brief = new_artifact(client)
    untyped = new_artifact(client)
    call(client, brief, type='Build Brief')

    assert call(client, brief, status='Draft').status_code == 400
    assert call(client, untyped, status='Draft').status_code == 400
    # the same call that sets the type and the status together is judged on the resulting type
    assert call(client, untyped, type='Build Brief', status='Draft').status_code == 400

    assert record(brief)['status'] is None and record(untyped)['status'] is None
    assert record(untyped)['documentType'] is None  # the refused call wrote nothing at all
    assert record(brief)['statusHistory'] == []


def test_a_retype_to_a_type_without_a_status_clears_it_with_history(env):
    client = admin_client('curator')
    artifact = new_artifact(client)
    call(client, artifact, type='Feature Specification', governingPrd=new_prd(), status='Ready for Audit')

    assert call(client, artifact, type='Build Brief').status_code == 200

    rec = record(artifact)
    assert rec['documentType'] == 'Build Brief'
    assert rec['status'] is None
    last = rec['statusHistory'][-1]
    assert (last['previousStatus'], last['newStatus'], last['actor']) == ('Ready for Audit', None, 'curator')


def test_removing_the_type_clears_the_status_with_history(env):
    client = admin_client()
    artifact = new_artifact(client)
    call(client, artifact, type='Major-version PRD', status='Draft')

    assert call(client, artifact, type=None).status_code == 200

    rec = record(artifact)
    assert rec['documentType'] is None and rec['status'] is None
    assert rec['statusHistory'][-1]['previousStatus'] == 'Draft'


def test_a_retype_in_the_admin_clears_the_status_the_same_way(env):
    client = admin_client('curator')
    artifact = new_artifact(client)
    call(client, artifact, type='Feature Specification', governingPrd=new_prd(), status='Draft')

    response = client.post(change_url(artifact.id), {'original_filename': 'spec.md', 'document_type': 'Build Brief'})

    assert response.status_code == 302
    rec = record(artifact)
    assert rec['documentType'] == 'Build Brief' and rec['status'] is None
    assert rec['statusHistory'][-1]['newStatus'] is None


def test_editing_or_reuploading_the_file_leaves_the_status_unchanged(env):
    client = admin_client()
    artifact = new_artifact(client)
    call(client, artifact, type='Feature Specification', governingPrd=new_prd(), status='Ready for Audit')

    response = post_upload(client, content=b'# v2\n', filename='spec.md', url=change_url(artifact.id))
    assert response.status_code == 302

    rec = record(artifact)
    assert rec['status'] == 'Ready for Audit' and rec['documentType'] == 'Feature Specification'
    assert len(rec['statusHistory']) == 1


def test_an_unauthenticated_call_is_refused_and_writes_nothing(env):
    """I-95: the call authenticates as Core authenticates a person; no
    X-Actor header stands in for a login."""
    artifact = new_artifact()
    anonymous = Client()

    response = anonymous.post(metadata_url(artifact.id), data=json.dumps({'type': 'Build Brief'}),
                              content_type='application/json', headers={'X-Actor': 'pretend-admin'})

    assert response.status_code == 401
    assert record(artifact)['documentType'] is None


def test_a_logged_in_user_without_the_change_permission_is_refused(env):
    artifact = new_artifact()
    give_second_factor(get_user_model().objects.create_user('reader', password='password123'))
    client = Client()
    assert client.login(username='reader', password='password123')

    assert call(client, artifact, type='Build Brief').status_code == 403
    assert record(artifact)['documentType'] is None


def test_the_call_enforces_csrf_like_any_session_write(env):
    artifact = new_artifact()
    give_second_factor(get_user_model().objects.create_superuser('strict', 's@example.com', 'password123'))
    client = Client(enforce_csrf_checks=True)
    assert client.login(username='strict', password='password123')

    response = client.post(metadata_url(artifact.id), data=json.dumps({'type': 'Build Brief'}),
                           content_type='application/json')

    assert response.status_code == 403
    assert record(artifact)['documentType'] is None


def test_the_call_refuses_a_malformed_body_and_an_unknown_artifact(env):
    client = admin_client()
    artifact = new_artifact(client)
    assert client.post(metadata_url(artifact.id), data='not json', content_type='application/json').status_code == 400
    assert call(client, artifact, colour='red').status_code == 400
    assert call(client, artifact, supersedes='x').status_code == 400
    assert client.post(metadata_url('3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77'), data='{}',
                       content_type='application/json').status_code == 404
    assert client.get(metadata_url(artifact.id)).status_code == 405


def test_the_latest_commit_field_stays_empty_and_is_not_settable_by_the_call(env):
    client = admin_client()
    artifact = new_artifact(client)
    assert call(client, artifact, latestCommit='abc123').status_code == 400
    assert record(artifact)['latestCommit'] is None
    Artifact.objects.filter(pk=artifact.pk).update(latest_commit='abc123')  # the platform component's write
    assert record(artifact)['latestCommit'] == 'abc123'


# ------------------------------------------------------- I-37 / I-40: updated_at

def test_setting_type_status_and_links_does_not_move_updated_at(env):
    client = admin_client()
    older = new_artifact(client, 'a.md')
    artifact = new_artifact(client, 'b.md')
    before = record(artifact)['updatedAt']

    assert call(client, artifact, type='Feature Specification', governingPrd=new_prd(),
                status='Draft', supersedes=[str(older.id)]).status_code == 200
    assert call(client, artifact, status='WIP').status_code == 200
    assert call(client, artifact, type='Build Brief').status_code == 200
    # and through the admin's type choice
    assert client.post(change_url(artifact.id), {'original_filename': 'b.md', 'document_type': 'Test Plan'}).status_code == 302

    rec = record(artifact)
    assert rec['updatedAt'] == before
    assert record(older)['updatedAt'] == Artifact.objects.get(pk=older.pk).updated_at.isoformat()
    Artifact.objects.get(pk=artifact.pk)  # still readable


# --------------------------------------------------------------------- REQ-04

def test_a_link_records_actor_and_time_and_reads_back_both_ways(env):
    client = admin_client('curator')
    a = new_artifact(client, 'a.md')
    b = new_artifact(client, 'b.md')

    assert call(client, b, supersedes=[str(a.id)]).status_code == 200

    link_b = record(b)['supersedes']
    assert len(link_b) == 1
    assert link_b[0]['artifactId'] == str(a.id) and link_b[0]['actor'] == 'curator' and link_b[0]['addedAt']
    link_a = record(a)['supersededBy']
    assert link_a[0]['artifactId'] == str(b.id)
    assert link_a[0]['id'] == link_b[0]['id']  # the same link record, cited from either end
    assert record(a)['supersedes'] == [] and record(b)['supersededBy'] == []


def test_a_document_may_supersede_several_and_untyped_ends_are_fine(env):
    client = admin_client()
    a, b, c = new_artifact(client, 'a.md'), new_artifact(client, 'b.md'), new_artifact(client, 'c.md')

    assert call(client, c, supersedes=[str(a.id), str(b.id)]).status_code == 200

    assert sorted(l['artifactId'] for l in record(c)['supersedes']) == sorted([str(a.id), str(b.id)])
    assert record(a)['documentType'] is None


def test_a_link_to_a_missing_artifact_is_refused_and_nothing_in_the_call_is_written(env):
    client = admin_client()
    a = new_artifact(client)
    b = new_artifact(client)

    response = call(client, b, type='Feature Specification', governingPrd=new_prd(),
                    supersedes=[str(a.id), '3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77'])

    assert response.status_code == 400
    assert ArtifactSupersession.objects.count() == 0
    assert record(b)['documentType'] is None


def test_adding_the_same_link_twice_keeps_the_first_actor_and_time(env):
    client = admin_client('first')
    a, b = new_artifact(client, 'a.md'), new_artifact(client, 'b.md')
    call(client, b, supersedes=[str(a.id)])
    first = record(b)['supersedes']

    call(admin_client('second'), b, supersedes=[str(a.id)])

    assert record(b)['supersedes'] == first


def test_the_link_admin_is_read_only(env):
    """REQ-04 specifies adding links only: no removal, no editing."""
    client = admin_client()
    a, b = new_artifact(client, 'a.md'), new_artifact(client, 'b.md')
    call(client, b, supersedes=[str(a.id)])
    link = ArtifactSupersession.objects.get()

    assert client.get('/django-admin/artifacts/artifactsupersession/').status_code == 200
    assert client.get('/django-admin/artifacts/artifactsupersession/add/').status_code == 403
    assert client.post(f'/django-admin/artifacts/artifactsupersession/{link.id}/delete/').status_code == 403
