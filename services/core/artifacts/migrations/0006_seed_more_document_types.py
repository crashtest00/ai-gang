"""Seed eight more valid document types: the kinds of document a project's
library holds that the six rows of 0003 do not cover. None is a specification
type, and none has a template file, so each template is empty until a
deployment names one. A row a deployment already added is left as it is."""

from django.db import migrations

SEED = [
    'Decision Record',
    'Research',
    'Parked Item',
    'Shovel Ready Audit',
    'Release Brief',
    'Post-mortem',
    'Release Notes',
    'Design System',
]


def seed(apps, schema_editor):
    DocumentType = apps.get_model('artifacts', 'DocumentType')
    for name in SEED:
        DocumentType.objects.get_or_create(name=name, defaults={'template': '', 'is_specification': False})


class Migration(migrations.Migration):

    dependencies = [('artifacts', '0005_v92_chat_credential_class')]

    # Reversing leaves the rows: a document may name one, and seeding again
    # finds them.
    operations = [migrations.RunPython(seed, migrations.RunPython.noop)]
