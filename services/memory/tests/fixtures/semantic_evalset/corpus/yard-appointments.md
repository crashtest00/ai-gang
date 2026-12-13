# Inbound Appointments

| Field | Value |
| --- | --- |
| Document ID | FEATURE-FIXTURE |
| Target version | 2.0 |

## 1. Objective

Carriers book a window at a receiving door before they arrive, so the warehouse can plan its unloading crews and its cold-room space around those bookings.

## 2. Requirements

### REQ-01 — Booking a door

A carrier books one door for one trailer, for a window of sixty minutes.

- **AC-01** — A second booking for the same door and window is refused, and the refusal names the booking that holds it.

### REQ-02 — Door types

Every door is typed chilled or frozen. A frozen load may be booked only at a frozen door; a chilled load may use either type.

- **AC-02** — Booking a frozen load at a chilled door is refused.

### REQ-03 — Gate check-in

The gatehouse records each trailer's arrival time from its plate read, together with the supplier lot numbers on the delivery note.

### REQ-04 — Late trailers go to standby

A trailer that arrives more than thirty minutes after its window opens is moved to the standby queue, and its door is released to the next booking.

- **AC-07** — A trailer checked in thirty-one minutes after its window opens is in the standby queue, and its door shows as free.
- **AC-08** — A standby trailer is offered the first door of its type that becomes free, in order of arrival.

### REQ-05 — Core temperature at the door

Before unloading starts, the receiver probes one carton per pallet and records its core temperature.
A frozen load warmer than minus fifteen degrees is refused at the door, which is why REQ-02 types every door.

### REQ-06 — Cancellations

A carrier may cancel a booking up to two hours before its window opens, without charge.
