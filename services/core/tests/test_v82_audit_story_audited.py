"""
Shovel Ready Audit Story REQ-16 (v8.2): Audited follows the passing pass.

On ``Pass``, record-pass calls Definition Work Tracking REQ-15's operation
with each snapshot document's ``auditedChangeCommit``. Every case goes
through the real record-pass route, with a PM Agent's bearer token, against
a real library repository; edits reach ``main`` through Core's merge or, for
the late-learned case, a commit Core's reconcile pass finds.
"""

from __future__ import annotations

from artifacts.models import Artifact, ArtifactStatusChange
from tests.test_library_app_support import import_folder, reconcile, record_for
from tests.test_v82_audit_story_support import (  # noqa: F401 - audit_env is a fixture
    FEATURE_PATH, PRD_PATH, agent_write, audit_env, audit_story, first_pass_task, host_commit, item, records,
    run_pass,
)

PLATFORM = 'platform:core'


def typed(artifact, document_type):
    Artifact.objects.filter(pk=artifact.pk).update(document_type=document_type)
    return artifact


def status(artifact):
    return Artifact.objects.get(pk=artifact.pk).status


def last_change(artifact) -> ArtifactStatusChange:
    return ArtifactStatusChange.objects.filter(artifact_id=artifact.pk).order_by('-id').first()


def pass_story(env, session='p', **kwargs):
    story = audit_story(env, **kwargs)
    task = first_pass_task(story)
    _, response = run_pass(env, task, session, 'Pass')
    assert response.status_code == 200, response.content
    assert item(story).status == 'done'
    return story


def test_req16_pass_sets_audited_and_a_merged_edit_returns_one_document_to_ready_for_audit(audit_env):
    prd = typed(audit_env.prd, 'Major-version PRD')
    feature = typed(audit_env.feature, 'Feature Specification')

    pass_story(audit_env)

    for document in (prd, feature):
        assert status(document) == 'Audited'
        change = last_change(document)
        assert change.new_status == 'Audited' and change.actor == PLATFORM

    agent_write(audit_env, audit_env.drafting.token, 'editor', FEATURE_PATH, b'# Feature\n\nEdited after the pass.\n')

    assert status(feature) == 'Ready for Audit' and status(prd) == 'Audited'
    change = last_change(feature)
    assert change.previous_status == 'Audited' and change.new_status == 'Ready for Audit'
    assert change.actor == PLATFORM


def test_req16_a_squash_list_and_an_untyped_file_are_covered_and_gain_no_status(audit_env):
    import_folder(audit_env, {'stage/BUGFIXES.md': b'# Squash list\n', 'stage/notes.md': b'# Notes\n'})
    squash = typed(record_for('strategy/stage/BUGFIXES.md'), 'Squash list')
    untyped = record_for('strategy/stage/notes.md')
    feature = typed(audit_env.feature, 'Feature Specification')

    story = pass_story(audit_env, audited=[feature, squash, untyped])

    (record,) = records(story)
    assert record.outcome == 'Pass'
    assert {d['artifactId'] for d in record.documents} == {str(feature.id), str(squash.id), str(untyped.id)}
    assert status(feature) == 'Audited'
    for document in (squash, untyped):
        assert status(document) is None
        assert not ArtifactStatusChange.objects.filter(artifact_id=document.pk).exists()


def test_req16_a_document_core_has_not_learned_at_c_is_refused_and_keeps_its_status(audit_env):
    """``document-changed-since-pass``: the snapshot holds the commit that
    last changed the document as of C, but Core's ``latest_commit`` still
    names an earlier one, so the operation refuses that document. The Pass
    stands, the other document is Audited, this one keeps its status."""
    prd = typed(audit_env.prd, 'Major-version PRD')
    feature = typed(audit_env.feature, 'Feature Specification')
    Artifact.objects.filter(pk=feature.pk).update(status='Ready for Audit')
    known = Artifact.objects.get(pk=feature.pk).latest_commit
    unlearned = host_commit(audit_env, FEATURE_PATH, b'# Feature\n\nCommitted outside Core.\n')
    assert Artifact.objects.get(pk=feature.pk).latest_commit == known != unlearned

    story = pass_story(audit_env)

    (record,) = records(story)
    assert record.outcome == 'Pass'
    (snapshot,) = [d for d in record.documents if d['artifactId'] == str(feature.id)]
    assert snapshot['commit'] == unlearned
    assert status(prd) == 'Audited'
    assert status(feature) == 'Ready for Audit'
    assert not ArtifactStatusChange.objects.filter(artifact_id=feature.pk, new_status='Audited').exists()


def test_req16_an_edit_outside_core_s_merge_reads_audited_until_core_learns_its_commit(audit_env):
    prd = typed(audit_env.prd, 'Major-version PRD')
    typed(audit_env.feature, 'Feature Specification')
    pass_story(audit_env)
    assert status(prd) == 'Audited'

    host_commit(audit_env, PRD_PATH, b'# PRD\n\nPushed from a clone.\n')
    assert status(prd) == 'Audited'

    reconcile()
    assert status(prd) == 'Ready for Audit'
    assert last_change(prd).actor == PLATFORM
