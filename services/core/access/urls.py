"""
The only paths Core serves under /accounts/ (Login and Remote Access REQ-01).

allauth's own URL configuration also serves signup, email management,
password reset and more. Core does not include it: it lists allauth's views
for the paths REQ-01 names, under allauth's own URL names, so every other
path under /accounts/ is answered 404 by Django's routing itself, on both
ports. allauth reaches the names it leaves out only through ``{% url … as %}``
or a ``NoReverseMatch`` it catches, so their links simply disappear; the
login page's "sign up" sentence, which it does not guard, is removed by
``access/templates/account/login.html``.
"""

from django.urls import path

from allauth.account import views as account_views
from allauth.mfa.base import views as mfa_views
from allauth.mfa.recovery_codes import views as recovery_codes_views
from allauth.mfa.totp import views as totp_views

urlpatterns = [
    # Log in and out.
    path('login/', account_views.login, name='account_login'),
    path('logout/', account_views.logout, name='account_logout'),
    path('inactive/', account_views.account_inactive, name='account_inactive'),
    # Confirm the password before a sensitive change.
    path('reauthenticate/', account_views.reauthenticate, name='account_reauthenticate'),
    path('2fa/reauthenticate/', mfa_views.reauthenticate, name='mfa_reauthenticate'),
    # Change one's own password.
    path('password/change/', account_views.password_change, name='account_change_password'),
    # Second factor.
    path('2fa/', mfa_views.index, name='mfa_index'),
    path('2fa/authenticate/', mfa_views.authenticate, name='mfa_authenticate'),
    path('2fa/totp/activate/', totp_views.activate_totp, name='mfa_activate_totp'),
    path('2fa/totp/deactivate/', totp_views.deactivate_totp, name='mfa_deactivate_totp'),
    path('2fa/recovery-codes/', recovery_codes_views.view_recovery_codes, name='mfa_view_recovery_codes'),
    path('2fa/recovery-codes/generate/', recovery_codes_views.generate_recovery_codes,
         name='mfa_generate_recovery_codes'),
    path('2fa/recovery-codes/download/', recovery_codes_views.download_recovery_codes,
         name='mfa_download_recovery_codes'),
]

# The URL names above whose POST reads or changes a login count in the
# counts' Redis (REQ-04): allauth counts each under REQ-04's `login_failed`
# limit or its own `login`, `change_password` and `reauthenticate` limits.
COUNTED_POST_URL_NAMES = frozenset({
    'account_login',
    'account_reauthenticate',
    'account_change_password',
    'mfa_authenticate',
    'mfa_reauthenticate',
    'mfa_activate_totp',
})
