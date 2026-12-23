"""
URL configuration for core.

- /django-admin/ — django.contrib.admin, the human-facing admin UI (the
  "capability that comes with the framework" Django provides for free).
- everything else, INCLUDING /admin/work-items... — workitems.urls, the
  direct query/admin-write HTTP interface, preserving the
  Node reference implementation's src/httpApi.js paths byte-for-byte
  (`/admin/work-items`, `/admin/work-items/:id/transition`,
  `/admin/work-items/:id/comments`).

Deliberate routing choice, called out in the final report: the Node
service's own write API already used the path prefix `/admin/...`
before Django's own admin site (which conventionally also wants `/admin/`)
entered the picture. Rather than change the existing HTTP contract's paths
(which this port's own tests/test_views_http_api.py assert against
verbatim, ported one-for-one from the Node reference implementation's own
httpApi.test.js — not carried into this repository), django.contrib.admin
is mounted at /django-admin/ instead — the one URL-space decision this
port made differently from where django-admin's tutorials conventionally
put it, and the reason is preserving an existing contract, not avoiding
django.contrib.admin. services/scrummaster/src/canonicalWorkItems.js itself never
calls anything under /admin/ (only /projects/:project/mode and
/work-items/:id), so this has no effect on scrummaster's own contract
either way.

Login (Login and Remote Access REQ-01): every person logs in through
django-allauth at /accounts/, which serves only the paths access/urls.py
lists. A login started from the admin goes through the same page
(allauth's ``secure_admin_login``), so Django's own login form is never
served.

- / — the UI's page (UI Core Views REQ-01, ``library/page.py``). Every view
  of the UI is reached inside it, by the URL's fragment.
"""

from allauth.account.decorators import secure_admin_login
from django.contrib import admin
from django.urls import include, path

from library.page import page

admin.site.login = secure_admin_login(admin.site.login)

urlpatterns = [
    path('', page, name='root'),
    path('accounts/', include('access.urls')),
    path('django-admin/', admin.site.urls),
    # Artifact ingress (strategy/v4.0/features/artifact-ingress.md): a
    # retrieval-only route space, `/artifacts/<id>` and the listing
    # `GET /artifacts`, disjoint from every
    # path workitems.urls claims. Upload has no route of its own — it is
    # the Django admin above, at /django-admin/artifacts/artifact/add/.
    path('', include('artifacts.urls')),
    # The library API (v8.0 Agent Document Access, piece B), under /api.
    path('', include('library.urls')),
    path('', include('assertion_relay.urls')),
    path('', include('workitems.urls')),
]
