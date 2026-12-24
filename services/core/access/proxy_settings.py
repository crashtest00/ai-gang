"""
The three settings that place Core behind a reverse proxy (Login and Remote
Access REQ-05), read from the environment by ``core/settings.py``.

Platform startup checks the same values before any container exists
(``scripts/startup/validate-env.sh``) and stops with a message naming the
setting. These functions refuse two of those faults again, so a value edited
by hand into ``services/core/.env`` stops Core instead of being half-applied:
a CORE_PUBLIC_ORIGINS entry that is not ``https://`` followed by a host and
an optional port, and a CORE_TRUSTED_PROXIES entry that is neither an
address, a range nor ``host``. Core does not refuse CORE_PUBLIC_ORIGINS set
with CORE_TRUSTED_PROXIES empty: only startup (``validate-env.sh``) refuses
that. ``CORE_PUBLISH_ADDRESS`` is not read here: it is a port mapping,
applied by ``scripts/startup/start-core.sh``, and only startup checks it.
"""

from __future__ import annotations

import ipaddress
import re
import socket
import struct

from django.core.exceptions import ImproperlyConfigured

# The host names Core always accepts (REQ-05): loopback, and the names every
# other service on the Docker network calls Core by (`core`, the network
# alias, and `core-api`, the container's own name).
ALWAYS_ALLOWED_HOSTS = ('localhost', '127.0.0.1', '[::1]', 'core', 'core-api')

# `https://`, a host (a DNS name, an IPv4 address or a bracketed IPv6
# address) and an optional port. Nothing else: no path, no trailing slash.
_LABEL = r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
_ORIGIN = re.compile(
    r'https://(?P<host>' + _LABEL + r'(?:\.' + _LABEL + r')*' + r'|\[[0-9A-Fa-f:.]+\])'
    r'(?::(?P<port>[0-9]{1,5}))?'
)

# The word in CORE_TRUSTED_PROXIES that means a proxy on Core's own host.
HOST_WORD = 'host'

# A default route in /proc/net/route: destination and mask 0, flags RTF_UP and
# RTF_GATEWAY.
_RTF_UP_GATEWAY = 0x1 | 0x2


def _items(value: str) -> list[str]:
    return [item.strip() for item in value.split(',') if item.strip()]


def public_origins(value: str) -> list[str]:
    """CORE_PUBLIC_ORIGINS as a list of origins, each lower-cased. Refuses any
    entry that is not ``https://`` followed by a host and an optional port."""
    origins = []
    for item in _items(value):
        match = _ORIGIN.fullmatch(item)
        valid = match is not None
        if valid and match.group('host').startswith('['):
            try:
                ipaddress.IPv6Address(match.group('host')[1:-1])
            except ValueError:
                valid = False
        if valid and match.group('port') is not None:
            valid = 1 <= int(match.group('port')) <= 65535
        if not valid:
            raise ImproperlyConfigured(
                f"CORE_PUBLIC_ORIGINS: {item!r} is not https:// followed by a host and an optional port")
        origins.append(item.lower())
    return origins


def origin_host(origin: str) -> str:
    """The host of an origin ``public_origins`` accepted, as Django's
    ``ALLOWED_HOSTS`` names it (an IPv6 address keeps its brackets)."""
    return _ORIGIN.fullmatch(origin).group('host')


def allowed_hosts(origins: list[str]) -> list[str]:
    """REQ-05's host names: the fixed ones, and the host of each origin."""
    hosts = list(ALWAYS_ALLOWED_HOSTS)
    for origin in origins:
        host = origin_host(origin)
        if host not in hosts:
            hosts.append(host)
    return hosts


def default_gateway(route_file: str = '/proc/net/route') -> str | None:
    """The gateway of this machine's IPv4 default route, from the kernel's
    routing table. In Core's container it is the Docker network's gateway, the
    address a connection from Core's own host arrives from (REQ-05)."""
    try:
        with open(route_file, encoding='ascii') as table:
            lines = table.read().splitlines()[1:]
    except OSError:
        return None
    for line in lines:
        fields = line.split()
        if len(fields) < 8:
            continue
        destination, gateway, flags, mask = fields[1], fields[2], int(fields[3], 16), fields[7]
        if destination == '00000000' and mask == '00000000' and flags & _RTF_UP_GATEWAY == _RTF_UP_GATEWAY:
            return socket.inet_ntoa(struct.pack('<I', int(gateway, 16)))
    return None


def trusted_proxies(value: str, route_file: str = '/proc/net/route') -> list:
    """CORE_TRUSTED_PROXIES as a list of networks: an address is a network of
    one address, a range is its network, an IPv4-mapped IPv6 address or range
    is its IPv4 network, and ``host`` is the gateway of Core's own default
    route. Refuses any other entry."""
    networks = []
    for item in _items(value):
        if item == HOST_WORD:
            gateway = default_gateway(route_file)
            if gateway is None:
                raise ImproperlyConfigured(
                    'CORE_TRUSTED_PROXIES lists host, but Core has no default route to read its address from')
            networks.append(ipaddress.ip_network(gateway))
            continue
        try:
            if '%' in item:
                raise ValueError(item)
            network = ipaddress.ip_network(item, strict=False)
            # An IPv4-mapped IPv6 entry (``::ffff:192.0.2.10``) is the IPv4
            # network it maps: access/forwarded.py compares a mapped peer as
            # IPv4, so the IPv6 form would never match. A prefix below 96
            # reaches outside the mapped addresses, so it is refused.
            address = ipaddress.ip_address(item.split('/')[0])
            if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
                if network.prefixlen < 96:
                    raise ValueError(item)
                network = ipaddress.ip_network(f'{address.ipv4_mapped}/{network.prefixlen - 96}', strict=False)
            networks.append(network)
        except ValueError:
            raise ImproperlyConfigured(
                f"CORE_TRUSTED_PROXIES: {item!r} is neither an address, a range nor host") from None
    return networks
