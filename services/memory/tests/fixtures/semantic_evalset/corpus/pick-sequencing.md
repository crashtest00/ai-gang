# Pick Sequencing

| Field | Value |
| --- | --- |
| Document ID | FEATURE-FEFO |
| Target version | 2.0 |

## 1. Objective
Pickers are sent to the pallet that should leave first, so short-dated stock is shipped before it spoils, as PRD-COLDLINE#§3.2 scopes it.
Today pickers choose the nearest pallet of the right product, which is usually the newest because it was put away last and closest to the aisle end. Older stock drifts to the back of the racking and is found only when it has already expired.
Version 2.0 builds each pick list in the warehouse system and directs the picker to a named pallet location, which the picker confirms by scanning.
The rules here decide which pallet a pick is sent to, which pallets are never sent to, what happens when there is not enough stock, and what each scan records.
Picking here means case picking and full-pallet picking from the racking; the small-parts area at the south site keeps its own process and is not covered.
Pick lists are built by order, in the order the transport planner has set for the day's departures, so that the first vehicle out is picked first.

## 2. Requirements
Each requirement below is numbered for citation. Acceptance items are numbered across the whole document.

### REQ-01 — Earliest expiry first
A pick is sent to the pallet of the ordered product with the earliest best-before date that can satisfy it.
If two pallets have the same best-before date, the one received first is picked, using the arrival time recorded at check-in.
A pallet is skipped when picking from it would leave too little on it for a full case; the picker is sent to the next pallet in date order and the remainder is listed for a tidy-up move.
Rationale: picking by date rather than by distance costs some walking, but a year of written-off stock at both sites cost more than the extra travel.
Notes: the receiving lead asked for the received-first rule after two pallets of the same yoghurt, dated the same day, were picked newest first and the older one expired on the rack.
Best-before dates are read from the pallet label at put-away. A pallet whose label cannot be read is put away as undated and is shown on the stock report every morning until someone corrects it.
- **AC-01** — With pallets dated 10 and 12 March, a pick is sent to the 10 March pallet; with two dated 10 March, it goes to the one checked in earlier.

### REQ-02 — Customer minimum life
A customer may set a minimum number of days of remaining life for each product it orders, and no pallet with less remaining life is picked for that customer.
Remaining life is counted from the day of departure to the best-before date. The minimum is set on the customer's product list by the account manager and applies to every order until it is changed.
A pallet that is too short-dated for one customer may still be picked for another with a lower minimum or none.
When no pallet meets a customer's minimum, the pick is treated as short under REQ-04, not sent to a pallet the customer would refuse.
Rationale: supermarkets refuse deliveries with less than two-thirds of shelf life remaining, and a refused delivery comes back at the warehouse's cost.
Notes: account managers review each customer's minimums twice a year with the customer's buyer. Most customers set a minimum only for dairy and fresh meat; frozen products rarely carry one.
A minimum changed in the middle of a day applies to pick lists built after the change, not to lists already printed.
- **AC-02** — For a customer with a minimum of 20 days, a pallet with 18 days left is not picked, even if it has the earliest date.

### REQ-03 — Held pallets are not picked
A pallet on quality hold (FEATURE-COLDCHAIN#REQ-02) or on recall hold ([lot-recall.md](lot-recall.md) REQ-02) is not eligible for any pick.
A held pallet is skipped as if it were not there, and the pick goes to the next eligible pallet under REQ-01.
If a pallet goes on hold after a pick list has been printed, the picker's scanner refuses the scan at the location and sends the picker to the next eligible pallet.
A held pallet already on a dispatch lane when the hold arrives is pulled back by the dispatch supervisor, who is alerted on the supervisor page.
Rationale: the hold is only worth placing if nothing under it can reach a customer, and the scanner is the last point at which that can be checked.
Notes: before this rule, a recall in January reached two customers because the pick lists had been printed the evening before.
- **AC-05** — A pallet placed on hold at 10:00 cannot be scanned for a pick at 10:01, and the picker is sent elsewhere.

### REQ-04 — Short picks
When the eligible stock cannot fill an ordered quantity, the pick is marked short and the customer's service desk is informed before the vehicle departs.
The desk is informed by the system, with the order, the product, the quantity ordered and the quantity available. The desk then decides with the customer whether to substitute, to send what there is, or to hold the order for a later departure.
A short pick is never filled from held stock or from stock below the customer's minimum life, even when the customer asks for it.
Short picks are counted per customer and per product and are reported weekly to the buyers, who use the report to adjust their purchasing.
Rationale: a customer who hears about a shortfall before departure can make other arrangements; one who finds it at the shop door cannot.
Notes: the service desk is staffed from 05:00 to 22:00. A shortfall found outside those hours waits in the desk's queue and is the first thing the morning shift sees.
- **AC-06** — An order for 40 cases with 32 eligible is marked short by 8, and the service desk has it before departure.

### REQ-05 — Pick confirmation
Every pick is confirmed by scanning the pallet label and then the order's dispatch label, so the scan records which pallet went to which order.
A scan that does not match the pallet the pick list names is refused, and the picker is told which pallet to go to instead.
The record keeps the picker, the time, the pallet, its lot and its best-before date, for every case picked.
The outbound trace in [lot-recall.md](lot-recall.md) REQ-03 is built from these records.
Rationale: without a scan the system knows only what it asked for, not what was taken, and both the trace and the stock count depend on the difference.
Notes: scanners at the north site are being replaced in the spring; until then a failed scan can be confirmed by keying the pallet number, which the record marks as keyed.
A pick confirmed by keying is checked again at the dispatch lane, where the loader scans each pallet once more before it goes onto the vehicle.
- **AC-16** — A picker who scans a pallet other than the one named is refused and shown the named one.

### REQ-06 — Replenishing pick faces
Case picks are taken from pick faces at floor level; when a face falls below a quarter of a pallet, a replenishment task brings down the next pallet of that product from the upper racking.
Replenishment follows the same date order as picking, so the pallet brought down is the one with the earliest best-before date that is not on hold.
Replenishment tasks go to reach-truck drivers, ahead of put-away tasks, and are listed on their handsets in order of urgency: faces with an open pick against them first.
A face that is empty when a picker arrives is reported by the picker from the handset, which raises an urgent replenishment and sends the picker on to the next task.
Rationale: pickers waiting at empty faces were the largest single source of lost time in last year's work study.
Notes: the frozen rooms have no pick faces; all frozen picks are full-pallet picks from the racking.
A replenishment that cannot find an eligible pallet raises an alert to the stock controller instead, who checks whether stock is on hold, in transit between sites, or simply finished.
- **AC-17** — A face that drops to a fifth of a pallet raises a replenishment task for the earliest-dated eligible pallet of that product.
