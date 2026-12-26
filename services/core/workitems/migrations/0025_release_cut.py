"""
Release in Vertair and Release Candidate Verdict: every field that the two
features record on a release. Each one is nullable and has no default in the
database, so an older Core that goes back to this database still inserts a
release. Going back drops them.
"""

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0024_work_item_deleted_at'),
    ]

    operations = [
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='base_sha',
            field=models.TextField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='contents',
            field=models.JSONField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='criteria',
            field=models.JSONField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='last_version_tag',
            field=models.TextField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='proposed_version',
            field=models.TextField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='proposal_rule',
            field=models.TextField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='version',
            field=models.TextField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='merge_sha',
            field=models.TextField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='deployed_at',
            field=models.DateTimeField(blank=True, null=True),
        ),
        migrations.AddField(
            model_name='workitemreleasedetail',
            name='tag',
            field=models.TextField(blank=True, null=True),
        ),
    ]
