"""
Stream naming for this service — a direct port of the Node service's
src/streamTopology.js, following the same `vertair:...:{project}` topology
the Streams layer/registry.js already establish, reusing the existing
Streams topology.

Command channel (writes in): vertair:workitems:{project}, one shared
  consumer group "core".
Event stream (writes out): vertair:workitems:{project}:events
  — no single fixed group; every interested subscriber creates its own
  group when it starts consuming, so any interested subscriber can read it.
Webhook ingestion: reuses scrummaster's own vertair:webhooks:{project}
  stream (registry.webhook_stream_name) rather than a second stream — see
  webhook_consumer.py's module comment for why.
A2A archive: consumer group "core-a2a-archive" (a2a_archive.A2A_ARCHIVE_GROUP)
  on each project's gateway stream and on each enabled agent's channel stream
  (a2a_archive.archive_targets), alongside ScrumMaster's own groups there.
"""

COMMAND_GROUP = 'core'


def normalize_project_name(name: str) -> str:
    return str(name).strip().lower()


def command_stream_name(project: str) -> str:
    return f'vertair:workitems:{normalize_project_name(project)}'


def event_stream_name(project: str) -> str:
    return f'vertair:workitems:{normalize_project_name(project)}:events'
