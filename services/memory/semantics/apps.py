from django.apps import AppConfig


class SemanticsConfig(AppConfig):
    name = 'semantics'
    label = 'semantics'
    default_auto_field = 'django.db.models.BigAutoField'

    def ready(self):
        # The production registry takes Document Declarations' and Specification
        # Semantics' derivers and resolvers; the
        # derivation driver and both commands that open the store read it.
        from .declarations import register
        from .derivation import REGISTRY
        from .specifications import register as register_specifications
        register(REGISTRY)
        register_specifications(REGISTRY)
