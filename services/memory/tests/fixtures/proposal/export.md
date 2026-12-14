# Session Export

| Field | Value |
| --- | --- |
| Document ID | FEATURE-EXPORT |
| Target version | 7.1 |
| Path | docs/features/export.md |

## 1. Objective

A person can take a copy of the archived sessions out of the platform, to read
them with other tools.

## 2. Requirements

### REQ-01 — Export window
An export MUST include every archived session that ended in the last 90 days.

### REQ-02 — Export format
Each exported session MUST be one JSON Lines file, one line per message.

### REQ-03 — Held sessions
An export MUST include every session under legal hold, whatever its age, because
the archive still keeps it.
