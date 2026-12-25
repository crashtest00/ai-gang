"""Memory credentials (Agent Memory Query REQ-03).

Each agent has its own credential, issued, listed and revoked by an operator
(``issue_memory_credential``, ``list_memory_credentials`` and
``revoke_memory_credential`` in the ``memory-api`` container). The token is
opaque and random (256 bits); Memory keeps only its SHA-256
(``MemoryCredential``, whose ``ck_memory_credential_token_hash`` refuses
anything else). An agent's mid-task query presents the token as
``Authorization: Bearer <token>``.

The pattern is Core's library credential
(``services/core/artifacts/credentials.py``); the credential is Memory's own,
and Core knows nothing of it. The agent ids are read from the installed
modules' manifests (``VERTAIR_MODULES_PATH``) at every use and never cached,
so an id removed with its module is refused at its credential's next use. When
the manifests cannot be read, every check fails.
"""

from __future__ import annotations

import hashlib
import json
import logging
import secrets
from pathlib import Path
from typing import Optional

from django.conf import settings
from django.utils import timezone

from .models import MemoryCredential

log = logging.getLogger(__name__)

# 32 random bytes: 256 bits.
TOKEN_BYTES = 32


class CredentialRefused(Exception):
    """The credential could not be issued or revoked, or a request's token
    names no live one. The message never holds a token."""


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def installed_agent_ids() -> set:
    """The agent ids the installed manifests offer, as the files stand now,
    read as Core reads them (``services/core/workitems/registry.py``'s
    ``module_agent_ids``): a module whose manifest cannot be read offers
    nothing, and an unreadable directory raises OSError."""
    ids = set()
    for module in Path(settings.VERTAIR_MODULES_PATH).iterdir():
        try:
            manifest = json.loads((module / 'package.json').read_text(encoding='utf-8'))
        except (OSError, ValueError):
            continue
        block = manifest.get('vertair') if isinstance(manifest, dict) else None
        agents = block.get('agents') if isinstance(block, dict) else None
        if isinstance(agents, dict):
            ids.update(agent_id for agent_id in agents if agent_id.strip())
    return ids


def issue(agent_id: str) -> tuple:
    """Create a credential and return it with its token. The token is not
    kept; the caller shows it once."""
    try:
        known = installed_agent_ids()
    except OSError as err:
        raise CredentialRefused(f'cannot read the agent modules {settings.VERTAIR_MODULES_PATH}: {err}') from err
    if agent_id not in known:
        raise CredentialRefused(f'{agent_id!r} is not an agent id in the installed modules '
                                f'under {settings.VERTAIR_MODULES_PATH}')
    token = secrets.token_urlsafe(TOKEN_BYTES)
    return MemoryCredential.objects.create(agent_id=agent_id, token_hash=hash_token(token)), token


def revoke(credential_id) -> MemoryCredential:
    """Mark a credential revoked; its next use is refused. Revoking a revoked
    credential keeps the first revocation time."""
    MemoryCredential.objects.filter(pk=credential_id, revoked_at__isnull=True).update(revoked_at=timezone.now())
    credential = MemoryCredential.objects.filter(pk=credential_id).first()
    if credential is None:
        raise CredentialRefused(f'no credential {credential_id}')
    return credential


def bearer_token(request) -> Optional[str]:
    scheme, _, token = request.headers.get('Authorization', '').partition(' ')
    if scheme.lower() != 'bearer' or not token.strip():
        return None
    return token.strip()


def authenticate(token: Optional[str]) -> str:
    """The agent id of the live credential ``token`` belongs to, or
    ``CredentialRefused`` with the reason."""
    if token is None:
        raise CredentialRefused('a mid-task query needs a memory credential, sent as a bearer token')
    credential = MemoryCredential.objects.filter(token_hash=hash_token(token), revoked_at__isnull=True).first()
    if credential is None:
        raise CredentialRefused('the memory credential is unknown or revoked')
    try:
        known = installed_agent_ids()
    except OSError as err:
        log.error('memory credential %s refused: cannot read the agent modules: %s', credential.id, err)
        raise CredentialRefused('the memory credential cannot be checked: the installed agent modules '
                                'cannot be read') from err
    if credential.agent_id not in known:
        raise CredentialRefused("no installed module offers the memory credential's agent")
    return credential.agent_id
