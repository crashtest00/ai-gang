"""``python manage.py list_memory_credentials`` (Agent Memory Query REQ-03).

One line for each credential, oldest first: its id, its agent id, when it was
issued and when it was revoked. A token or a hash is never printed.
"""

from django.core.management.base import BaseCommand

from retrieval.models import MemoryCredential


class Command(BaseCommand):
    help = 'List the memory credentials, without their tokens.'

    def handle(self, *args, **options):
        for credential in MemoryCredential.objects.order_by('issued_at', 'id'):
            revoked = f'revoked {credential.revoked_at.isoformat()}' if credential.revoked_at else 'live'
            self.stdout.write(f'{credential.id}  {credential.agent_id}  issued {credential.issued_at.isoformat()}  '
                              f'{revoked}')
