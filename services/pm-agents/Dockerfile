# Vertair - the PM Agents container's image (v8.0 Agent Document Access
# REQ-01; v8.1 PM Agents REQ-02, REQ-23).
#
# Built as a project container's image is, from
# `Docker Templates/Dockerfile-node.template`: the same base, the same
# non-root agent user created from the VERTAIR_UID and VERTAIR_GID build args,
# and the same agent runtime, Redis client and pm2, so an agent session
# runs here as it does in a project container. Its departures from the
# template:
#
# - Its own ENTRYPOINT (`entrypoint`): it starts one runtime for each
#   project whose `agents` list names a PM Agent, each consuming that
#   project's PM Agent streams with its own home and temporary directories
#   (REQ-02), not one runtime for the container's own project.
# - One user per PM Agent (`agents`), and each session runs as its agent's
#   user (`session`, through sudo), so a session can read its own library
#   credential and no other agent's (REQ-23). The runtimes run as the
#   agent user `vertair`, which no session runs as.
# - No project checkout at /workspace: the working directory is the
#   library's working tree, which Core's docker-compose.yml mounts.
# - Read-only mirrors of the code repositories the documents pin, under
#   /var/lib/pm-agents/code (Shovel Ready Audit Story REQ-05's
#   precondition): `fetch-code`, run as root through sudo, fetches them with
#   the operator's read credential, which no session can read; the sessions
#   read them at a pin and cannot write them (`mirror-repositories`).
# - The chat process (`chat/`, v9.2 Chat Panel REQ-03), which the entrypoint
#   starts beside the subscribers. It runs each chat session's agent tool as
#   the chat user `library-chat`, through its own launcher (`chat/launch`),
#   not `session`. library-chat is created apart from the agents list, so it
#   is no PM Agent, gets no fetch-code rule and no library credential
#   (REQ-08), and in the agent user's group, so it writes the library and
#   reads /run/secrets/harness.
# - Only the tools an agent editing documents uses; no remote-hosting CLI
#   or SSH client: the library has no remote, and the code mirrors are
#   fetched over https.
#
# Core's docker-compose.yml passes the build args and runs the container as
# the same uid and gid (the owner of the host's `projects/` directory), and
# shares the library's volumes with that group, which every agent's user is
# in.

FROM node:22-alpine

# The non-root agent user, exactly as the template creates it. There is no
# default: a build without both args stops here rather than guess.
ARG VERTAIR_UID
ARG VERTAIR_GID
RUN : "${VERTAIR_UID:?build arg VERTAIR_UID (the uid the PM Agents container runs as) is required}" \
 && : "${VERTAIR_GID:?build arg VERTAIR_GID (the gid the PM Agents container runs as) is required}" \
 && deluser node && (delgroup node 2>/dev/null || true) \
 && group="$(awk -F: -v gid="$VERTAIR_GID" '$3 == gid { print $1; exit }' /etc/group)" \
 && if [ -z "$group" ]; then addgroup -g "$VERTAIR_GID" vertair && group=vertair; fi \
 && adduser -D -u "$VERTAIR_UID" -G "$group" vertair

# The agent runtime, the runtime's Redis client and pm2, the global
# install the template makes for them.
RUN npm install -g @anthropic-ai/claude-code redis pm2

RUN apk add --no-cache \
    git \
    bash \
    vim \
    nano \
    curl \
    ripgrep \
    python3 \
    sudo \
    tini

ENV NODE_PATH=/usr/local/lib/node_modules

# PM Agents REQ-02, REQ-23: the entrypoint, the session launcher, the
# credential install, and the one list of the agents they serve. Shovel Ready
# Audit Story REQ-05's precondition: the code mirrors' fetch.
COPY agents enabled-projects.js entrypoint install-credentials copy-credentials session fetch-code mirror-repositories /usr/local/lib/pm-agents/
# Chat Panel REQ-03, REQ-04: the chat process, its launcher and its adapters.
COPY chat /usr/local/lib/pm-agents/chat/

# For each agent in the list: a system user named for its id, in the agent
# user's group (the library's group, and the group a dispatch's snapshot is
# shared with), and a directory only it can enter, under which `session`
# keeps its home and temporary directories. Then the sudo rules: the agent
# user may run the credential install as root, with no argument, and
# `session` as each agent's user, keeping its environment (the dispatch
# context the runtime gives the session). Each agent's user may run one
# command, fetch-code, as root, with no argument (Shovel Ready Audit Story
# REQ-05's precondition); no other rule names it. The runtime cancels a PM
# Agent's turn through `sudo -u <agent> /bin/kill` (Agent Runtime REQ-13),
# so the agent user may also run that one command as each agent's user.
# /run/pm-agents-source holds the operator's credential directories, mounted
# beneath it; only root can enter it.
# Chat Panel REQ-03, REQ-08: the chat user `library-chat`, created after the
# loop, apart from the agents list, in the same group, with a directory only
# it can enter, under which the chat launcher keeps each chat session's home
# and temporary directory. The container's user may run the chat launcher,
# and only it, as library-chat, keeping its environment (the session's
# token and ids, which the chat process gives it). library-chat may run
# nothing as root: no fetch-code rule names it.
RUN set -eu \
 && lib=/usr/local/lib/pm-agents && state=/var/lib/pm-agents && rules=/etc/sudoers.d/pm-agents \
 && chmod 0755 "$lib" "$lib/entrypoint" "$lib/install-credentials" "$lib/copy-credentials" "$lib/session" \
      "$lib/fetch-code" "$lib/mirror-repositories" \
 && chmod 0644 "$lib/agents" "$lib/enabled-projects.js" \
 && chmod -R u=rwX,go=rX "$lib/chat" && chmod 0755 "$lib/chat/launch" \
 && group="$(id -gn vertair)" \
 && mkdir -p "$state/sessions" "$state/subscribers" "$state/pm2" \
 && chmod 0755 "$state" "$state/sessions" \
 && chown vertair "$state/subscribers" "$state/pm2" \
 && mkdir -p /run/pm-agents-source && chmod 0700 /run/pm-agents-source \
 && printf 'vertair ALL=(root) NOPASSWD: %s/install-credentials ""\n' "$lib" > "$rules" \
 && while read -r agent suffix; do \
      case "$agent" in '' | '#'*) continue ;; esac; \
      adduser -S -D -H -G "$group" -s /sbin/nologin "$agent"; \
      mkdir "$state/sessions/$agent" && chown "$agent" "$state/sessions/$agent" && chmod 0700 "$state/sessions/$agent"; \
      printf 'Defaults>%s !env_reset\nvertair ALL=(%s) NOPASSWD: %s/session\n' "$agent" "$agent" "$lib" >> "$rules"; \
      printf '%s ALL=(root) NOPASSWD: %s/fetch-code ""\n' "$agent" "$lib" >> "$rules"; \
      printf 'vertair ALL=(%s) NOPASSWD: /bin/kill\n' "$agent" >> "$rules"; \
    done < "$lib/agents" \
 && adduser -S -D -H -G "$group" -s /sbin/nologin library-chat \
 && mkdir "$state/chat-sessions" && chown library-chat "$state/chat-sessions" && chmod 0700 "$state/chat-sessions" \
 && printf 'Defaults>library-chat !env_reset\nvertair ALL=(library-chat) NOPASSWD: %s/chat/launch\n' "$lib" >> "$rules" \
 && chmod 0440 "$rules" \
 && visudo -c -f "$rules"

WORKDIR /var/lib/vertair/library-work

# Nothing is mounted under the agent user's home, so the agent runtime and
# pm2 create their folders under the directories the entrypoint gives them.
USER vertair

# Replaces the template's ENTRYPOINT, which starts one runtime for the
# container's own project: this one starts one per enabled project, each under
# `tini -s` (Agent Runtime REQ-13), then runs the container's command.
ENTRYPOINT ["/usr/local/lib/pm-agents/entrypoint"]

CMD ["tail", "-f", "/dev/null"]
