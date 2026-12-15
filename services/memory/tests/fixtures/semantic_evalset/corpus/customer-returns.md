# Customer Returns

| Field | Value |
| --- | --- |
| Document ID | FEATURE-RETURNS |
| Target version | 2.0 |

## 1. Objective
Stock that a customer sends back is received, checked and either put back into stock or disposed of, and the customer is credited for what was accepted.
Today returns arrive with no warning, are left on the dock until someone has time to look at them, and are often put back into stock without a temperature check. The customer finds out what happened only when it asks.
Version 2.0 asks the customer to announce a return before it arrives, checks every returned pallet at the dock, and records the decision and the credit for each.
The rules here decide how a return is authorised, how returned stock is checked, when it may go back into stock, and how the customer is credited.
Returns come in through the same doors as other arrivals and are booked through the same door plan, but they are unloaded into the returns area rather than put away.
Returns from one site to the other are stock moves, not returns, and are not covered here.

## 2. Requirements
Each requirement below is numbered for citation. Acceptance items are numbered across the whole document.

### REQ-01 — Return authorisation
A customer announces a return through the customer portal before it arrives, giving the order it came from, the products, the quantities and the reason.
The account manager authorises the return or refuses it within one working day. An authorised return gets a number that the driver shows at the barrier.
A return that arrives with no number is still taken in, so that the stock does not wait in a trailer, but it is held in the returns area until the account manager authorises it or the customer collects it.
Reasons are chosen from a list: damaged in transit, wrong product sent, refused by the customer's own customer, or over-ordered.
Rationale: knowing a return is coming lets the dock plan for it, and the reason decides whether the warehouse or the customer bears the cost.
Notes: the reason list was agreed with the account managers; "other" is allowed only with a note.
- **AC-35** — A return announced on Monday and authorised on Tuesday has a number that the barrier accepts on Wednesday.

### REQ-02 — Checking returned stock
Every returned pallet is probed at the dock as an arrival is, and its label is checked against the order it is said to come from.
A chilled pallet warmer than plus five degrees or a frozen pallet warmer than minus fifteen is not taken back into stock; it is disposed of under REQ-03.
A pallet whose label does not match the order is set aside for the account manager, who decides with the customer what it is.
The receiver photographs every pallet in the returns area, label side, so that the account manager can see it without walking to the dock.
Rationale: returned stock has been out of the warehouse's control, and nothing about it can be taken on trust, however short the trip.
Notes: returns often arrive mixed on one pallet. The receiver splits them by product before probing, and each product gets its own record.
- **AC-36** — A returned frozen pallet probed at minus ten is not taken back into stock, and the record shows the reading.

### REQ-03 — Back into stock or disposed of
Returned stock that passes the check, and has at least half its shelf life left, goes back into stock under its original lot and best-before date.
Stock with less than half its shelf life left, or damaged packaging, is offered back to the customer to collect; if the customer does not collect it within a week, it is disposed of.
Stock that failed the temperature check is disposed of at once and never offered back, because no one can sell it.
Disposal follows the same route as recalled stock: the waste contractor collects from the quarantine bay and certifies every pallet.
Rationale: putting a returned pallet back under its original lot keeps the recall trace intact, which a new lot would break.
Notes: returned stock goes back into stock only after the stock controller has confirmed its location; a returned pallet is never left on the dock overnight.
- **AC-37** — A returned chilled pallet at plus three with two-thirds of its life left goes back into stock with its original lot.

### REQ-04 — Crediting the customer
The customer is credited for returned stock according to the reason and the outcome: in full when the warehouse was at fault, in part when the stock went back into stock, and not at all when the customer over-ordered and the stock was disposed of.
Credits are raised as credit notes against the original invoice, in the same way as an upheld dispute under [storage-billing.md](storage-billing.md) REQ-06.
The account manager approves every credit above five hundred euros before it is sent.
The customer sees the outcome and the credit for each returned pallet in the portal, with the photograph from the dock.
Rationale: customers asked to see what happened to their returns without having to call, and the photograph settles most arguments before they start.
Notes: handling of the return itself is charged under the customer's rate card unless the warehouse was at fault.
- **AC-38** — A return caused by a wrong product sent by the warehouse is credited in full and carries no handling charge.
