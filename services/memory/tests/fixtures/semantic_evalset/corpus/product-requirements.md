# Coldline 2.0 Product Requirements

| Field | Value |
| --- | --- |
| Document ID | PRD-COLDLINE |
| Target version | 2.0 |

## 1. Purpose
Coldline runs refrigerated warehouses for food distributors, at a north site and a south site, storing chilled and frozen product for about sixty customers.
Version 2.0 moves receiving, storage, picking and billing onto one system. Today each of them is run on its own tools: a whiteboard for bookings, dial thermometers and chart recorders for the rooms, paper pick lists, and a spreadsheet for storage charges.
The separate tools do not share what they know. A lot number written on a delivery note at the gate never reaches the pick list; a room that warmed up overnight is found on the chart after its stock has left; a pallet that stayed three weeks is billed as if it stayed one day.
This document sets the goals of version 2.0, its scope, how its success will be measured, what it leaves out, and the risks the programme has accepted.
The detailed rules are in the feature specifications this document cites. Where this document and a specification disagree, the specification is corrected to match this document, not the other way round.

## 2. Goals
The goals below are what version 2.0 is for. Every requirement in the feature specifications serves at least one of them, and a requirement that serves none is out of scope.
The order is the order of importance: when two goals pull against each other, the earlier one wins.
The first three goals protect the product and the customers who sell it. The fourth protects the business: storage income has fallen behind the space actually used for three years running, and the board asked that version 2.0 close that gap.
Each goal is phrased as an outcome that can be checked, not as a feature. The success measures in section 4 say how each will be checked after launch.
Goals were agreed with the quality manager, the two site managers, finance and the commercial director during the discovery workshops, and changing one needs the steering group's agreement.
- **GOAL-01** — No chilled or frozen product leaves its safe range without a recorded response.
- **GOAL-02** — Short-dated stock ships before long-dated stock of the same product.
- **GOAL-03** — A recalled lot can be found and held across every site within one hour.
- **GOAL-04** — Every pallet is billed for every night it is stored, and for nothing else.

## 3. Scope
Version 2.0 covers three areas of the warehouse's work, each described by its own feature specifications.

### 3.1 Receiving
Receiving covers booked arrivals and the checks made at the door, as [yard-appointments.md](yard-appointments.md) REQ-01, REQ-04 describe.
It starts when a carrier books a window and ends when the last pallet of a load is labelled and put away. In between it covers check-in at the barrier, waiting and standby, unloading, the core-temperature check, and the labelling of each pallet with its lot.
Crews are rostered to the door plan under the crew planning specification, which belongs to receiving because the bookings drive it.
Returns from customers come in through the same doors but follow their own specification, because they are inspected differently.
The receiving office's existing telephone line stays; the office keeps entering bookings for carriers who will not use the portal.
Out of this area: the haulier's own route planning, and anything that happens before the trailer reaches the barrier.
The receiving area matters most to GOAL-01, because most temperature problems begin at the dock, and to GOAL-03, because the lot is captured there or not at all.

### 3.2 Storage and picking
Storage covers room monitoring ([temperature-watch.md](temperature-watch.md) REQ-01) and the order in which stock is picked (FEATURE-FEFO#REQ-01).
Monitoring covers the probes, the excursion hold, the pages to the duty supervisor and the site manager, and the release of held stock by an inspector.
Picking covers the order of picks by best-before date, the customers' minimum remaining life, short picks, the confirmation scan and the replenishment of pick faces.
Recalls belong here too, because a recall is a hold on stock and a trace of what was picked: the lot recall specification covers both.
Put-away and stock moves between rooms are covered only as far as these rules need them; a full slotting system is left for a later version.
The supervisor page brings monitoring, holds and recalls together on one screen for each site.
This area serves GOAL-01, GOAL-02 and GOAL-03. It is the largest of the three and the one the sites have asked for most, because the night crews today work from dials and paper.
Cross-site stock moves, which happen daily between the two sites, are covered as far as a pallet in transit keeps its lot and its holds.

### 3.3 Billing
Customers are billed per pallet per day, as FEATURE-BILLING#REQ-01 sets out.
Billing covers the nightly count, the frozen surcharge, the fee charged to hauliers for late arrivals, the exemption for holds the warehouse caused, the monthly invoice run and disputes.
Rates are read from the contract register, which stays in the finance system; version 2.0 reads it and does not change it.
Invoices are produced by version 2.0 and posted to the finance system as journals, so the ledger stays where it is.
Handling fees, for pallets in and out on the same day, are billed from the same nightly run, from the receiving and dispatch scans rather than from the count.
Out of this area: customer credit checks and debt collection, which finance keeps in its own system.
This area serves GOAL-04. It depends on the other two: the count reads the stock that receiving puts away and picking takes out, and the exemption reads the holds that monitoring places.
The first invoices from version 2.0 will run in parallel with the old spreadsheet for one month, and finance will compare them line by line before the spreadsheet is retired.

## 4. Success measures
Version 2.0 is judged a success when the measures below are met in the first two quarters after launch at both sites.
Each measure is checked by the quality manager or finance, and reported to the steering group at the end of each quarter.
A measure that is missed in the first quarter is not a failure of the programme by itself; the steering group decides whether the cause is in version 2.0 or in how a site is using it, and what changes.
The baseline for each measure is the last full year before launch, taken from the customer claims log, the quality manager's drill records and finance's storage income report.
- **SUCCESS-01** — In the first quarter after launch, no customer claim is upheld for product held outside its range.
- **SUCCESS-02** — A recall drill on every site finds all affected pallets in under an hour.
- **SUCCESS-03** — Storage income for the same stock rises by at least the gap finance estimated, with no rise in upheld disputes.

## 5. Out of scope
Several things that were asked for during discovery are deliberately left out of version 2.0, so that the three areas above can ship together.
Transport routing and the planning of outbound vehicles stay with the transport planner's own tool; version 2.0 only reads the departure order from it.
The customer ordering portal is unchanged. Orders still arrive through it and are passed to version 2.0 as they are today.
Energy management of the refrigeration plant, including the night tariff and defrost cycles, stays with facilities and their plant controller.
The small-parts area at the south site keeps its own picking process, because its stock is ambient and none of the cold-chain rules apply to it.
Labour planning beyond the door plan, such as holiday planning and training records, is left to the human resources system.
Each of these was weighed in discovery against the three areas in scope, and each can be picked up in a later version without reworking version 2.0, because none of them changes the rules those areas follow.

## 6. Risks
The programme has accepted the risks below, each with an owner who watches it and reports on it at every steering group.
Probe network: the wireless probes depend on one gateway per building. A gateway failure silences a whole building at once. Owner: facilities, who keep a spare gateway at each site.
Scanner fleet: the north site's scanners are old and drop their connection in the frozen rooms. Owner: the north site manager, until the replacements arrive in the spring.
Carrier take-up: if carriers do not use the portal, the receiving office will key most bookings by hand and the door plan will lag. Owner: the transport planner, who is meeting the largest carriers before launch.
Billing change: customers who have been under-billed will see higher invoices. Owner: the commercial director, who will write to each affected customer a month before the first invoice.
Cutover: both sites switch on the same weekend, with the old tools kept readable for three months. Owner: the programme manager, who has a fallback plan for each area if the cutover weekend slips.
