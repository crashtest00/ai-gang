"""
Core shows no authenticator in Django's admin (Login and Remote Access
REQ-03). allauth registers its ``Authenticator`` table there, and the table
holds each authenticator app's secret and each person's recovery codes.
allauth's admin module is imported first, so its registration exists to be
removed whatever order the admin modules are discovered in.
"""

import allauth.mfa.admin  # noqa: F401  (registers Authenticator)
from allauth.mfa.models import Authenticator
from django.contrib import admin

admin.site.unregister(Authenticator)
