"""
quota-aware-dispatch.md REQ-07 and delivery-monitoring.md REQ-08: the
append-only activity of a project.

The database itself refuses an UPDATE or a DELETE, with a trigger, as migration
0002 does for ``work_item_history``. TRUNCATE fires no row trigger, so the test
suite's table cleanup is unaffected. Going back drops the table and its rows.
"""

import uuid

from django.db import migrations, models

CREATE_APPEND_ONLY_SQL = """
CREATE OR REPLACE FUNCTION reject_project_activity_mutation()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'project_activity is append-only: % is not permitted', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER project_activity_append_only
    BEFORE UPDATE OR DELETE ON project_activity
    FOR EACH ROW EXECUTE FUNCTION reject_project_activity_mutation();
"""

DROP_APPEND_ONLY_SQL = """
DROP TRIGGER IF EXISTS project_activity_append_only ON project_activity;
DROP FUNCTION IF EXISTS reject_project_activity_mutation();
"""


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0018_drop_checkout_lock'),
    ]

    operations = [
        migrations.CreateModel(
            name='ProjectActivity',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ('project', models.TextField()),
                ('kind', models.CharField(max_length=64)),
                ('occurred_at', models.DateTimeField()),
                ('detail', models.JSONField()),
                ('source_message_id', models.TextField(unique=True)),
            ],
            options={
                'db_table': 'project_activity',
                'indexes': [
                    models.Index(fields=['project', 'occurred_at'], name='idx_project_activity_project'),
                ],
            },
        ),
        migrations.RunSQL(sql=CREATE_APPEND_ONLY_SQL, reverse_sql=DROP_APPEND_ONLY_SQL),
    ]
