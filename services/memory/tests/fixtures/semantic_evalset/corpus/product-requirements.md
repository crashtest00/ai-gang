# Coldline 2.0 Product Requirements

| Field | Value |
| --- | --- |
| Document ID | PRD-COLDLINE |
| Target version | 2.0 |

## 1. Purpose

Coldline runs refrigerated warehouses for food distributors. Version 2.0 moves receiving, storage, picking and billing onto one system.

## 2. Goals

- **GOAL-01** — No chilled or frozen product leaves its safe range without a recorded response.
- **GOAL-02** — Short-dated stock ships before long-dated stock of the same product.
- **GOAL-03** — A recalled lot can be found and held across every site within one hour.

## 3. Scope

### 3.1 Receiving

Receiving covers booked arrivals and the checks made at the door, as [yard-appointments.md](yard-appointments.md) REQ-01, REQ-04 describe.

### 3.2 Storage and picking

Storage covers room monitoring ([temperature-watch.md](temperature-watch.md) REQ-01) and the order in which stock is picked (FEATURE-FEFO#REQ-01).

### 3.3 Billing

Customers are billed per pallet per day, as FEATURE-BILLING#REQ-01 sets out.

## 4. Success

- **SUCCESS-01** — In the first quarter after launch, no customer claim is upheld for product held outside its range.
- **SUCCESS-02** — A recall drill on every site finds all affected pallets in under an hour.
