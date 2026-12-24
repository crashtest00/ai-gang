"""
``python manage.py issue_project_token --project <name>`` — Agent Runtime
REQ-03.

Issues one per-project token and prints it once, alone on standard output, as
``issue_library_credential`` prints a library token, so the caller can write
it straight to the project's environment and its ``core-tokens/<project>``
file. The token's id and project go to standard error. Core keeps only the
token's SHA-256; a lost token is replaced by issuing another.
"""

from __future__ import annotations

from django.core.management.base import BaseCommand, CommandError

from library.auth import ProjectTokenRefused, issue_project_token


class Command(BaseCommand):
    help = "Issue a project's token for its runtime's calls to Core, and print it once."

    def add_arguments(self, parser):
        parser.add_argument('--project', required=True, help='The project the token names.')

    def handle(self, *args, **options):
        try:
            record, token = issue_project_token(options['project'])
        except ProjectTokenRefused as err:
            raise CommandError(str(err)) from err
        self.stderr.write(f'issued project token {record.id} for project {record.project}')
        self.stdout.write(token)
