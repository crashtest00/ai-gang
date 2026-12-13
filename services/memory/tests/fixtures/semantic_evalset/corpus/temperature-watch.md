# Temperature Watch

| Field | Value |
| --- | --- |
| Document ID | FEATURE-COLDCHAIN |
| Target version | 2.0 |

## 1. Objective

Every cold room is watched continuously, and every reading outside a room's range gets a recorded response.

## 2. Requirements

### REQ-01 — Probes

Each cold room carries two probes, mounted at opposite ends, and each reports a reading every minute.

### REQ-02 — Excursions

An excursion is a run of readings outside the room's range lasting fifteen consecutive minutes.
When one begins, every pallet in the room is put on quality hold.

- **AC-03** — After fifteen minutes of readings above range, every pallet in the room shows a quality hold, and the hold names the excursion.

### REQ-03 — Alerts

An excursion pages the duty supervisor at once. If nobody acknowledges the page within ten minutes, it escalates to the site manager.

### REQ-04 — Silent probes

A probe that reports nothing for five minutes is treated as an excursion in its room, because an unwatched room cannot be shown to be in range.

### REQ-05 — Releasing held pallets

A quality inspector releases or destroys each held pallet, and the decision is kept with the room's readings.
A hold placed under [the recall rules](lot-recall.md#req-02--recall-hold) is lifted only by the recall coordinator, never under this requirement.
