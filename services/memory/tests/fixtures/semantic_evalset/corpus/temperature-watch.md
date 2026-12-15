# Temperature Watch

| Field | Value |
| --- | --- |
| Document ID | FEATURE-COLDCHAIN |
| Target version | 2.0 |

## 1. Objective
Every cold room is watched around the clock, and a room that leaves its range is dealt with before its stock is harmed or shipped.
Today each room has a dial thermometer by the door and a paper chart recorder in the plant room. The night crew reads the dials on a walk round, and the charts are only looked at when a customer complains.
Version 2.0 connects the room probes to the warehouse system, keeps every reading, and acts on them: it holds stock that has been out of range, alerts the people who must respond, and shows the state of every room on one page.
The rules here decide when stock is held, who is told and how fast, what happens when a probe stops reporting, and who may release stock once the cause is known.
Ranges are set per room: chilled rooms run between zero and plus four degrees, frozen rooms at minus eighteen or colder. A room's range is part of the room register, and only the quality manager can change it.
This specification does not cover the refrigeration plant itself; plant faults are handled by facilities under their own maintenance contract.

## 2. Requirements
Each requirement below is numbered for citation. Acceptance items are numbered across the whole document.

### REQ-01 — Room probes
Every cold room has two probes, mounted at different heights on opposite walls, and each reports a reading every minute.
A room's reading for a minute is the warmer of its two probes, so that a warm pocket near the ceiling is not averaged away by a cold floor.
Readings are kept for three years, which is the longest any customer contract asks for, and can be exported per room and per day for a customer's auditor.
Each probe has a serial number recorded in the room register. When a probe is replaced, the register keeps the old serial with the dates it was in service, so that every stored reading can be traced to the probe that took it.
Rationale: two probes per room mean that one failed probe never leaves a room unwatched, and the warmer-of-two rule errs toward protecting stock.
Notes: the large frozen rooms at the north site have four probes each; the rule then takes the warmest of the four.
- **AC-01** — A room whose probes read plus two and plus five records plus five for that minute.

### REQ-02 — Excursion hold
When a room's reading stays outside its range for fifteen consecutive minutes, every pallet in that room is put on quality hold.
A held pallet stays where it is; nothing is moved. The hold is recorded against each pallet with the room, the time the excursion began and the warmest reading seen.
Readings that leave the range for less than fifteen minutes are recorded as a blip and shown on the room's chart, but hold nothing. Door openings during unloading cause most blips.
If the room returns to range and leaves it again within an hour, the two periods are counted as one excursion, so that a room cycling in and out of range cannot avoid a hold.
Rationale: fifteen minutes is the longest a chilled room can be out of range before the core temperature of a full pallet starts to move, according to the trials run with the quality team.
- **AC-03** — A chilled room reading plus six degrees from 02:00 to 02:15 puts every pallet in it on quality hold at 02:15.
- **AC-04** — A room out of range from 02:00 to 02:10 holds nothing, and its chart shows a blip.

### REQ-03 — Alerts and escalation
An excursion pages the duty supervisor at once; if the page is not acknowledged within ten minutes, it escalates to the site manager.
The page goes to the duty supervisor's handset and repeats every two minutes until someone acknowledges it. Acknowledging means pressing the button on the handset, which records who responded and when.
Escalation does not cancel the first page; both people keep receiving it until one acknowledges.
The duty supervisor rota is kept in the warehouse system, so the page always goes to whoever is on duty that night, not to a fixed person.
A blip does not page anyone. It is listed on the supervisor page for the morning review.
Rationale: last winter a room alarm sounded for forty minutes at the south site because the only person who could hear it was at the far end of the building.
- **AC-05** — A page not acknowledged by 02:25 for an excursion at 02:15 also reaches the site manager at 02:25.

### REQ-04 — Silent probes
A probe that reports nothing for five minutes is treated as silent, and the room's engineer on call is alerted.
While one probe is silent, the room is watched on the other. While both are silent, the room is treated as out of range from the moment the second fell silent, and the excursion rule applies as if the room were warm.
A silent probe is shown on the supervisor page with the time of its last reading, in red, until it reports again.
The engineer on call acknowledges the alert in the same way as a page and records what was found: a dead battery, a broken cable, a lost network link or a failed probe.
Rationale: a probe that stops reporting looks the same as a room that is fine, unless the system notices the silence itself.
Notes: wireless probes report through a gateway in each building. A gateway failure silences every probe behind it at once, and is alerted to facilities as well as the engineer.
- **AC-06** — A room whose two probes last reported at 01:00 is treated as out of range from 01:05 and holds its stock at 01:20.

### REQ-05 — Releasing a hold
A quality hold placed under REQ-02 is released by a quality inspector, after the inspector has probed a sample of the held pallets and recorded the result.
The inspector releases pallets one by one or a whole room at once, and every release records the inspector, the time and the readings taken.
A pallet the inspector judges unsafe is marked for disposal and is never released; the customer is told the same day.
A hold placed under [the recall rules](lot-recall.md#req-02--recall-hold-within-one-hour) is lifted only by the recall coordinator, never under this requirement.
Rationale: only someone who has looked at the product can decide that it is still safe, and the record of that decision is what a customer's claim will ask for.
Notes: inspectors work days only. A hold that begins at night waits for the morning inspection, and the stock stays where it is until then.
- **AC-13** — A pallet on quality hold that an inspector probes at minus nineteen and releases can be picked again.

### REQ-06 — Supervisor page
One page shows every cold room on the site: its current reading, its range, its probes, and any hold, silence or blip in the last day.
Rooms are listed warmest first relative to their range, so the room nearest trouble is at the top.
The page refreshes every minute and can be shown on the screen in the supervisors' office and on any handset.
Each room opens to a chart of its last seven days, with holds, releases and silent periods marked along the bottom.
A morning summary lists the night's blips, holds and alerts, so that the day supervisor can see at a glance what happened while the site was quiet.
Rationale: supervisors today have to walk the building to know which rooms are in trouble, and the paper charts in the plant room tell them only after the fact.
Notes: the office screen is mounted on the wall facing the dock. Facilities asked for a read-only view as well, which the page supports through a separate login.
- **AC-14** — A frozen room at minus sixteen is listed above a chilled room at plus three.

### REQ-07 — Calibration
Every probe is calibrated every six months against a reference thermometer traceable to a national standard, and its calibration certificate is attached to its entry in the room register.
A probe whose calibration is more than six months old is shown amber on the supervisor page; one more than seven months old is shown red, and its readings are flagged in exports.
Calibration is carried out by an accredited laboratory that visits each site in turn. The laboratory adjusts or replaces each probe on the spot and issues a certificate for every serial number.
Facilities book the laboratory's visits and keep the certificates; the quality manager reviews the register each quarter.
Rationale: customers' auditors ask for proof that every reading came from a calibrated probe, and an uncalibrated probe's reading cannot support a release.
Notes: the handheld probes used at the receiving doors are not covered here. They are checked every shift against the dock's reference thermometer instead.
- **AC-15** — A probe last calibrated eight months ago is shown red, and its readings in an export carry a flag.
