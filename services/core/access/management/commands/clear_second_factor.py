"""
``manage.py clear_second_factor <username>`` (Login and Remote Access REQ-03).

Removes the person's authenticator app and recovery codes, and ends every
session they have open, so their next login leads to enrolment. Run on
Core's host, in the ``core-api`` container; it goes through no login page,
no second factor and no login limit, and needs no Redis.
"""

from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from allauth.mfa.models import Authenticator


class Command(BaseCommand):
    help = "Remove a person's second factor and end their sessions; they enrol again at their next login."

    def add_arguments(self, parser):
        parser.add_argument('username')

    def handle(self, *args, username, **options):
        User = get_user_model()
        try:
            user = User.objects.get(**{User.USERNAME_FIELD: username})
        except User.DoesNotExist as err:
            raise CommandError(f'no user named {username!r}') from err
        with transaction.atomic():
            removed, _ = Authenticator.objects.filter(user=user).delete()
            ended = 0
            for session in Session.objects.select_for_update().iterator():
                if session.get_decoded().get('_auth_user_id') == str(user.pk):
                    session.delete()
                    ended += 1
        self.stdout.write(f'{username}: removed {removed} authenticator(s), ended {ended} session(s); '
                          'they enrol again at their next login')
