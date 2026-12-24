"""What resolves across records: a specification link to its requirement
entity (Record Graph REQ-04) and records to sessions by the identifiers they
hold (REQ-06)."""

import pytest

from tests.semantics_support import later, record
from tests.test_semantics_specifications_support import fixture_text
from tests.test_semantics_records_support import (  # noqa: F401 - fixtures
    SQUASH, _production_cache_is_fresh, aig, meta_core, records_env, rlayer, stream_client)

pytestmark = pytest.mark.django_db(transaction=True)

WI = 'urn:vertair:work-item:'
CODE = 'unresolved-specification-link'


def _diagnostics(layer, code):
    return [r for r in layer.run('check') if r['code'] == code]


def _implements(layer, work_item):
    return layer.objects(WI + work_item, 'implements')


# --- REQ-04 ------------------------------------------------------------------------------------

def test_a_specification_link_follows_its_requirement_through_a_retitle_a_removal_and_a_restore(rlayer):
    core = rlayer.loopback
    document = rlayer.upload_fixture()
    wi = core.work_item(spec=(document, 'REQ-03'))
    rlayer.settle()
    requirement = f'urn:vertair:artifact:{document}#REQ-03'
    assert _implements(rlayer, wi) == {requirement}
    assert {r['identity'] for r in rlayer.rows(f'SELECT ?identity WHERE {{ <{requirement}> aig:identity ?identity }}')} \
        == {'FEATURE-FIXTURE#REQ-03'}
    assert _diagnostics(rlayer, CODE) == []

    # Retitle the heading and re-upload: the local identifier is the same, so the relation holds.
    retitled = fixture_text('fixture.md').replace('### REQ-03 — Citations', '### REQ-03 — Citations, renamed')
    record(document, retitled, updated_at=rlayer.core.reupload(document), filename='fixture.md')
    rlayer.settle()
    assert _implements(rlayer, wi) == {requirement}

    # Re-upload without REQ-03: the relation is gone, the specification artifact stays, and check reports it.
    without = fixture_text('fixture.md').replace('### REQ-03 — Citations', '### Citations')
    record(document, without, updated_at=rlayer.core.reupload(document), filename='fixture.md')
    rlayer.settle()
    assert _implements(rlayer, wi) == set()
    assert rlayer.objects(WI + wi, 'specificationArtifact') == {f'urn:vertair:artifact:{document}'}
    [found] = _diagnostics(rlayer, CODE)
    assert found['about'] == WI + wi and found['localIdentifier'] == 'REQ-03' and found['level'].endswith('Warning')
    assert wi in found['message'] and document in found['message'] and 'REQ-03' in found['message']
    assert found['recordClass'] if 'recordClass' in found else found['coreRecord'] == \
        f'core:work_item:{wi}#specification_link'

    # Restore it: the relation returns and the diagnostic is gone.
    record(document, fixture_text('fixture.md'), updated_at=rlayer.core.reupload(document), filename='fixture.md')
    rlayer.settle()
    assert _implements(rlayer, wi) == {requirement}
    assert _diagnostics(rlayer, CODE) == []


def test_a_link_to_an_untyped_artifact_is_reported(rlayer):
    untyped = rlayer.upload_fixture(doc_type=None)
    wi = rlayer.loopback.work_item(spec=(untyped, 'REQ-03'))
    rlayer.settle()
    assert _implements(rlayer, wi) == set()
    assert [d['about'] for d in _diagnostics(rlayer, CODE)] == [WI + wi]


def test_a_link_whose_extraction_is_not_current_is_reported_until_the_new_extraction_is_derived(rlayer):
    document = rlayer.upload_fixture()
    wi = rlayer.loopback.work_item(spec=(document, 'REQ-03'))
    rlayer.settle()
    assert _implements(rlayer, wi)
    rlayer.core.reupload(document)            # Core's record moves; V6 has not extracted the new file yet
    rlayer.settle()
    assert _implements(rlayer, wi) == set() and len(_diagnostics(rlayer, CODE)) == 1
    record(document, fixture_text('fixture.md'), updated_at=rlayer.core.artifacts[document]['updatedAt'],
           filename='fixture.md')
    rlayer.settle()
    assert _implements(rlayer, wi) and _diagnostics(rlayer, CODE) == []


def test_a_specification_link_added_to_a_work_item_is_resolved_against_documents_derived_after_it(rlayer):
    """A rebuild resolves after the documents are derived, not before (I-55): the link's work item is
    read first, and the document later."""
    core = rlayer.loopback
    document = rlayer.core.upload(rlayer.core.types[1]['name'])      # typed in Core, extraction not yet recorded
    wi = core.work_item(spec=(document, 'REQ-03'))
    rlayer.settle()
    assert _implements(rlayer, wi) == set() and len(_diagnostics(rlayer, CODE)) == 1
    record(document, fixture_text('fixture.md'), filename='fixture.md')
    rlayer.settle()
    assert _implements(rlayer, wi) == {f'urn:vertair:artifact:{document}#REQ-03'}
    assert _diagnostics(rlayer, CODE) == []


# --- REQ-06 ------------------------------------------------------------------------------------

def test_a_message_naming_an_unarchived_session_warns_until_the_session_is_archived(rlayer):
    core, archive = rlayer.loopback, rlayer.archive
    wi = core.work_item()
    core.task(wi, [('m-1', 'sess-late')])
    rlayer.settle()
    message = 'urn:vertair:a2a-message:m-1'
    assert rlayer.objects(message, 'sentBySession') == set()
    [warning] = _diagnostics(rlayer, 'unarchived-session')
    assert warning['about'] == message and warning['localIdentifier'] == 'sess-late'
    assert 'm-1' in warning['message'] and 'sess-late' in warning['message']
    assert rlayer.rows('SELECT ?s WHERE { ?s a aig:Session }') == []      # a session entity only for an archived one

    archive.session('sess-late')
    rlayer.settle()
    assert rlayer.objects(message, 'sentBySession') == {'urn:vertair:session:sess-late'}
    assert _diagnostics(rlayer, 'unarchived-session') == []


def test_a_message_without_a_session_id_relates_to_no_session_and_warns_of_nothing(rlayer):
    wi = rlayer.loopback.work_item()
    rlayer.loopback.task(wi, [('plain', None)])
    rlayer.settle()
    assert _diagnostics(rlayer, 'unarchived-session') == []
    assert rlayer.objects('urn:vertair:a2a-message:plain', 'sentBySession') == set()


def test_a_commit_two_sessions_list_by_the_same_prefix_is_committed_by_both_and_marked_ambiguous(rlayer):
    core, archive = rlayer.loopback, rlayer.archive
    wi = core.work_item()
    core.artifact(wi, 'commit', SQUASH)
    first, second = archive.session(commits=[SQUASH[:7]]), archive.session(commits=[SQUASH[:7].upper()])
    other = archive.session(commits=['deadbee'])
    rlayer.settle()
    commit = f'urn:vertair:commit:{SQUASH}'
    assert rlayer.objects(commit, 'committedBySession') == {f'urn:vertair:session:{first}',
                                                            f'urn:vertair:session:{second}'}
    flagged = rlayer.rows(f'''SELECT ?o ?a WHERE {{ ?r rdf:subject <{commit}> ; rdf:predicate aig:committedBySession ;
                              rdf:object ?o ; aig:ambiguous ?a }}''')
    assert {(r['o'], r['a']) for r in flagged} == {(f'urn:vertair:session:{first}', 'true'),
                                                  (f'urn:vertair:session:{second}', 'true')}
    assert f'urn:vertair:session:{other}' not in rlayer.objects(commit, 'committedBySession')
    rows = [r for r in rlayer.trace(WI + wi) if r['relation'] == aig('committedBySession')]
    assert {r['ambiguous'] for r in rows} == {'true'} and len(rows) >= 2


def test_a_commit_one_session_lists_is_not_ambiguous(rlayer):
    core, archive = rlayer.loopback, rlayer.archive
    wi = core.work_item()
    core.artifact(wi, 'commit', SQUASH)
    session = archive.session(commits=[SQUASH[:9]])
    rlayer.settle()
    commit = f'urn:vertair:commit:{SQUASH}'
    assert rlayer.objects(commit, 'committedBySession') == {f'urn:vertair:session:{session}'}
    assert rlayer.rows('SELECT ?r WHERE { ?r aig:ambiguous ?a }') == []


def test_sessions_are_never_related_by_time(rlayer):
    """Two sessions overlapping in time, one pull request: only the manifest that lists it opened it."""
    core, archive = rlayer.loopback, rlayer.archive
    wi = core.work_item()
    core.artifact(wi, 'pull_request', 'https://github.com/acme/app/pull/9')
    opener = archive.session(prs=['https://github.com/Acme/App/pull/9/'])
    bystander = archive.session()
    rlayer.settle()
    assert rlayer.objects('urn:vertair:pull-request:https://github.com/acme/app/pull/9', 'openedBySession') == \
        {f'urn:vertair:session:{opener}'}
    assert bystander not in str(rlayer.rows('SELECT ?o WHERE { ?s aig:openedBySession ?o }'))
