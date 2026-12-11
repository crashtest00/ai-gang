"""Seed Core's valid document types with the six rows Document Declarations
REQ-08 ships. Major-version PRD and Feature Specification are the
specification types; ck_document_type_specification_fixed (0002) refuses any
other flag. A deployment adds types as rows; it never edits these flags."""

from django.db import migrations

SEED = [
    ('Major-version PRD', 'TEMPLATE-PRD.md', True),
    ('Feature Specification', 'TEMPLATE-FEATURE.md', True),
    ('Build Brief', 'TEMPLATE-BUILD-BRIEF.md', False),
    ('Test Plan', 'TEMPLATE-E2E-TEST.md', False),
    ('Squash list', 'TEMPLATE-BUGFIXES.md', False),
    ('Doc-vs-Code Audit', 'TEMPLATE-AUDIT.md', False),
]


def seed(apps, schema_editor):
    DocumentType = apps.get_model('artifacts', 'DocumentType')
    for name, template, is_specification in SEED:
        DocumentType.objects.update_or_create(
            name=name, defaults={'template': template, 'is_specification': is_specification},
        )


def unseed(apps, schema_editor):
    apps.get_model('artifacts', 'DocumentType').objects.filter(name__in=[row[0] for row in SEED]).delete()


class Migration(migrations.Migration):

    dependencies = [('artifacts', '0002_document_metadata')]

    operations = [migrations.RunPython(seed, unseed)]
