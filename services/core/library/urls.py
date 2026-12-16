"""URL routing for the library API (``library/views.py`` lists the routes)."""

from django.urls import path

from . import views

urlpatterns = [
    path('api/me', views.me),
    path('api/documents', views.list_documents),
    path('api/documents/<uuid:artifact_id>/status', views.document_status),
    path('api/documents/<path:ref>', views.document),
    path('api/merge', views.merge),
]
