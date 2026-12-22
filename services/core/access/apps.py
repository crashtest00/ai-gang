from django.apps import AppConfig


class AccessConfig(AppConfig):
    """Core's login (Login and Remote Access REQ-01 … REQ-04): the paths it
    serves under /accounts/, the second-factor rule, the login page's
    template, the authenticator admin's removal, and the host commands that
    regain access without an HTTP login."""

    name = 'access'
    default_auto_field = 'django.db.models.BigAutoField'
