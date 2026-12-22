"""Drop the derived store and rebuild it from its inputs alone (Ontology
Profile REQ-06): V6's extraction records, Core's document metadata, the
records V6 reads, Vertair's profile and, from v7.1, the assertion record,
which the rebuild reads and never changes (Assertions REQ-11). The record
graph's mirror and cursors are emptied first, so every record class is read in
full from its owner.

The store has one owning process, so stop ``memory-semantics`` first and run
this in its place:

    docker compose stop memory-semantics
    docker compose run --rm memory-semantics python manage.py rebuild_semantics
    docker compose start memory-semantics

Deleting the ``memory-semantics`` volume and starting the container again
rebuilds it as well: an empty store is derived in full on start.
"""

import json

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError

from index.reads import SourceUnavailable
from semantics import assertions, driver, profile, records
from semantics.derivation import REGISTRY


class Command(BaseCommand):
    help = 'Drop and rebuild the semantic layer from its inputs (REQ-06).'

    def handle(self, *args, **options):
        records.register(REGISTRY)
        assertions.register(REGISTRY)
        records.FOLLOWER.reset()
        try:
            records.FOLLOWER.catch_up()
        except SourceUnavailable as err:
            raise CommandError(f'The records could not be read: {err}') from None
        try:
            semantics = driver.open_store(settings.MEMORY_SEMANTICS_STORE, profile.BUILT_IN, REGISTRY,
                                          rebuild=True)
        except profile.ProfileRefused as refused:
            raise CommandError(str(refused)) from None
        except OSError as err:
            raise CommandError(f'could not open the store at {settings.MEMORY_SEMANTICS_STORE} ({err}); '
                               'stop memory-semantics first, which holds it') from None
        self.stdout.write(json.dumps(semantics.last_step, sort_keys=True))
