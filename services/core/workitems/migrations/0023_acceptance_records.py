"""
story-acceptance.md REQ-01: the acceptance record and its entries, one per
criterion.

Neither table's rows are ever updated or deleted. The database enforces it
with a trigger on each table, as migration 0013 does for decision records,
whichever role connects and whichever code path tries. TRUNCATE fires no row
trigger, so the test suite's table cleanup is unaffected.

Schema only: no row is written. Going back drops the triggers, the function
and the two tables.
"""

import django.db.models.deletion
import django.utils.timezone
import uuid
from django.db import migrations, models

APPEND_ONLY_TABLES = ('acceptance_record', 'acceptance_entry')

CREATE_APPEND_ONLY_SQL = """
CREATE OR REPLACE FUNCTION reject_acceptance_record_mutation()
RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: % is not permitted', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;
""" + ''.join(f"""
CREATE TRIGGER {table}_append_only
    BEFORE UPDATE OR DELETE ON {table}
    FOR EACH ROW EXECUTE FUNCTION reject_acceptance_record_mutation();
""" for table in APPEND_ONLY_TABLES)

DROP_APPEND_ONLY_SQL = ''.join(
    f'DROP TRIGGER IF EXISTS {table}_append_only ON {table};\n' for table in APPEND_ONLY_TABLES
) + 'DROP FUNCTION IF EXISTS reject_acceptance_record_mutation();\n'


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0022_change_cursor_index'),
    ]

    operations = [
        migrations.CreateModel(
            name='AcceptanceRecord',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ('project', models.TextField()),
                ('outcome', models.TextField()),
                ('accepted_by', models.TextField()),
                ('recorded_at', models.DateTimeField(default=django.utils.timezone.now)),
                ('revision', models.TextField(blank=True, null=True)),
                ('build_identifier', models.TextField(blank=True, null=True)),
                ('beta_url', models.TextField(blank=True, null=True)),
                ('verdict', models.TextField(blank=True, null=True)),
                ('verdict_at', models.DateTimeField(blank=True, null=True)),
                ('check_item', models.ForeignKey(blank=True, db_column='check_id', null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='workitems.workitem')),
                ('deployment', models.ForeignKey(blank=True, db_column='deployment_id', null=True, on_delete=django.db.models.deletion.PROTECT, related_name='+', to='workitems.betadeploymentrecord')),
                ('review', models.ForeignKey(db_column='review_id', on_delete=django.db.models.deletion.PROTECT, related_name='+', to='workitems.workitemhistory')),
                ('work_item', models.ForeignKey(db_column='work_item_id', on_delete=django.db.models.deletion.PROTECT, related_name='acceptance_records', to='workitems.workitem')),
            ],
            options={
                'db_table': 'acceptance_record',
            },
        ),
        migrations.CreateModel(
            name='AcceptanceEntry',
            fields=[
                ('id', models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ('position', models.PositiveIntegerField()),
                ('criterion', models.TextField()),
                ('decision', models.TextField()),
                ('note', models.TextField(blank=True, null=True)),
                ('accepted_risk', models.TextField(blank=True, null=True)),
                ('verifier_verdict', models.TextField(blank=True, null=True)),
                ('record', models.ForeignKey(on_delete=django.db.models.deletion.PROTECT, related_name='entries', to='workitems.acceptancerecord')),
            ],
            options={
                'db_table': 'acceptance_entry',
                'ordering': ['position'],
            },
        ),
        migrations.AddIndex(
            model_name='acceptancerecord',
            index=models.Index(fields=['work_item', 'recorded_at'], name='idx_acceptance_record_item'),
        ),
        migrations.AddConstraint(
            model_name='acceptancerecord',
            constraint=models.CheckConstraint(condition=models.Q(('outcome__in', ['accepted', 'rejected'])), name='ck_acceptance_record_outcome'),
        ),
        migrations.AddConstraint(
            model_name='acceptanceentry',
            constraint=models.UniqueConstraint(fields=('record', 'position'), name='uq_acceptance_entry_position'),
        ),
        migrations.AddConstraint(
            model_name='acceptanceentry',
            constraint=models.CheckConstraint(condition=models.Q(('position__gte', 1)), name='ck_acceptance_entry_position'),
        ),
        migrations.AddConstraint(
            model_name='acceptanceentry',
            constraint=models.CheckConstraint(condition=models.Q(('decision__in', ['accepted', 'accepted-with-qualification', 'rejected'])), name='ck_acceptance_entry_decision'),
        ),
        migrations.AddConstraint(
            model_name='acceptanceentry',
            constraint=models.CheckConstraint(condition=models.Q(models.Q(('decision', 'accepted'), ('note__isnull', True)), models.Q(models.Q(('decision', 'accepted'), _negated=True), ('note__isnull', False), ('note__regex', '\\S')), _connector='OR'), name='ck_acceptance_entry_note'),
        ),
        migrations.AddConstraint(
            model_name='acceptanceentry',
            constraint=models.CheckConstraint(condition=models.Q(('accepted_risk__isnull', True), ('accepted_risk__regex', '\\S'), _connector='OR'), name='ck_acceptance_entry_risk'),
        ),
        migrations.RunSQL(sql=CREATE_APPEND_ONLY_SQL, reverse_sql=DROP_APPEND_ONLY_SQL),
    ]
