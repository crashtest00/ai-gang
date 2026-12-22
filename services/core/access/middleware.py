"""
The two rules Core adds to allauth's login (Login and Remote Access REQ-02,
REQ-04). Both decide what a request is by resolving ``request.path_info``
against Core's URL configuration, the same parsed path Django's routing
uses, so no spelling of a path is judged as one route here and dispatched
to another.
"""

from __future__ import annotations

import logging

from django.conf import settings
from django.core.cache import cache
from django.http import HttpResponse, HttpResponseRedirect, JsonResponse
from django.urls import Resolver404, get_resolver, reverse
from redis.exceptions import RedisError

from allauth.mfa.models import Authenticator
from artifacts import credentials

from .urls import COUNTED_POST_URL_NAMES, urlpatterns as account_urlpatterns

logger = logging.getLogger(__name__)

ACCOUNT_URL_NAMES = frozenset(pattern.name for pattern in account_urlpatterns)


def _resolve(request):
    try:
        return get_resolver(getattr(request, 'urlconf', None)).resolve(request.path_info)
    except Resolver404:
        return None


def has_second_factor(user) -> bool:
    """Whether the user has an authenticator app enrolled. allauth asks such
    a user for a code, or an unused recovery code, before it logs them in."""
    return Authenticator.objects.filter(user=user, type=Authenticator.Type.TOTP).exists()


class SecondFactorMiddleware:
    """REQ-02: a person logged in without a second factor may use only the
    paths under /accounts/ (which serve only REQ-01's), static files and
    /health. Any other request that carries such a session is refused: a
    page (the admin, and ``/``) is redirected to enrolment, and anything
    else answers 403 with the enrolment path in ``enrol``.

    allauth lets a person skip enrolment, so this rule is Core's. It does
    not apply to a request with no logged-in session, or to one that an
    agent's live bearer token authenticates."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        refusal = self._refusal(request)
        if refusal is not None:
            return refusal
        return self.get_response(request)

    def _refusal(self, request):
        user = getattr(request, 'user', None)
        if user is None or not user.is_authenticated:
            return None
        if request.path_info.startswith('/' + settings.STATIC_URL.lstrip('/')):
            return None
        match = _resolve(request)
        if match is None:
            return None  # Django's routing answers 404.
        if match.url_name in ACCOUNT_URL_NAMES or match.route == 'health':
            return None
        if has_second_factor(user):
            return None
        if credentials.authenticate(request) is not None:
            return None
        enrol = reverse('mfa_activate_totp')
        if 'admin' in match.namespaces or match.url_name == 'root':
            return HttpResponseRedirect(enrol)
        return JsonResponse({'error': 'enrol an authenticator app before using Core', 'enrol': enrol}, status=403)


class LoginCountsStoreMiddleware:
    """REQ-04: while the Redis that holds the login counts is unreachable,
    every POST under /accounts/ that reads or changes a count answers 503,
    rather than being let through uncounted. Checked before the view runs,
    and again if the view itself fails on that Redis. Placed ahead of the
    session middleware, so a refused request saves no session."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if self._counted(request):
            try:
                cache.get('access:login-counts-probe')
            except RedisError as err:
                return self._unavailable(err)
        return self.get_response(request)

    def process_exception(self, request, exception):
        if isinstance(exception, RedisError) and self._counted(request):
            return self._unavailable(exception)
        return None

    @staticmethod
    def _counted(request) -> bool:
        if request.method != 'POST':
            return False
        match = _resolve(request)
        return match is not None and match.url_name in COUNTED_POST_URL_NAMES

    @staticmethod
    def _unavailable(err) -> HttpResponse:
        logger.error('login refused: the login counts\' Redis is unreachable: %s', err)
        return HttpResponse('Login is unavailable: Core cannot reach the store that counts failed logins. '
                            'Try again later.\n', status=503, content_type='text/plain')
