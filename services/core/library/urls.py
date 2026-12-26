"""URL routing for the library API (``library/views.py`` lists every route,
naming the modules that list the work-item, decision and chat routes in detail).

The last route takes every other path under ``/api``, so a request there
with neither a session nor a token is answered 401, not 404 (REQ-11)."""

from django.urls import path, re_path

from . import acceptance, activity, chat, decisions, prototypes, releases, search, semantics, statuses, views, work_items

urlpatterns = [
    path('api/me', views.me),
    path('api/documents', views.list_documents),
    path('api/documents/<uuid:artifact_id>/status', views.document_status),
    path('api/documents/<path:ref>', views.document),
    path('api/merge', views.merge),
    path('api/work-items', work_items.list_work_items),
    path('api/work-items/<uuid:work_item_id>', work_items.work_item),
    path('api/work-items/<str:work_item_id>/comments', work_items.comment_on_work_item),
    path('api/work-items/<str:work_item_id>/resume', work_items.resume_work_item),
    path('api/work-items/<str:work_item_id>/acceptance', acceptance.acceptance),
    path('api/work-items/<str:work_item_id>/release', releases.read),
    path('api/work-items/<str:work_item_id>/release/request', releases.request_release),
    path('api/work-items/<str:work_item_id>/release/cancel', releases.cancel),
    path('api/work-items/<str:work_item_id>/release/approve', releases.approve),
    path('api/releases', releases.create),
    path('api/decisions', decisions.decisions),
    path('api/decisions/<uuid:decision_id>', decisions.decision),
    path('api/decisions/<uuid:decision_id>/answer', decisions.answer),
    path('api/chat/sessions', chat.sessions),
    path('api/chat/sessions/<uuid:session_id>', chat.session),
    path('api/chat/sessions/<uuid:session_id>/messages', chat.messages),
    path('api/chat/sessions/<uuid:session_id>/interrupt', chat.interrupt),
    path('api/chat/sessions/<uuid:session_id>/events', chat.events),
    path('api/semantics/query', semantics.query),
    path('api/semantics/profile', semantics.profile),
    path('api/semantics/assertions', semantics.assertions_about),
    path('api/semantics/assertions/<int:assertion_id>', semantics.assertion),
    path('api/semantics/assertion-calls', semantics.assertion_calls),
    path('api/semantics/lifecycle', semantics.lifecycle),
    path('api/projects/<str:project>/activity', activity.read),
    path('api/projects/<str:project>/statuses', statuses.read),
    path('api/projects/<str:project>/statuses/<str:status>', statuses.write),
    path('api/prototypes', prototypes.read),
    path('api/search', search.search),
    re_path(r'^api(?:/.*)?$', views.unknown),
]
