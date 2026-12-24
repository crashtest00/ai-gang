"""
Forwarded headers count only from a trusted proxy (Login and Remote Access
REQ-06), and Core answers only its own host names (REQ-05).

On a request whose connection comes from a trusted proxy
(``settings.TRUSTED_PROXY_NETWORKS``, from CORE_TRUSTED_PROXIES), the client's
address is the last entry of ``X-Forwarded-For``: it replaces ``REMOTE_ADDR``,
which is what allauth counts failed logins by (REQ-04). ``X-Forwarded-Proto``
is left for Django's ``SECURE_PROXY_SSL_HEADER``. On every other request both
headers are removed, so nothing after this reads them. Core never uses
``X-Forwarded-Host`` (``USE_X_FORWARDED_HOST`` stays off).

This runs after the published port's path gate (``access.published_port``),
so on that port a path outside REQ-07's table has already answered 404, and
before everything else, so no other code sees a header this removes.
"""

from __future__ import annotations

import ipaddress

from django.conf import settings
from django.http import HttpResponseBadRequest

FORWARDED_FOR = 'HTTP_X_FORWARDED_FOR'
FORWARDED_PROTO = 'HTTP_X_FORWARDED_PROTO'


def _address(text: str):
    """A bare IPv4 or IPv6 address, or None: no port, no brackets, no zone."""
    if not text or '%' in text:
        return None
    try:
        address = ipaddress.ip_address(text)
    except ValueError:
        return None
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
        return address.ipv4_mapped
    return address


def _from_trusted_proxy(request) -> bool:
    """Whether the request's connection comes from a trusted proxy. The
    connection's address is the socket peer the server reports in
    ``REMOTE_ADDR``."""
    peer = _address(request.META.get('REMOTE_ADDR', ''))
    if peer is None:
        return False
    return any(peer.version == network.version and peer in network
               for network in settings.TRUSTED_PROXY_NETWORKS)


class ForwardedHeadersMiddleware:
    """REQ-06's rule, then REQ-05's host names."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        meta = request.META
        if _from_trusted_proxy(request):
            if FORWARDED_FOR in meta:
                client = _address(meta[FORWARDED_FOR].split(',')[-1].strip())
                if client is None:
                    return HttpResponseBadRequest(
                        'Bad Request: the last X-Forwarded-For entry is not an IP address.\n',
                        content_type='text/plain')
                meta['REMOTE_ADDR'] = str(client)
                del meta[FORWARDED_FOR]
        else:
            meta.pop(FORWARDED_FOR, None)
            meta.pop(FORWARDED_PROTO, None)
        # REQ-05: any host name outside ALLOWED_HOSTS answers 400 here, before
        # static files or any view; Django raises DisallowedHost, which its
        # handler answers 400.
        request.get_host()
        return self.get_response(request)
