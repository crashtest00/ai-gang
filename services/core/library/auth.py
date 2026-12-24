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

from dataclasses import dataclass

from django.http import JsonResponse
from django.middleware.csrf import CsrfViewMiddleware
from django.urls import reverse

from artifacts import credentials
from artifacts.models import LibraryCredential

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
