"""
Django settings for the Vertair Core Service.

This service is implemented as a Django application, with PostgreSQL as
its datastore. Django is expected to also host the human-facing admin UI.

This service is the ONLY component that holds credentials/a client
library for its own datastore — every setting below that names a secret or
connection string is local to this settings module.
"""

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent

SECRET_KEY = os.environ.get(
    'DJANGO_SECRET_KEY',
    'django-insecure-core-dev-key-do-not-use-in-production',
)

DEBUG = os.environ.get('DJANGO_DEBUG', 'false').lower() in ('1', 'true', 'yes')

ALLOWED_HOSTS = [h.strip() for h in os.environ.get('DJANGO_ALLOWED_HOSTS', '*').split(',') if h.strip()]

INSTALLED_APPS = [
    'django.contrib.admin',
    'django.contrib.auth',
    'django.contrib.contenttypes',
    'django.contrib.sessions',
    'django.contrib.messages',
    'django.contrib.staticfiles',
    'django.contrib.postgres',
    # Login and Remote Access REQ-01 … REQ-04. `access` comes before allauth so
    # its template for the login page is the one Django finds first.
    'access',
    'allauth',
    'allauth.account',
    'allauth.mfa',
    'workitems',
    'artifacts',
    'library',
    'librarian',
    'assertion_relay',
]

MIDDLEWARE = [
    'django.middleware.security.SecurityMiddleware',
    'whitenoise.middleware.WhiteNoiseMiddleware',
    # Answers 503 to a counted POST under /accounts/ while the login counts'
    # Redis is unreachable (REQ-04). Ahead of the session middleware, so a
    # refused request saves no session.
    'access.middleware.LoginCountsStoreMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
    'allauth.account.middleware.AccountMiddleware',
    # Every person with a session needs a second factor (REQ-02). After the
    # authentication middleware, which gives it the session's user.
    'access.middleware.SecondFactorMiddleware',
]

ROOT_URLCONF = 'core.urls'

TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        'DIRS': [],
        'APP_DIRS': True,
        'OPTIONS': {
            'context_processors': [
                'django.template.context_processors.debug',
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
            ],
        },
    },
]

WSGI_APPLICATION = 'core.wsgi.application'


# --- Database -----------------------------------------------------------
# Mirrors the Node implementation's db.js precedence exactly: a single
# DATABASE_URL wins if set, otherwise PGHOST/PGPORT/PGUSER/PGPASSWORD/
# PGDATABASE (defaults match the old service's local-dev defaults so
# existing deploy tooling/env files keep working unchanged).

def _database_config():
    database_url = os.environ.get('DATABASE_URL')
    if database_url:
        try:
            import dj_database_url  # optional; not a hard dependency
            return dj_database_url.parse(database_url)
        except ImportError:
            pass
    return {
        'ENGINE': 'django.db.backends.postgresql',
        'HOST': os.environ.get('PGHOST', 'localhost'),
        'PORT': os.environ.get('PGPORT', '5432'),
        'USER': os.environ.get('PGUSER', 'workitem'),
        'PASSWORD': os.environ.get('PGPASSWORD', 'workitem'),
        'NAME': os.environ.get('PGDATABASE', 'workitem'),
    }


DATABASES = {'default': _database_config()}

AUTH_PASSWORD_VALIDATORS = [
    {'NAME': 'django.contrib.auth.password_validation.UserAttributeSimilarityValidator'},
    {'NAME': 'django.contrib.auth.password_validation.MinimumLengthValidator'},
    {'NAME': 'django.contrib.auth.password_validation.CommonPasswordValidator'},
    {'NAME': 'django.contrib.auth.password_validation.NumericPasswordValidator'},
]

LANGUAGE_CODE = 'en-us'
TIME_ZONE = 'UTC'
USE_I18N = True
USE_TZ = True

STATIC_URL = 'static/'
STATIC_ROOT = BASE_DIR / 'staticfiles'

# gunicorn (this service's own WSGI server, see docker-compose.yml) never
# serves static files itself, and DEBUG=False disables Django's dev-server
# auto-serving — with neither, django-admin's CSS/JS 404s and the admin UI
# renders unstyled. WhiteNoise (middleware above) serves STATIC_ROOT
# directly from the WSGI app, no separate nginx/CDN needed for this
# service's scale. Requires `collectstatic` to have populated STATIC_ROOT
# — see Dockerfile.
STORAGES = {
    'staticfiles': {
        'BACKEND': 'whitenoise.storage.CompressedManifestStaticFilesStorage',
    },
}

DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'


# --- Core Service configuration ------------------------------------------
# Redis (Streams command channel / event stream / webhook consumer). Same
# env var names and default as the Node implementation's src/redis.js.
REDIS_URL = os.environ.get(
    'REDIS_URL',
    f"redis://{os.environ.get('REDIS_HOST', 'localhost')}:{os.environ.get('REDIS_PORT', '6379')}",
)

# Catalog-backed agent-assignment validation reads the SAME
# on-disk catalog files ScrumMaster's own registry.js reads — see
# workitems/registry.py's module comment for why this is a deliberate
# reimplementation, not a runtime call into ScrumMaster.
AGENTS_CATALOG_PATH = os.environ.get('AGENTS_CATALOG_PATH', '/app/config/agents.json')
PROJECTS_CONFIG_PATH = os.environ.get('PROJECTS_CONFIG_PATH', '/app/config/projects.json')

WORKITEM_HTTP_PORT = int(os.environ.get('PORT', '9100'))
WORKITEM_CONSUMER_ID = os.environ.get('WORKITEM_CONSUMER_ID') or os.uname().nodename

# --- Login (Login and Remote Access REQ-01 … REQ-04) -------------------
# django-allauth, mounted at /accounts/ (core/urls.py, which serves only the
# paths access/urls.py lists). Users are created in the admin; there is no
# signup, email management or password reset.
AUTHENTICATION_BACKENDS = [
    'django.contrib.auth.backends.ModelBackend',
    'allauth.account.auth_backends.AuthenticationBackend',
]
LOGIN_URL = 'account_login'
LOGIN_REDIRECT_URL = '/django-admin/'
ACCOUNT_LOGIN_METHODS = {'username'}
ACCOUNT_EMAIL_VERIFICATION = 'none'
# REQ-04: failed logins (wrong passwords and wrong codes) are counted per
# client address only, 5 in 300 seconds. allauth's default also counts per
# username, which would let anyone lock a person out by typing their name.
ACCOUNT_RATE_LIMITS = {'login_failed': '5/300s/ip'}
# REQ-02: a TOTP authenticator and its recovery codes; nothing else.
MFA_SUPPORTED_TYPES = ['totp', 'recovery_codes']
# Logging in records the user's email address as unverified, and this
# release sends no email to verify it; without this, nobody could enrol.
MFA_ALLOW_UNVERIFIED_EMAIL = True

# The login counts (REQ-04), and allauth's record of used codes, live in
# Django's cache, which is the Redis Core already runs, so both gunicorn
# workers share them. They use a logical database of their own:
# `cache.clear()` empties a whole logical database, and Core's command and
# event streams are in the one REDIS_URL names.
LOGIN_COUNTS_REDIS_DB = 1


def _redis_url_with_db(url: str, db: int) -> str:
    from urllib.parse import urlsplit, urlunsplit
    parts = urlsplit(url)
    return urlunsplit((parts.scheme, parts.netloc, f'/{db}', parts.query, parts.fragment))


CACHES = {
    'default': {
        'BACKEND': 'django.core.cache.backends.redis.RedisCache',
        'LOCATION': _redis_url_with_db(REDIS_URL, LOGIN_COUNTS_REDIS_DB),
        # Bounded, so an unreachable Redis is a prompt 503 (REQ-04), not a
        # request that hangs.
        'OPTIONS': {'socket_connect_timeout': 2, 'socket_timeout': 2},
    },
}

RELAY_POLL_INTERVAL_MS = int(os.environ.get('RELAY_POLL_INTERVAL_MS', '1000'))
RELAY_BATCH_SIZE = int(os.environ.get('RELAY_BATCH_SIZE', '20'))
RELAY_ROW_DELAY_MS = int(os.environ.get('RELAY_ROW_DELAY_MS', '0'))  # test-only knob, see workitems/relay.py


# --- Artifact ingress ----------------------------------------------------
# The root of the mounted volume that holds artifact files. This is the
# only authoritative copy of an artifact's bytes: a read resolves against
# the file here, and a file edited in place from the host is returned by
# the next read. Mounted as the named volume `artifact-data` in
# docker-compose.yml; the test suite points it at a temp directory instead.
# Layout under this root is documented in artifacts/README.md.
ARTIFACT_ROOT = os.environ.get('ARTIFACT_ROOT', '/var/lib/vertair/artifacts')


# --- Library (v8.0 Agent Document Access REQ-19) -------------------------
# Seconds between two passes of `manage.py library_reconcile`, which records
# a commit that reached the library's `main` without Core's merge.
# Provisional (E-4), recorded once measured.
LIBRARY_RECONCILE_SECONDS = int(os.environ.get('LIBRARY_RECONCILE_SECONDS', '60'))


# --- Librarian (artifact delivery on request) ----------------------------
# The root of the mounted projects directory. Every project repository is
# one directory directly under it, which is what a delivery request's
# `destination_repo` names (librarian/README.md). Mounted read-write in
# docker-compose.yml (the librarian writes delivered files into a
# repository's working tree) from the Source checkout's own `projects/`
# directory, alongside the artifact volume mounted read-only.
PROJECTS_ROOT = os.environ.get('PROJECTS_ROOT', '/var/lib/vertair/projects')

# The subdirectory of a project directory that IS the repository: the git
# working tree, and the directory each project's own docker-compose.yml
# bind-mounts into its container as /workspace (scripts/init-project.sh).
# A delivered file therefore lands where the building agent and git both
# see it, and never beside the project's own docker-compose.yml,
# Dockerfile or .env, which sit one level up and are not repository
# content. A project directory without this subdirectory is
# `unknown_destination_repo` (librarian/paths.py).
PROJECTS_REPO_SUBDIR = os.environ.get('PROJECTS_REPO_SUBDIR', 'src')

# Test-only: milliseconds the librarian sleeps while holding its
# per-(artifact, repository) advisory lock, so a test can make two
# requests genuinely overlap. Zero in every deployment — the same knob
# shape as RELAY_ROW_DELAY_MS above.
LIBRARIAN_LOCK_HOLD_DELAY_MS = int(os.environ.get('LIBRARIAN_LOCK_HOLD_DELAY_MS', '0'))


# --- Logging -------------------------------------------------------------
# Left unset, Django falls back to its own default logging config, whose
# console handler is filtered to require_debug_true — with DEBUG off (as
# in every real deployment of this service), an unhandled exception in a
# request is reported nowhere at all: no traceback on screen (DEBUG is
# off), and none in the container's own logs either (the one handler that
# would have written it there is disabled). This minimal config restores
# just enough to fix that: an unhandled 500 (django.request, which Django's
# own handler always logs at ERROR before returning the response) reaches
# stderr regardless of DEBUG, which is what the container log collector
# actually captures.
LOGGING = {
    'version': 1,
    'disable_existing_loggers': False,
    'handlers': {
        'console': {
            'class': 'logging.StreamHandler',
        },
    },
    'root': {
        'handlers': ['console'],
        'level': 'INFO',
    },
    'loggers': {
        'django.request': {
            'handlers': ['console'],
            'level': 'ERROR',
            'propagate': False,
        },
    },
}

# --- Assertion relay (strategy/v7.0/v7.1/features/assertions.md REQ-14) ---
# Memory's semantic layer, where the assertion routes are served
# (memory-semantics, alias `semantics` on the vertair network, port 9300).
MEMORY_SEMANTICS_URL = os.environ.get('MEMORY_SEMANTICS_URL', 'http://semantics:9300')
# memory-api (alias `memory` on the vertair network, port 9200), whose
# `GET /lifecycle` Core reads on each content-hint read (Definition Work
# Tracking REQ-13): the step that produces a document's type and its required
# sections. Nothing is kept from an earlier answer.
MEMORY_API_URL = os.environ.get('MEMORY_API_URL', 'http://memory:9200')
# The secret Core sends with every relayed call (header
# X-Assertion-Relay-Secret). Platform startup derives it from the platform
# .env's variable of the same name into this service's .env. Empty, the relay
# refuses every call (503) rather than send one Memory would refuse.
ASSERTION_RELAY_SECRET = os.environ.get('ASSERTION_RELAY_SECRET', '')
# The relay's own HTTP timeout, in seconds. A proposal run on CPU is long
# (gate G0's longest passing run took 1781.5 s); this must stay at or below
# gunicorn's --timeout in docker-compose.yml's core-api command, which a test
# checks.
ASSERTION_RELAY_TIMEOUT_SECONDS = float(os.environ.get('ASSERTION_RELAY_TIMEOUT_SECONDS', '3600'))
