"""
decision-card.md REQ-13: ``work_item.decision_number``, the number a person
says for a decision. One series covers the whole installation.

The column is nullable and unique. Forward, every work item that a
``records`` link points to is numbered 1, 2, 3 and so on, open or closed,
with or without a User Assignee, in order of ``created_at`` and then ``id``.
No other work item gets a number. Going back drops the column.
"""

from django.db import migrations, models

RECORDS_LINK_TYPE = 'records'


def number_decisions(apps, schema_editor):
    WorkItem = apps.get_model('workitems', 'WorkItem')
    WorkItemLink = apps.get_model('workitems', 'WorkItemLink')
    targets = WorkItemLink.objects.filter(link_type=RECORDS_LINK_TYPE).values('to_work_item_id')
    ids = list(WorkItem.objects.filter(id__in=targets).order_by('created_at', 'id').values_list('id', flat=True))
    for number, item_id in enumerate(ids, start=1):
        WorkItem.objects.filter(id=item_id).update(decision_number=number)


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0020_work_item_parking'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitem',
            name='decision_number',
            field=models.PositiveIntegerField(blank=True, editable=False, null=True, unique=True),
        ),
        migrations.RunPython(number_decisions, migrations.RunPython.noop),
    ]
