"""
BF-042: a work item the admin deletes is marked, not removed. One nullable
column, `deleted_at`. Going back drops it; the managers are Python only and
need no migration of their own.
"""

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
    ]
