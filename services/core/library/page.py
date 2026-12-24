"""
The UI's page at ``/`` (UI Core Views REQ-01, REQ-02).

A person with a session gets the page that loads the UI's built files from
Core's static files (``library/static/library/ui/``, written by the UI's
``npm run build`` in the image's build stage). Every view is reached inside
that page, by the URL's fragment, so this is the UI's only path.

A visit without a session gets a page with one link: the login path the
library API's 401 names, with ``next`` set to ``/``. A session without a
second factor never reaches this view, because Core's second-factor rule
redirects a request for ``/`` to enrolment first (Login and Remote Access
REQ-02, ``access/middleware.py``).
"""

from __future__ import annotations

from urllib.parse import urlencode

from django.shortcuts import render
from django.views.decorators.http import require_safe

from .auth import login_url


@require_safe
def page(request):
    if not request.user.is_authenticated:
        return render(request, 'library/page.html', {'login': f'{login_url()}?{urlencode({"next": "/"})}'})
    return render(request, 'library/page.html')
