"""
Who is calling the library API — Agent Document Access REQ-11, REQ-12.

- **A person** is Core's Django session: logged in, active, and holding
  ``artifacts.change_artifact`` (E-3). Their name is the session user's
  username and is read from nothing else: no body, query or header that
  names an actor is read.
- **An agent** is a live bearer token (``artifacts.credentials``); its actor
  is ``<agentId>:<sessionId>``, the session id being the caller's claim. An
  agent token is accepted only where a view names the scope it needs (the
  merge's ``merge``); everywhere else it is refused with 403.
- **A chat session's token** (class ``chat``, Chat Panel REQ-05) is an
  agent's token whose actor is ``library-chat:<sessionId>``, the session id
  taken from the chat session's record in Redis, never from the call.

With neither, the answer is 401 and a pointer to Core's login page; a
session user without the permission gets 403.

**CSRF follows the authentication.** The views are ``csrf_exempt`` so that a
call with neither a session nor a token reaches the 401 here, and a call a
token authenticates, which carries no cookie, needs no CSRF token. A
state-changing call the session authenticates is checked by Django's
``CsrfViewMiddleware`` here, as the middleware would have, whatever other
header it carries.
"""

from __future__ import annotations

import re
import secrets
from dataclasses import dataclass

from django.http import JsonResponse
from django.middleware.csrf import CsrfViewMiddleware
from django.urls import reverse
from django.utils import timezone

from artifacts import credentials
from artifacts.models import LibraryCredential
from workitems.models import ProjectToken

PERSON_PERMISSION = 'artifacts.change_artifact'
SAFE_METHODS = ('GET', 'HEAD', 'OPTIONS')


@dataclass
class Caller:
    username: str | None = None
    credential: LibraryCredential | None = None

    @property
    def chat_session(self) -> dict | None:
        """The chat session's record, for a ``chat`` credential
        (``credentials.authenticate`` attaches it); None otherwise."""
        return getattr(self.credential, 'chat_session', None)

    def actor(self, session_id: str | None = None) -> str:
        if self.credential is not None:
            if self.chat_session is not None:
                session_id = self.chat_session['sessionId']
            return f'{self.credential.name}:{session_id}'
        return self.username


def login_url() -> str:
    return reverse('account_login')


def authenticate(request, *, agent_scope: str | None = None) -> tuple[Caller | None, JsonResponse | None]:
    """The caller, or the refusal to answer with."""
    credential = credentials.authenticate(request)
    if credential is not None:
        if agent_scope is None:
            return None, JsonResponse({'error': 'an agent token cannot call this; it needs a person\'s session'},
                                      status=403)
        if agent_scope not in credential.scopes:
            return None, JsonResponse({'error': f'this credential lacks the {agent_scope} scope'}, status=403)
        return Caller(credential=credential), None
    user = request.user
    if not user.is_authenticated:
        return None, JsonResponse({'error': 'log in to Core first', 'login': login_url()}, status=401)
    if not user.is_active or not user.has_perm(PERSON_PERMISSION):
        return None, JsonResponse({'error': f'this user lacks the {PERSON_PERMISSION} permission'}, status=403)
    if request.method not in SAFE_METHODS:
        refusal = CsrfViewMiddleware(lambda _request: None).process_view(request, None, (), {})
        if refusal is not None:
            return None, refusal
    return Caller(username=user.get_username()), None


# ---------------------------------------------------------------------------
# Agent Runtime REQ-03: the per-project token
# ---------------------------------------------------------------------------
#
# A project's runtime calls Core's thread routes with its project's token, a
# bearer token like an agent credential's, issued by
# ``python manage.py issue_project_token --project <name>``. Core derives the
# project from the token and never from the request; a thread of another
# project is refused with 403 (``workitems.views``). Only the token's SHA-256
# is kept (``ProjectToken``, ``ck_project_token_hash``).

PROJECT_NAME = re.compile(r'^[a-z0-9][a-z0-9._-]*$')


class ProjectTokenRefused(ValueError):
    """The project token could not be issued; nothing was written."""


def issue_project_token(project: str) -> tuple[ProjectToken, str]:
    """Create a project token and return it with its token, which is not
    kept; the caller shows it once. The name is checked for form only, since
    a project's token is issued before the project is registered
    (``scripts/init-project.sh`` writes its environment first)."""
    if not isinstance(project, str) or not PROJECT_NAME.match(project):
        raise ProjectTokenRefused(f'{project!r} is not a project name: lower-case letters, digits, '
                                  f'".", "_" and "-", starting with a letter or digit')
    token = secrets.token_urlsafe(credentials.TOKEN_BYTES)
    record = ProjectToken.objects.create(project=project, token_hash=credentials.hash_token(token),
                                         issued_at=timezone.now())
    return record, token


def authenticate_project(request) -> tuple[str | None, JsonResponse | None]:
    """The project a request's live project token names, or the refusal: 401
    when the request carries no bearer token or one that names no live
    project token."""
    token = credentials.bearer_token(request)
    if token is None:
        return None, JsonResponse({'error': 'a project token is required'}, status=401)
    record = ProjectToken.objects.filter(token_hash=credentials.hash_token(token), revoked_at__isnull=True).first()
    if record is None:
        return None, JsonResponse({'error': 'the bearer token is not a live project token'}, status=401)
    return record.project, None
