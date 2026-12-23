"""
``python manage.py issue_library_credential --class agent --name <agent id>``
— Agent Document Access REQ-03.

Issues one credential and prints its token once, alone on standard output, so
an operator can write it straight to the agent's secret file:

    python manage.py issue_library_credential --class agent --name refinement-agent \\
        > services/pm-agents/credentials/refinement-agent

The credential's id and scopes go to standard error. Core keeps only the
token's SHA-256; a lost token is replaced by revoking the credential and
issuing another.
"""

from __future__ import annotations

from django.core.management.base import BaseCommand, CommandError

from artifacts.credentials import CredentialRefused, issue
from artifacts.models import CLASS_SCOPES


class Command(BaseCommand):
    help = 'Issue a library credential and print its token once.'

    def add_arguments(self, parser):
        parser.add_argument('--class', dest='credential_class', required=True, choices=sorted(CLASS_SCOPES),
                            help='The credential class.')
        parser.add_argument('--name', required=True, help='For class agent, an agent id an installed module offers.')

    def handle(self, *args, **options):
        try:
            credential, token = issue(options['credential_class'], options['name'])
        except CredentialRefused as err:
            raise CommandError(str(err)) from err
        self.stderr.write(f'issued credential {credential.id}: class {credential.credential_class}, '
                          f'name {credential.name}, scopes {", ".join(credential.scopes)}')
        self.stdout.write(token)
