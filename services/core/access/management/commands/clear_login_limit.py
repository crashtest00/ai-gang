"""
``manage.py clear_login_limit <address>`` (Login and Remote Access REQ-03).

Clears REQ-04's count of failed logins for one client address, as allauth
keys it (an IPv6 address by its network prefix, an IPv4-mapped address as
IPv4), so that client can log in again at once. allauth's separate ``login``
limit, 30 attempts a minute per address, ends by itself within a minute and
is left alone. Run on Core's host, in the ``core-api`` container.

allauth deletes the count only once it holds the count's lock, which it waits
for at most a second; a client logging in at that moment can hold it. So the
command checks afterwards that the client is no longer at its limit, clears
again a few times if it still is, and otherwise fails, naming the address.
"""

import ipaddress

from django.core.management.base import BaseCommand, CommandError
from django.http import HttpRequest

from allauth.core import ratelimit


# How many times the count is cleared before the command gives up.
ATTEMPTS = 3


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
        for _ in range(ATTEMPTS):
            ratelimit.clear(request, action='login_failed')
            # A dry run counts nothing: it answers whether this client could
            # try a login now. It is False while the count's lock is held too.
            if ratelimit.consume(request, action='login_failed', dry_run=True):
                break
        else:
            raise CommandError(
                f'the failed-login count of {client} was not cleared, because a login from that address '
                'held it at the time; run the command again')
        self.stdout.write(f'cleared the failed-login count of {client}; it is no longer at its limit')
