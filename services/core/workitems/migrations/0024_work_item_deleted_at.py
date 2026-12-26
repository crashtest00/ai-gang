"""
BF-042: a work item the admin deletes is marked, not removed. One nullable
column, `deleted_at`. Going back drops it. The managers change nothing in the
database, but Django records a default manager that is not named `objects`.
"""

import django.db.models.manager
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0023_acceptance_records'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitem',
            name='deleted_at',
            field=models.DateTimeField(blank=True, editable=False, null=True),
        ),
        migrations.AlterModelManagers(
            name='workitem',
            managers=[('all_objects', django.db.models.manager.Manager())],
        ),
    ]
