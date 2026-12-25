"""
decision-card.md REQ-10: a comment records who relayed it.

Adds the nullable ``relayed_by`` column to ``work_item_comment``. Every
existing comment keeps null, which means that its author wrote it.
"""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0016_v101_threads'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitemcomment',
            name='relayed_by',
            field=models.TextField(blank=True, editable=False, null=True),
        ),
    ]
