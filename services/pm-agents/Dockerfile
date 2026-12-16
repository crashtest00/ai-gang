# AI Gang - the PM Agents container's image (v8.0 Agent Document Access
# REQ-01).
#
# Built as a project container's image is, from
# `Docker Templates/Dockerfile-node.template`: the same base, the same
# non-root agent user created from the AIGANG_UID and AIGANG_GID build args,
# and the same agent runtime, so an agent session runs here as it does in a
# project container. Three departures from the template:
#
# - No ENTRYPOINT that starts `/agent-docs/subscriber.js` under pm2: v8.0
#   starts no subscriber in this container, so pm2 and the Redis client the
#   subscriber needs are not installed. A session is started in the running
#   container, and the commons' skills are installed for it from the
#   `/agent-docs` mount the way a dispatch installs them
#   (`setup/dispatch-snapshot.js`: `createSnapshot`, then `installSkills`).
# - No project checkout at /workspace: the working directory is the
#   library's working tree, which Core's docker-compose.yml mounts.
# - Only the tools an agent editing documents uses; no remote-hosting CLI
#   or SSH client, since the library has no remote.
#
# Core's docker-compose.yml passes the build args and runs the container as
# the same uid and gid (the owner of the host's `projects/` directory), and
# shares the library's volumes with that group.

FROM node:22-alpine

# The non-root agent user, exactly as the template creates it. There is no
# default: a build without both args stops here rather than guess.
ARG AIGANG_UID
ARG AIGANG_GID
RUN : "${AIGANG_UID:?build arg AIGANG_UID (the uid the PM Agents container runs as) is required}" \
 && : "${AIGANG_GID:?build arg AIGANG_GID (the gid the PM Agents container runs as) is required}" \
 && deluser node && (delgroup node 2>/dev/null || true) \
 && group="$(awk -F: -v gid="$AIGANG_GID" '$3 == gid { print $1; exit }' /etc/group)" \
 && if [ -z "$group" ]; then addgroup -g "$AIGANG_GID" aigang && group=aigang; fi \
 && adduser -D -u "$AIGANG_UID" -G "$group" aigang

# The agent runtime, the global install the template makes for it.
RUN npm install -g @anthropic-ai/claude-code

RUN apk add --no-cache \
    git \
    bash \
    vim \
    nano \
    curl \
    ripgrep

ENV NODE_PATH=/usr/local/lib/node_modules

WORKDIR /var/lib/aigang/library-work

USER aigang

# The agent runtime's home folders, made as the user it runs as, so that
# installing the commons' skills and starting a session can write there.
RUN mkdir -p /home/aigang/.claude/projects /home/aigang/.claude/skills

# Replaces the template's ENTRYPOINT, which starts the subscriber under pm2,
# and the base image's, which would run its own entrypoint script: the
# container's command is its only process.
ENTRYPOINT []

CMD ["tail", "-f", "/dev/null"]
