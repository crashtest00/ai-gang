from django.apps import AppConfig


class AssertionRelayConfig(AppConfig):
    """Core's relay of a person's assertion calls to Memory (assertions REQ-14).

    No models: Core holds no assertion record. The app authenticates the
    person and forwards the call.
    """

    default_auto_field = 'django.db.models.BigAutoField'
    name = 'assertion_relay'
    verbose_name = 'Assertion relay'
