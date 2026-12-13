# Lot Recall

| Field | Value |
| --- | --- |
| Document ID | FEATURE-RECALL |
| Target version | 2.0 |

## 1. Objective

When a supplier recalls a lot, Coldline finds every pallet of it, stops it moving, and tells every customer who received it.

## 2. Requirements

### REQ-01 — Lot capture

Each pallet keeps the supplier lot number recorded when it arrived (FEATURE-FIXTURE#REQ-03), and the lot follows the pallet through every move.

### REQ-02 — Recall hold

When a supplier recalls a lot, every pallet of that lot at every site is put on recall hold within one hour of the notice.

- **AC-05** — A recall notice entered at 09:00 leaves every pallet of the lot, at every site, on recall hold by 10:00.

### REQ-03 — Outbound trace

For a recalled lot, Coldline lists each customer who received any of it in the last ninety days, with the delivery note for each shipment.
The list is built from the scans of [pick confirmation](pick-sequencing.md#req-05--pick-confirmation).

### REQ-04 — Recall drills

Each site runs a recall drill every quarter on a lot chosen by the quality manager, and the time to find every pallet is recorded.
