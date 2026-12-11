# Fixture Feature

| Field | Value |
| --- | --- |
| Document ID | FEATURE-FIXTURE |
| Target version | 7.0 |
| Path | docs/features/fixture.md |

## 1. Objective

The fixture states what a feature does.

## 2. Requirements

### REQ-01 — Entities
The fixture's first requirement, with items under it.

- **GOAL-01** — Keep entities in one place
  A second line of the same item.
- **AC-01:** A check that belongs to the requirement.

#### Notes on REQ-01 without an identifier
This unidentified heading is inside REQ-01, so its text belongs to REQ-01.

### REQ-02 — Identity
Identity is `<document identifier>#<local identifier>`.

### REQ-03 — Citations
The requirement the citing fixture cites in each of the four forms.
It names `services/memory/semantics/specifications/derive.py` and
`services/memory/semantics/specifications/resolve.py` in its own text.

### REQ-17 and REQ-18 — adopted
This heading mentions two identifiers and defines neither.

### REQ-19/REQ-20 — Rollup
Nor does this one.

### SR-20's decision
Nor this.

- **BF-01 row 1.**
- **AC-02 (SUCCESS-02):** a parenthetical before the colon makes the item a mention.

## 3. Fenced

```markdown
### REQ-99 — a heading inside a code fence
- **AC-99** — an item inside a code fence
See FEATURE-FIXTURE#REQ-01 and services/core/artifacts/models.py inside a fence.
```

After the fence, text belongs to section 3.
