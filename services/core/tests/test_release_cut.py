"""
Release in Vertair REQ-03 to REQ-06 and REQ-11 (Core's part), and Release
Candidate Verdict REQ-01: what Core decides and records at the cut.

Every cut goes through the endpoint that the release-candidate job calls. The
git and code-host facts that the job derives are the body of the request, so
each test states them.
"""

from __future__ import annotations

import json
import threading
import uuid

import pytest
from django.db import connection, transaction
from django.test import Client

from workitems import project_config, releases, store
from workitems.models import (
    BetaDeploymentRecord, OutboxEvent, WorkItem, WorkItemReleaseDetail, WorkItemStoryDetail,
)

from tests.acceptance_support import accept
from tests.jira_fixture import permissive_jira, posted_comment_texts, requests_to  # noqa: F401 - a pytest fixture
from tests.test_admin import _admin_client, _work_item_form
from tests.test_expected_status import _sessions_waiting_on_a_lock
from tests.test_subtask_completion import (
    BASE, CANDIDATE, PR, PROJECT, STORY_DETAIL, awaiting_check, comments, contained_pull_request, cut, cut_facts,
    history, in_part, make, make_story, move, post_cut, refusal, report, status,
)
from tests.wait_support import wait_for

OTHER = 'd' * 40
CUT = {'decision': 'cut', 'candidateSha': CANDIDATE}
REFUSED = {'decision': 'refused'}
NOT_REQUESTED = {'decision': 'not-requested'}
EMPTY_REFUSAL = ('[system] release request rejected: the candidate holds nothing that is not already released'
                 '\n\nResolve this and request the release again.')


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def requested(name='A release'):
    """A release that a person has requested."""
    release = make(name, type_='release', status='proposed')
    move(release, 'in-progress')
    return release


def detail(release):
    """The release's detail as every reader gets it."""
    return Client().get(f'/work-items/{release}', {'full': 'true'}).json()['releaseDetail']


def released(*pull_requests, **facts):
    """The detail of a new release after its cut."""
    release = requested()
    assert cut(release, *pull_requests, **facts) == CUT
    return detail(release)


def refused(*pull_requests, **facts):
    """The refusal comment of a new release, or None when it is cut."""
    release = requested()
    if cut(release, *pull_requests, **facts) == CUT:
        return None
    assert status(release) == 'proposed'
    [comment] = comments(release)
    return comment.body


def report_candidate(release, sha=CANDIDATE):
    return Client().post(f'/admin/work-items/{release}/release-candidate', data=json.dumps({'candidateSha': sha}),
                         content_type='application/json')


def release_kinds(release):
    return [row.payload['kind'] for row in OutboxEvent.objects.filter(
        event_type=store.RELEASE_EVENT_TYPE, work_item_id=release).order_by('created_at')]


def written(release):
    """Everything that a cut could change."""
    return (status(release), history(release), [comment.body for comment in comments(release)],
            list(WorkItemReleaseDetail.objects.filter(work_item_id=release).values()), OutboxEvent.objects.count())


def names(entries):
    return [entry['name'] for entry in entries]


def delete(item_id):
    store.mark_work_item_deleted(item_id, actor='tester')


def feature(number):
    return contained_pull_request(number, branch='feature/new-behavior')


def breaking(number):
    return contained_pull_request(number, breaking=True)


# ---------------------------------------------------------------------------
# R REQ-03: one gate reads the pinned commit
# ---------------------------------------------------------------------------

def test_req03_a_requested_release_that_passes_the_gate_gets_its_candidate(clean_db):
    release = requested()

    assert cut(release, 1) == CUT

    recorded = detail(release)
    assert (recorded['candidate_sha'], recorded['baseSha']) == (CANDIDATE, BASE)
    assert status(release) == 'in-progress', 'the report of the candidate moves it, not the cut'
    assert comments(release) == [] and release_kinds(release) == ['requested']


def test_req03_a_refused_candidate_moves_the_release_back_and_publishes_no_release_event(clean_db):
    story = make_story('Checkout', status='in-review', pr=1)
    release = requested()

    assert cut(release, 1) == REFUSED

    assert history(release) == [('proposed', 'in-progress', 'a-person'), ('in-progress', 'proposed', 'system')]
    [comment] = comments(release)
    assert (comment.author, comment.body) == ('system', refusal(f'  - Checkout ({story})'))
    assert release_kinds(release) == ['requested']
    assert detail(release) is None, 'no candidate, no contents and no proposal'


def test_req03_a_repeated_cut_answers_with_the_recorded_candidate_and_changes_nothing(clean_db):
    """The job goes on with the recorded commit after a duplicate trigger, and
    after a re-run when Beta has moved."""
    release = requested()
    cut(release, 1)
    make_story('In review now', status='in-review', pr=2)
    before = written(release)

    assert cut(release, 1) == CUT
    assert cut(release, 1, 2, candidateSha=OTHER, commits=[OTHER]) == CUT
    assert written(release) == before


@pytest.mark.parametrize('at', ['proposed', 'in-review', 'done', 'cancelled'])
def test_req03_a_release_at_any_other_status_is_not_requested_and_changes_nothing(clean_db, at):
    release = make('A release', type_='release', status='proposed')
    if at == 'done':
        WorkItem.objects.filter(id=release).update(status=at)
    elif at != 'proposed':
        move(release, 'in-progress', at)
    before = written(release)

    assert cut(release, 1) == NOT_REQUESTED
    assert written(release) == before


def test_req03_the_request_itself_has_no_gate_and_the_cut_reads_the_status_of_that_moment(clean_db):
    """A story that a person reopens between the request and the cut is
    refused, and one accepted between them passes."""
    story = make_story('Checkout', status='in-review', pr=1)
    release = requested()
    assert status(release) == 'in-progress', 'a story at in-review does not refuse the request'
    accept(story)
    assert cut(release, 1) == CUT

    release = requested()
    move(story, 'in-progress')
    assert cut(release, 1) == REFUSED


def test_req03_a_second_refused_request_leaves_a_second_comment_and_a_repeated_trigger_none(clean_db):
    """Ruling G-4."""
    story = make_story(status='in-review', pr=1)
    release = requested()
    assert cut(release, 1) == REFUSED
    assert cut(release, 1) == NOT_REQUESTED
    assert len(comments(release)) == 1

    move(release, 'in-progress')
    assert cut(release, 1) == REFUSED
    first, second = comments(release)
    assert first.body == second.body and first.source_message_id != second.source_message_id

    accept(story)
    move(release, 'in-progress')
    assert cut(release, 1) == CUT
    assert len(comments(release)) == 2 and release_kinds(release) == ['requested'] * 3


def test_req03_the_candidate_never_changes_after_a_move_back_from_in_review(clean_db):
    release = requested()
    cut(release, 1)
    assert report_candidate(release).status_code == 200
    move(release, 'in-progress')

    assert cut(release, 2, candidateSha=OTHER) == CUT
    assert detail(release)['candidate_sha'] == CANDIDATE


def test_req03_a_project_with_an_external_tracker_gets_the_sent_commit_and_nothing_is_written(
        clean_db, permissive_jira):  # noqa: F811
    make_story(status='in-review', pr=1, key='TP-1')
    release = make('A release', type_='release', status='in-progress', key='TP-2')
    project_config.set_mode(PROJECT, 'jira')
    before = written(release)

    assert cut(release, 1) == CUT
    assert cut(release, candidateSha=OTHER) == {'decision': 'cut', 'candidateSha': OTHER}
    assert written(release) == before
    assert posted_comment_texts() == [] and requests_to('POST', '/issue/TP-2/transitions') == []


def at_the_same_time(*attempts):
    """Runs each attempt on its own connection, held at the release's row lock
    until all of them wait there."""
    answers = {}

    def run(name, attempt):
        try:
            answers[name] = attempt()
        finally:
            connection.close()

    return answers, [threading.Thread(target=run, args=each, daemon=True) for each in enumerate(attempts)]


def through_the_lock(release, threads, while_held=lambda: None):
    with transaction.atomic():
        WorkItem.objects.select_for_update().get(id=release)
        for thread in threads:
            thread.start()
        wait_for(lambda: _sessions_waiting_on_a_lock() == len(threads), timeout_s=20,
                 expected='every cut waiting for the release', observed=_sessions_waiting_on_a_lock)
        while_held()
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive(), 'a cut did not finish'


def test_req03_of_two_cuts_at_once_one_records_and_both_answer_with_its_commit(clean_db):
    release = requested()
    answers, threads = at_the_same_time(lambda: cut(release, 1), lambda: cut(release, 2, candidateSha=OTHER))

    through_the_lock(release, threads)

    recorded = WorkItemReleaseDetail.objects.get(work_item_id=release)
    assert answers[0] == answers[1] == {'decision': 'cut', 'candidateSha': recorded.candidate_sha}
    [only] = recorded.contents['pullRequests']
    assert only['url'] == PR.format(1 if recorded.candidate_sha == CANDIDATE else 2), 'one cut, not a mix of two'


def test_req03_of_two_refused_cuts_at_once_one_refuses_and_the_other_finds_no_request(clean_db):
    make_story(status='in-review', pr=1)
    release = requested()
    answers, threads = at_the_same_time(lambda: cut(release, 1), lambda: cut(release, 1))

    through_the_lock(release, threads)

    assert sorted(answer['decision'] for answer in answers.values()) == ['not-requested', 'refused']
    assert len(comments(release)) == 1


def test_req03_a_release_cancelled_while_the_cut_waits_gets_no_candidate(clean_db):
    release = requested()
    answers, threads = at_the_same_time(lambda: cut(release, 1))

    through_the_lock(release, threads, while_held=lambda: move(release, 'cancelled'))

    assert answers == {0: NOT_REQUESTED}
    assert detail(release) is None


def test_req03_a_refusal_that_cannot_move_the_release_back_leaves_no_comment(clean_db, monkeypatch):
    """The comment and the move are one transaction."""
    make_story(status='in-review', pr=1)
    release = requested()

    def fail(*args, **kwargs):
        raise RuntimeError('the move failed')

    monkeypatch.setattr(store, '_transition_status_core', fail)
    with pytest.raises(RuntimeError):
        releases.decide_cut(release, cut_facts(1))
    assert comments(release) == [] and status(release) == 'in-progress'


@pytest.mark.parametrize('facts', [
    {'candidateSha': 'abc1234'}, {'candidateSha': CANDIDATE + '\n'}, {'candidateSha': None}, {'baseSha': ''},
    {'pullRequests': None}, {'pullRequests': ['https://example/1']}, {'pullRequests': [{'url': PR.format(1)}]},
    {'pullRequests': [{**contained_pull_request(1), 'breaking': 'yes'}]},
    {'pullRequests': [{**contained_pull_request(1), 'url': ' '}]}, {'commits': ['short']}, {'commits': 'x'},
    {'versionTags': [1]}, {'declaredVersion': 1}, {'definitionOfDone': []},
])
def test_req03_a_malformed_fact_is_refused_with_400_and_changes_nothing(clean_db, facts):
    release = requested()
    before = written(release)

    response = post_cut(release, {**cut_facts(1), **facts})

    assert (response.status_code, response.json()['error']) == (400, 'VALIDATION_ERROR')
    assert written(release) == before


@pytest.mark.parametrize('key', sorted(cut_facts()))
def test_req03_a_missing_fact_is_refused_with_400(clean_db, key):
    """A fact that the job left out is never read as "none"."""
    body = cut_facts(1)
    del body[key]

    response = post_cut(requested(), body)

    assert response.status_code == 400 and key in response.json()['message']


def test_req03_a_cut_of_something_that_is_not_a_live_release_is_refused_with_400(clean_db):
    deleted = requested()
    delete(deleted)
    for unknown in (uuid.uuid4(), make('A task'), deleted):
        assert post_cut(unknown, cut_facts(1)).status_code == 400
    raw = Client().post(f'/admin/work-items/{requested()}/release-cut', data='{', content_type='application/json')
    assert raw.status_code == 400


# ---------------------------------------------------------------------------
# R REQ-04: the gate checks only what the candidate contains
# ---------------------------------------------------------------------------

def test_req04_an_item_at_in_review_blocks_only_with_a_contained_pull_request(clean_db):
    item = make('Alone', status='in-review', pr=1)

    assert refused(9) is None
    assert refused(1) == refusal(f'  - Alone ({item})')


def test_req04_a_story_at_in_review_blocks_when_only_its_subtasks_are_contained(clean_db):
    story = make_story('Checkout', status='in-review')
    make('One', parent=story, status='done', pr=1)
    make('Two', parent=story, status='done', pr=2)

    assert refused(1, 2) == refusal(f'  - Checkout ({story})')


def test_req04_an_open_story_blocks_only_the_candidate_that_holds_its_delivered_subtask(clean_db):
    story = make_story('Checkout')
    make('Delivered', parent=story, pr=1)
    make('Open', parent=story)
    report(1)

    assert refused(1) == refusal(in_part('Checkout', story))
    assert refused(9) is None, 'the candidate is older than the subtask'


def test_req04_an_open_story_blocks_through_a_subtask_of_its_subtask(clean_db):
    """Code of any descendant counts (specification §2.1)."""
    story = make_story('Checkout')
    make('Grandchild', parent=make('Child', parent=story), status='done', pr=1)

    assert refused(1) == refusal(in_part('Checkout', story))


def test_req04_a_story_with_an_open_check_has_its_own_line(clean_db):
    story = make_story('Checkout')
    make('Delivered', parent=story, pr=1)
    report(1)

    assert refused(1) == refusal(awaiting_check('Checkout', story))


@pytest.mark.parametrize('closed', ['done', 'cancelled', 'failed'])
def test_req04_a_closed_story_does_not_block(clean_db, closed):
    story = make_story(status=closed, pr=1)
    make(parent=story, status='done', pr=2)

    assert refused(1, 2) is None


def test_req04_an_empty_range_is_refused_with_its_own_line(clean_db):
    assert refused() == EMPTY_REFUSAL
    assert refused(commits=[OTHER]) is None, 'a commit with no pull request is something to release'


def test_req04_a_deleted_item_does_not_block(clean_db):
    delete(make('In review', status='in-review', pr=1))
    delete(make_story('Open', pr=2))

    assert refused(1, 2) is None


def test_req04_a_pull_request_of_a_deleted_subtask_does_not_hold_its_live_story(clean_db):
    story = make_story(status='in-review')
    subtask = make(parent=story, status='done', pr=1)
    assert refused(1) is not None
    delete(subtask)

    assert refused(1) is None


def test_req04_each_item_is_listed_once_and_a_custom_status_counts_as_its_baseline(clean_db):
    project_config.declare_custom_status(PROJECT, 'on-review', 'in-review')
    project_config.declare_custom_status(PROJECT, 'shipped', 'done')
    story = make_story('Checkout', status='on-review', pr=1)
    make('Subtask', parent=story, status='shipped', pr=2)
    make_story('Shipped', status='shipped', pr=3)

    assert refused(1, 2, 3) == refusal(f'  - Checkout ({story})')


# ---------------------------------------------------------------------------
# R REQ-05: the release lists what it contains
# ---------------------------------------------------------------------------

def test_req05_the_release_lists_exactly_the_contained_stories_and_the_loose_pull_request(clean_db):
    make_story('Released one', status='done', pr=1)
    make_story('Released two', status='done', pr=2)
    first = make_story('First', status='done', pr=3)
    second = make_story('Second', status='done')
    make('Half', parent=second, status='done', pr=4)
    make('Other half', parent=second, status='done', pr=5)
    third = make_story('Third', status='cancelled', pr=6)
    make_story('Merged later', status='done', pr=8)

    contents = released(3, 4, 5, 6, 7, commits=[OTHER, OTHER])['contents']

    assert contents == {
        'stories': [{'id': str(first), 'name': 'First', 'status': 'done'},
                    {'id': str(second), 'name': 'Second', 'status': 'done'},
                    {'id': str(third), 'name': 'Third', 'status': 'cancelled'}],
        'items': [],
        'pullRequests': [{'url': PR.format(7), 'commit': f'{7:040x}', 'branch': 'bugfix/a-repair'}],
        'commits': [OTHER],
    }


def test_req05_a_commit_that_an_item_recorded_is_listed_too(clean_db):
    store.attach_artifact(make_story('Recorded it', status='done'), 'commit', OTHER)

    contents = released(commits=[OTHER])['contents']

    assert contents == {'stories': [], 'items': [], 'pullRequests': [], 'commits': [OTHER]}


def test_req05_an_item_with_no_story_is_listed_apart(clean_db):
    parent = make('Parent')
    item = make('Loose task', parent=parent, status='done', pr=1)

    contents = released(1)['contents']

    assert contents['items'] == [{'id': str(item), 'name': 'Loose task', 'status': 'done'}]
    assert contents['stories'] == contents['pullRequests'] == []


def test_req05_deleted_items_are_left_out_and_their_code_stays_visible(clean_db):
    delete(make_story('Deleted', status='done', pr=1))
    delete(make('Deleted twin', status='done', pr=2))
    make('Live twin', status='done', pr=2)
    parent = make_story('Deleted parent', status='done')
    make('Live subtask', parent=parent, status='done', pr=3)
    delete(parent)

    contents = released(1, 2, 3)['contents']

    assert contents['stories'] == []
    assert names(contents['items']) == ['Live twin', 'Live subtask']
    assert [entry['url'] for entry in contents['pullRequests']] == [PR.format(1)]


def test_req05_the_list_does_not_depend_on_the_deployment_reports(clean_db):
    story = make_story('Checkout', status='in-progress')
    make('Subtask', parent=story, pr=1)
    accept(story)
    report(1)  # after the acceptance, whose record would otherwise keep the report from its deletion below
    with_report = released(1)['contents']
    assert BetaDeploymentRecord.objects.count() == 1
    BetaDeploymentRecord.objects.all().delete()

    assert released(1)['contents'] == with_report
    assert names(with_report['stories']) == ['Checkout']


def test_req05_a_story_renamed_reopened_or_deleted_after_the_cut_leaves_the_contents(clean_db):
    story = make_story('Checkout', status='done', pr=1)
    release = requested()
    cut(release, 1)
    before = detail(release)

    WorkItem.objects.filter(id=story).update(display_name='Renamed')
    move(story, 'in-progress')
    delete(story)

    assert detail(release) == before
    assert before['contents']['stories'] == [{'id': str(story), 'name': 'Checkout', 'status': 'done'}]


def test_req05_the_draft_notes_have_a_line_for_each_story_and_say_cancelled_or_failed(clean_db):
    for number, (name, at) in enumerate(
            [('Checkout', 'done'), ('Dropped  basket', 'cancelled'), ('Export', 'failed')], start=1):
        make_story(name, status=at, pr=number)

    assert released(1, 2, 3)['release_notes'] == '- Checkout\n- Dropped basket (cancelled)\n- Export (failed)'
    assert released(9)['release_notes'] is None, 'no story, no line'


def test_req05_a_release_that_has_notes_keeps_them(clean_db):
    make_story(status='done', pr=1)
    release = requested()
    WorkItemReleaseDetail.objects.create(work_item_id=release, release_notes='Written before')

    cut(release, 1)

    assert detail(release)['release_notes'] == 'Written before'


def test_req05_the_admin_page_shows_the_detail_and_offers_no_field_to_change_it(clean_db):
    make_story('Checkout', status='done', pr=1)
    release = requested()
    cut(release, 1)
    before = detail(release)
    client, page = _admin_client(clean_db), f'/django-admin/workitems/workitem/{release}/change/'

    shown = client.get(page).content.decode()
    assert CANDIDATE in shown and BASE in shown and '- Checkout' in shown
    for field in WorkItemReleaseDetail._meta.get_fields():
        if field.primary_key:  # the form's hidden key of the row
            continue
        assert f'name="release_detail-0-{field.name}"' not in shown

    form = _work_item_form(release, {
        'release_detail-TOTAL_FORMS': '1', 'release_detail-INITIAL_FORMS': '1',
        'release_detail-0-work_item': str(release), 'release_detail-0-candidate_sha': OTHER,
        'release_detail-0-release_notes': 'Changed',
    })
    assert client.post(page, data=form).status_code == 302
    assert detail(release) == before


# ---------------------------------------------------------------------------
# R REQ-06: Core proposes a version
# ---------------------------------------------------------------------------

@pytest.fixture
def two_stories(clean_db):
    """Pull requests 1 and 2 each belong to a story, and 9 to none."""
    make_story('One', status='done', pr=1)
    make_story('Two', status='done', pr=2)


@pytest.mark.parametrize('pull_requests, facts, version, rule, last', [
    ([1, feature(2)], {}, 'v1.3.0', 'minor', 'v1.2.3'),
    ([1, 2], {}, 'v1.2.4', 'patch', 'v1.2.3'),
    ([feature(1), breaking(2)], {}, 'v2.0.0', 'major', 'v1.2.3'),
    ([1, breaking(9)], {}, 'v2.0.0', 'major', 'v1.2.3'),
    ([1, feature(9)], {}, 'v1.2.4', 'patch', 'v1.2.3'),
    ([feature(1)], {'versionTags': []}, 'v0.1.0', 'first-release', None),
    ([1], {'declaredVersion': '1.4.0'}, 'v1.4.0', 'declared', 'v1.2.3'),
    ([1], {'declaredVersion': '1.4.0', 'versionTags': []}, 'v1.4.0', 'declared', None),
    ([1], {'declaredVersion': '1.2.3'}, 'v1.2.4', 'patch', 'v1.2.3'),
    ([1], {'declaredVersion': 'next'}, 'v1.2.4', 'patch', 'v1.2.3'),
    ([1], {'versionTags': ['nightly', 'v1.10']}, 'v0.1.0', 'first-release', None),
    ([1], {'versionTags': ['v1.10.0', 'v1.9.0', 'nightly', 'v1.11']}, 'v1.10.1', 'patch', 'v1.10.0'),
    ([1], {'versionTags': ['v1.2.3', 'v1.02.4', 'v01.3.0', '1.5.0', 'v2.0.0-rc.1']}, 'v1.2.4', 'patch', 'v1.2.3'),
])
def test_req06_the_first_rule_that_applies_proposes_the_version(
        two_stories, pull_requests, facts, version, rule, last):
    recorded = released(*pull_requests, **{'versionTags': ['v1.2.3'], **facts})

    assert (recorded['proposedVersion'], recorded['proposalRule'], recorded['lastVersionTag']) == (version, rule, last)
    assert recorded['version'] is None, 'the approval sets the version'


def test_req06_a_release_without_a_candidate_has_neither_a_version_nor_a_proposal(clean_db):
    make_story(status='in-review', pr=1)
    release = make('A release', type_='release', status='proposed')
    assert detail(release) is None
    move(release, 'in-progress')
    assert detail(release) is None
    cut(release, 1, versionTags=['v1.2.3'])
    assert status(release) == 'proposed' and detail(release) is None


def test_req06_the_proposal_does_not_change_after_the_cut(clean_db):
    release = requested()
    cut(release, 1, versionTags=['v1.2.3'])
    cut(release, 1, versionTags=['v1.2.3', 'v1.2.4'])

    assert detail(release)['proposedVersion'] == 'v1.2.4' and detail(release)['lastVersionTag'] == 'v1.2.3'


# ---------------------------------------------------------------------------
# R REQ-11: a report names the recorded candidate
# ---------------------------------------------------------------------------

def test_req11_a_report_of_another_commit_is_refused_and_changes_nothing(clean_db):
    release = requested()
    cut(release, 1)
    before = written(release)

    response = report_candidate(release, OTHER)

    assert response.status_code == 400
    assert CANDIDATE in response.json()['message'] and OTHER in response.json()['message']
    assert written(release) == before
    assert report_candidate(release).status_code == 200 and status(release) == 'in-review'


def test_req11_a_report_with_no_recorded_candidate_is_refused(clean_db):
    """Ruling G-5."""
    release = requested()
    before = written(release)

    response = report_candidate(release)

    assert response.status_code == 400 and 'no recorded candidate' in response.json()['message']
    assert written(release) == before


def test_req11_a_report_at_in_review_gives_no_advice_to_move_the_release_back(clean_db):
    release = requested()
    cut(release, 1)
    report_candidate(release)

    response = report_candidate(release)

    assert response.status_code == 400
    assert 'is at "in-review"' in response.json()['message'] and 'move it back' not in response.json()['message']


def test_req11_a_report_in_a_project_with_an_external_tracker_needs_no_cut(
        clean_db, permissive_jira, monkeypatch):  # noqa: F811
    for name in ('CANDIDATE_SHA', 'BUILD_IDENTIFIER', 'PREVIEW_URL'):
        monkeypatch.setenv(f'JIRA_{name}_FIELD_ID', f'cf_{name.lower()}')
    release = make('A release', type_='release', status='in-progress', key='TP-2')
    reviewed = make('Reviewed', type_='release', status='in-review', key='TP-3')
    project_config.set_mode(PROJECT, 'jira')

    assert report_candidate(release, 'abc1234').status_code == 202
    assert 'move it back to "in-progress" first' in report_candidate(reviewed).json()['message']


# ---------------------------------------------------------------------------
# V REQ-01: the criteria of the candidate and the id of its check
# ---------------------------------------------------------------------------

def story_with(name, criteria, number, at='done'):
    return make_story(name, status=at, pr=number, storyDetail={**STORY_DETAIL, 'acceptanceCriteria': criteria})


def test_verdict_req01_the_criteria_are_the_stories_then_the_file_each_with_its_source(clean_db):
    story_with('Checkout', '- Pays by card\n- Sends a receipt', 1)
    story_with('Export', '1. Has a header\n2. Has every row\n3. Opens in a spreadsheet', 2)
    of_stories = [
        'Story Checkout: Pays by card', 'Story Checkout: Sends a receipt',
        'Story Export: Has a header', 'Story Export: Has every row', 'Story Export: Opens in a spreadsheet',
    ]

    with_file = released(1, 2, definitionOfDone=(
        '# Release definition of done\n\nEvery release meets these.\n\n'
        '- No page shows an error.\r\n* The site loads.\n'))
    assert with_file['criteria'] == [*of_stories, 'Release: No page shows an error.', 'Release: The site loads.']
    assert released(1, 2)['criteria'] == of_stories, 'no file'


def test_verdict_req01_equal_lines_are_one_criterion(clean_db):
    story_with('Checkout', 'Pays by card', 1)
    story_with('Checkout', 'Pays by card', 2)
    story_with('Export', 'Pays by card', 3)

    assert released(1, 2, 3)['criteria'] == ['Story Checkout: Pays by card', 'Story Export: Pays by card']


def test_verdict_req01_a_name_with_a_list_marker_stays_whole_and_its_whitespace_is_joined(clean_db):
    """Ruling G-3 for the whitespace."""
    story_with('1. Login', 'Signs in', 1)
    story_with('Two\n  lines', 'Reads well', 2)

    assert released(1, 2)['criteria'] == ['Story 1. Login: Signs in', 'Story Two lines: Reads well']


def test_verdict_req01_a_story_with_no_criteria_adds_no_line(clean_db):
    """Ruling G-11. A release with no criterion at all has no check."""
    WorkItemStoryDetail.objects.filter(work_item_id=make_story('No detail', status='done', pr=1)).delete()
    story_with('Checkout', 'Pays by card', 2)

    assert released(1, 2)['criteria'] == ['Story Checkout: Pays by card']
    empty = released(1, definitionOfDone='# A heading\n\nA sentence.\n')
    assert empty['criteria'] == [] and empty['checkId'] is None and empty['candidate_sha'] == CANDIDATE


def test_verdict_req01_later_edits_change_neither_the_criteria_nor_the_check(clean_db):
    story = story_with('Checkout', 'Pays by card', 1)
    release = requested()
    cut(release, 1, definitionOfDone='- The site loads.')
    before = detail(release)

    WorkItemStoryDetail.objects.filter(work_item_id=story).update(acceptance_criteria='Something else')
    WorkItem.objects.filter(id=story).update(display_name='Renamed')
    cut(release, 1, definitionOfDone='- Another line.')

    assert detail(release) == before
    assert before['criteria'] == ['Story Checkout: Pays by card', 'Release: The site loads.']


def test_verdict_req01_the_check_id_is_made_from_the_release_and_its_candidate(clean_db):
    story_with('Checkout', 'Pays by card', 1)
    release = requested()
    assert releases.check_id(None) is None
    cut(release, 1)

    expected = str(uuid.uuid5(release, CANDIDATE))
    assert detail(release)['checkId'] == expected

    report_candidate(release)
    event = OutboxEvent.objects.get(event_type='work_item.release_candidate_recorded', work_item_id=release)
    assert event.payload == {'id': str(release), 'candidateSha': CANDIDATE, 'buildIdentifier': None,
                             'previewUrl': None, 'checkId': expected}


# ---------------------------------------------------------------------------
# The migration
# ---------------------------------------------------------------------------

def test_the_new_columns_accept_a_row_from_an_older_core(clean_db):
    release = make('A release', type_='release', status='in-progress')
    with connection.cursor() as cursor:
        cursor.execute('INSERT INTO work_item_release_detail (work_item_id, candidate_sha) VALUES (%s, %s)',
                       [release, CANDIDATE])

    recorded = detail(release)
    assert recorded['recorded'] is True and recorded['candidate_sha'] == CANDIDATE
    for key in ('baseSha', 'contents', 'criteria', 'lastVersionTag', 'proposedVersion', 'proposalRule', 'checkId',
                'version', 'mergeSha', 'deployedAt', 'tag'):
        assert recorded[key] is None, key
