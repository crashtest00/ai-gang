# Exact Jenkins core, not the floating `lts-jdk21`: plugins.txt pins every
# plugin against this core, and a newer core can need newer plugins (or newer
# plugins a newer core). Move this tag and plugins.txt together (v7.0.1 audit
# row 10).
FROM jenkins/jenkins:2.580.3-lts-jdk21

USER root

RUN apt-get update && apt-get install -y \
    docker.io \
    curl \
    openssh-client \
    gosu \
    redis-tools \
    jq \
    && rm -rf /var/lib/apt/lists/*

# GitHub CLI — used by the release-flow pipelines to cut release/<sha> PRs
# and merge them into prod (release-candidate, production-promote jobs).
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y gh \
    && rm -rf /var/lib/apt/lists/*

# Node.js — per-project Jenkinsfiles run `npm ci`/`npm run build` directly on
# this controller (agent any, no separate build agent), so it needs its own
# Node toolchain. Version 22 matches Docker Templates/Dockerfile-node.template.
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

# `redis` npm package for setup/commons/tools/gateway-publish.js, which the Jenkinsfile
# invokes to publish the pipeline_retry message durably onto the gateway
# Streams transport instead of legacy Pub/Sub.
# gateway-publish.js itself reaches this image via setup/ being bind-mounted
# read-only at /agent-docs (jenkins/docker-compose.yml), the same mount every
# project container already uses for its own agent tooling. NODE_PATH must
# point at THIS image's actual global npm root (`npm root -g`) for
# `require('redis')` to resolve -- this NodeSource/Debian install uses
# /usr/lib/node_modules, not the /usr/local/lib/node_modules the
# node:22-alpine-based project containers use (Docker Templates/
# Dockerfile-node.template); confirmed by running `npm root -g` in the built
# image rather than assumed from that other template.
RUN npm install -g redis
ENV NODE_PATH=/usr/lib/node_modules

# Allow Jenkins to talk to the host Docker socket. The `docker` group's GID
# baked in here at build time won't generally match the GID of whatever
# /var/run/docker.sock is bind-mounted at container start (it varies host to
# host), so a static `usermod -aG docker jenkins` at build time silently
# breaks whenever they differ. That reconciliation now happens at runtime
# instead, in docker-entrypoint.sh (below): as root, it fixes up the
# `docker` group's GID against the mounted socket and ensures `jenkins` is a
# member, then drops to the `jenkins` user via gosu.

# Skip setup wizard — JCasC handles configuration.
# The heap is a quarter of the container's memory limit
# (docker-compose.yml, JENKINS_MEMORY) rather than a fixed size, so it
# follows the configured limit and leaves the rest for the builds' own
# processes (npm, node), which run in this container (BF-025).
ENV JAVA_OPTS="-Djenkins.install.runSetupWizard=false -XX:MaxRAMPercentage=25.0 -Xms256m"

# Install plugins at build time. plugins.txt pins the full set, dependencies
# included, so this resolves the same plugins on every build.
COPY plugins.txt /usr/share/jenkins/ref/plugins.txt
RUN jenkins-plugin-cli --plugin-file /usr/share/jenkins/ref/plugins.txt

# A listener that publishes `pipeline_retry` for a PR build whose Jenkinsfile
# failed to compile (BF-051), or that a restart ended before its failure steps
# began (Delivery Monitoring REQ-06). The Jenkinsfile's own failure handler can
# do neither. Beside it, a script that records when Jenkins started. Jenkins runs every script in this directory once at start.
COPY init.groovy.d/ /usr/share/jenkins/ref/init.groovy.d/
# The base image copies a reference file into the Jenkins home only when the
# home has none, so a changed script would never reach an existing volume. A
# file named *.override is copied at every start, under the name without the
# suffix, and so replaces the old copy.
RUN for script in /usr/share/jenkins/ref/init.groovy.d/*.groovy; do mv "$script" "$script.override"; done

# Root-then-drop-privileges entrypoint: fixes up the docker.sock GID at
# container start, then execs the real Jenkins startup as the `jenkins`
# user via gosu. Must run as root, so no `USER jenkins` here — the
# entrypoint itself does the privilege drop.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Keep tini as PID 1 (as the base jenkins/jenkins image does) for correct
# signal forwarding and zombie reaping — Jenkins pipeline `sh` steps spawn
# lots of subprocesses. tini runs docker-entrypoint.sh as its child (still
# root at this point); the script does its GID fixup, then execs gosu to
# drop to `jenkins` for the actual Jenkins process.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
