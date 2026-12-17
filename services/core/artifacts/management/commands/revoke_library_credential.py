"""
``python manage.py revoke_library_credential <id>`` — Agent Document Access
REQ-04. The credential is refused from its next call on.
"""

from __future__ import annotations

import uuid

from django.core.management.base import BaseCommand, CommandError

from artifacts.credentials import CredentialRefused, revoke


class Command(BaseCommand):
    help = 'Revoke a library credential by its id.'

    def add_arguments(self, parser):
        parser.add_argument('credential_id', help='The id issue_library_credential reported.')

    def handle(self, *args, **options):
        try:
            credential_id = uuid.UUID(options['credential_id'])
        except ValueError as err:
            raise CommandError(f'{options["credential_id"]!r} is not a credential id') from err
        try:
            credential = revoke(credential_id)
        except CredentialRefused as err:
            raise CommandError(str(err)) from err
        self.stdout.write(f'revoked credential {credential.id} ({credential.credential_class} {credential.name}) '
                          f'at {credential.revoked_at.isoformat()}')
