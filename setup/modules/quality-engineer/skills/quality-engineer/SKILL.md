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

### Run the software

The project has a container engine of its own, for verifiers only. Use it for a criterion that needs the running software. The project's own build file says how its image is built.

```sh
app="check-$$"                       # a name that no other verifier uses
docker build --label "$VERTAIR_ENGINE_LABEL" -t "$app" .
docker run -d --label "$VERTAIR_ENGINE_LABEL" --name "$app" -p 8000 "$app"
address=$(docker port "$app" 8000 | head -n 1 | sed 's/.*:/engine:/')
curl -sS --retry 10 --retry-all-errors "http://$address/"   # 8000 stands for the port the software listens on
docker logs "$app"
docker rm -f "$app"
```

- Run what uses `$app` and `$address` in one command, or write their values out: a later command does not have them.
- Give every build, container, network and volume the label, as above. What carries it is removed when your turn ends. A build file or a compose file that starts more containers needs the label on each of them.
- A published port is reached at the host name `engine`, not at `localhost`. `docker port` prints the number.
- A mount of a path of yours does not work, because the engine has its own file system. Copy files in with `docker cp` or in the build.
- Never put a token, a password or a file that holds one into a build, a container's environment or its files. Do not copy the certificate of the engine there either.
- Never use another engine, and never set `DOCKER_HOST` yourself.

To look at a page, drive the headless browser with a script in your home directory, which is removed with your turn:

```sh
cat > "$HOME/page.js" <<'EOF'
const { chromium } = require('playwright-core');
(async () => {
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-headless-shell', chromiumSandbox: false });
  const page = await browser.newPage();
  await page.goto(process.argv[2]);
  console.log(await page.innerText('body'));
  // Act on the page here: page.click(selector), page.fill(selector, text).
  await page.screenshot({ path: `${process.env.HOME}/page.png` });
  await browser.close();
})().catch(err => { console.error(err); process.exit(1); });
EOF
NODE_PATH=$(npm root -g) node "$HOME/page.js" "http://$address/"
```

The output of these commands is proof, as for any other command.

## 3. Give each criterion one verdict

| Verdict | Use it when | It must carry |
| --- | --- | --- |
| `pass` | The criterion is met | `proof`: a `file:line`, a test name or command output |
| `fail` | The criterion is not met | `proof` of what you found instead |
| `ambiguous` | The criterion can be read more than one way | `readings`: each reading, at least two; do not pick one |
| `unverifiable` | Your environment cannot check it | `proof`: what you would need to check it |

- `ambiguous` and `unverifiable` never count as a pass for their criterion, and neither fails the whole.
- When `DOCKER_HOST` is not set, `docker` or the browser is not installed, or the engine does not answer, a criterion that needs the running software is `unverifiable`. Its proof is what you ran and what it answered.
- Software that needs a secret or an outside service to start gets neither. The criteria that need it running are `unverifiable`, and the proof names what is missing.
- An image that does not build, or software that does not start, for a reason in the code itself is not `unverifiable`: judge the criterion by it.

## 4. Submit the report

The report is a JSON list, one entry per criterion:

```json
[
  { "criterion": "The endpoint returns 404 for an unknown id", "verdict": "pass", "proof": "api/views.py:42 returns 404; test_unknown_id passed" },
  { "criterion": "The list is sorted by date", "verdict": "fail", "proof": "api/views.py:58 orders by id, not date" },
  { "criterion": "The page loads quickly", "verdict": "ambiguous", "readings": ["Under one second on first load", "Faster than the previous release"] },
  { "criterion": "The receipt is sent by email", "verdict": "unverifiable", "proof": "The software does not start without SMTP_PASSWORD, which this environment does not have" }
]
```

Pass it to the tool as one argument:

```sh
qe-report '<the JSON list>'
```

- A non-zero exit means nothing was published. The message names what to fix.
- On success the tool posts one comment on the work item. Its first line is the overall verdict: `fail` if any criterion fails, otherwise `pass`. The criteria that are `ambiguous` or `unverifiable` are listed under it.
- Submit once. The step fails if your turn ends without an accepted report.
