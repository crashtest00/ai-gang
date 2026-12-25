"""``python manage.py issue_memory_credential --name <agent id>`` (Agent Memory
Query REQ-03).

Issues one credential and prints its token once, alone on standard output, so
an operator can write it straight to the agent's file on the host:

    docker exec memory-api python manage.py issue_memory_credential --name refinement-agent \\
        > services/memory/credentials/refinement-agent

The credential's id goes to standard error. Memory keeps only the token's
SHA-256; a lost token is replaced by issuing another credential and revoking
this one.
"""

from django.core.management.base import BaseCommand, CommandError

from retrieval.credentials import CredentialRefused, issue


class Command(BaseCommand):
    help = "Issue an agent's memory credential and print its token once."

    def add_arguments(self, parser):
        parser.add_argument('--name', required=True, help='An agent id an installed module offers.')

    def handle(self, *args, **options):
        try:
            credential, token = issue(options['name'])
        except CredentialRefused as err:
            raise CommandError(str(err)) from err
        self.stderr.write(f'issued credential {credential.id}: agent {credential.agent_id}')
        self.stdout.write(token)
