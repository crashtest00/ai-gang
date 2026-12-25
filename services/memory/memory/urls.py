from django.urls import path

from archive import views
from lifecycle import profile as lifecycle_profile
from lifecycle import views as lifecycle
from retrieval import views as retrieval

urlpatterns = [
    path('health', views.health),
    path('sessions', views.session_changes),
    path('sessions/<str:session_id>', views.session_manifest),
    path('sessions/<str:session_id>/file', views.session_file),
    path('notes', views.notes_list),
    path('notes/file', views.note_file),
    path('notes/changes', views.note_changes),
    path('counts', views.counts),
    path('lifecycle', lifecycle.lifecycle),
    path('profile', lifecycle_profile.profile),
    path('retrieve', retrieval.retrieve),
    path('retrieve/queries', retrieval.query_list),
    path('retrieve/queries/<int:query_id>', retrieval.query_entry),
]
