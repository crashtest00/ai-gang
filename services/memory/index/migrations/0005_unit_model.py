"""Projection Integrity REQ-01, REQ-02: every unit names the embedding model
that made its vector.

The units already in the index are kept, and stamped with the one model that
has made every stored vector since ``0004_unit_embedding``. Nothing is
removed and no model is run. Going back to ``0004`` drops the column and
keeps every unit.
"""

from django.db import migrations, models

# Written out here, not imported from index.embedding: it names the model of
# the vectors stored before this migration, whatever model runs later.
STORED_VECTORS_MODEL = 'Alibaba-NLP/gte-modernbert-base@e7f32e3c00f91d699e8c43b53106206bcc72bb22'


class Migration(migrations.Migration):

    dependencies = [
        ('index', '0004_unit_embedding'),
    ]

    operations = [
        migrations.AddField(
            model_name='indexunit',
            name='embedding_model',
            field=models.CharField(default=STORED_VECTORS_MODEL, max_length=255),
            preserve_default=False,
        ),
        migrations.AddConstraint(
            model_name='indexunit',
            constraint=models.CheckConstraint(
                check=models.Q(('embedding_model', ''), _negated=True),
                name='index_unit_embedding_model_not_empty'),
        ),
    ]
