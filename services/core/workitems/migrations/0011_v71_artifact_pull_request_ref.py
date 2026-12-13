"""
record-graph.md REQ-05: a `commit` association records the pull request whose
merge produced it.

Adds the nullable ``pull_request_ref`` column to ``work_item_artifact``. The
existing ``work_item_artifact_change_xid`` trigger (migration 0010) fires on
UPDATE, so setting the reference on a row that already existed advances the
enumeration's change cursor with no further database work.
"""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0010_v61_enumeration_change_cursor'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitemartifact',
            name='pull_request_ref',
            field=models.TextField(blank=True, null=True),
        ),
    ]
