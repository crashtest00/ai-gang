"""
Release in Vertair REQ-01 (the person's routes) and REQ-07 (the approval).

Every act goes through its route with a signed-in person, as the interface
calls it. The cut and the candidate's report go through the endpoints that the
release-candidate job calls.
"""

from __future__ import annotations

import json
import uuid

import pytest
from django.test import Client

from library.auth import issue_project_token
from tests.jira_fixture import permissive_jira, requests_to  # noqa: F401 - a pytest fixture
from tests.test_library_app_support import agent_client, bearer, csrf, issue, person as person_outside_the_group
from tests.test_library_work_item import person
from tests.test_release_cut import CUT, at_the_same_time, delete, detail, release_kinds, through_the_lock
from tests.test_subtask_completion import (
    BASE, CANDIDATE, PROJECT, cut, history, jira_mode, make, make_story, move, status,
)
from workitems import project_config, release_approval, store
from workitems.models import (
    AcceptanceEntry, AcceptanceRecord, AccessLog, OutboxEvent, WorkItem, WorkItemComment, WorkItemHistory,
    WorkItemReleaseDetail,
)

MERGE = 'e' * 40
CRITERIA = ['Release: The site loads.', 'Release: No page shows an error.']
DEFINITION = '- The site loads.\n- No page shows an error.\n'
REPORT = {'candidateSha': CANDIDATE, 'buildIdentifier': 'build-7', 'previewUrl': 'https://candidate.example.com'}
ACTS = ['request', 'cancel', 'approve']


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

@pytest.fixture
def alice(clean_db):
    return person()


def url(release, act=None):
    return f'/api/work-items/{release}/release' + (f'/{act}' if act else '')


def post(client, path, body, *, token=None, **headers):
    token = csrf(client) if token is None else token
    return client.post(path, body if isinstance(body, str) else json.dumps(body), content_type='application/json',
                       headers={'X-CSRFToken': token, **headers})


def act(client, release, name, **body):
    return post(client, url(release, name), body)


def read(client, release):
    answer = client.get(url(release))
    assert answer.status_code == 200, answer.content
    return answer.json()


def entry(criterion, decision='accepted', **more):
    return {'criterion': criterion, 'decision': decision, **more}


def in_review(name='A release', *pull_requests, **facts):
    """A release whose candidate is cut and reported."""
    release = make(name, type_='release', status='proposed')
    move(release, 'in-progress')
    assert cut(release, *(pull_requests or (1,)), **{'versionTags': ['v1.2.3'], **facts}) == CUT
    answer = Client().post(f'/admin/work-items/{release}/release-candidate', data=json.dumps(REPORT),
                           content_type='application/json')
    assert answer.status_code == 200 and status(release) == 'in-review', answer.content
    return release


def approval(**changed):
    """The body that approves an unchanged release with no criteria."""
    return {'status': 'in-review', 'candidateSha': CANDIDATE, 'version': 'v1.3.0', 'notes': 'What is new.',
            'entries': [], 'checkId': None, 'verdictAt': None, **changed}


def approve_as(release, username='a-person'):
    """The approval of a release at `in-review`, for a test whose subject is
    what follows it: every criterion is accepted, with a version above all."""
    recorded = WorkItemReleaseDetail.objects.get(work_item_id=release)
    release_approval.approve(
        release, person=username, status='in-review', candidate_sha=recorded.candidate_sha, version='v9.0.0', notes='',
        entries=release_approval.acceptance.validate_entries([entry(each) for each in recorded.criteria or []]),
        check_id=None, verdict_at=None)


def approve(client, release, **changed):
    return act(client, release, 'approve', **approval(**changed))


def stored():
    """Everything that an act may change."""
    return tuple(list(rows) for rows in (
        AcceptanceRecord.objects.order_by('id').values(), AcceptanceEntry.objects.order_by('id').values(),
        WorkItemReleaseDetail.objects.order_by('work_item_id').values(),
        WorkItem.all_objects.order_by('id').values_list('id', 'status'),
        WorkItemHistory.objects.order_by('id').values_list('id', flat=True),
        WorkItemComment.objects.order_by('id').values_list('id', flat=True),
        OutboxEvent.objects.order_by('id').values_list('id', flat=True)))


def assert_refused(answer, before, code, error=None, says=''):
    assert answer.status_code == code, answer.content
    assert error is None or answer.json()['error'] == error, answer.content
    assert says in answer.json()['message']
    assert stored() == before


def refusals():
    return list(AccessLog.objects.filter(operation='recordAcceptance.refused').order_by('id')
                .values_list('work_item_id', 'actor'))


def merged(release):
    """What the production job's first report leaves (R REQ-10)."""
    WorkItemReleaseDetail.objects.filter(work_item_id=release).update(merge_sha=MERGE)


# ---------------------------------------------------------------------------
# REQ-01: a person creates and requests a release
# ---------------------------------------------------------------------------

def test_req01_a_person_creates_a_release_and_requests_it(alice):
    created = post(alice, '/api/releases', {'project': PROJECT, 'name': ' Spring '})
    assert created.status_code == 201, created.content
    shown = created.json()
    assert (shown['name'], shown['project'], shown['status'], shown['version']) == ('Spring', PROJECT, 'proposed', None)
    assert (shown['canRequest'], shown['canCancel'], shown['canApprove']) == (True, True, False)

    answer = act(alice, shown['id'], 'request', status='proposed')

    assert answer.status_code == 200 and answer.json()['status'] == 'in-progress'
    assert history(shown['id']) == [('proposed', 'in-progress', 'alice')]
    assert release_kinds(shown['id']) == ['requested']
    assert answer.json() == read(alice, shown['id'])


@pytest.mark.parametrize('body', [
    {}, {'project': PROJECT}, {'name': 'x'}, {'project': PROJECT, 'name': ' '}, {'project': '', 'name': 'x'},
    {'project': PROJECT, 'name': 1}, {'project': PROJECT, 'name': 'a\x00b'}, {'project': PROJECT, 'name': '\ud800'},
    {'project': PROJECT, 'name': 'x', 'version': 'v1.0.0'}, {'project': PROJECT, 'name': 'x', 'status': 'done'},
    [], 'not json'])
def test_req01_a_creation_takes_a_project_and_a_name_and_nothing_else(alice, body):
    before = stored()
    assert_refused(post(alice, '/api/releases', body), before, 400, 'invalid body')


def test_req01_two_identical_requests_start_one_job(alice):
    release = make('A release', type_='release', status='proposed')
    assert act(alice, release, 'request', status='proposed').status_code == 200
    before = stored()

    assert_refused(act(alice, release, 'request', status='proposed'), before, 409, 'STATUS_CHANGED')
    assert release_kinds(release) == ['requested']


def test_req01_of_two_requests_at_once_one_starts_the_job(alice):
    release = make('A release', type_='release', status='proposed')
    bob, tokens = person('bob'), {}
    tokens[alice], tokens[bob] = csrf(alice), csrf(bob)
    answers, threads = at_the_same_time(*[
        lambda client=client: post(client, url(release, 'request'), {'status': 'proposed'}, token=tokens[client])
        for client in (alice, bob)])

    through_the_lock(release, threads)

    assert sorted(answer.status_code for answer in answers.values()) == [200, 409]
    assert release_kinds(release) == ['requested'] and len(history(release)) == 1


def test_req01_a_release_that_is_not_proposed_is_not_requested(alice):
    release = in_review()
    before = stored()
    assert_refused(act(alice, release, 'request', status='in-review'), before, 409, 'NOT_PROPOSED')


# ---------------------------------------------------------------------------
# REQ-01: a person cancels a release
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('at', ['proposed', 'in-progress', 'in-review', 'failed'])
def test_req01_a_release_that_is_not_merged_is_cancelled_from_every_status(alice, at):
    release = make('A release', type_='release', status=at)
    assert read(alice, release)['canCancel']

    answer = act(alice, release, 'cancel', status=at)

    assert answer.status_code == 200 and answer.json()['status'] == 'cancelled'
    assert history(release) == [(at, 'cancelled', 'alice')] and release_kinds(release)[-1:] == ['abandoned']


def test_req01_an_approved_release_is_cancelled_before_its_merge(alice):
    release = in_review()
    assert approve(alice, release).status_code == 200
    assert read(alice, release)['canCancel']
    assert act(alice, release, 'cancel', status='done').status_code == 200
    assert release_kinds(release) == ['requested', 'done', 'abandoned']


@pytest.mark.parametrize('at', ['in-progress', 'in-review', 'done'])
def test_req01_a_release_with_a_merge_commit_is_not_cancelled(alice, at):
    release = in_review()
    if at == 'done':
        approve(alice, release)
    WorkItem.objects.filter(id=release).update(status=at)
    merged(release)
    before = stored()

    assert_refused(act(alice, release, 'cancel', status=at), before, 409, says=MERGE)
    assert not read(alice, release)['canCancel']


def test_req01_a_release_at_done_with_no_approval_is_not_cancelled(alice):
    """An install that upgrades has such releases."""
    release = make('Before the upgrade', type_='release', status='in-review')
    WorkItem.objects.filter(id=release).update(status='done')
    before = stored()

    assert_refused(act(alice, release, 'cancel', status='done'), before, 409, says='release-done')
    assert not read(alice, release)['canCancel']


def test_req01_a_cancelled_release_is_not_cancelled_again(alice):
    release = make('A release', type_='release', status='cancelled')
    before = stored()
    assert_refused(act(alice, release, 'cancel', status='cancelled'), before, 409, 'ALREADY_CANCELLED')
    assert not read(alice, release)['canCancel']


def test_req01_a_cancellation_reads_the_merge_commit_under_the_lock(alice):
    """The production job writes it while it holds the release's row."""
    release = in_review()
    approve(alice, release)
    token = csrf(alice)
    answers, threads = at_the_same_time(
        lambda: post(alice, url(release, 'cancel'), {'status': 'done'}, token=token))

    through_the_lock(release, threads, while_held=lambda: merged(release))

    assert answers[0].status_code == 409 and MERGE in answers[0].json()['message']
    assert status(release) == 'done'


def test_req01_a_cancellation_compares_the_status_under_the_lock(alice):
    """A release that is approved while the cancellation waits is no longer
    the one that the person cancelled."""
    release, token = in_review(), csrf(alice)
    answers, threads = at_the_same_time(
        lambda: post(alice, url(release, 'cancel'), {'status': 'in-review'}, token=token))

    through_the_lock(release, threads, while_held=lambda: approve_as(release))

    assert answers[0].status_code == 409 and answers[0].json()['error'] == 'STATUS_CHANGED'
    assert status(release) == 'done'


def test_req01_a_release_whose_cut_failed_is_cancelled_and_a_new_one_is_cut(alice):
    stuck = make('Stuck', type_='release', status='proposed')
    move(stuck, 'in-progress')
    assert act(alice, stuck, 'cancel', status='in-progress').status_code == 200

    new = post(alice, '/api/releases', {'project': PROJECT, 'name': 'New'}).json()['id']
    assert act(alice, new, 'request', status='proposed').status_code == 200
    assert cut(new, 1) == CUT


# ---------------------------------------------------------------------------
# REQ-01: who may act, and on what
# ---------------------------------------------------------------------------

@pytest.mark.parametrize('name', ACTS)
def test_req01_an_act_on_a_release_that_moved_since_answers_409_and_changes_nothing(alice, name):
    release = in_review()
    body = approval(status='proposed') if name == 'approve' else {'status': 'proposed'}
    before = stored()
    assert_refused(act(alice, release, name, **body), before, 409, 'STATUS_CHANGED', '`in-review`')


def every_post(release):
    return [('/api/releases', {'project': PROJECT, 'name': 'x'}), (url(release, 'request'), {'status': 'proposed'}),
            (url(release, 'cancel'), {'status': 'proposed'}), (url(release, 'approve'), approval())]


def test_req01_an_agents_credential_answers_403_to_every_act(alice):
    release = make('A release', type_='release', status='proposed')
    before, token = stored(), bearer(issue().token)
    for path, body in every_post(release):
        assert post(agent_client(), path, body, token='', **token).status_code == 403
    assert stored() == before


def test_req01_no_session_answers_401_to_every_act_and_the_read(alice):
    release = make('A release', type_='release', status='proposed')
    before = stored()
    for path, body in every_post(release):
        assert post(Client(enforce_csrf_checks=True), path, body, token='').status_code == 401
    assert Client().get(url(release)).status_code == 401
    assert stored() == before


def test_req01_a_session_without_its_csrf_token_answers_403_to_every_act(alice):
    release = in_review()
    before = stored()
    for path, body in every_post(release):
        assert post(alice, path, body, token='').status_code == 403
    assert stored() == before and refusals() == []


@pytest.mark.parametrize('name', ACTS)
def test_req01_an_act_on_what_is_no_release_answers_404(alice, name):
    body = approval() if name == 'approve' else {'status': 'in-review'}
    deleted = in_review()
    delete(deleted)
    for target in ('not-an-id', uuid.uuid4(), make_story(status='in-review'), deleted):
        before = stored()
        answer = act(alice, target, name, **body)
        assert answer.status_code == 404, answer.content
        assert stored() == before
        assert alice.get(url(target)).status_code == 404


@pytest.mark.parametrize('name', ['request', 'cancel'])
@pytest.mark.parametrize('body', [{}, {'status': None}, {'status': 'proposed', 'more': 1}, {'status': 'a\x00'}, []])
def test_req01_an_act_takes_the_status_and_nothing_else(alice, name, body):
    release = make('A release', type_='release', status='proposed')
    before = stored()
    assert_refused(post(alice, url(release, name), body), before, 400, 'invalid body')


def test_req01_a_release_of_an_external_tracker_is_shown_and_not_acted_on(alice, permissive_jira):  # noqa: F811
    release = make('A release', type_='release', status='in-review', key='TP-1')
    jira_mode()
    shown, before = read(alice, release), stored()
    assert not (shown['recorded'] or shown['canRequest'] or shown['canCancel'] or shown['canApprove'])
    assert 'external tracker' in shown['reason']
    for name, body in (('request', {'status': 'in-review'}), ('cancel', {'status': 'in-review'}),
                       ('approve', approval())):
        assert_refused(act(alice, release, name, **body), before, 409, 'WRITE_GATE_REJECTED')
    assert requests_to('POST', '/issue/TP-1/transitions') == []


def test_req01_the_read_shows_what_the_interface_needs(alice):
    make_story('Checkout', status='done', pr=1)
    release = in_review('Spring', 1, definitionOfDone=DEFINITION)

    shown = read(alice, release)

    criteria = ['Story Checkout: a', *CRITERIA]
    recorded = detail(release)
    assert shown == {
        'id': str(release), 'project': PROJECT, 'name': 'Spring', 'status': 'in-review', 'recorded': True,
        'canRequest': False, 'canCancel': True, 'canApprove': True, 'reason': None, 'notes': '- Checkout',
        'candidateSha': CANDIDATE, 'buildIdentifier': 'build-7', 'previewUrl': REPORT['previewUrl'],
        'baseSha': BASE, 'contents': recorded['contents'], 'lastVersionTag': 'v1.2.3', 'proposedVersion': 'v1.2.4',
        'proposalRule': 'patch', 'version': None, 'mergeSha': None, 'deployedAt': None, 'tag': None,
        'criteria': [{'position': at, 'criterion': text} for at, text in enumerate(criteria, start=1)]}


@pytest.mark.parametrize('at', ['proposed', 'in-progress', 'done', 'cancelled'])
def test_req01_the_read_offers_no_approval_outside_in_review(alice, at):
    release = make('A release', type_='release', status='proposed')
    WorkItem.objects.filter(id=release).update(status=at)
    shown = read(alice, release)
    assert not shown['canApprove'] and f'`{at}`' in shown['reason']
    assert shown['criteria'] == [] and shown['contents'] is None


# ---------------------------------------------------------------------------
# REQ-07: the approval
# ---------------------------------------------------------------------------

def test_req07_an_approval_records_the_release_and_publishes_one_done_event(alice):
    release = in_review('Spring', 1, definitionOfDone=DEFINITION)

    answer = approve(alice, release, entries=[
        entry(CRITERIA[1], 'accepted-with-qualification', note='One old page.', acceptedRisk='Low'), entry(CRITERIA[0])])

    assert answer.status_code == 200, answer.content
    shown = answer.json()
    assert (shown['status'], shown['version'], shown['notes']) == ('done', 'v1.3.0', 'What is new.')
    [record] = AcceptanceRecord.objects.all()
    assert (record.work_item_id, record.accepted_by, record.revision, record.build_identifier, record.beta_url) == (
        release, 'alice', CANDIDATE, 'build-7', REPORT['previewUrl'])
    assert list(AcceptanceEntry.objects.filter(record=record).order_by('position')
                .values_list('criterion', 'decision', 'note', 'accepted_risk')) == [
        (CRITERIA[0], 'accepted', None, None), (CRITERIA[1], 'accepted-with-qualification', 'One old page.', 'Low')]
    assert history(release)[-1] == ('in-review', 'done', 'alice')
    assert release_kinds(release) == ['requested', 'done']


def test_req07_a_release_without_criteria_gets_a_record_without_entries(alice):
    release = in_review()
    assert approve(alice, release, notes='').status_code == 200
    assert AcceptanceRecord.objects.count() == 1 and AcceptanceEntry.objects.count() == 0
    assert read(alice, release)['notes'] == ''


def test_req07_a_custom_status_for_done_does_not_change_where_an_approval_leads(alice):
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    release = in_review()
    assert approve(alice, release).json()['status'] == 'done'


@pytest.mark.parametrize('at', ['proposed', 'in-progress', 'failed'])
def test_req07_a_release_that_is_not_in_review_is_not_approved(alice, at):
    release = in_review()
    WorkItem.objects.filter(id=release).update(status=at)
    before = stored()
    assert_refused(approve(alice, release, status=at), before, 409, 'NOT_IN_REVIEW')


def test_req07_another_candidate_is_not_approved(alice):
    release = in_review()
    before = stored()
    assert_refused(approve(alice, release, candidateSha='d' * 40), before, 409, 'CANDIDATE_CHANGED')


def test_req07_a_release_without_recorded_contents_is_not_approved(alice):
    """One that an older version cut. It is cancelled instead."""
    release = in_review()
    WorkItemReleaseDetail.objects.filter(work_item_id=release).update(contents=None)
    before, shown = stored(), read(alice, release)
    assert_refused(approve(alice, release), before, 409, 'NO_CONTENTS')
    assert not shown['canApprove'] and 'contents' in shown['reason'] and shown['canCancel']


def test_req07_a_release_with_no_detail_is_not_approved(alice):
    release = make('A release', type_='release', status='in-review')
    before = stored()
    assert_refused(approve(alice, release), before, 409, 'NO_CONTENTS')


def test_req07_a_rejected_entry_is_refused_before_anything_is_recorded(alice, monkeypatch):
    release = in_review(definitionOfDone=DEFINITION)
    before = stored()
    monkeypatch.setattr(release_approval.acceptance, 'record_acceptance',
                        lambda *args, **kwargs: pytest.fail('the record was written'))
    assert_refused(approve(alice, release, entries=[
        entry(CRITERIA[0]), entry(CRITERIA[1], 'rejected', note='A page fails.')]), before, 409, 'REJECTED_CRITERION')


@pytest.mark.parametrize('given', [[], CRITERIA[:1], [*CRITERIA, 'Another'], [*CRITERIA, CRITERIA[0]]])
def test_req07_an_approval_decides_every_criterion_once_and_no_other(alice, given):
    release = in_review(definitionOfDone=DEFINITION)
    before = stored()
    assert_refused(approve(alice, release, entries=[entry(text) for text in given]), before, 409, 'CRITERIA_MISMATCH')


@pytest.mark.parametrize('version', ['v2.0.0', 'v1.3.0', 'v1.2.4', 'v1.10.0'])
def test_req07_a_version_above_the_last_tag_is_accepted(alice, version):
    assert approve(alice, in_review(), version=version).json()['version'] == version


@pytest.mark.parametrize('version', [
    'v1.2.3', 'v1.2.0', '1.3', '', '1.3.0', 'v1.3.0 ', 'v01.3.0', 'v1.3.0-rc.1', 'v' + '9' * 5000 + '.0.0'])
def test_req07_a_version_that_is_malformed_or_not_above_the_last_tag_is_refused(alice, version):
    release = in_review()
    before = stored()
    assert_refused(approve(alice, release, version=version), before, 409, 'VERSION_REFUSED')


def test_req07_a_first_release_takes_any_well_formed_version(alice):
    assert approve(alice, in_review(versionTags=[]), version='v0.0.1').status_code == 200


def test_req07_a_version_is_above_that_of_every_other_approved_release(alice):
    first, second = in_review('First'), in_review('Second')
    assert approve(alice, first, version='v1.10.0').status_code == 200
    before = stored()
    for version in ('v1.10.0', 'v1.9.0'):
        assert_refused(approve(alice, second, version=version), before, 409, 'VERSION_REFUSED', '`v1.10.0`')

    assert act(alice, first, 'cancel', status='done').status_code == 200
    assert approve(alice, second, version='v1.10.0').status_code == 200, 'a cancellation frees the version'


def test_req07_the_version_of_a_deleted_approved_release_stays_taken(alice):
    first, second = in_review('First'), in_review('Second')
    approve(alice, first)
    delete(first)
    before = stored()
    assert_refused(approve(alice, second), before, 409, 'VERSION_REFUSED', '`v1.3.0`')


def test_req07_a_release_at_a_custom_done_status_and_one_without_a_version(alice):
    """Both are what an upgrade can leave. Another project's version is free."""
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    custom, old, release = in_review('Custom'), in_review('Old'), in_review('New')
    WorkItem.objects.filter(id__in=[custom, old]).update(status='shipped')
    WorkItemReleaseDetail.objects.filter(work_item_id=custom).update(version='v1.4.0')
    before = stored()
    assert_refused(approve(alice, release), before, 409, 'VERSION_REFUSED', '`v1.4.0`')

    WorkItem.objects.filter(id=custom).update(project='another-project')
    assert approve(alice, release).status_code == 200


def test_req07_the_version_the_notes_and_the_record_never_change_after_an_approval(alice):
    release = in_review()
    approve(alice, release)
    kept = stored()[:3]
    assert_refused(approve(alice, release, status='done', version='v9.0.0'), stored(), 409, 'NOT_IN_REVIEW')

    # Cancelled and reopened by hand, it is still the release that was approved.
    move(release, 'cancelled', 'in-review')
    assert not read(alice, release)['canApprove']
    assert_refused(approve(alice, release, version='v9.0.0', notes='Other'), stored(), 409, 'ALREADY_APPROVED')
    assert stored()[:3] == kept


def test_req07_the_check_can_refuse_an_approval_and_gets_what_the_person_saw(alice, monkeypatch):
    """The one place where the candidate's check adds its rule."""
    release = in_review(definitionOfDone=DEFINITION)
    before, asked = stored(), []

    def refusing(item, entries, check_id, verdict_at):
        asked.append((item.id, [each['criterion'] for each in entries], check_id, verdict_at))
        return 'The check is not finished.'

    monkeypatch.setattr(release_approval, 'verdict_refusal', refusing)
    assert_refused(approve(alice, release, entries=[entry(text) for text in reversed(CRITERIA)], checkId='c-1',
                           verdictAt='2026-01-01T00:00:00Z'), before, 409, 'VERDICT_REFUSED', 'not finished')
    assert asked == [(release, CRITERIA, 'c-1', '2026-01-01T00:00:00Z')]


@pytest.mark.parametrize('changed', [
    {'version': None}, {'notes': None}, {'candidateSha': 1}, {'entries': None}, {'entries': ['x']},
    {'entries': [{'criterion': 'x', 'decision': 'maybe'}]}, {'checkId': 1}, {'verdictAt': []}, {'more': 1},
    {'notes': 'a\x00b'}, {'version': '\ud800'}, {'entries': [{'criterion': '\x00', 'decision': 'accepted'}]}])
def test_req07_a_malformed_approval_answers_400(alice, changed):
    release = in_review()
    before = stored()
    assert_refused(approve(alice, release, **changed), before, 400, 'invalid body')


@pytest.mark.parametrize('key', sorted(approval()))
def test_req07_an_approval_names_every_field(alice, key):
    release = in_review()
    before = stored()
    body = {name: value for name, value in approval().items() if name != key}
    assert_refused(act(alice, release, 'approve', **body), before, 400, 'invalid body', key)


@pytest.mark.parametrize('kind', ['agent', 'project'])
def test_req07_a_programs_credential_is_refused_and_the_refusal_recorded(alice, kind):
    release = in_review()
    if kind == 'agent':
        issued = issue()
        token, actor = issued.token, issued.name
    else:
        token, actor = issue_project_token(PROJECT)[1], f'project:{PROJECT}'
    before = stored()

    answer = post(agent_client(), url(release, 'approve'), approval(), token='', **bearer(token))

    assert_refused(answer, before, 403, says='A person approves a release')
    assert refusals() == [(release, actor)]
    assert post(agent_client(), url('not-an-id', 'approve'), {}, token='', **bearer(token)).status_code == 403
    assert refusals()[1:] == [(None, actor)]


@pytest.mark.parametrize('username, permitted', [('managing-session', True), ('no-permission', False)])
def test_req07_an_account_that_may_not_approve_is_refused_and_the_refusal_recorded(alice, username, permitted):
    release = in_review()
    client = (person_outside_the_group if permitted else person)(username, permitted=permitted)
    before = stored()
    assert_refused(post(client, url(release, 'approve'), approval(), token=''), before, 403, says='`assignable-users`')
    assert refusals() == [(release, username)]
    if permitted:
        shown = read(client, release)
        assert not shown['canApprove'] and '`assignable-users`' in shown['reason']


def test_req07_of_two_approvals_at_once_one_is_recorded(alice):
    release = in_review()
    bob = person('bob')
    tokens = {alice: csrf(alice), bob: csrf(bob)}
    answers, threads = at_the_same_time(*[
        lambda client=client: post(client, url(release, 'approve'), approval(), token=tokens[client])
        for client in (alice, bob)])

    through_the_lock(release, threads)

    assert sorted(answer.status_code for answer in answers.values()) == [200, 409]
    assert AcceptanceRecord.objects.count() == 1 and release_kinds(release) == ['requested', 'done']


def test_req07_of_two_releases_approved_at_once_with_one_version_one_is_recorded(alice):
    first, second = sorted([in_review('First'), in_review('Second')])
    bob = person('bob')
    tokens = {alice: csrf(alice), bob: csrf(bob)}
    answers, threads = at_the_same_time(*[
        lambda client=client, release=release: post(client, url(release, 'approve'), approval(), token=tokens[client])
        for client, release in ((alice, first), (bob, second))])

    through_the_lock(first, threads)

    assert sorted(answer.status_code for answer in answers.values()) == [200, 409]
    [refused] = [answer for answer in answers.values() if answer.status_code == 409]
    assert refused.json()['error'] == 'VERSION_REFUSED'
    assert AcceptanceRecord.objects.count() == 1


def test_req07_a_failure_after_the_record_leaves_no_record_and_the_release_in_review(alice, monkeypatch):
    release = in_review()
    before, token, seen = stored(), csrf(alice), []

    def failing(*args, **kwargs):
        seen.append(AcceptanceRecord.objects.count())
        raise RuntimeError('the move failed')

    monkeypatch.setattr(store, '_transition_status_core', failing)
    with pytest.raises(RuntimeError):
        post(alice, url(release, 'approve'), approval(), token=token)

    assert seen == [1] and stored() == before and status(release) == 'in-review'
