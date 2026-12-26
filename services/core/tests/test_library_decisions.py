"""
Decision Card REQ-01 and REQ-02: ``GET /api/decisions`` and
``GET /api/decisions/<id>`` through Core's real HTTP routes and session
middleware, over rows that Core's own store functions wrote.

The seeding helpers here are shared with ``test_library_decision_answer`` and
``test_library_decision_put``.
"""

from __future__ import annotations

import uuid

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test import Client
from django.test.utils import CaptureQueriesContext

from tests.test_library_app_support import AGENT, bearer, issue, lib
from tests.test_library_work_item import PROJECT, new_decision, new_item, person, set_status
from tests.test_v91_published_port import published, refused_by_the_port_gate
from workitems import project_config, store
from workitems.models import AccessLog, WorkItem

__all__ = ['lib']

ADDED = {'decisionNumber', 'comments', 'outcome', 'answer', 'recordTask', 'record', 'rePresentedBy'}


def listed(client: Client, query: str = '') -> list[dict]:
    response = client.get(f'/api/decisions{query}')
    assert response.status_code == 200, response.content
    return response.json()


def ids(client: Client, query: str = '') -> list[str]:
    return [decision['id'] for decision in listed(client, query)]


def read_decision(client: Client, decision_id: str) -> dict:
    response = client.get(f'/api/decisions/{decision_id}')
    assert response.status_code == 200, response.content
    return response.json()


def record_answer(decision_id: str, *, chosen=2, reason='fits the budget', decided_at='2026-12-01T10:00:00Z') -> str:
    """The decision record that the record task's agent writes."""
    record_id = str(uuid.uuid4())
    store.record_decision({
        'id': record_id, 'question': 'Which store?', 'background': 'We need one.', 'premises': [],
        'options': [{'number': 1, 'whatHappens': 'Keep it', 'example': 'as now', 'cost': 'none'},
                    {'number': 2, 'whatHappens': 'Replace it', 'example': 'a new one', 'cost': 'a week'}],
        'menuPick': 1, 'chosen': chosen, 'reason': reason, 'decidedBy': 'alice',
        'decidedAt': decided_at, 'workItemIds': [decision_id], 'sources': [],
    }, PROJECT, actor='tester')
    return record_id


def describe(decision_id: str, description: str) -> None:
    WorkItem.objects.filter(id=decision_id).update(description=description)


def re_present(earlier: str) -> str:
    """A later decision whose marker lines name ``earlier``."""
    later, _ = new_decision()
    describe(later, f'Question key: {uuid.uuid4()}\nRe-presents: {earlier}\n### Decision 1: again?')
    return later


# --------------------------------------------------------------- REQ-01: list

@pytest.fixture
def seeded(lib):
    clients = {name: person(name) for name in ('alice', 'bob')}
    first, _ = new_decision()
    second, _ = new_decision(assignee='bob')
    third, _ = new_decision()
    done, _ = new_decision(status='done', task_statuses=('done',))
    new_item(type='story', assigneeUser='alice')
    return clients, first, second, third, done


def test_req01_the_list_is_every_open_decision_oldest_first(seeded):
    clients, first, second, third, _done = seeded
    assert ids(clients['alice']) == [first, second, third]
    assert ids(clients['alice'], '?state=open') == [first, second, third]


def test_req01_decisions_created_at_the_same_time_are_in_order_of_id(seeded):
    clients, first, second, third, _done = seeded
    moment = WorkItem.objects.get(pk=first).created_at
    WorkItem.objects.filter(id__in=[first, second, third]).update(created_at=moment)
    assert ids(clients['alice']) == sorted([first, second, third])


def test_req01_assignee_me_is_exactly_the_callers_open_decisions(seeded):
    clients, first, second, third, _done = seeded
    assert ids(clients['alice'], '?assignee=me') == [first, third]
    assert ids(clients['bob'], '?assignee=me') == [second]


def test_req01_state_all_adds_the_closed_decision(seeded):
    clients, first, second, third, done = seeded
    assert ids(clients['alice'], '?state=all') == [first, second, third, done]
    assert ids(clients['alice'], '?state=all&assignee=me') == [first, third, done]


def test_req01_project_keeps_one_projects_decisions(seeded):
    clients, first, second, _third, _done = seeded
    WorkItem.objects.filter(id=second).update(project='elsewhere')
    assert ids(clients['alice'], '?project=elsewhere') == [second]
    assert second not in ids(clients['alice'], f'?project={PROJECT}')
    assert ids(clients['alice'], '?project=unheard-of') == []


def test_req01_a_custom_status_is_open_or_closed_by_the_baseline_it_declares(lib):
    alice = person()
    project_config.declare_custom_status(PROJECT, 'settled', 'done')
    project_config.declare_custom_status(PROJECT, 'under-discussion', 'in-progress')
    project_config.declare_custom_status('elsewhere', 'under-discussion', 'done')
    settled, _ = new_decision(status='settled')
    discussed, _ = new_decision(status='under-discussion')
    assert ids(alice) == [discussed]
    assert ids(alice, '?state=all') == [settled, discussed]


@pytest.mark.parametrize('query', [
    '?status=open', '?assignee=bob', '?assignee=', '?state=closed', '?state=', '?project=', '?project=a&project=b',
    '?state=all&state=all', '?project=%00',
])
def test_req01_any_other_parameter_or_value_answers_400_and_is_logged(lib, query):
    alice = person()
    AccessLog.objects.all().delete()
    response = alice.get(f'/api/decisions{query}')
    assert response.status_code == 400
    assert response.json()['error'] == 'INVALID_REQUEST'
    assert response.json()['message']
    assert list(AccessLog.objects.values_list('operation', 'project', 'work_item_id', 'actor')) == [
        ('listDecisions', None, None, 'alice')]


def test_req01_the_list_issues_the_same_queries_for_2_decisions_and_for_20(lib):
    alice = person()

    def seed(count):
        for _ in range(count):
            decision, [task] = new_decision()
            store.append_comment(decision, 'alice', '2')
            record_answer(decision)
            re_present(decision)

    def queries():
        with CaptureQueriesContext(connection) as captured:
            rows = listed(alice)
        return len(rows), len(captured)

    seed(1)
    few, expected = queries()
    seed(9)
    many, actual = queries()
    assert (few, many) == (2, 20)
    assert actual == expected


# ---------------------------------------------------------------- REQ-01: one

def test_req01_one_decision_is_read_open_or_closed(seeded):
    clients, first, _second, _third, done = seeded
    assert read_decision(clients['alice'], done)['status'] == 'done'
    assert read_decision(clients['bob'], first) == listed(clients['bob'])[0]


def test_req01_a_story_a_missing_item_and_a_task_with_no_user_assignee_answer_404(lib):
    alice = person()
    unassigned, _ = new_decision(assignee=None)
    for item_id in (new_item(type='story', assigneeUser='alice'), unassigned, str(uuid.uuid4())):
        response = alice.get(f'/api/decisions/{item_id}')
        assert response.status_code == 404
        assert response.json()['error'] == 'NOT_A_DECISION'
        assert response.json()['message']


def test_req01_the_shared_fields_are_the_work_item_lists_and_the_rest_are_the_decisions_own(lib):
    alice = person()
    decision, [task] = new_decision()
    describe(decision, 'What to decide.')
    store.append_comment(decision, 'bob', 'a thought')
    store.append_comment(decision, 'alice', '2. fits the budget')

    body = read_decision(alice, decision)
    [entry] = [item for item in alice.get('/api/work-items').json() if item['id'] == decision]

    assert set(body) == set(entry) | ADDED
    assert {key: body[key] for key in entry} == entry
    assert body['comments'] == alice.get(f'/api/work-items/{decision}').json()['comments']
    assert [comment['body'] for comment in body['comments']] == ['a thought', '2. fits the budget']
    assert body['answer'] == {'body': '2. fits the budget', 'author': 'alice',
                              'createdAt': body['comments'][1]['created_at'], 'relayedBy': None}
    history = store_history(task)
    assert body['recordTask'] == {'id': task, 'status': 'ready', 'statusSince': history[-1]}
    assert body['record'] is None and body['rePresentedBy'] is None


def store_history(task_id: str) -> list[str]:
    rows = WorkItem.objects.get(pk=task_id).history.filter(field='status').order_by('occurred_at')
    return [row.occurred_at.isoformat() for row in rows]


def test_req01_the_answer_is_the_assignees_latest_comment_before_the_record_task_was_first_readied(lib):
    alice = person()
    decision, [task] = new_decision()
    assert read_decision(alice, decision)['answer'] is None
    store.append_comment(decision, 'bob', '3')
    assert read_decision(alice, decision)['answer'] is None
    store.append_comment(decision, 'alice', '1')
    store.append_comment(decision, 'alice', '2. too late')
    store.append_comment(decision, 'bob', '3')
    set_status(task, 'proposed')
    set_status(task, 'ready')
    assert read_decision(alice, decision)['answer']['body'] == '1'


def test_req01_the_record_tasks_status_is_its_baseline_and_since_is_its_latest_change(lib):
    alice = person()
    project_config.declare_custom_status(PROJECT, 'being-written', 'in-progress')
    decision, [task] = new_decision()
    store.append_comment(decision, 'alice', '1')
    set_status(task, 'being-written')
    assert read_decision(alice, decision)['recordTask'] == {
        'id': task, 'status': 'in-progress', 'statusSince': store_history(task)[-1]}


@pytest.mark.parametrize('same_time', [False, True])
def test_req01_two_record_tasks_report_the_one_created_first_then_the_lower_id(lib, same_time):
    alice = person()
    decision, tasks = new_decision(task_statuses=('proposed', 'proposed'))
    rows = sorted(WorkItem.objects.filter(id__in=tasks), key=lambda row: str(row.id))
    # The higher id is the older one, unless both were created at one moment.
    WorkItem.objects.filter(id=rows[0].id).update(created_at='2026-12-02T00:00:00Z')
    WorkItem.objects.filter(id=rows[1].id).update(
        created_at='2026-12-02T00:00:00Z' if same_time else '2026-12-01T00:00:00Z')
    expected, other = (rows[0], rows[1]) if same_time else (rows[1], rows[0])
    set_status(str(other.id), 'ready')
    body = read_decision(alice, decision)
    assert body['recordTask']['id'] == str(expected.id)
    assert body['outcome'] == 'open'


def test_req01_each_call_writes_one_access_log_row_naming_the_caller(lib):
    alice = person()
    decision, _ = new_decision()
    missing = str(uuid.uuid4())
    AccessLog.objects.all().delete()
    listed(alice)
    listed(alice, f'?project={PROJECT}')
    read_decision(alice, decision)
    alice.get(f'/api/decisions/{missing}')
    rows = AccessLog.objects.order_by('occurred_at').values_list('operation', 'project', 'work_item_id', 'actor')
    assert [(op, project, item and str(item), actor) for op, project, item, actor in rows] == [
        ('listDecisions', None, None, 'alice'), ('listDecisions', PROJECT, None, 'alice'),
        ('getDecision', PROJECT, decision, 'alice'), ('getDecision', None, missing, 'alice')]


def test_req01_no_session_answers_401_with_login_and_an_agent_token_403(lib):
    person()
    decision, _ = new_decision()
    token = issue(AGENT).token
    for url in ('/api/decisions', f'/api/decisions/{decision}'):
        response = Client().get(url)
        assert response.status_code == 401
        assert response.json()['login'] == '/accounts/login/'
        assert Client().get(url, headers=bearer(token)).status_code == 403


def test_req01_the_reads_answer_on_the_published_port(lib):
    person()
    decision, _ = new_decision()
    for url in ('/api/decisions', f'/api/decisions/{decision}'):
        signed_out = published().get(url)
        assert signed_out.status_code == 401 and not refused_by_the_port_gate(signed_out)
        signed_in = published()
        signed_in.force_login(get_user_model().objects.get(username='alice'))
        response = signed_in.get(url)
        assert response.status_code == 200, response.content


# ------------------------------------------------------------- REQ-02: outcome

def test_req02_the_four_outcomes(lib):
    alice = person()
    decision, [task] = new_decision()
    assert read_decision(alice, decision)['outcome'] == 'open'

    store.append_comment(decision, 'alice', '2. fits the budget')
    assert read_decision(alice, decision)['outcome'] == 'answer-taken'

    later = re_present(decision)
    body = read_decision(alice, decision)
    assert (body['outcome'], body['rePresentedBy'], body['record']) == ('re-presented', later, None)

    record = record_answer(decision)
    body = read_decision(alice, decision)
    assert body['outcome'] == 'recorded'
    assert body['record'] == {'id': record, 'chosenOptionNumber': 2, 'whatHappens': 'Replace it',
                              'reason': 'fits the budget'}
    # A decision that is recorded and also re-presented names both.
    assert body['rePresentedBy'] == later


def test_req02_of_several_records_the_first_decided_is_the_record(lib):
    alice = person()
    decision, _ = new_decision()
    record_answer(decision, chosen=1, decided_at='2026-12-03T10:00:00Z')
    first = record_answer(decision, chosen=2, decided_at='2026-12-01T10:00:00Z')
    assert read_decision(alice, decision)['record']['id'] == first


def test_req02_of_several_later_decisions_the_latest_created_re_presents(lib):
    alice = person()
    decision, _ = new_decision()
    re_present(decision)
    latest = re_present(decision)
    assert read_decision(alice, decision)['rePresentedBy'] == latest


@pytest.mark.parametrize('description', [
    'Question key: {key}\n### Decision 1: a thing\nRe-presents: {id}\n',
    'Question key: {key}\n\nRe-presents: {id}\n',
    'Re-presents: {id}\nQuestion key: {key}\n',
    'Re-presents: {id}\n',
    'Some text.\nQuestion key: {key}\nRe-presents: {id}\n',
    'Question key: {key}\nRe-presents: {id} and more\n',
    'Question key: none\nRe-presents: {id}\n',
])
def test_req02_the_text_outside_the_leading_marker_lines_does_not_count(lib, description):
    alice = person()
    decision, _ = new_decision()
    other, _ = new_decision()
    describe(other, description.format(key=uuid.uuid4(), id=decision))
    body = read_decision(alice, decision)
    assert (body['outcome'], body['rePresentedBy']) == ('open', None)


@pytest.mark.parametrize('ending', ['', '\n', '\r\n', '  \nthe block'])
def test_req02_the_marker_line_counts_whatever_ends_it(lib, ending):
    alice = person()
    decision, _ = new_decision()
    other, _ = new_decision()
    describe(other, f'Question key: {uuid.uuid4()}\nRe-presents: {decision}{ending}')
    assert read_decision(alice, decision)['rePresentedBy'] == other


def test_req02_only_another_decision_re_presents(lib):
    alice = person()
    decision, _ = new_decision()
    marker = f'Question key: {uuid.uuid4()}\nRe-presents: {decision}\n'
    new_item(description=marker)
    describe(decision, marker)
    assert read_decision(alice, decision)['outcome'] == 'open'


def test_req02_a_failed_record_task_with_no_record_is_answer_taken(lib):
    alice = person()
    decision, [task] = new_decision()
    store.append_comment(decision, 'alice', '1')
    set_status(task, 'failed')
    body = read_decision(alice, decision)
    assert (body['outcome'], body['recordTask']['status']) == ('answer-taken', 'failed')


def test_req02_a_custom_status_whose_baseline_is_proposed_is_answer_taken(lib):
    alice = person()
    project_config.declare_custom_status(PROJECT, 'queued', 'proposed')
    decision, [task] = new_decision()
    set_status(task, 'queued')
    assert read_decision(alice, decision)['outcome'] == 'answer-taken'


# ----------------------------------------------------------------- REQ-13

def number_of(item_id: str):
    return WorkItem.objects.get(pk=item_id).decision_number


def test_req13_each_decision_gets_the_next_number_and_every_read_returns_it(lib):
    alice = person()
    decisions = [new_decision()[0] for _ in range(3)]
    numbers = [number_of(decision) for decision in decisions]
    assert numbers[0] >= 1 and numbers == [numbers[0], numbers[0] + 1, numbers[0] + 2]
    listed_numbers = {entry['id']: entry['decisionNumber'] for entry in listed(alice, '?state=all')}
    for decision, number in zip(decisions, numbers):
        assert read_decision(alice, decision)['decisionNumber'] == number
        assert listed_numbers[decision] == number
        assert isinstance(number, int) and not isinstance(number, bool)


def test_req13_one_series_covers_every_project(lib):
    """A decision in another project still takes the next number of the one
    series. The project is moved as REQ-01's project filter test moves it."""
    person()
    first, [task] = new_decision()
    WorkItem.objects.filter(id__in=[first, task]).update(project='elsewhere')
    second, _ = new_decision()
    assert number_of(second) == number_of(first) + 1


def test_req13_only_the_item_a_records_link_points_to_is_numbered(lib):
    person()
    decision, [task] = new_decision()
    blocker, story = new_item(), new_item(type='story')
    store.create_link(blocker, story, 'blocks', actor='tester')
    assert number_of(decision) is not None
    assert (number_of(task), number_of(blocker), number_of(story)) == (None, None, None)


def test_req13_a_second_records_link_to_the_same_decision_changes_nothing(lib):
    person()
    decision, tasks = new_decision(task_statuses=('proposed', 'proposed'))
    number = number_of(decision)
    store.create_link(tasks[0], decision, store.RECORDS_LINK_TYPE, actor='tester')
    later, _ = new_decision()
    assert number_of(decision) == number
    assert number_of(later) == number + 1


def test_req13_a_second_decisions_record_task_linked_to_the_first_leaves_its_number(lib):
    """The second decision's record task gets a ``records`` link to the first
    decision. The link is new, not a redelivery, so the numbering runs again,
    and it must leave the first decision's number as it is."""
    person()
    first, _ = new_decision()
    second, [task] = new_decision()
    number = number_of(first)
    assert number_of(second) == number + 1
    link = store.create_link(task, first, store.RECORDS_LINK_TYPE, actor='tester')
    assert link['deduped'] is False
    assert number_of(first) == number
    assert number_of(second) == number + 1
    assert number_of(task) is None


def test_req13_the_number_stays_after_an_answer_a_close_and_a_reassignment(lib):
    alice = person()
    person('bob')
    decision, _ = new_decision()
    number = number_of(decision)
    store.append_comment(decision, 'alice', '1')
    set_status(decision, 'done')
    store.assign_work_item(decision, user='bob', actor='admin')
    assert number_of(decision) == number
    assert read_decision(alice, decision)['decisionNumber'] == number


def test_req13_the_lock_key_is_fixed_and_unlike_every_other_advisory_lock_key():
    from library import gitrepo
    assert isinstance(store.DECISION_NUMBER_LOCK_KEY, int)
    assert -2 ** 63 <= store.DECISION_NUMBER_LOCK_KEY < 2 ** 63
    assert store.DECISION_NUMBER_LOCK_KEY != gitrepo.LOCK_KEY


def test_req13_the_column_is_written_only_by_create_link_and_the_migration():
    """Every assignment of ``decision_number`` in Core's code, outside the
    tests, is in ``store._number_decision`` or in migration 0021."""
    import pathlib
    import re
    core = pathlib.Path(__file__).resolve().parent.parent
    writers = set()
    for path in core.rglob('*.py'):
        if 'tests' in path.relative_to(core).parts:
            continue
        text = re.sub(r'(?m)^\s*decision_number = models\.\w+Field\(.*$', '', path.read_text(encoding='utf-8'))
        if re.search(r'decision_number\s*=(?!=)', text):
            writers.add(path.relative_to(core).as_posix())
    assert writers == {'workitems/store.py', 'workitems/migrations/0021_decision_number.py'}

