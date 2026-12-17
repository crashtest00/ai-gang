"""
human-work-items.md REQ-01, REQ-02: the User Assignee.

- ``work_item.assignee_user_id``: a nullable foreign key to the platform's
  user accounts, so the database refuses a nonexistent user. Django creates it
  with no ``ON DELETE`` action, so the database also refuses deleting an
  account some work item still names; ``on_delete=PROTECT`` refuses the same
  delete in the ORM before it is attempted. Every existing row gets NULL.
- ``idx_work_item_assignee_user``: the index on it, partial on NOT NULL like
  ``idx_work_item_assignee`` beside it.
- The group ``assignable-users``: only an active member of it may be chosen
  as a User Assignee (``assignment.validate_assignment``). No account is added
  to it here.

Reversible: reversing drops the column, its index and the group, so the
migrations that step ``workitems`` back past this one and forward again
(``tests/test_artifact_event_history_outbox.py``) re-create all three.
"""

from django.conf import settings
from django.db import migrations, models
import django.db.models.deletion

ASSIGNABLE_USERS_GROUP = 'assignable-users'


def create_assignable_users_group(apps, schema_editor):
    Group = apps.get_model('auth', 'Group')
    Group.objects.get_or_create(name=ASSIGNABLE_USERS_GROUP)


def delete_assignable_users_group(apps, schema_editor):
    Group = apps.get_model('auth', 'Group')
    Group.objects.filter(name=ASSIGNABLE_USERS_GROUP).delete()


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0011_v71_artifact_pull_request_ref'),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
        ('auth', '0001_initial'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitem',
            name='assignee_user',
            field=models.ForeignKey(
                blank=True, db_index=False, null=True, on_delete=django.db.models.deletion.PROTECT,
                related_name='assigned_work_items', to=settings.AUTH_USER_MODEL, verbose_name='User assignee',
            ),
        ),
        migrations.AddIndex(
            model_name='workitem',
            index=models.Index(
                condition=models.Q(('assignee_user__isnull', False)), fields=['assignee_user'],
                name='idx_work_item_assignee_user',
            ),
        ),
        migrations.RunPython(create_assignable_users_group, reverse_code=delete_assignable_users_group),
    ]
