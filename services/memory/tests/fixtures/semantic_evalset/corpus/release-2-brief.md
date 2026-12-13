# Coldline 2.0 Build Brief

| Field | Value |
| --- | --- |
| Document ID | BRIEF-COLDLINE-2 |
| Target version | 2.0 |

## 1. Tracks
The build runs as four tracks, each with its own team and its own test site. Each track below says what it builds, what it depends on and how it is accepted.
A track's scope is what its specifications say. Where this brief restates that scope in its own words, it is to orient the team, and the specification governs.
The tracks share one code base and one test environment, and meet every Monday to agree the week's changes to the shared data: rooms, doors, customers and products.
Each track has a lead from the sites who answers questions about how the floor works today, so that the build does not have to guess. The leads are the receiving lead at the north site, the quality manager, the finance controller and the south site's stock controller.

### 1.1 Receiving track
Builds the door hand-back: when a booked load is more than half an hour behind its slot, the bay goes back into the pool and the load waits its turn for the next free bay of the right kind.
Also builds the barrier check-in with the plate camera, the booking screen for carriers, the text messages to drivers in the waiting lane, and the core-temperature check with its photographs.
The team starts with the booking screen, because the carriers need a month to get used to it before the hand-back can be switched on.
Depends on: the door register, which facilities must complete for both sites before the second sprint, and the plate camera's interface, which the camera supplier documents.
Accepted when: a week of real arrivals at the north site runs through the new check-in alongside the whiteboard with no booking lost, and the hand-back has been tried on the floor with the receiving lead.
Team: two developers, one tester and the receiving lead for two days a week.
Risk the team watches: the south site's barrier has no camera yet. Until it is fitted, the gatehouse keys every registration by hand, and the team tests that path first.

### 1.2 Cold-chain track
Builds what [the product requirements](product-requirements.md#32-storage-and-picking) scope for storage: room probes, excursion holds and the supervisor page.
Also builds the pages to the duty supervisor and the site manager, the silent-probe alert to the engineer on call, the inspector's release screen and the calibration register.
The probes are fitted by facilities in the month before the track starts, so that the team has a month of real readings from every room to test against.
Depends on: the wireless gateways in each building, and the handsets for the duty supervisors, which are on order.
Accepted when: a full week of readings from both sites is held without a gap, a staged excursion in an empty room produces a hold and a page within the times the specification sets, and an inspector has released the staged hold.
Team: two developers, one tester and the quality manager for one day a week, with facilities on call for the probes.
Risk the team watches: the frozen rooms at the north site drop the wireless signal near the back walls, and facilities are trialling a second gateway in the largest of them.

### 1.3 Billing track
Builds the nightly snapshot and the surcharge in [storage-billing.md](storage-billing.md) REQ-01, REQ-02.
Also builds the haulier fee, the exemption for holds the warehouse caused, the monthly invoice run and the dispute and credit-note screens.
The track starts last, because the count reads stock that the other tracks put away and pick, and the exemption reads holds that the cold-chain track places.
Depends on: the contract register's export from the finance system, which finance has agreed to deliver as a nightly file, and the receiving track's check-in times for the haulier fee.
Accepted when: one month of invoices produced by the new run matches the spreadsheet's, line by line, except where the spreadsheet is known to be wrong, and finance signs off every difference.
Team: one developer, one tester and the finance controller for one day a week.
Risk the team watches: some customers' rate cards in the contract register are out of date, and finance is correcting them before the parallel month so that differences point at the new run rather than at old data.

### 1.4 Recall track
Builds lot capture at the dock, the recall hold across both sites, the outbound trace, drills and the closing of a recall.
Most of what this track needs is built by the others: the lot is captured at the receiving track's check-in, and the trace reads the picking scans. The track's own work is the recall screens and the hold across sites.
Depends on: the receiving track's lot capture and the picking scans, and the stock controllers' time at both sites to rehearse the screens before launch.
Accepted when: a drill at each site, run by the quality manager on a lot chosen on the day, holds every pallet and produces the customer list within the hour.
Team: one developer and one tester, shared with the cold-chain track, and the south site's stock controller for one day a week.
The track has the fewest stories of the four but the hardest acceptance, because a drill exercises every other track's work at once.

## 2. Order
Receiving ships first, because the cold-chain track's holds read the lot numbers that check-in captures.
The cold-chain track ships second, at both sites on the same day, because a room watched by the new system at one site and by dials at the other would confuse the quality team.
The recall track ships with the cold-chain track, because its holds and the excursion holds share one screen.
Billing ships last, after one full month of parallel running, so that the first invoice from the new run is compared with the spreadsheet before any customer sees it.
If any track slips, the tracks after it slip with it; no track ships out of this order, because each depends on data the earlier ones create.
The programme manager reviews the order with the track leads at the end of every sprint and records any change here.

## 3. Sign-off
Each track is signed off by its site lead and by the quality manager before it ships, and the sign-off is recorded in the programme log with the date.
Sign-off covers the acceptance described for the track above, a review of the open defects, and a check that the night shift has been trained on what changes for them.
A track with an open defect that could let a product leave its range, or a recalled lot leave the site, cannot be signed off whatever its other results.
The steering group sees every sign-off at its next meeting and may send a track back if it disagrees, but has not needed to so far on this programme.
Training for each site is given by the track's lead and one developer, on the floor, in the two weeks before the track ships, on day and night shifts alike.
A copy of every sign-off, with its defect list, is kept with this brief for the programme's closing review.
After launch, each site lead reports weekly for the first month on anything the night shift has struggled with, and the track's developers stay assigned until those reports are quiet.
