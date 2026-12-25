"""``python manage.py issue_memory_credential --name <agent id>`` (Agent Memory
Query REQ-03).

Issues one credential and prints its token once, alone on standard output, so
an operator can write it straight to the agent's file on the host:

    (umask 077; docker exec memory-api python manage.py issue_memory_credential --name refinement-agent \\
        > services/memory/credentials/refinement-agent)

A PM Agent's token (an id in ``services/pm-agents/agents``) goes to
``services/pm-agents/memory-credentials/<agent id>`` instead, which no project
container mounts. When the command refuses, delete the empty file it leaves.

The credential's id and the two places go to standard error. Memory keeps only
the token's SHA-256; a lost token is replaced by issuing another credential and
revoking this one.
"""

from django.core.management.base import BaseCommand, CommandError

from retrieval.credentials import CredentialRefused, issue


class Command(BaseCommand):
    help = ("Issue an agent's memory credential and print its token once. A PM Agent's token goes to "
            'services/pm-agents/memory-credentials/<agent id>, any other to services/memory/credentials/<agent id>.')

    def add_arguments(self, parser):
        parser.add_argument('--name', required=True, help='An agent id an installed module offers.')

    def handle(self, *args, **options):
        try:
            credential, token = issue(options['name'])
        except CredentialRefused as err:
            raise CommandError(str(err)) from err
        self.stderr.write(f'issued credential {credential.id}: agent {credential.agent_id}')
        self.stderr.write(f'write its token, mode 0600, to services/memory/credentials/{credential.agent_id}; or, if '
                          'services/pm-agents/agents lists the agent, only to '
                          f'services/pm-agents/memory-credentials/{credential.agent_id}')
        self.stdout.write(token)
