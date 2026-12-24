"""
v9.3 Prototype View REQ-01 through Core's real HTTP route (Django's test
client, CSRF enforced, middleware and URL conf included). No test calls a model.
"""

from __future__ import annotations

import uuid
from datetime import datetime, timedelta, timezone as tz

from django.test import Client

from tests.test_library_app_support import AGENT, bearer, csrf, issue, person
from workitems import store
from workitems.models import BetaDeploymentRecord, WorkItem, WorkItemReleaseDetail

BASE = datetime(2026, 12, 1, tzinfo=tz.utc)


def beta(project, n, url='https://b.example/x'):
    return BetaDeploymentRecord.objects.create(
        project=project, deployed_sha=f'sha{n}', build_identifier=f'b{n}', build_url=f'https://ci.example/{n}',
        beta_url=url, recorded_at=BASE + timedelta(days=n))


def release(project, name, preview, age, status='proposed', sha='abc'):
    item_id = uuid.uuid4()
    store.create_work_item({'id': item_id, 'project': project, 'type': 'release', 'displayName': name})
    WorkItemReleaseDetail.objects.create(work_item_id=item_id, preview_url=preview, candidate_sha=sha)
    WorkItem.objects.filter(id=item_id).update(updated_at=BASE + timedelta(days=age), status=status)
    return item_id


def get(client, query='?project=alpha'):
    return client.get(f'/api/prototypes{query}')


def test_req01_lists_each_kind_newest_first_with_its_fields(db):
    beta('alpha', 1, url='https://b.example/1')
    beta('alpha', 2, url=None)
    beta('alpha', 3, url='https://b.example/3')
    old = release('alpha', 'Old', 'https://p.example/old', 1, sha='s-old')
    new = release('alpha', 'New', 'https://p.example/new', 5, status='ready', sha='s-new')
    release('alpha', 'Bare', None, 9)
    release('alpha', 'Empty', '', 9)
    body = get(person()).json()
    assert [b['url'] for b in body['beta']] == ['https://b.example/3', 'https://b.example/1']
    assert body['beta'][0]['deployedSha'] == 'sha3' and body['beta'][0]['buildIdentifier'] == 'b3'
    assert body['beta'][0]['buildUrl'] == 'https://ci.example/3' and body['beta'][0]['recordedAt']
    assert [p['id'] for p in body['previews']] == [str(new), str(old)]
    first = body['previews'][0]
    assert first['updatedAt']
    assert first == {'url': 'https://p.example/new', 'candidateSha': 's-new', 'id': str(new),
                     'display_name': 'New', 'status': 'ready', 'updatedAt': first['updatedAt']}


def test_req01_previews_tie_on_update_time_breaks_by_id(db):
    ids = sorted(release('alpha', f'R{i}', f'https://p.example/{i}', 3) for i in range(3))
    assert [p['id'] for p in get(person()).json()['previews']] == [str(i) for i in ids]


def test_req01_another_projects_deploys_never_appear(db):
    beta('beta-project', 1)
    release('beta-project', 'Other', 'https://p.example/o', 1)
    assert get(person()).json() == {'beta': [], 'previews': []}


def test_req01_the_project_is_matched_trimmed_and_lowercased_on_both_sides(db):
    beta(' Alpha ', 1)
    release('ALPHA', 'Mixed', 'https://p.example/m', 1)
    body = get(person(), '?project=%20aLpHa%20').json()
    assert len(body['beta']) == 1 and len(body['previews']) == 1


def test_req01_each_list_holds_at_most_100_newest(db):
    BetaDeploymentRecord.objects.bulk_create([
        BetaDeploymentRecord(project='alpha', deployed_sha=f's{i}', build_identifier=f'b{i}', beta_url=f'https://b/{i}',
                             recorded_at=BASE + timedelta(minutes=i)) for i in range(105)])
    for i in range(102):
        release('alpha', f'R{i}', f'https://p/{i}', i)
    body = get(person()).json()
    assert len(body['beta']) == 100 and body['beta'][0]['url'] == 'https://b/104'
    assert len(body['previews']) == 100 and body['previews'][0]['display_name'] == 'R101'


def test_req01_a_non_release_item_with_a_detail_row_is_not_listed(db):
    item_id = release('alpha', 'Task', 'https://p.example/t', 1)
    WorkItem.objects.filter(id=item_id).update(type='task')
    assert get(person()).json()['previews'] == []


def test_req01_no_session_is_401_and_an_agent_token_403(db):
    assert Client().get('/api/prototypes?project=alpha').status_code == 401
    assert Client().get('/api/prototypes?project=alpha', headers=bearer(issue(AGENT).token)).status_code == 403
    assert get(person('nopermission', permitted=False)).status_code == 403


def test_req01_a_missing_empty_repeated_or_other_parameter_is_400(db):
    client = person()
    for query in ('', '?project=', '?project=%20', '?project=a&project=b', '?project=alpha&limit=5', '?other=1'):
        assert get(client, query).status_code == 400, query


def test_req01_any_method_but_get_is_405(db):
    client = person()
    response = client.post('/api/prototypes?project=alpha', headers={'X-CSRFToken': csrf(client)})
    assert response.status_code == 405 and response['Allow'] == 'GET'
    assert client.delete('/api/prototypes?project=alpha', headers={'X-CSRFToken': csrf(client)}).status_code == 405
