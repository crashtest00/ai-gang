# Lot Recall

| Field | Value |
| --- | --- |
| Document ID | FEATURE-RECALL |
| Target version | 2.0 |

## 1. Objective
When a supplier or a customer recalls a lot, every pallet of it is found and held, wherever it is, and every customer who received any of it is known.
Today a recall is run from a spreadsheet. The quality manager telephones each site, each site searches its own stock by product and date, and the customer list is put together from delivery notes. The last recall took most of a day and missed one site.
Version 2.0 keeps the supplier lot number on every pallet from the moment it arrives, so that a lot can be found by searching the system rather than the racking.
The rules here decide how lots are captured, how fast a recalled lot must be held, how the list of customers is built, how drills are run, and how a recall is closed.
A recall notice is entered by the recall coordinator, who is named for each site in the site settings. Only the recall coordinator can open or close a recall.
This specification covers stock in Coldline's own sites. Stock already with customers is traced, but recovering it is the customer's responsibility under its contract.

## 2. Requirements
Each requirement below is numbered for citation. Acceptance items are numbered across the whole document.

### REQ-01 — Lot capture at receipt
Each pallet keeps the supplier lot number recorded when it arrived (FEATURE-FIXTURE#REQ-03), and the lot follows the pallet through every move.
When a delivery note lists several lots, the receiver assigns each pallet its own lot from the list as the pallet is labelled at the dock.
A pallet that is split keeps its lot on both parts; a pallet built from cases of several lots, which happens only in the returns area, carries every lot it holds.
The lot cannot be changed after receipt except by the stock controller, and every change is recorded with the reason.
Rationale: a lot that is lost at any move breaks the trace, and the trace is the whole point of a recall.
Notes: some suppliers print the lot only on the cases, not on the delivery note. For those suppliers, the receiver reads it from a case on each pallet, which the supplier settings mark.
- **AC-18** — A pallet received with lot L-4471 and later split shows L-4471 on both resulting pallets.

### REQ-02 — Recall hold within one hour
Every pallet of a recalled lot, at every site, is put on recall hold within one hour of the notice.
The hold is placed by the system for every pallet it knows to carry the lot, the moment the recall coordinator enters the notice. Each site's stock controller then checks the pallets on the dispatch lanes and in the returns area by hand and confirms the count.
A recall hold blocks picking, moves and dispatch. It does not move the pallet; the stock stays where it is until the coordinator decides what to do with it.
The hour is counted from the time the notice is entered to the time the last site confirms its count.
Rationale: product safety rules require a recalled lot to be withdrawn from sale within a day, and customers can only act on what the warehouse tells them about.
Notes: a notice that arrives at night is entered by the duty supervisor on the coordinator's behalf, and the hour runs from then. Each site keeps a printed copy of the procedure at the stock controller's desk for the night shift.
- **AC-19** — A notice entered at 14:00 for a lot held at both sites shows every pallet of the lot on recall hold, and both sites' counts confirmed, by 15:00.

### REQ-03 — Outbound trace
For a recalled lot, the system lists each customer who received any of it, with the quantity, the order and the date of departure.
The list is built from the scans of [pick confirmation](pick-sequencing.md#req-05--pick-confirmation).
The list is ready the moment the notice is entered and is sent to the account managers, who contact their customers the same day.
The list also shows stock that left one site for the other and is still in transit, so that the receiving site can hold it when it arrives.
A customer is listed once per order, so a customer who received the lot on three orders appears three times, each with its own quantity.
Rationale: customers must be able to find the lot in their own stores, and they can only do that with the order and the date.
Notes: account managers record on the list when each customer was reached and by whom. A customer that cannot be reached within four hours is escalated to the commercial director.
- **AC-20** — For a lot that left on two orders to one customer and one to another, the list has three rows naming the two customers.

### REQ-04 — Recall drills
Each site runs a recall drill every quarter, on a lot chosen by the quality manager and not announced to the site beforehand.
The drill follows the real procedure from the notice to the count, with every hold marked as a drill so that no real order is blocked; the drill holds are lifted together when the drill ends.
The quality manager times the drill from the notice to the last confirmed count and records any pallet the system failed to find or the site failed to confirm.
A drill that takes longer than the hour allowed under REQ-02 is repeated within a month, after the site has fixed whatever slowed it down.
Rationale: the procedure is run for real only a few times a year, and a drill is the only way to find that a site has a gap before a real recall finds it.
Notes: customers' auditors ask for the last four drill records, with their times; the records are kept with the quality manager's files.
- **AC-21** — A drill marked on a lot leaves every real order for that lot unblocked, and the drill's time is recorded when the last count is confirmed.

### REQ-05 — Closing a recall
A recall is closed by the recall coordinator once every pallet of the lot is accounted for: returned to the supplier, destroyed, or released because the supplier withdrew the notice.
Closing a recall requires a reason for each pallet and the paperwork for it: a collection note from the supplier, a destruction certificate, or the supplier's written withdrawal.
The coordinator tells each customer on the trace list that the recall is closed, through the account managers, with the outcome.
A recall cannot be closed while any pallet of the lot is still on recall hold without a recorded outcome, and the system shows which pallets are still open.
Rationale: an open recall blocks stock and the space it occupies, and the paperwork is what the supplier and the authorities ask to see at the end.
Notes: suppliers usually collect recalled stock within a week. Stock that is not collected within a month is destroyed at the supplier's cost.
- **AC-22** — A recall with one pallet still on hold and no outcome cannot be closed, and the open pallet is named.

### REQ-06 — Destroying recalled stock
Recalled stock that the supplier does not collect is destroyed by the waste contractor, and a destruction certificate is attached to every pallet destroyed.
Before destruction, the stock is moved to the quarantine bay and checked against the trace list by the stock controller, so that nothing outside the recall is destroyed with it.
Packaging is separated where the contractor requires it, and the weight sent for destruction is recorded for the site's waste returns.
The contractor collects from the quarantine bay on its weekly round; urgent collections can be booked at extra cost.
Rationale: a certificate per pallet closes the trace for that pallet and is the evidence the supplier needs for its own records.
Notes: frozen stock awaiting destruction stays in a frozen room until collection, because thawed product attracts pests and is harder for the contractor to handle.
- **AC-23** — A destroyed pallet shows its certificate number, and the recall's open list no longer names it.
