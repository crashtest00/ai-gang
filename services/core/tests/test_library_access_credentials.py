"""
v8.0 Agent Document Access REQ-03 (each agent has its own credential, issued
by an operator) and REQ-04 (scopes; revocation takes effect on the next
call), through the operator's real commands and Core's real endpoints.
"""

from __future__ import annotations

import hashlib
import io

import pytest
from django.core.management import call_command
from django.core.management.base import CommandError
from django.db import IntegrityError, connection, transaction

from artifacts.models import LibraryCredential
from tests.test_library_access_support import (  # noqa: F401 - library_env is a fixture
    AGENT, catalog_without, issue, library_env, register, write_incoming,
)


def test_issue_for_a_catalog_agent_prints_the_token_once_and_keeps_only_its_hash(library_env):
    issued = issue(AGENT)

    row = LibraryCredential.objects.get(pk=issued.id)
    assert len(issued.token) >= 43  # 32 random bytes, URL-safe base64
    assert row.token_hash == hashlib.sha256(issued.token.encode()).hexdigest()
    with connection.cursor() as cursor:
        cursor.execute('SELECT * FROM library_credential')
        stored = [str(value) for value in cursor.fetchone()]
    assert not any(issued.token in value for value in stored)


def test_the_row_holds_class_agent_the_agent_id_and_exactly_the_three_scopes(library_env):
    issued = issue(AGENT)

    row = LibraryCredential.objects.get(pk=issued.id)
    assert (row.credential_class, row.name, sorted(row.scopes)) == ('agent', AGENT, ['merge', 'register', 'status'])
    assert row.issued_at is not None and row.revoked_at is None


def test_issue_for_an_id_absent_from_the_catalog_is_refused(library_env):
    with pytest.raises(CommandError, match='not an agent id'):
        issue('no-such-agent')
    assert LibraryCredential.objects.count() == 0


def test_issue_with_an_unknown_class_is_refused(library_env):
    with pytest.raises(CommandError):
        call_command('issue_library_credential', '--class', 'service', '--name', AGENT,
                     stdout=io.StringIO(), stderr=io.StringIO())
    assert LibraryCredential.objects.count() == 0


def test_the_chat_class_is_accepted_with_merge_and_status_only(library_env):
    """v9.2 Chat Panel REQ-05: ``chat`` is a known class, the database's
    ``ck_library_credential_class`` admits it, and it carries ``merge`` and
    ``status`` only. It is not checked against the agents catalog."""
    from artifacts.credentials import issue as issue_credential

    credential, _token = issue_credential('chat', 'library-chat')

    row = LibraryCredential.objects.get(pk=credential.id)
    assert (row.credential_class, row.name, sorted(row.scopes)) == ('chat', 'library-chat', ['merge', 'status'])
    with transaction.atomic():
        LibraryCredential.objects.create(credential_class='chat', name='library-chat', scopes=['merge', 'status'],
                                         token_hash='b' * 64)


def test_the_database_refuses_a_stored_token_an_unknown_scope_and_an_unknown_class(library_env):
    """The grep-able constraints behind the table's guarantees."""
    good = {'credential_class': 'agent', 'name': AGENT, 'scopes': ['register'], 'token_hash': 'a' * 64}
    for bad in ({'token_hash': 'plain-token-not-a-hash'}, {'scopes': ['register', 'person']},
                {'credential_class': 'service'}):
        with pytest.raises(IntegrityError), transaction.atomic():
            LibraryCredential.objects.create(**{**good, **bad})


def test_an_agent_removed_from_the_catalog_is_refused_at_its_next_call(library_env, settings, tmp_path):
    issued = issue(AGENT)
    assert register(issued.token, write_incoming(library_env, AGENT, 'a.md')).status_code == 201

    settings.AGENTS_CATALOG_PATH = catalog_without(tmp_path, settings.AGENTS_CATALOG_PATH, AGENT)
    response = register(issued.token, write_incoming(library_env, AGENT, 'b.md'))

    assert response.status_code == 401
    assert (library_env.root / '_incoming' / AGENT / 'b.md').exists()


def test_a_revoked_credential_is_refused_on_the_next_call(library_env):
    issued = issue(AGENT)
    assert register(issued.token, write_incoming(library_env, AGENT, 'a.md')).status_code == 201

    out = io.StringIO()
    call_command('revoke_library_credential', issued.id, stdout=out)
    response = register(issued.token, write_incoming(library_env, AGENT, 'b.md'))

    assert 'revoked credential' in out.getvalue()
    assert response.status_code == 401
    assert LibraryCredential.objects.get(pk=issued.id).revoked_at is not None


def test_revoking_an_unknown_id_is_refused(library_env):
    with pytest.raises(CommandError):
        call_command('revoke_library_credential', '3f2c1e5a-7b41-4f0a-9d2e-6c8b0a1d4e77', stdout=io.StringIO())
    with pytest.raises(CommandError):
        call_command('revoke_library_credential', 'not-an-id', stdout=io.StringIO())


def test_a_credential_lacking_a_scope_is_refused_403_and_creates_nothing(library_env):
    """REQ-08's last clause: a row the test writes with ``register``
    removed, since REQ-04 fixes each class's scopes."""
    from artifacts.models import Artifact

    issued = issue(AGENT)
    LibraryCredential.objects.filter(pk=issued.id).update(scopes=['status', 'merge'])
    path = write_incoming(library_env, AGENT, 'x.md')

    response = register(issued.token, path)

    assert response.status_code == 403
    assert Artifact.objects.count() == 0
    assert (library_env.root / path).exists()
