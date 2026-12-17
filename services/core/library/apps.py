from django.apps import AppConfig


class LibraryConfig(AppConfig):
    """Core's library app (v8.0 Agent Document Access, piece B): the
    ``/api`` the person uses with Core's session, the library's git storage,
    its save and Merge to ``main``, and the in-process registration and
    announcement of what a merge changes. It adds no database table; it
    writes the ``artifacts`` app's records through the ORM.

    Not the ``librarian`` app, which delivers artifacts to project
    containers.
    """

    default_auto_field = 'django.db.models.BigAutoField'
    name = 'library'
    verbose_name = 'Library'
