"""Core's four assertion calls (assertions REQ-14), at the paths Memory serves
them at, so the person's call and Memory's route share one shape:

- ``POST /assertions``                 enter an assertion (REQ-03)
- ``POST /assertions/<id>/promote``    promote (REQ-07)
- ``POST /assertions/<id>/reject``     reject (REQ-07)
- ``POST /proposals``                  request proposals (REQ-04)

The assertion read is not relayed (REQ-01): callers read Memory directly.
"""

from django.urls import path

from . import views

urlpatterns = [
    path('assertions', views.enter),
    path('assertions/<int:assertion_id>/promote', views.promote),
    path('assertions/<int:assertion_id>/reject', views.reject),
    path('proposals', views.propose),
]
