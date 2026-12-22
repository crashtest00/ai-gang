"""The assertion record, its evidence and entry (Assertions REQ-01, REQ-02,
REQ-03), through memory-semantics' real routes, as Core relays a person's
calls."""

import pytest

from semantics.models import Assertion, AssertionCall, AssertionEvidence
from tests.semantics_support import close
from tests.test_semantics_assertions_support import (  # noqa: F401 - fixtures
    ASSERTION, PERSON, PROMOTED_FACT, WI, _production_cache_is_fresh, alayer, assertions_env, entity_iri, evidence,
    meta_core, sha256_of_lines)
from tests.test_semantics_specifications_support import fixture_text

pytestmark = pytest.mark.django_db(transaction=True)

FIELDS = {'id', 'iri', 'text', 'about', 'evidence', 'origin', 'state', 'createdAt', 'history'}


def _snapshot():
    """The assertion record as the database holds it, every table."""
    from semantics.models import AssertionEntity, AssertionHistory
    return {model.__name__: sorted(map(repr, model.objects.order_by('pk').values()))
            for model in (Assertion, AssertionEntity, AssertionEvidence, AssertionHistory, AssertionCall)}


# --- REQ-01 ----------------------------------------------------------------------------------------

def test_an_entered_assertion_is_read_back_with_every_field(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    requirement = entity_iri(document, 'REQ-03')
    entered = alayer.enter('REQ-03 is about citations.', [requirement], [evidence(document, 28, 29)])
    assert entered.status == 201, entered.body
    read = alayer.read(entered.json['id'])
    assert read.status == 200
    a = read.json
    assert set(a) == FIELDS
    assert a['iri'] == f'urn:vertair:assertion:{a["id"]}'
    assert a['text'] == 'REQ-03 is about citations.'
    assert a['about'] == [requirement]
    assert a['origin'] == {'kind': 'entered', 'actor': PERSON}
    assert a['state'] == 'open' and a['history'] == []
    [piece] = a['evidence']
    assert piece['kind'] == 'library' and piece['artifactId'] == document
    assert (piece['lineStart'], piece['lineEnd']) == (28, 29)
    assert piece['sourceUpdatedAt'] and piece['sourceSha256'] and piece['digest'] and piece['atPromotion'] is None

    # By entity, every state.
    by_entity = alayer.read_about(requirement)
    assert by_entity.status == 200 and [x['id'] for x in by_entity.json['assertions']] == [a['id']]


def test_the_assertion_calls_offer_no_delete(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    a = alayer.enter('A claim.', [entity_iri(document, 'REQ-01')], [evidence(document, 16)]).json
    before = _snapshot()
    for path in (f'/assertions/{a["id"]}', '/assertions', f'/assertion-calls/1'):
        assert alayer.call('DELETE', path).status == 405
    for path in (f'/assertions/{a["id"]}/delete', f'/assertions/{a["id"]}/retract'):
        assert alayer.call('POST', path, {}).status == 404
    assert _snapshot() == before
    assert alayer.read(a['id']).json == a


def test_dropping_and_rebuilding_the_store_leaves_the_record_unchanged(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    first = alayer.enter('One.', [entity_iri(document, 'REQ-01')], [evidence(document, 16)]).json
    second = alayer.enter('Two.', [entity_iri(document, 'REQ-02')], [evidence(document, 26)]).json
    alayer.promote(first['id'])
    alayer.reject(second['id'], 'not so')
    before = _snapshot()
    alayer.semantics.rebuild()
    alayer.endpoint.sync()
    assert _snapshot() == before

    # And deleting the store outright: the next open derives it again, and the record is the same.
    alayer.endpoint.close()
    close(alayer.semantics)
    import shutil
    shutil.rmtree(alayer.path)
    alayer.open()
    alayer.settle()
    assert _snapshot() == before
    assert {r['assertion'] for r in alayer.assertions(entity_iri(document, 'REQ-01'))} == {first['iri']}


# --- REQ-02 ----------------------------------------------------------------------------------------

def test_evidence_past_the_end_of_a_document_is_refused_naming_the_reference(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    lines = len(fixture_text('fixture.md').rstrip('\n').split('\n'))
    past = evidence(document, lines, lines + 2)
    refused = alayer.enter('A claim.', [entity_iri(document, 'REQ-01')], [evidence(document, 16), past])
    assert refused.status == 422
    assert refused.json['error'] == 'evidence-unresolved'
    assert refused.json['reference'] == past and refused.json['index'] == 1
    assert Assertion.objects.count() == 0


def test_the_stored_digest_is_the_digest_of_the_cited_lines_of_the_extraction(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    a = alayer.enter('Objective.', [entity_iri(document, 'REQ-01')], [evidence(document, 10, 12)]).json
    expected = sha256_of_lines(fixture_text('fixture.md'), 10, 12)
    assert a['evidence'][0]['digest'] == expected
    assert AssertionEvidence.objects.get(assertion_id=a['id']).digest == expected


def test_evidence_of_an_artifact_with_no_extraction_or_an_unknown_form_is_refused(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    about = [entity_iri(document, 'REQ-01')]
    unknown = evidence('00000000-0000-0000-0000-000000000000', 1)
    assert alayer.enter('X.', about, [unknown]).json['reference'] == unknown
    for bad in ({'artifactId': document, 'lineStart': 3, 'lineEnd': 2}, {'artifactId': 'nope', 'lineStart': 1,
                                                                          'lineEnd': 1},
                {'owner': 'core', 'recordClass': 'nothing', 'recordId': 'x', 'recordField': 'title'}, 'text'):
        refused = alayer.enter('X.', about, [bad])
        assert (refused.status, refused.json['error'], refused.json['reference']) == (422, 'evidence-unresolved', bad)
    assert Assertion.objects.count() == 0


def test_record_evidence_is_read_through_the_owners_direct_read(alayer):
    core = alayer.loopback
    wi = core.work_item()
    core.set_title(wi, 'Retry the upload\nthree times')
    alayer.settle()
    title = {'owner': 'core', 'recordClass': 'work_item', 'recordId': wi, 'recordField': 'title'}
    a = alayer.enter('The work item retries.', [WI + wi], [title])
    assert a.status == 201, a.body
    assert a.json['evidence'][0]['digest'] == sha256_of_lines('Retry the upload\nthree times', 1, 2)
    missing = dict(title, recordField='no_such_field')
    refused = alayer.enter('X.', [WI + wi], [missing])
    assert (refused.status, refused.json['reference']) == (422, missing)
    gone = dict(title, recordId='11111111-1111-1111-1111-111111111111')
    assert alayer.enter('X.', [WI + wi], [gone]).json['reference'] == gone


# --- REQ-03 ----------------------------------------------------------------------------------------

def test_an_entered_assertion_is_open_with_origin_entered_and_its_actor(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    a = alayer.enter('REQ-01 groups entities.', [entity_iri(document, 'REQ-01')], [evidence(document, 15, 16)],
                     actor='bob').json
    assert a['state'] == 'open' and a['origin'] == {'kind': 'entered', 'actor': 'bob'}
    [row] = {r['assertion']: r for r in alayer.assertions(entity_iri(document, 'REQ-01'))}.values()
    assert row['category'] == ASSERTION


def test_an_assertion_about_an_iri_the_layer_does_not_hold_is_refused_naming_it(alayer):
    document = alayer.upload_fixture()
    alayer.settle()
    absent = 'urn:vertair:work-item:00000000-0000-0000-0000-000000000000'
    refused = alayer.enter('X.', [entity_iri(document, 'REQ-01'), absent], [evidence(document, 16)])
    assert (refused.status, refused.json['error'], refused.json['entity']) == (422, 'unknown-entity', absent)
    for text, about in (('', [entity_iri(document, 'REQ-01')]), ('X.', []), ('X.', ['urn:vertair:assertion:1'])):
        assert alayer.enter(text, about, [evidence(document, 16)]).status in (400, 422)
    assert Assertion.objects.count() == 0


def test_a_restatement_candidate_is_entered_about_both_entities_and_promoted(alayer):
    from tests.test_semantics_specifications_corpus import UPLOADS
    for name, (filename, _) in UPLOADS.items():
        alayer.upload('corpus/' + name, filename=filename)
    alayer.settle()
    rows = alayer.run('shares-sources', 'FEATURE-GATEWAY#REQ-04')
    top = rows[0]['other']
    node = rows[0]['node']
    shared = [r for r in rows if r['other'] == top]
    assert len({r['path'] for r in shared}) >= 2
    pieces = [evidence(r['artifact'], int(r['lineStart']), int(r['lineEnd'])) for r in shared]
    a = alayer.enter(f'{rows[0]["otherIdentity"]} restates FEATURE-GATEWAY#REQ-04.', [node, top], pieces).json
    assert alayer.promote(a['id']).status == 200
    for entity in (node, top):
        found = [r for r in alayer.assertions(entity) if r['assertion'] == a['iri']]
        assert found and {r['category'] for r in found} == {PROMOTED_FACT}
        assert {r['promotedBy'] for r in found} == {PERSON}
