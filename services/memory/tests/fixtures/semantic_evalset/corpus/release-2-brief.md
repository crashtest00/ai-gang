# Coldline 2.0 Build Brief

| Field | Value |
| --- | --- |
| Document ID | BRIEF-COLDLINE-2 |
| Target version | 2.0 |

## 1. Tracks

### 1.1 Receiving track

Builds the door hand-back: when a booked load is more than half an hour behind its slot, the bay goes back into the pool and the load waits its turn for the next free bay of the right kind.

### 1.2 Cold-chain track

Builds what [the product requirements](product-requirements.md#32-storage-and-picking) scope for storage: room probes, excursion holds and the supervisor page.

### 1.3 Billing track

Builds the nightly snapshot and the surcharge in [storage-billing.md](storage-billing.md) REQ-01, REQ-02.

## 2. Order

Receiving ships first, because the cold-chain track's holds read the lot numbers that check-in captures.
