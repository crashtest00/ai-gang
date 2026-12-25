"""``python manage.py revoke_memory_credential <id>`` (Agent Memory Query
REQ-03). The credential is refused from its next use on.
"""

import uuid

from django.core.management.base import BaseCommand, CommandError

from retrieval.credentials import CredentialRefused, revoke


class Command(BaseCommand):
    help = 'Revoke a memory credential by its id.'

    def add_arguments(self, parser):
        parser.add_argument('credential_id', help='The id list_memory_credentials prints.')

    def handle(self, *args, **options):
        try:
            credential_id = uuid.UUID(options['credential_id'])
        except ValueError as err:
            raise CommandError(f'{options["credential_id"]!r} is not a credential id') from err
        try:
            credential = revoke(credential_id)
        except CredentialRefused as err:
            raise CommandError(str(err)) from err
        self.stdout.write(f'revoked credential {credential.id} (agent {credential.agent_id}) '
                          f'at {credential.revoked_at.isoformat()}')
