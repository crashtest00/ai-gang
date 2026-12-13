# Crew Planning

| Field | Value |
| --- | --- |
| Document ID | FEATURE-CREWS |
| Target version | 2.0 |

## 1. Objective
Each site has enough people at the doors, in the rooms and on the dispatch lanes to handle the day's bookings and orders, and no one works in the frozen rooms longer than is safe.
Today shift leads build next week's rota on paper from what they remember of last week, and find out on the morning whether it was enough. Agency staff are called in at short notice and at a premium.
Version 2.0 reads the door plan and the day's orders, works out how many people each area needs hour by hour, and shows the shift lead where the rota falls short.
The rules here decide the shift patterns, how crews are sized against the door plan, who may drive which truck, how long anyone may spend in a frozen room, and how absence is covered.
This specification does not set wages, contracts or holiday entitlements; those stay with the human resources system.
Rotas are published a week ahead, every Thursday, so that staff know their shifts for the following week.

## 2. Requirements
Each requirement below is numbered for citation. Acceptance items are numbered across the whole document.

### REQ-01 — Shift patterns
Each site runs three shifts: early from 05:00 to 13:00, late from 13:00 to 21:00, and night from 21:00 to 05:00.
The early shift carries most of the receiving, because most bookings are in the morning; the late shift carries most of the picking for the next day's first departures; the night shift carries replenishment, stock moves and the room walks.
A person is rostered to one shift pattern for a four-week block and changes pattern only between blocks, except by swapping with a colleague with the shift lead's agreement.
No one is rostered for two shifts in a row, and there are at least eleven hours between the end of one shift and the start of the next.
Rationale: fixed blocks let people plan their lives, and the gap between shifts is a legal minimum the old paper rota sometimes broke.
Notes: the south site runs no night shift on Saturdays, because no departures leave on Sunday mornings; its Saturday night room walks are done by the security guard.
- **AC-30** — A rota that puts one person on a late shift ending at 21:00 and an early shift starting at 05:00 the next day is refused.

### REQ-02 — Crews per door
Each booked window on the door plan (FEATURE-FIXTURE#REQ-01) needs an unloading crew of two for a chilled load and three for a frozen one, for the length of the window.
The crew planner adds up the crews needed across all doors for each half hour and compares it with the people rostered to receiving for that half hour.
A shortfall is shown to the shift lead as a red band on the rota, with the number of people missing and the windows affected.
Unbooked arrivals are not counted in advance, but the planner keeps one spare crew on the early shift at each site for them.
Rationale: frozen unloading needs a third person because each person's time in the trailer is limited under REQ-04.
Notes: the receiving lead at the north site asked for crews to be sized by pallet count rather than by window, which would help with part loads; it is parked for a later version.
- **AC-31** — Four frozen windows booked for 07:00 need twelve people in receiving at 07:00, and a rota with ten shows a shortfall of two.

### REQ-03 — Truck licences
Only people holding a current licence for a truck type are rostered to tasks that need it: counterbalance trucks at the docks, reach trucks in the racking, and pallet trucks everywhere.
Licences are recorded with their expiry dates. A person whose licence expires within thirty days is flagged to the shift lead, who books the refresher course.
Driving in the frozen rooms needs a cold-store endorsement on top of the licence, because trucks there behave differently on icy floors and the driver wears gloves.
A task that needs a licence nobody on shift holds is shown as uncovered on the rota, never assigned to someone without it.
Rationale: an unlicensed driver is uninsured and unlawful, and the cold-store endorsement was added after two near misses in the frozen rooms last winter.
Notes: agency drivers bring their licence on their first shift; the shift lead records it before they are allowed on a truck.
- **AC-32** — A person whose reach-truck licence expired yesterday cannot be assigned a replenishment task.

### REQ-04 — Time in frozen rooms
No one spends more than forty-five minutes at a time in a frozen room, and each spell is followed by at least fifteen minutes in a warm area.
The planner splits frozen tasks into spells and rotates people between frozen and chilled tasks, so that no person's frozen time across the shift exceeds four hours.
Each person's spells are recorded from their handset, which logs them in when they pass the frozen room's door reader and out when they leave.
A person who reaches forty-five minutes is alerted on the handset, and the shift lead is alerted if they are still inside five minutes later.
Rationale: long spells at minus twenty-five degrees cause cold injury and slow reactions, and the warehouse's safety assessment sets these limits.
Notes: the protective clothing issued for frozen rooms is checked at the start of each spell by the person themselves; damaged clothing is replaced from the store at the dock.
- **AC-33** — A person logged into a frozen room at 10:00 is alerted at 10:45, and the shift lead at 10:50 if they have not left.

### REQ-05 — Covering absence
When someone calls in sick, the shift lead records the absence, and the planner shows which tasks are now uncovered and who on the other shifts could cover them.
Cover is offered first to people already rostered that day who could stay on within the gap rule of REQ-01, then to people on a rest day who have said they are willing, and only then to the agency.
The planner never offers cover that would break the gap between shifts or the frozen-room limits, even if the person agrees.
Agency staff are booked through the agency's own portal; the planner records the booking and the person's licences when they arrive.
Rationale: agency cover costs more and agency staff do not know the site, so it is the last resort, not the first.
Notes: the night shift is hardest to cover at short notice. Shift leads keep a list of night-shift volunteers, which the planner shows first for night absences.
- **AC-34** — With an absence on the late shift, the planner offers cover to a willing early-shift person whose next shift is two days later before it offers the agency.
