"""
The published port serves person routes only (Login and Remote Access
REQ-07).

Core's gunicorn listens on two container ports (``docker-compose.yml``): the
internal port, 9100, which serves every route on the Docker network, and
``settings.PUBLISHED_CONTAINER_PORT``, the only one mapped to the host. Which
one a request arrived on is the listening socket's port, which gunicorn puts
in ``SERVER_PORT`` from the listener's own address; no header can change it.

On the published port only REQ-07's table is served. Every other path answers
404 here, first in the middleware chain: before any credential, body,
``Host`` or ``X-Forwarded-For`` is read. The table is judged on
``request.path_info``, the same parsed path Django's routing resolves, so no
spelling of a path passes here and reaches a different route there.
"""

from __future__ import annotations

from django.conf import settings
from django.http import HttpResponseNotFound
from django.urls import Resolver404, get_resolver

from assertion_relay import views as assertion_views

# REQ-07's table. `/` serves the UI's page (UI Core Views REQ-01),
# `/accounts/` REQ-01's paths (access/urls.py lists them; Django's routing
# answers 404 for the rest), `/django-admin/` Django's admin, `/api` the
# library API, `/health` the health check, and `/static/` static files.
SERVED_PATHS = frozenset({'/', '/api', '/health'})
SERVED_PREFIXES = ('/accounts/', '/django-admin/', '/api/')

# A person's four assertion calls (assertions REQ-14), POST only. They check
# the session themselves, and the CSRF token through Django's CSRF
# middleware.
ASSERTION_CALLS = frozenset({
    assertion_views.enter, assertion_views.promote, assertion_views.reject, assertion_views.propose,
})


def _static_prefix() -> str:
    return '/' + settings.STATIC_URL.strip('/') + '/'


def _served(request) -> bool:
    path = request.path_info
    if path in SERVED_PATHS or path.startswith(SERVED_PREFIXES) or path.startswith(_static_prefix()):
        return True
    if request.method != 'POST':
        return False
    try:
        match = get_resolver(getattr(request, 'urlconf', None)).resolve(path)
    except Resolver404:
        return False
    return match.func in ASSERTION_CALLS


class PublishedPortMiddleware:
    """REQ-07: on the published port, 404 for every path outside the table."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        on_published_port = request.META.get('SERVER_PORT') == str(settings.PUBLISHED_CONTAINER_PORT)
        if on_published_port and not _served(request):
            return HttpResponseNotFound('Not Found\n', content_type='text/plain')
        return self.get_response(request)
