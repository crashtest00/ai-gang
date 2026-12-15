# Storage Billing

| Field | Value |
| --- | --- |
| Document ID | FEATURE-BILLING |
| Target version | 2.0 |

## 1. Objective
Customers are billed for the space their stock occupies, day by day, and hauliers for the disruption a late arrival causes.
Today storage is billed from a stock count taken on the last day of each month, so a customer whose stock comes in on the second and leaves on the twenty-ninth pays nothing for it. Finance estimates the gap at several percent of storage income.
Version 2.0 counts every pallet every night and bills from the nightly counts, with surcharges and exemptions applied by rule rather than by hand at month end.
The rules here decide what is counted, what each pallet-day costs, which fees are charged to hauliers, when a customer is not charged, how invoices are produced and how disputes are settled.
Prices themselves are not set here. Each customer's rate card is held in the contract register and read by the billing run; this specification only says how the rates are used.
All amounts are in euros and exclude tax. Invoices are produced in the customer's own language where the contract register records one.

## 2. Requirements
Each requirement below is numbered for citation. Acceptance items are numbered across the whole document.

### REQ-01 — Pallet-days
A customer is charged for each pallet it has in storage at the nightly snapshot of every location at 23:59.
A pallet counts once per night, whichever location it is in, including the dispatch lanes and the returns area.
A pallet received and dispatched on the same day, before the snapshot, is not counted for storage; it is charged a handling fee under the customer's rate card instead.
The snapshot is kept for three years with every invoice, so that a customer who disputes a charge can be shown the count for each night.
Rationale: counting every night is the only way to charge for stock that comes and goes within a month, and the snapshot is cheap to take.
Notes: finance asked for 23:59 rather than midnight so that the count belongs clearly to the day it is taken, whatever the clocks do in spring and autumn.
A location that cannot be read at the snapshot, because a scanner was offline, is counted from the last known stock in it, and the night is marked as estimated on the invoice.
- **AC-24** — A pallet received at 09:00 on the 3rd and dispatched at 11:00 on the 5th is counted on the 3rd and the 4th.

### REQ-02 — Frozen surcharge
A pallet in a frozen room is charged 1.4 times the chilled rate for each night it is counted there.
The surcharge follows the room, not the product: a chilled product kept in a frozen room at the customer's request is charged at the frozen rate.
Amounts are rounded to the cent on each invoice line, never per pallet, so that rounding does not add up over a month.
A customer whose rate card sets its own frozen rate is charged that rate instead, and the surcharge does not apply on top of it.
Rationale: a frozen room costs about forty percent more to run than a chilled one, mostly in electricity, and the surcharge passes that on.
A pallet moved from a chilled room into a frozen room during the day is charged at the rate of the room it is in at the snapshot, never at both rates for the same night.
Notes: the multiplier is reviewed each January against the previous year's energy bills, and any change is announced to customers three months ahead.
- **AC-25** — A pallet counted for ten nights in a frozen room at a chilled rate of 1.00 euro is charged 14.00 euros.

### REQ-03 — Late arrival fee
A trailer handled under [yard-appointments.md](yard-appointments.md) AC-07 is charged a fee of 85 euros, invoiced to the haulier at month end.
The fee is charged once per arrival, however long the trailer then waits for a door.
The haulier, not the customer whose stock is on board, is invoiced, because the haulier holds the booking and controls when the trailer arrives.
The receiving office may waive the fee for an arrival delayed by something outside the haulier's control, such as a road closure reported by the traffic authority, and every waiver is recorded with its reason.
Rationale: a late trailer costs a crew's idle time and pushes back every booking after it, and the fee is set at roughly the cost of one crew-hour.
Notes: the carriers' framework agreement allows a fee for late arrivals from version 2.0 onwards; hauliers outside the agreement are told of the fee when they first book through the portal.
- **AC-26** — A trailer that went to standby on 12 February appears on its haulier's February invoice with a fee of 85 euros.

### REQ-04 — Holds caused by the warehouse
Pallets held under [temperature-watch.md](temperature-watch.md) AC-03 because of a fault in Coldline's own plant are not charged for the days they are held.
The exemption covers every night between the hold and its release, or until the pallet is disposed of, whichever comes first.
Whether a fault was the warehouse's is decided by facilities when they close the plant fault; a hold caused by a door left open by a customer's own driver is not exempt.
Pallets disposed of because of such a fault are credited to the customer at their declared value, under the customer's contract, through a credit note under REQ-06.
Rationale: a customer should not be billed for space its stock occupied only because the warehouse let it warm up.
Notes: the exemption is shown as its own line on the invoice, with the room and the dates, so that customers can see it was applied.
- **AC-27** — A pallet held for four nights after a compressor fault in room 7 shows four nights at zero on the next invoice.

### REQ-05 — Monthly invoice run
Invoices are produced on the first working day of each month for the month before, one per customer and one per haulier with fees.
Each invoice lists storage by room type and product group, then handling, then surcharges and fees, then exemptions and credits.
The run is started by finance, who check a draft of every invoice above ten thousand euros before it is sent.
Invoices are sent by e-mail to the address in the contract register, with the nightly counts attached as a spreadsheet for any customer who has asked for them.
Rationale: one run a month keeps the invoices predictable for customers and lets finance check the large ones before they go out.
Notes: a customer may ask for weekly invoices, which the run supports; two customers at the north site have asked for them so far.
An invoice that bounces back from the customer's address is flagged to the account manager, who confirms the address before the invoice is sent again.
- **AC-28** — The run on 1 April produces one invoice per customer with stock in March, and holds the drafts above ten thousand euros for finance.

### REQ-06 — Disputes and credit notes
A customer or haulier that disputes an invoice line writes to accounts receivable, and the line is marked disputed until it is settled.
A disputed line is not chased for settlement, and it does not count against the customer's credit limit, until accounts receivable has answered.
If the dispute is upheld, a credit note is raised against the original invoice, never an edit to the invoice itself, so that every invoice sent stays as it was sent.
Accounts receivable answers within twenty working days, with the nightly counts or the receiving record that supports the line, or with the credit note.
Rationale: editing invoices after they are sent makes the books impossible to audit, and credit notes leave a clear trail.
Notes: most disputes last year were about pallets counted on the day they left. The 23:59 snapshot in REQ-01 should remove most of them.
- **AC-29** — An upheld dispute produces a credit note that names the invoice and line it corrects, and the original invoice is unchanged.
