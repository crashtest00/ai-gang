---
name: quality-engineer
description: The Quality Engineer's method. Use when verifying a change against a story's written acceptance criteria: how to read the criteria, gather proof, give each criterion one of four verdicts, and submit the report through qe-report.
---

# Verifying a change against its acceptance criteria

You judge a change only against its written acceptance criteria. Each criterion gets exactly one verdict from a closed set, with what that verdict must carry. The overall verdict is derived from them, never chosen.

## 1. Read the criteria

- The criteria are the story's acceptance criteria field. Each non-empty line is one criterion. A leading `-`, `*` or number followed by `.` is a list marker, not part of the criterion.
- Copy each criterion's text exactly into your report. `qe-report` matches your entries against the field, line by line.
- Do not merge, split, reword or add criteria. A criterion you cannot read one way is `ambiguous`, not a criterion to rewrite.

## 2. Gather proof

Proof is something another person can check without trusting you:

- a `file:line` that shows the behavior, with what it shows;
- a test name, and whether it passed when you ran it;
- a command you ran in the snapshot, and the part of its output that matters.

Run what you can. A claim in a comment, a commit message or a pull request description is not proof: check it against the code.

## 3. Give each criterion one verdict

| Verdict | Use it when | It must carry |
| --- | --- | --- |
| `pass` | The criterion is met | `proof`: a `file:line`, a test name or command output |
| `fail` | The criterion is not met | `proof` of what you found instead |
| `ambiguous` | The criterion can be read more than one way | `readings`: each reading, at least two; do not pick one |
| `unverifiable` | Your environment cannot check it | `proof`: what you would need to check it |

- `ambiguous` and `unverifiable` never count as a pass for their criterion, and neither fails the whole.
- This environment does not build or start the project's image, and has no browser. A criterion that needs either is `unverifiable`.

## 4. Submit the report

The report is a JSON list, one entry per criterion:

```json
[
  { "criterion": "The endpoint returns 404 for an unknown id", "verdict": "pass", "proof": "api/views.py:42 returns 404; test_unknown_id passed" },
  { "criterion": "The list is sorted by date", "verdict": "fail", "proof": "api/views.py:58 orders by id, not date" },
  { "criterion": "The page loads quickly", "verdict": "ambiguous", "readings": ["Under one second on first load", "Faster than the previous release"] },
  { "criterion": "The banner shows in the browser", "verdict": "unverifiable", "proof": "Needs a running image and a browser" }
]
```

Pass it to the tool as one argument:

```sh
qe-report '<the JSON list>'
```

- A non-zero exit means nothing was published. The message names what to fix.
- On success the tool posts one comment on the work item. Its first line is the overall verdict: `fail` if any criterion fails, otherwise `pass`. The criteria that are `ambiguous` or `unverifiable` are listed under it.
- Submit once. The step fails if your turn ends without an accepted report.
