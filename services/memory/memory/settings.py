"""Django settings for Memory (Durable Agent Session Record, §4).

Memory is its own Django project with its own PostgreSQL database. Every
connection setting below is Memory's own: `services/memory/.env`, which
scripts/startup/derive-env.sh writes from the platform `.env`'s
MEMORY_PGPASSWORD and MEMORY_DJANGO_SECRET_KEY (REQ-02). It names no Core
database host or credential.
"""

import os
from pathlib import Path

from django.core.exceptions import ImproperlyConfigured

BASE_DIR = Path(__file__).resolve().parent.parent

# Nothing leaves the deployment (corpus-indexing.md REQ-06,
# knowledge-retrieval.md REQ-08). ONNX Runtime, which index.embedding uses,
# uploads usage telemetry from a native thread unless ORT_DISABLE_TELEMETRY=1
# is in the environment when it is first imported. Settings load before any
# app code in every Memory process (manage.py, gunicorn, management
# commands), so it is set here; index.embedding sets it too, for any process
# that imports it without Django, and the image's ENV sets it for all.
os.environ['ORT_DISABLE_TELEMETRY'] = '1'

SECRET_KEY = os.environ.get('DJANGO_SECRET_KEY', 'django-insecure-memory-dev-key-do-not-use-in-production')
DEBUG = os.environ.get('DJANGO_DEBUG', 'false').lower() in ('1', 'true', 'yes')
ALLOWED_HOSTS = [h.strip() for h in os.environ.get('DJANGO_ALLOWED_HOSTS', '*').split(',') if h.strip()]

INSTALLED_APPS = ['archive', 'extraction', 'index', 'retrieval', 'semantics']
MIDDLEWARE = ['django.middleware.common.CommonMiddleware']
ROOT_URLCONF = 'memory.urls'
WSGI_APPLICATION = 'memory.wsgi.application'
APPEND_SLASH = False

DATABASES = {
    'default': {
        'ENGINE': 'django.db.backends.postgresql',
        'HOST': os.environ.get('PGHOST', 'memory-postgres'),
        'PORT': os.environ.get('PGPORT', '5432'),
        'USER': os.environ.get('PGUSER', 'memory'),
        'PASSWORD': os.environ.get('PGPASSWORD', ''),
        'NAME': os.environ.get('PGDATABASE', 'memory'),
    }
}

USE_TZ = True
TIME_ZONE = 'UTC'
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'

# --- The archive ---------------------------------------------------------
# The shared harness volume, mounted read-only by memory-copier; each
# project is one subdirectory of it (REQ-01, §4).
MEMORY_HARNESS_ROOT = os.environ.get('MEMORY_HARNESS_ROOT', '/harness')
# Memory's own archive volume (REQ-02).
MEMORY_ARCHIVE_ROOT = os.environ.get('MEMORY_ARCHIVE_ROOT', '/var/lib/vertair/memory/archive')

# REQ-06: a session none of whose files has grown for 35 minutes is quiet —
# the subscriber's 30-minute bound on a run plus margin. Fixed by the
# specification, not configurable.
MEMORY_QUIET_INTERVAL_SECONDS = 35 * 60


def _seconds(name, default):
    raw = os.environ.get(name, '')
    if raw == '':
        return default
    try:
        value = float(raw)
    except ValueError:
        raise ImproperlyConfigured(f'{name} must be a number of seconds, not {raw!r}')
    if value <= 0:
        raise ImproperlyConfigured(f'{name} must be greater than zero, not {raw!r}')
    return value


# REQ-03: the reconciling pass's interval, default 30 minutes. It must stay
# below the quiet interval, so a session still growing is seen to grow
# before it could be marked quiet when the events fail; Memory refuses to
# start otherwise.
MEMORY_RECONCILE_INTERVAL_SECONDS = _seconds('MEMORY_RECONCILE_INTERVAL_SECONDS', 30 * 60)
if MEMORY_RECONCILE_INTERVAL_SECONDS >= MEMORY_QUIET_INTERVAL_SECONDS:
    raise ImproperlyConfigured(
        f'MEMORY_RECONCILE_INTERVAL_SECONDS is {MEMORY_RECONCILE_INTERVAL_SECONDS:g}; it must be below '
        f'the quiet interval of {MEMORY_QUIET_INTERVAL_SECONDS} seconds (35 minutes). Memory refuses to start.')

# How often memory-copier checks for sessions that have gone quiet by the
# interval, between passes. A database query, not a scan of the volume.
MEMORY_QUIET_SWEEP_SECONDS = _seconds('MEMORY_QUIET_SWEEP_SECONDS', 60)
# How long a burst of file-change events is left to settle before copying.
MEMORY_EVENT_SETTLE_SECONDS = _seconds('MEMORY_EVENT_SETTLE_SECONDS', 0.5)
# REQ-03's Acceptance runs with the watcher disabled.
MEMORY_WATCHER_ENABLED = os.environ.get('MEMORY_WATCHER_ENABLED', 'true').lower() not in ('0', 'false', 'no')
# Caps the watches memory-copier adds (unset: as many as the kernel allows).
MEMORY_MAX_WATCHES = int(os.environ['MEMORY_MAX_WATCHES']) if os.environ.get('MEMORY_MAX_WATCHES') else None

# --- Artifact text extraction (artifact-text-extraction.md) ------------------
# memory-extraction reads artifacts from Core's HTTP read surface, never from
# Core's database (REQ-01; Durable Agent Session Record REQ-02), and upload
# events from Redis. Both defaults are the deployment's addresses on the
# `vertair` network.
MEMORY_CORE_URL = os.environ.get('MEMORY_CORE_URL', 'http://core:9100').rstrip('/')
MEMORY_REDIS_URL = os.environ.get('MEMORY_REDIS_URL', 'redis://vertair-redis:6379')
# The spool shared with the extractor process, its only interface (REQ-05).
MEMORY_EXTRACTION_SPOOL = os.environ.get('MEMORY_EXTRACTION_SPOOL', '/var/lib/vertair/memory/extraction-spool')
# REQ-06's declared time limit for one file's extraction (Open Question 2).
# The extractor enforces it on each file's child process.
MEMORY_EXTRACTION_TIME_LIMIT_SECONDS = _seconds('MEMORY_EXTRACTION_TIME_LIMIT_SECONDS', 120)
# Brief I-26: how many attempts on the same content may end without a result
# (the extractor or the worker stopped mid-file, REQ-07) before the file is
# recorded as a failure (REQ-06) instead of being tried again.
MEMORY_EXTRACTION_ATTEMPT_LIMIT = int(_seconds('MEMORY_EXTRACTION_ATTEMPT_LIMIT', 3))
# How long beyond the time limit memory-extraction waits for the extractor:
# for it to claim a file, and for its result once claimed.
MEMORY_EXTRACTION_GRACE_SECONDS = _seconds('MEMORY_EXTRACTION_GRACE_SECONDS', 30)
# REQ-04's reconciliation sweep interval: the detection bound for in-place
# edits, lost events and files uploaded before extraction existed.
MEMORY_EXTRACTION_SWEEP_SECONDS = _seconds('MEMORY_EXTRACTION_SWEEP_SECONDS', 30 * 60)
# Names this worker's claims on jobs and its Redis consumer. Unset: the
# container's hostname, which survives a restart of the same container, so a
# restarted worker resumes its own unfinished job at once (REQ-07).
MEMORY_EXTRACTION_WORKER_ID = os.environ.get('MEMORY_EXTRACTION_WORKER_ID', '')

# --- Corpus indexing (corpus-indexing.md) ------------------------------------
# memory-indexer reads Core's enumerations (MEMORY_CORE_URL), Core's event
# streams (MEMORY_REDIS_URL), Memory's archive through memory-api's reads
# (never the harness volume, REQ-01), the extraction record in this
# database, and the platform corpus from the deployment's Source checkout,
# mounted read-only (REQ-08).
MEMORY_API_URL = os.environ.get('MEMORY_API_URL', 'http://memory-api:9200').rstrip('/')
MEMORY_PLATFORM_CORPUS_ROOT = os.environ.get('MEMORY_PLATFORM_CORPUS_ROOT', '/platform-source')
# How often the archive's session listing and notes read are followed
# (REQ-04's exception: sessions are Memory's own archive, announced by no
# event), and how often the extraction record is compared with the index.
MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS = _seconds('MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS', 5)
MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS = _seconds('MEMORY_INDEX_LIBRARY_FOLLOW_SECONDS', 5)
# How often a new project's work-item event stream is looked for.
MEMORY_INDEX_STREAM_DISCOVERY_SECONDS = _seconds('MEMORY_INDEX_STREAM_DISCOVERY_SECONDS', 30)
# REQ-09: how often recorded failures are retried without a rebuild.
MEMORY_INDEX_RETRY_SECONDS = _seconds('MEMORY_INDEX_RETRY_SECONDS', 300)
# Names the indexer's Redis consumer. Unset: the container's hostname, which
# survives a restart, so a restarted indexer finishes its own unacknowledged
# entries first (REQ-04).
MEMORY_INDEX_CONSUMER = os.environ.get('MEMORY_INDEX_CONSUMER', '')

# The local embedding model's files (index.embedding): the image bakes them
# in here at build time (scripts/fetch-embedding-model.sh). Memory never
# downloads them; a missing model is an error. A host test run points this at
# the directory run_tests.sh names. MEMORY_EMBED_THREADS caps ONNX Runtime's
# threads per process; 0 lets it use every core. docker-compose.yml runs
# memory-indexer capped at 2 threads and 2 CPUs unless the platform .env sets
# MEMORY_INDEXER_EMBED_THREADS and MEMORY_INDEXER_CPUS; memory-api is
# uncapped, for query embedding latency.
MEMORY_EMBED_MODEL_DIR = os.environ.get('MEMORY_EMBED_MODEL_DIR', '/opt/memory-embedding-model')
MEMORY_EMBED_THREADS = int(os.environ.get('MEMORY_EMBED_THREADS') or 0)

# --- Knowledge retrieval (knowledge-retrieval.md) -----------------------------
# memory-api answers a question from the index in Memory's own database. At
# query time it reads each result's current source status from Core
# (MEMORY_CORE_URL, above) and the index's lag signal from Redis
# (MEMORY_REDIS_URL, above). It sends nothing outside the deployment (REQ-08).
# How long one status read of Core may take before the result says the status
# is unavailable (REQ-05).
MEMORY_RETRIEVAL_STATUS_TIMEOUT_SECONDS = _seconds('MEMORY_RETRIEVAL_STATUS_TIMEOUT_SECONDS', 10)
# Semantic selection (strategy/v7.0/v7.2/features/semantic-retrieval.md): the
# retrieval route also selects passages through the semantic layer's
# relations, read through the semantic query interface that memory-semantics
# serves (MEMORY_SEMANTICS_URL, on the vertair network). ``on`` (the default)
# selects through relations; ``off`` is V6's retrieval exactly, and the route
# sends the interface nothing (REQ-08); ``degraded`` seeds the selection from
# random entities instead, for REQ-13's check that the comparison can fail,
# and is never the default. The setting's state is recorded with every query.
# How long the route waits for the interface before answering from V6's
# rankings alone and saying so (REQ-09; seconds).
SEMANTIC_SELECTION_VALUES = ('on', 'off', 'degraded')
MEMORY_SEMANTIC_SELECTION = os.environ.get('MEMORY_SEMANTIC_SELECTION', 'on').strip().lower() or 'on'
if MEMORY_SEMANTIC_SELECTION not in SEMANTIC_SELECTION_VALUES:
    raise ImproperlyConfigured(f'MEMORY_SEMANTIC_SELECTION is {MEMORY_SEMANTIC_SELECTION!r}; it must be one of '
                               f"{', '.join(SEMANTIC_SELECTION_VALUES)}")
MEMORY_SEMANTICS_URL = os.environ.get('MEMORY_SEMANTICS_URL', 'http://semantics:9300').rstrip('/')
MEMORY_SEMANTIC_TIME_LIMIT_SECONDS = _seconds('MEMORY_SEMANTIC_TIME_LIMIT_SECONDS', 3)
# Agent Memory Query REQ-03: the installed agent modules, mounted read-only in
# memory-api. A memory credential is good only while a manifest here offers its
# agent id, read at every use (retrieval/credentials.py).
VERTAIR_MODULES_PATH = os.environ.get('VERTAIR_MODULES_PATH', '/agent-docs/modules')

# --- The semantic layer (strategy/v7.0/features/ontology-profile.md) ----------
# memory-semantics owns the derived store, an embedded RDF store on Memory's
# memory-semantics volume, and is its only process (REQ-07). It follows the
# extraction record in this database, comparing it with what it derived
# every MEMORY_SEMANTICS_FOLLOW_SECONDS, and derives only what changed.
# Nothing here selects the ontology profile: Vertair's is built in
# (semantics/profile/; REQ-01).
MEMORY_SEMANTICS_STORE = os.environ.get('MEMORY_SEMANTICS_STORE', '/var/lib/vertair/memory/semantics')
MEMORY_SEMANTICS_FOLLOW_SECONDS = _seconds('MEMORY_SEMANTICS_FOLLOW_SECONDS', 5)
# The record graph (strategy/v7.1/features/record-graph.md) also reads Core's
# enumerations (MEMORY_CORE_URL), Core's work-item event streams
# (MEMORY_REDIS_URL) and the session archive through memory-api
# (MEMORY_API_URL); the archive's listing is followed every
# MEMORY_INDEX_ARCHIVE_FOLLOW_SECONDS. How long a check of what the owners
# hold beyond what was read may be reused before asking them again (0: every
# query asks), and the name of its Redis consumer (unset: the container's
# hostname, which survives a restart).
MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS = _seconds('MEMORY_SEMANTICS_RECORD_LAG_CHECK_SECONDS', 2)
MEMORY_SEMANTICS_RECORD_CONSUMER = os.environ.get('MEMORY_SEMANTICS_RECORD_CONSUMER', '')
# Assertions (strategy/v7.1/features/assertions.md REQ-14): the relay secret
# that only Core and Memory hold. memory-semantics' entry, proposal,
# promotion and rejection routes answer only a call that carries it, as Core
# relays a person's call; unset or empty, they refuse every call
# (relay-required). derive-env.sh copies it from the platform .env's
# ASSERTION_RELAY_SECRET.
ASSERTION_RELAY_SECRET = os.environ.get('ASSERTION_RELAY_SECRET', '')
# Assertions REQ-04, REQ-05, REQ-06: memory-semantics' proposal call asks the
# text-generation runtime in memory-proposer (MEMORY_PROPOSER_URL) for
# candidate assertions, and reads its status reporter
# (MEMORY_PROPOSER_STATUS_URL) for the availability read and before each run.
# docker-compose.yml sets both. How long one proposal request to the runtime
# may take (seconds): gate G0's run over REQ-04's two fixture documents took
# 1,781.5 s on 4 vCPU (REQ-05), and Core's relay and gunicorn time out at
# 3,600 s, so a run that never answers ends here, before Core gives up.
MEMORY_PROPOSER_URL = os.environ.get('MEMORY_PROPOSER_URL', 'http://memory-proposer:9400').rstrip('/')
MEMORY_PROPOSER_STATUS_URL = os.environ.get('MEMORY_PROPOSER_STATUS_URL', 'http://memory-proposer:9401/status')
MEMORY_PROPOSER_TIMEOUT_SECONDS = _seconds('MEMORY_PROPOSER_TIMEOUT_SECONDS', 3000)

# --- Logging -------------------------------------------------------------
# REQ-08: every read is logged, to stderr, which the container log collects.
LOGGING = {
    'version': 1,
    'disable_existing_loggers': False,
    'formatters': {'plain': {'format': '%(asctime)s %(name)s %(levelname)s %(message)s'}},
    'handlers': {'console': {'class': 'logging.StreamHandler', 'formatter': 'plain'}},
    'root': {'handlers': ['console'], 'level': 'INFO'},
    'loggers': {'django.request': {'handlers': ['console'], 'level': 'ERROR', 'propagate': False}},
}
