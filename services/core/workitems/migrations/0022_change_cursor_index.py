"""
corpus-indexing.md REQ-11, BF-040: an index on ``change_xid`` for each of the
nine tables migration 0010 gives the column.

The enumeration of work items, comments and delivery artifacts asks each of
these tables for the rows written after its cursor (``change_xid > %s``).
Without an index every such read scans the whole table. Migration 0009 gives
the A2A tables the same index; this does it for the nine work item tables, in
the same way.

Schema only: no row is written. Going back drops the nine indexes.

``workitems/models.py`` does not declare these indexes yet. Until each model's
``Meta.indexes`` names the one below, ``makemigrations`` proposes removing it.
"""

from django.db import migrations, models


# (model_name, db_table, index name). An index name stays within the 30
# characters Django allows a model's index.
CHANGE_CURSOR_INDEXES = (
    ('workitem', 'work_item', 'idx_work_item_change'),
    ('workitemstorydetail', 'work_item_story_detail', 'idx_wi_story_detail_change'),
    ('workitemreleasedetail', 'work_item_release_detail', 'idx_wi_release_detail_change'),
    ('workitemlink', 'work_item_link', 'idx_work_item_link_change'),
    ('workitemhistory', 'work_item_history', 'idx_wi_history_change'),
    ('workitemartifact', 'work_item_artifact', 'idx_wi_artifact_change'),
    ('workitemspecificationlink', 'work_item_specification_link', 'idx_wi_spec_link_change'),
    ('workitemartifactlink', 'work_item_artifact_link', 'idx_wi_artifact_link_change'),
    ('workitemcomment', 'work_item_comment', 'idx_wi_comment_change'),
)


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0021_decision_number'),
    ]

    operations = [
        migrations.AddIndex(
            model_name=model_name,
            index=models.Index(fields=['change_xid'], name=index_name),
        )
        for model_name, _table, index_name in CHANGE_CURSOR_INDEXES
    ]
