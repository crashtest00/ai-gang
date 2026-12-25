"""
The recovery-codes page links back to the interface.

allauth's own page at /accounts/2fa/recovery-codes/ links only to its download
and regenerate pages, so a person who had just enrolled a second factor had to
edit the address to return to the interface. Core's template
(``access/templates/mfa/recovery_codes/index.html``) extends allauth's page and
adds a link to ``/``. These checks go through Core's real routes with Django's
test client, reaching the page the way a person does: by enrolling.
"""

from __future__ import annotations

import html
import re

from tests.test_v91_login import (  # noqa: F401  (``clock`` is a fixture)
    LOGIN,
    RECOVERY_CODES,
    client_at,
    clock,
    enrol,
    make_user,
    post_password,
)
from tests.test_v92_ui_page import ui_unbuilt  # noqa: F401  (a fixture)

BACK_LINK = re.compile(rb'<a[^>]*\bhref="/"[^>]*\bid="back_to_interface"[^>]*>(.*?)</a>', re.S)


def _enrolled_client(clock):
    make_user()
    client = client_at('10.3.0.5')
    assert post_password(client).status_code == 302
    _secret, codes = enrol(client, clock)
    return client, codes


def test_the_recovery_codes_page_links_back_to_the_interface(db, clock):
    client, _codes = _enrolled_client(clock)
    page = client.get(RECOVERY_CODES)
    assert page.status_code == 200, page
    link = BACK_LINK.search(page.content)
    assert link, page.content
    assert html.unescape(link.group(1).decode()).strip() == 'Back to the interface'


def test_the_link_leads_to_the_interface_page(db, clock, ui_unbuilt):
    client, _codes = _enrolled_client(clock)
    assert client.get('/').status_code == 200


def test_allauths_page_content_is_kept(db, clock):
    # The template extends allauth's page rather than replacing it, so the
    # codes, and the download and regenerate links, are still shown.
    client, codes = _enrolled_client(clock)
    page = client.get(RECOVERY_CODES).content
    textarea = re.search(rb'<textarea[^>]*id="recovery_codes"[^>]*>(.*?)</textarea>', page, re.S)
    assert textarea, page
    assert html.unescape(textarea.group(1).decode()).split() == codes
    assert b'href="/accounts/2fa/recovery-codes/download/"' in page
    assert b'href="/accounts/2fa/recovery-codes/generate/"' in page


# --------------------------------------------------------------------------- the login page's branding
# Core's login page (``access/templates/account/login.html``) showed only a
# "Sign In" heading and the form. It now carries Vertair's name and logo: the
# UI's icon, named by its static path like the logged-out ``/`` page names it.

ICON = b'/static/library/ui/icon.svg'
BRAND = re.compile(rb'<header[^>]*\bid="vertair_brand"[^>]*>(.*?)</header>', re.S)


def test_the_login_page_carries_the_vertair_name_and_logo(db):
    page = client_at('10.3.0.5').get(LOGIN)
    assert page.status_code == 200, page
    brand = BRAND.search(page.content)
    assert brand, page.content
    assert re.search(rb'<img[^>]*\bsrc="' + re.escape(ICON) + rb'"', brand.group(1)), brand.group(1)
    assert re.sub(rb'<[^>]+>', b' ', brand.group(1)).split() == [b'Vertair']
    assert b'<link rel="icon" type="image/svg+xml" href="' + ICON + b'">' in page.content
    title = re.search(rb'<title>(.*?)</title>', page.content, re.S)
    assert title and title.group(1).split() == [b'Sign', b'In', b'|', b'Vertair'], page.content
    # The form is still the page's: allauth's two fields.
    assert b'name="login"' in page.content and b'name="password"' in page.content
