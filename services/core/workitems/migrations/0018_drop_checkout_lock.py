"""
writer-working-trees.md REQ-01: every writer works in its own working tree, so
a project's checkout has no lock.

Drops ``checkout_lock``, which ``0016_v101_threads`` created. A lock held at
that moment is dropped with it. Going back creates the table again, empty.
"""

from django.db import migrations


class Migration(migrations.Migration):

    dependencies = [
        ('workitems', '0017_comment_relayed_by'),
    ]

    operations = [
        migrations.DeleteModel(name='CheckoutLock'),
    ]
