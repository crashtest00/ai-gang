"""
URL routing for artifact ingress.

  GET /artifacts/<uuid>            — the artifact's bytes (REQ-02, REQ-03)
  GET /artifacts/<uuid>?record=true — the artifact's record (REQ-03)
  GET /artifacts/document-types    — Core's whole valid-types table (v7.0 REQ-08)
  POST /artifacts/<uuid>/metadata  — set type, status, supersession; an
                                      authenticated admin session (v7.0 REQ-05)
                                      or an agent credential with `status`
                                      (v8.0 Agent Document Access REQ-12)
  POST /artifacts/register         — make a file an agent wrote under
                                      _incoming/<agentId>/ an artifact; an
                                      agent credential with `register`
                                      (v8.0 Agent Document Access REQ-05)
  GET /artifacts[?cursor=&limit=]   — every artifact's id and updatedAt, paged
                                      (artifact-text-extraction.md REQ-04)

Upload is not an endpoint here; it is the Django Admin Panel
(/django-admin/artifacts/artifact/add/). The routes above read artifacts,
set their metadata and register an agent's file.
"""

from django.urls import path

from . import views

urlpatterns = [
    path('artifacts', views.list_artifacts),
    path('artifacts/document-types', views.list_document_types),
    path('artifacts/register', views.register),
    path('artifacts/<uuid:artifact_id>/metadata', views.set_metadata),
    path('artifacts/<uuid:artifact_id>', views.get_artifact),
]
