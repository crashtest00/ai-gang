"""
Library credentials — Agent Document Access REQ-03, REQ-04.

Each agent has its own credential, issued by an operator
(``python manage.py issue_library_credential --class agent --name <agent id>``)
and revoked by one (``revoke_library_credential <id>``). The token is opaque
and random (256 bits); Core keeps only its SHA-256 (``LibraryCredential``,
whose ``ck_library_credential_token_hash`` refuses anything else). A caller
presents the token as ``Authorization: Bearer <token>``.

A credential names an agent, never a person: a person is named only by Core's
session (REQ-11, REQ-12).

The agents catalog is read from ``AGENTS_CATALOG_PATH`` at every use, not
through ``workitems.registry``, which caches the catalog for the life of the
process and refuses a catalog that drops an id ``projects.json`` still lists.
An id removed from the catalog is refused at its credential's next call.

**A chat session's credential** (class ``chat``, Chat Panel REQ-05, REQ-06)
is issued by Core when a person starts a chat session (``library.chat``),
not by an operator, and is not checked against the catalog. It is accepted
only while its session's live key exists in Redis: a call with one whose
live key or session record is gone is refused, and the credential is
revoked then. When Redis cannot be read, it is refused and not revoked, as
an agent's is when the catalog cannot be read. An accepted one carries its
session's record as ``credential.chat_session``, from which the callers take
the actor's session id and the merge's ``On-behalf-of`` person.
"""

from __future__ import annotations

import hashlib
import json
import logging
import secrets
from typing import Optional

from django.conf import settings
from django.utils import timezone

from .models import CLASS_SCOPES, CREDENTIAL_CLASS_AGENT, CREDENTIAL_CLASS_CHAT, LibraryCredential

logger = logging.getLogger(__name__)

# 32 random bytes: the "at least 256 bits" REQ-03 asks of the token.
TOKEN_BYTES = 32


class CredentialRefused(ValueError):
    """The credential could not be issued or revoked; nothing was written."""


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def catalog_agent_ids() -> set[str]:
    """The agent ids in the catalog as the file stands now."""
    path = settings.AGENTS_CATALOG_PATH
    with open(path, encoding='utf-8') as fh:
        raw = json.load(fh)
    agents = raw.get('agents') if isinstance(raw, dict) else None
    return {entry['id'] for entry in agents or []
            if isinstance(entry, dict) and isinstance(entry.get('id'), str) and entry['id']}


def issue(credential_class: str, name: str) -> tuple[LibraryCredential, str]:
    """Create a credential and return it with its token. The token is not
    kept; the caller shows it once."""
    if credential_class not in CLASS_SCOPES:
        raise CredentialRefused(f'unknown credential class {credential_class!r}; '
                                f'the classes are {", ".join(sorted(CLASS_SCOPES))}')
    if credential_class == CREDENTIAL_CLASS_AGENT:
        try:
            known = catalog_agent_ids()
        except (OSError, ValueError) as err:
            raise CredentialRefused(f'cannot read the agents catalog {settings.AGENTS_CATALOG_PATH}: {err}') from err
        if name not in known:
            raise CredentialRefused(f'{name!r} is not an agent id in the agents catalog '
                                    f'{settings.AGENTS_CATALOG_PATH}')
    token = secrets.token_urlsafe(TOKEN_BYTES)
    credential = LibraryCredential.objects.create(
        credential_class=credential_class, name=name, scopes=list(CLASS_SCOPES[credential_class]),
        token_hash=hash_token(token), issued_at=timezone.now(),
    )
    return credential, token


def revoke(credential_id) -> LibraryCredential:
    """Mark a credential revoked. Its next call is refused. Revoking a
    revoked credential keeps the first revocation time."""
    credential = LibraryCredential.objects.filter(pk=credential_id).first()
    if credential is None:
        raise CredentialRefused(f'no credential {credential_id}')
    if credential.revoked_at is None:
        credential.revoked_at = timezone.now()
        credential.save(update_fields=['revoked_at'])
    return credential


def bearer_token(request) -> Optional[str]:
    header = request.headers.get('Authorization', '')
    scheme, _, token = header.partition(' ')
    if scheme.lower() != 'bearer' or not token.strip():
        return None
    return token.strip()


def authenticate(request) -> Optional[LibraryCredential]:
    """The live credential a request's bearer token names, or None.

    None when the request carries no bearer token, when the token matches no
    credential, when the credential is revoked, when an agent
    credential's name is no longer in the catalog (or the catalog cannot be
    read: the check fails closed), and when a chat credential's session is
    no longer live (it is then revoked) or Redis cannot be read."""
    token = bearer_token(request)
    if token is None:
        return None
    credential = LibraryCredential.objects.filter(token_hash=hash_token(token), revoked_at__isnull=True).first()
    if credential is None:
        return None
    if credential.credential_class == CREDENTIAL_CLASS_AGENT:
        try:
            known = catalog_agent_ids()
        except (OSError, ValueError) as err:
            logger.error('library credential %s refused: cannot read the agents catalog: %s', credential.id, err)
            return None
        if credential.name not in known:
            return None
    if credential.credential_class == CREDENTIAL_CLASS_CHAT:
        from library import chat  # the library app imports this module; import at use

        try:
            session = chat.session_for_credential(credential.id)
        except chat.ChatUnavailable as err:
            logger.error('chat credential %s refused: cannot read Redis: %s', credential.id, err)
            return None
        if session is None:
            revoke(credential.id)
            return None
        credential.chat_session = session
    return credential
