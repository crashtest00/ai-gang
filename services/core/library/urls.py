"""URL routing for the library API (``library/views.py`` lists the routes).

The last route takes every other path under ``/api``, so a request there
with neither a session nor a token is answered 401, not 404 (REQ-11)."""

from django.urls import path, re_path

from . import views, work_items

urlpatterns = [
    path('api/me', views.me),
    path('api/documents', views.list_documents),
    path('api/documents/<uuid:artifact_id>/status', views.document_status),
    path('api/documents/<path:ref>', views.document),
    path('api/merge', views.merge),
    path('api/work-items', work_items.list_work_items),
    re_path(r'^api(?:/.*)?$', views.unknown),
]
