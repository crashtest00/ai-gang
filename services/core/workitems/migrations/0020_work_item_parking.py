"""
verdict-check-and-rework.md REQ-08: ``work_item_parking``, the parked marker
and its clearings. It starts empty. Going back drops the table.
"""

import django.db.models.deletion
import django.utils.timezone
import uuid
from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0019_project_activity'),
    ]

    operations = [
        migrations.CreateModel(
            name='WorkItemParking',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ('cause', models.TextField()),
                ('cause_key', models.TextField()),
                ('reason', models.TextField()),
                ('pull_request', models.TextField(null=True)),
                ('moved_to', models.TextField(null=True)),
                ('parked_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('cleared_at', models.DateTimeField(null=True)),
                ('cleared_how', models.TextField(null=True)),
                ('cleared_by', models.TextField(null=True)),
                ('cleared_message_id', models.TextField(null=True)),
                ('verification', models.ForeignKey(db_column='verification_id', null=True, on_delete=django.db.models.deletion.SET_NULL, related_name='+', to='workitems.workitem')),
                ('work_item', models.ForeignKey(db_column='work_item_id', on_delete=django.db.models.deletion.CASCADE, related_name='parkings', to='workitems.workitem')),
            ],
            options={
                'db_table': 'work_item_parking',
                'constraints': [
                    models.CheckConstraint(condition=models.Q(('cause__in', ['rework-exhausted', 'no-verdict', 'unreported-pull-request', 'story-check'])), name='ck_work_item_parking_cause'),
                    models.CheckConstraint(condition=models.Q(models.Q(('cleared_at__isnull', True), ('cleared_by__isnull', True), ('cleared_how__isnull', True)), models.Q(('cleared_at__isnull', False), ('cleared_by__isnull', False), ('cleared_how__isnull', False)), _connector='OR'), name='ck_work_item_parking_cleared'),
                    models.UniqueConstraint(condition=models.Q(('cleared_at__isnull', True)), fields=('work_item',), name='uq_work_item_parking_one_open'),
                    models.UniqueConstraint(fields=('work_item', 'cause_key'), name='uq_work_item_parking_cause_key'),
                ],
            },
        ),
    ]
