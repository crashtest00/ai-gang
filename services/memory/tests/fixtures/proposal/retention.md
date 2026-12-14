# Session Retention

| Field | Value |
| --- | --- |
| Document ID | FEATURE-RETENTION |
| Target version | 7.1 |
| Path | docs/features/retention.md |

## 1. Objective

The archive keeps each finished session for as long as a person may need to
read it, and no longer.

## 2. Requirements

### REQ-01 — Retention period
The archive MUST keep every archived session for 90 days after the session ends.

### REQ-02 — Purge
After its retention period, the archive MUST delete the session and record the
deletion with its time.

### REQ-03 — Legal hold
A session under legal hold MUST NOT be deleted while the hold is in force,
whatever its age.
