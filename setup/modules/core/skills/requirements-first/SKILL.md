---
name: requirements-first
description: Use when drafting, auditing or adjudicating a product document (PRD, feature specification, build brief, decision menu), or when asked to "question the requirements" or "try to delete it". Applies five steps in a fixed order (question, delete, simplify, speed up, automate) so nothing is optimized, sped up or automated that should not exist.
---

# Requirements first

"The most common mistake of smart engineers is to optimize a thing that should not exist." The
five steps come from Musk's algorithm (the research note "Elon Musk explains his 5-step algorithm for solving any problem", June 15, 2026).
Run them in order. A later step never starts on something an earlier step has not yet passed.

Steps 1 and 2 are not new rules. They are AGENTS.md's decision-menu rules (Status Reporting &
Decisions, item 9), applied to every requirement, not only to a menu's options. This skill points at
those rules and does not restate them. If the two ever disagree, AGENTS.md wins: fix this file in
the same change.

## The five steps

| # | Step | Rule it reuses | What you produce |
|---|---|---|---|
| 1 | Question each requirement and name its source | item 9, **Premises** | Each requirement marked `constraint` with its binding source, or `choice` |
| 2 | Try to delete it | item 9, **Premises** (the drop option) and **Pick** (least mechanism) | A deletion proposed for every `choice` |
| 3 | Simplify or optimize what is left | — | The fewest parts that meet the surviving constraints |
| 4 | Speed up the cycle | — | A shorter loop for the simplified design |
| 5 | Automate last | the learned-constraints parking-lot item; V8 PRD "Instrument the verifiable, keep the holistic pass" | A check or tool only for what survived steps 1–4 |

### 1. Question each requirement and name its source

- Name each requirement's source: the PRD goal, principle or approved requirement that binds it, quoted with `path:line`.
- Mark it the way item 9 marks a premise: `constraint` when a binding source exists, `choice` otherwise.
- Item 9's own warning applies to requirements too: "A mechanism the corpus merely describes is a choice, however settled it reads."
- A requirement whose source is a person gets that person's name. "Requirements are always dumb to some degree, no matter how smart the person who gave you those requirements."

### 2. Try to delete it

- Every `choice` gets a deletion proposed, just as item 9 gives every `choice` premise "an option in the table that drops it".
- When the deletion is a real either/or, it goes to the owner as a decision. Item 9's **Pick** rule then applies: the option with the least mechanism, unless a stated principle or acceptance criterion needs more.
- A `constraint` is not deleted here. If it looks wrong, that is a `challenges` finding against its source, raised as a decision, not a silent edit.
- Count what comes back. If no deletion is ever put back, the step is too timid: "If you're not forced to put back at least 10% of what you delete, you're not deleting enough." Record each put-back with its reason, the way decision logs record the chosen option.

### 3. Simplify or optimize what is left

Only now improve what survived: merge overlapping requirements, cut steps, and pick the simplest mechanism that meets the constraints.

### 4. Speed up the cycle

Shorten the loop around the simplified design: fewer passes, an earlier check, a cheaper model where judgment is not needed. Speeding up something step 2 should have deleted is the error this order prevents.

### 5. Automate last

Turn a step into a script, check, hook or agent task only once it has survived steps 1–4 and has been done the same way more than once. "I've gone backwards so many times where I've automated something, sped it up, simplified it, and then deleted it."

## Per activity

| Activity | Steps 1–2 look like | Steps 3–5 look like |
|---|---|---|
| **Drafting** (PM Agents REQ-04 to REQ-07) | Each requirement written with its source, or marked as the drafter's `choice`; a `choice` nobody needs is left out | The draft states the simplest mechanism that meets its constraints; no requirement names a check or automation the design has not yet proved |
| **Auditing** (VERSION_LIFECYCLE §6) | A requirement with no binding source, or a `choice` written as a `constraint`, is a finding | A requirement that automates or speeds up something not yet settled is a finding |
| **Adjudicating** (PM Agents REQ-09 to REQ-14) | The menu's Premises come from step 1; its options include the deletion from step 2 | The pick follows item 9's least-mechanism rule; an automation option is offered only for something steps 1–4 already settled |

## What this skill does not do

- It adds no menu form, pick rule or premise format. Those are AGENTS.md item 9's.
- It does not override an owner's decision. A recorded answer is a `constraint` with that decision as its source.
