# Pick Sequencing

| Field | Value |
| --- | --- |
| Document ID | FEATURE-FEFO |
| Target version | 2.0 |

## 1. Objective

Pickers are sent to the pallet that should leave first, so short-dated stock is shipped before it spoils, as PRD-COLDLINE#§3.2 scopes it.

## 2. Requirements

### REQ-01 — Earliest expiry first

A pick line is filled from the eligible pallet with the earliest best-before date.
Between two pallets with the same date, the one received first is picked.

- **AC-01** — Of two eligible pallets dated 3 May and 9 May, the 3 May pallet is picked.

### REQ-02 — Customer minimum life

A customer may set a minimum number of days of remaining life. A pallet with fewer days left than that is never picked for that customer.

### REQ-03 — Held pallets are never picked

A pallet on quality hold (FEATURE-COLDCHAIN#REQ-02) or on recall hold ([lot-recall.md](lot-recall.md) REQ-02) is not eligible for any pick.

### REQ-04 — Short picks

When no eligible pallet remains for a line, the line is shipped short and the customer's service desk is told before the truck leaves.

### REQ-05 — Pick confirmation

The picker confirms each pick by scanning the pallet's label, and the scan records which pallet went to which order.
