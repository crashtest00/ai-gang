"""Agent Memory Query REQ-03 and the credential row of REQ-05: Memory's own
credentials for the agents, and their check at every use."""

import hashlib
import io
import logging
import re
from pathlib import Path

import pytest
import yaml
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import IntegrityError, connection, transaction

from retrieval import credentials
from retrieval.models import MemoryCredential, QueryLog
from tests.index_support import core, redis_client  # noqa: F401 - fixtures
from tests.mid_task_support import (  # noqa: F401 - fixtures
    AGENT, ITEM, OTHER_AGENT, ask_as, caller, modules, offer, post, token, unknown_id)
from tests.retrieval_support import ask, closed_core, status_core  # noqa: F401 - fixtures
from tests.test_retrieval_duplicates import index, library

pytestmark = pytest.mark.django_db(transaction=True)
QUESTION = 'The outbox retries a failed delivery'
SECRET_TEXT = 'The outbox retries a failed delivery five times before it gives up.'


def run(command, *args):
    """A command's ``(stdout, stderr)``."""
    out, err = io.StringIO(), io.StringIO()
    call_command(command, *args, stdout=out, stderr=err)
    return out.getvalue(), err.getvalue()


def refused(client, token):
    """Assert a mid-task query is refused with 401, without a passage or a
    row, and return its reason."""
    index(library(SECRET_TEXT))
    rows = QueryLog.objects.count()
    response = post(client, {'question': QUESTION, 'caller': caller()}, token)
    assert response.status_code == 401
    assert list(response.json()) == ['error']
    assert 'five times' not in response.content.decode()
    assert QueryLog.objects.count() == rows
    return response.json()['error']


# --- The commands ----------------------------------------------------------------------------

def test_req03_issue_prints_the_token_once_alone_on_standard_output(modules):
    out, err = run('issue_memory_credential', '--name', AGENT)
    credential = MemoryCredential.objects.get()
    assert re.fullmatch(r'[A-Za-z0-9_-]{43}\n', out)
    assert credential.agent_id == AGENT and credential.revoked_at is None and credential.issued_at
    assert credential.token_hash == hashlib.sha256(out.strip().encode()).hexdigest()
    assert str(credential.id) in err and AGENT in err and out.strip() not in err
    # REQ-04: a PM Agent's token goes where no project container reads it.
    assert f'services/memory/credentials/{AGENT};' in err
    assert f'only to services/pm-agents/memory-credentials/{AGENT}\n' in err


def test_req04_the_issue_commands_example_writes_a_file_only_its_owner_reads():
    from retrieval.management.commands import issue_memory_credential
    example = re.search(r'\n\n    (\(.*?\))\n\n', issue_memory_credential.__doc__, re.S).group(1)
    assert example.startswith('(umask 077; docker exec memory-api ')


def test_req03_issue_refuses_an_id_no_installed_module_offers(modules):
    with pytest.raises(CommandError, match='not an agent id in the installed modules'):
        run('issue_memory_credential', '--name', 'nobody')
    assert not MemoryCredential.objects.exists()


def test_req03_issue_refuses_when_the_modules_cannot_be_read(modules, settings):
    settings.VERTAIR_MODULES_PATH = str(modules / 'missing')
    with pytest.raises(CommandError, match='cannot read the agent modules'):
        run('issue_memory_credential', '--name', AGENT)
    assert not MemoryCredential.objects.exists()


def test_req03_list_shows_ids_agents_and_times_and_no_token_or_hash(modules):
    first, second = run('issue_memory_credential', '--name', AGENT)[0], run(
        'issue_memory_credential', '--name', OTHER_AGENT)[0]
    old, new = MemoryCredential.objects.order_by('issued_at')
    run('revoke_memory_credential', str(old.id))
    old.refresh_from_db()
    out, err = run('list_memory_credentials')
    assert out.splitlines() == [
        f'{old.id}  {AGENT}  issued {old.issued_at.isoformat()}  revoked {old.revoked_at.isoformat()}',
        f'{new.id}  {OTHER_AGENT}  issued {new.issued_at.isoformat()}  live']
    for secret in (first.strip(), second.strip(), old.token_hash, new.token_hash):
        assert secret not in out + err


def test_req03_a_second_revocation_keeps_the_first_time(modules):
    credential, _ = credentials.issue(AGENT)
    run('revoke_memory_credential', str(credential.id))
    credential.refresh_from_db()
    first = credential.revoked_at
    assert first is not None
    out, _ = run('revoke_memory_credential', str(credential.id))
    credential.refresh_from_db()
    assert credential.revoked_at == first and first.isoformat() in out


@pytest.mark.parametrize('given, said', [('not-an-id', 'is not a credential id'), (unknown_id(), 'no credential')])
def test_req03_revoke_refuses_an_id_that_names_no_credential(modules, given, said):
    with pytest.raises(CommandError, match=said):
        run('revoke_memory_credential', given)


def test_req03_the_database_refuses_a_token_in_the_place_of_its_hash(modules):
    with pytest.raises(IntegrityError, match='ck_memory_credential_token_hash'), transaction.atomic():
        MemoryCredential.objects.create(agent_id=AGENT, token_hash='x' * 43)


# --- The check at every use ------------------------------------------------------------------

def test_req03_every_live_credential_of_an_agent_works_and_names_it(client, closed_core, modules):
    tokens = [credentials.issue(AGENT)[1] for _ in range(2)]
    for given in tokens:
        status, body = ask_as(client, given, QUESTION)
        assert status == 200
        assert QueryLog.objects.get(pk=body['queryId']).caller_identity == AGENT


def test_req05_a_mid_task_query_without_a_credential_is_refused(client, token):
    assert 'needs a memory credential' in refused(client, None)


def test_req05_an_authorization_header_that_is_no_bearer_token_is_refused(client, token):
    for header in ('Bearer', 'Bearer  ', f'Basic {token}', token):
        response = client.post('/retrieve', data={'question': QUESTION, 'caller': caller()},
                               content_type='application/json', headers={'Authorization': header})
        assert response.status_code == 401, header


def test_req05_an_unknown_credential_is_refused(client, token):
    assert 'unknown or revoked' in refused(client, 'x' * 43)


def test_req05_a_revoked_credential_is_refused_at_its_next_use(client, closed_core, token):
    assert ask_as(client, token, QUESTION)[0] == 200
    credentials.revoke(MemoryCredential.objects.get().id)
    assert 'unknown or revoked' in refused(client, token)


def test_req05_a_credential_whose_agent_was_removed_is_refused_at_its_next_use(client, closed_core, modules, token):
    assert ask_as(client, token, QUESTION)[0] == 200
    offer(modules, 'core', ['another-agent'])
    assert 'no installed module offers' in refused(client, token)


def test_req05_a_credential_is_refused_when_the_modules_cannot_be_read(client, modules, settings, token, caplog):
    settings.VERTAIR_MODULES_PATH = str(modules / 'missing')
    assert 'cannot be read' in refused(client, token)
    assert 'cannot read the agent modules' in caplog.text and token not in caplog.text


def test_req03_a_manifest_that_cannot_be_read_offers_nothing(client, closed_core, modules, token):
    (modules / 'notes.txt').write_text('not a module')
    (modules / 'quality-engineer' / 'package.json').write_text('{')
    assert credentials.installed_agent_ids() == {AGENT}
    assert ask_as(client, token, QUESTION)[0] == 200
    (modules / 'core' / 'package.json').write_text('[]')
    refused(client, token)


def test_req03_no_token_is_in_the_database_or_the_container_log(client, closed_core, modules, caplog, capfd):
    caplog.set_level(logging.DEBUG)
    out, err = run('issue_memory_credential', '--name', AGENT)
    given = out.strip()
    status, body = ask_as(client, given, QUESTION)
    assert status == 200
    client.get(f"/retrieve/queries/{body['queryId']}", headers={'Authorization': f'Bearer {given}'})
    with connection.cursor() as cursor:
        tables = connection.introspection.table_names(cursor)
        assert {'memory_credential', 'retrieval_query_log'} <= set(tables)
        for table in tables:
            cursor.execute(f'SELECT count(*) FROM "{table}" t WHERE t::text LIKE %s', [f'%{given}%'])
            assert cursor.fetchone()[0] == 0, table
    printed = capfd.readouterr()
    assert 'read POST /retrieve' in caplog.text
    assert given not in caplog.text + err + printed.out + printed.err


def test_req03_memory_api_mounts_the_installed_modules_read_only(settings):
    services = yaml.safe_load((Path(__file__).resolve().parent.parent / 'docker-compose.yml').read_text())['services']
    mounted = [name for name, service in services.items()
               for volume in service.get('volumes', []) if 'setup/modules' in str(volume)]
    assert mounted == ['memory-api']
    assert '../../setup/modules:/agent-docs/modules:ro' in services['memory-api']['volumes']
    assert settings.VERTAIR_MODULES_PATH == '/agent-docs/modules'


def test_req03_the_repositorys_own_modules_offer_agents(settings):
    settings.VERTAIR_MODULES_PATH = str(Path(__file__).resolve().parents[3] / 'setup' / 'modules')
    assert AGENT in credentials.installed_agent_ids()
