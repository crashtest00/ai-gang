# Storage Billing

| Field | Value |
| --- | --- |
| Document ID | FEATURE-BILLING |
| Target version | 2.0 |

## 1. Objective

Customers pay for the space their stock occupies and for the handling it needs, on one monthly invoice.

## 2. Requirements

### REQ-01 — Pallet-day rate

Storage is charged per pallet per day. The count is taken from a snapshot of every location at 23:59 each night.

### REQ-02 — Frozen surcharge

A pallet stored in a frozen room is charged at 1.4 times the chilled rate.
Each line is rounded to the cent after the surcharge is applied.

### REQ-03 — Late arrival fee

A trailer handled under [yard-appointments.md](yard-appointments.md) AC-07 is charged a fee of 85 euros, invoiced to the haulier at month end.

### REQ-04 — Spoilage caused by the warehouse

Pallets held under [temperature-watch.md](temperature-watch.md) AC-03 because of a fault in Coldline's own plant are not charged for the days they are held.

### REQ-05 — Monthly invoice

One invoice per customer is issued on the first working day of each month, listing storage, surcharges and fees by line.
