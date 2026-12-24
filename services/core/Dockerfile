# Vertair Core Service — production/deployment image.
# (Django + PostgreSQL.)
#
# Not to be confused with docker-compose.test.yml, which only stands up
# ephemeral Postgres/Redis fixtures for `pytest`. This image runs the
# actual Django app, in three roles selected by the command each
# docker-compose.yml service passes (see docker-compose.yml in this
# directory): the HTTP API (gunicorn), the outbox relay
# (`manage.py relay`), and the Streams command/webhook consumers
# (`manage.py run_consumers`) — kept as separate containers/processes so
# the relay can be killed and restarted independently of the API and
# consumers — this is also what the mid-batch-kill test suite exercises.
#
# Three stages. The first has Node only and builds the UI (ui/, UI Core Views
# REQ-08) into the library app's static files. The second is the build
# context without ui/, the UI's source, which the first stage needs from the
# same context (so a .dockerignore entry cannot drop it). The third is the
# image that runs: it copies the second's tree and only the built files from
# the first, so it has no Node runtime and no UI source, and collectstatic
# then serves the built files under /static/.

FROM node:22-slim AS ui

WORKDIR /build/ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci
COPY ui/ ./
# Writes ../library/static/library/ui/ and runs the bundle check.
RUN npm run build

FROM python:3.12-slim AS source

COPY . /source/
RUN rm -rf /source/ui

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
