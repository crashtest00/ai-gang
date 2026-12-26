# Vertair Core Service — production/deployment image.
# (Django + PostgreSQL.)
#
# Not to be confused with docker-compose.test.yml, which only stands up
# ephemeral Postgres/Redis fixtures for `pytest`. This image runs the
# actual Django app. docker-compose.yml in this directory builds it once, as
# `vertair-core`, and runs it as six services, each selected by the command
# that service passes: `migrate` (one-shot `manage.py migrate`), `api` (the
# HTTP API, gunicorn), `relay` (the outbox relay, `manage.py relay`),
# `consumers` (the Streams command/webhook consumers, `manage.py
# run_consumers`), `librarian` (artifact delivery, `manage.py run_librarian`)
# and `library-reconcile` (`manage.py library_reconcile`). Each is its own
# container, so the relay, for one, can be killed and restarted independently
# of the API and consumers — this is also what the mid-batch-kill test suite
# exercises.
#
# Three stages. The first has Node only and builds the UI (ui/, UI Core Views
# REQ-08) into the library app's static files. The second is the build
# context without ui/, the UI's source, which the first stage needs from the
# same context (so a .dockerignore entry cannot drop it). The third is the
# image that runs: it copies the second's tree and only the built files from
# the first, so it has no Node runtime and no UI source, and collectstatic
# then serves the built files under /static/.
#
# The first two stages make their files readable by every user, and their
# directories enterable, before the third copies them. COPY keeps the modes
# the checkout has, and `librarian` runs as the projects' user, not root
# (docker-compose.yml's `user:`), so a checkout made under `umask 077` would
# otherwise give it code it cannot read, and it would restart in a loop.

FROM node:22-slim AS ui

WORKDIR /build/ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci
COPY ui/ ./
# Writes ../library/static/library/ui/ and runs the bundle check.
RUN npm run build \
    && chmod -R a+rX /build/library/static/library/ui

FROM python:3.12-slim AS source

COPY . /source/
RUN rm -rf /source/ui && chmod -R a+rX /source

FROM python:3.12-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends libpq5 curl git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY --from=source /source/ ./
COPY --from=ui /build/library/static/library/ui/ ./library/static/library/ui/

ENV PYTHONUNBUFFERED=1

# Populates STATIC_ROOT (whitenoise serves it at runtime — see
# settings.py's STORAGES comment). Needs no DB/Redis, safe at build time;
# settings.py's env-var defaults are enough for this to run without a
# real .env present during the image build.
RUN python manage.py collectstatic --noinput

EXPOSE 9100

CMD ["gunicorn", "core.wsgi:application", "--bind", "0.0.0.0:9100"]
