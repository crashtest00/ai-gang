# Inbound Appointments

| Field | Value |
| --- | --- |
| Document ID | FEATURE-FIXTURE |
| Target version | 2.0 |

## 1. Objective
Carriers book a window at a receiving door before they arrive, so the warehouse can plan its unloading crews and its cold-room space around those bookings.
Today bookings arrive by telephone and e-mail and are kept on a whiteboard in the receiving office. Two clerks spend most of each morning moving magnets, and a carrier who calls while both are on the dock gets no answer at all.
Version 2.0 replaces the whiteboard with a booking screen that carriers reach from the carrier portal and that the receiving office sees as a door plan for the day.
The plan shows each door's bookings as blocks of time, the trailer and carrier for each block, and the state of the trailer once it is on site.
The office can still enter a booking on a carrier's behalf, for the small hauliers who will never use the portal, and every booking records who made it.
This specification covers how a door is booked, how arrivals are checked in, what happens when a trailer is behind its window, and how bookings are cancelled or moved.
It does not cover how crews are rostered against the door plan; that is the crew planning specification's concern.

## 2. Requirements
Each requirement below is numbered for citation. Acceptance items are numbered across the whole document, not per requirement.

### REQ-01 — Booking a door
A carrier books one door for one trailer, for a window of sixty minutes.
The window starts on the hour or the half hour, between 05:00 and 21:00, on any day the site receives. Sites set their own receiving days in the site settings.
A booking names the carrier, the trailer plate if it is known, the customer whose goods are on board, and whether the load is chilled or frozen.
The carrier may add a reference number from its own system, which is printed on the receiving sheet so the receiver can match paperwork at the dock.
Rationale: one trailer per door per window keeps the plan readable, and sixty minutes covers a full unload of thirty-three pallets with one crew.
Notes: a double-deck trailer still takes one window; receivers have asked for a ninety-minute option for those, and it is parked for a later version.
The booking screen shows only windows that are still free. A carrier who tries to book a window that has just been taken sees the refusal described below and is offered the nearest free windows on the same day.
- **AC-01** — A second booking for the same door and window is refused, and the refusal names the booking that holds it.

### REQ-02 — Door types
Every door is typed chilled or frozen. A frozen load may be booked only at a frozen door; a chilled load may use either type.
Frozen doors have dock shelters with inflatable seals and an air curtain, and their dock levellers are heated so they do not ice up. Chilled doors have plain shelters.
The door type is set by the site in the door register, not by the receiving office on the day, so that a busy morning cannot quietly turn a chilled door into a frozen one.
When a site converts a door, it changes the register and the change applies to new bookings only; bookings already made against the old type are listed for the office to review.
Rationale: frozen product loses temperature quickly at a chilled door, and most excursions found in last year's receiving audit began at the dock rather than in the rooms.
Notes: the north site has four frozen doors out of twelve and the south site three out of ten. Both are short of frozen doors on Monday mornings, which is why the standby rule below offers a waiting trailer only a door of its own type.
- **AC-02** — Booking a frozen load at a chilled door is refused.

### REQ-03 — Gate check-in
The gatehouse records each trailer's arrival time from its plate read, together with the supplier lot numbers on the delivery note.
The plate camera at the barrier reads the registration as the trailer pulls up. The gatehouse operator confirms the read, picks the booking it belongs to, and keys the lot numbers from the delivery note before lifting the barrier.
Where the camera cannot read a plate, because of dirt or snow, the operator types it in, and the record shows that it was typed.
A trailer with no booking is still checked in, and is shown on the door plan as unbooked so that the office can decide whether to take it.
The arrival time recorded here is the one every later rule uses: the standby rule, the arrival fee and the reports all read it, and none of them reads the time the trailer reached a door.
Rationale: lot numbers keyed at the gate let the recall team trace a lot to its pallets from the moment it is on site.
- **AC-03** — A trailer whose plate is read at 07:12 shows an arrival time of 07:12 on the door plan, with its delivery note's lot numbers attached.

### REQ-04 — Late trailers go to standby
A trailer that arrives more than thirty minutes after its window opens is moved to the standby queue, and its door is released to the next booking.
The trailer is not refused. It parks in the standby lane, and the door plan shows it in a separate column with its arrival time.
Releasing the door lets the next booked trailer start early when it is already on site, and lets the office fill the gap with an unbooked arrival when it is not.
A trailer that arrives within thirty minutes keeps its door, even if that pushes the next booking back; the office sees the overlap on the plan and decides.
Rationale: one late trailer used to hold a door for hours while trailers that came on time queued behind it, and the crews stood idle at a door with nothing to unload.
Notes: the standby queue is per site. A trailer in standby keeps its original booking reference, so the receiving sheet and the customer's paperwork still match when it is finally unloaded.
- **AC-07** — A trailer checked in thirty-one minutes after its window opens is in the standby queue, and its door shows as free.
- **AC-08** — A standby trailer is offered the first door of its type that becomes free, in order of arrival.

### REQ-05 — Core temperature at the door
Before unloading starts, the receiver probes one carton per pallet and records its core temperature.
A frozen load warmer than minus fifteen degrees is refused at the door, which is why REQ-02 types every door.
A chilled load warmer than plus five degrees is held on the dock for the quality team, who either accept it with a note or refuse it within thirty minutes.
The receiver uses the handheld probe issued to the dock, pushes it into the centre of a carton from the second layer, and waits for the reading to settle before recording it. The reading is recorded against the pallet's label, with the probe's own serial number.
When a load is refused, the receiver photographs the probe display beside the pallet label, and the photograph is kept with the receiving record for the customer and the haulier to see.
Rationale: product that reaches the warehouse already warm cannot be made safe again by cold storage, and accepting it would make the warehouse liable for it.
Notes: probes are checked against a reference thermometer at the start of each shift; a probe that reads more than half a degree off is taken out of use.
- **AC-09** — A frozen pallet probed at minus twelve degrees cannot be received, and the record shows the reading and the photograph.

### REQ-06 — Cancellations
A carrier may cancel a slot up to two hours before its window opens, free of charge.
Inside those two hours a cancellation is still accepted, so that the door can be offered to someone else, but it counts as a no-show on the carrier's monthly scorecard.
A carrier cancels from the portal or by calling the receiving office; either way the window is freed at once and shown as open on the door plan.
The office may cancel on the carrier's behalf when a carrier tells it by e-mail, and the record shows who cancelled and when.
Rationale: two hours is the notice the office needs to call in another carrier from the waiting list and to stand down an unloading crew.
Notes: the carriers' framework agreement sets the same two hours, so the portal and the contract say the same thing.
The scorecard is shared with each carrier every month. A carrier with more than four no-shows in a month is asked to a review meeting with the transport planner.
- **AC-10** — A window cancelled three hours ahead is open again at once, and the carrier's scorecard is unchanged.

### REQ-07 — Messages to drivers
When a door is ready for a trailer in the standby lane, its driver receives a text message naming the door.
The message is sent to the mobile number given at check-in. Drivers who give no number are called over the loudspeaker from the gatehouse instead.
The text is short, in the driver's own language where the gatehouse has recorded one, and gives the door number, the site and the time by which the trailer must be at the door.
A driver who does not reach the door within fifteen minutes loses it to the next trailer in the queue, and goes back to the end of the queue.
Messages are also sent when a booking the driver is travelling to is moved by the office, so that drivers do not arrive for a window that no longer exists.
Rationale: drivers in the standby lane wait in their cabs, often asleep after a night drive, and a loudspeaker call is easily missed.
Notes: languages offered at launch are English, Polish, Romanian and Lithuanian, which together cover almost all drivers seen at both sites last year.
- **AC-11** — A standby driver whose door frees up at 09:40 has a message naming the door by 09:41.

### REQ-08 — Moving a booking
A carrier may move a booking to another free window on the same or a later day, as often as it needs, until the window opens.
Moving a booking keeps its reference, its customer and its load type, and the old window is freed at once.
The office may also move a booking, for example when a door is closed for repair. When it does, the carrier is told by e-mail and the driver by text message if a number is on file.
A booking cannot be moved to a door of the wrong type; the same rule as at booking applies.
A move made after the window has opened is not a move but a new booking, and the original counts against the carrier as a no-show.
Rationale: carriers re-plan routes during the day, and letting them shift a window themselves saves the office dozens of calls.
Notes: the office asked for a list of the day's moves, which the door plan shows as a filter.
- **AC-12** — A booking moved from Tuesday 08:00 to Wednesday 10:00 keeps its reference, and Tuesday 08:00 is shown as free.
