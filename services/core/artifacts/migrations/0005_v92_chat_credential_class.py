# Chat Panel REQ-05: the class check widens to admit the `chat` class.

from django.db import migrations, models


class Migration(migrations.Migration):

    dependencies = [
        ('artifacts', '0004_v80_library_credential_and_source'),
    ]

    operations = [
        migrations.RemoveConstraint(
            model_name='librarycredential',
            name='ck_library_credential_class',
        ),
        migrations.AddConstraint(
            model_name='librarycredential',
            constraint=models.CheckConstraint(check=models.Q(('credential_class__in', ['agent', 'chat'])), name='ck_library_credential_class'),
        ),
    ]
