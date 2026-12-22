"""
``manage.py clear_login_limit <address>`` (Login and Remote Access REQ-03).

Clears REQ-04's count of failed logins for one client address, as allauth
keys it (an IPv6 address by its network prefix, an IPv4-mapped address as
IPv4), so that client can log in again at once. allauth's separate ``login``
limit, 30 attempts a minute per address, ends by itself within a minute and
is left alone. Run on Core's host, in the ``core-api`` container.
"""

import ipaddress

from django.core.management.base import BaseCommand, CommandError
from django.http import HttpRequest

from allauth.core import ratelimit


class Command(BaseCommand):
    help = "Clear the failed-login count of one client address, so it can log in again at once."

    def add_arguments(self, parser):
        parser.add_argument('address', help='the client address, IPv4 or IPv6')

    def handle(self, *args, address, **options):
        try:
            client = ipaddress.ip_address(address.strip())
        except ValueError as err:
            raise CommandError(f'{address!r} is not an IP address') from err
        # allauth keys a count by the request's client address; this request
        # stands for that client, so the key is allauth's own.
        request = HttpRequest()
        request.method = 'POST'
        request.META['REMOTE_ADDR'] = str(client)
        ratelimit.clear(request, action='login_failed')
        self.stdout.write(f'cleared the failed-login count of {client}')
