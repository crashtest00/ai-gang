// The row check's own tests (Agent Runtime REQ-02). Each table here is
// written from the suite's own test names, so the check is proved without
// copying the specification's table into Source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkRows, suiteNames } from './row-check.js';
import os from 'node:os';

const SCRIPT = path.join(import.meta.dirname, 'row-check.js');
const SUITE = fs.readFileSync(path.join(import.meta.dirname, 'conformance.test.js'), 'utf8');
const names = suiteNames(SUITE).filter(n => /^CP-\d+ \| /.test(n));
const table = rows => ['| Row | Requirement (runtime page section) | Side | Met by |', '| --- | --- | --- | --- |',
  ...rows.map(([id, text]) => `| ${id} | ${text} | R | REQ-00 |`)].join('\n');
const fromSuite = () => names.map(n => n.split(' | ')).map(([id, ...rest]) => [id, rest.join(' | ')]);

test('row check: the suite holds 32 tests, CP-01 to CP-32, one per row', () => {
  assert.deepEqual(names.map(n => n.split(' | ')[0]), Array.from({ length: 32 }, (_, i) => `CP-${String(i + 1).padStart(2, '0')}`));
  assert.deepEqual(checkRows(table(fromSuite()), SUITE), { rows: 32, tests: 32, findings: [] });
});

test('row check: a row without a test, a test without a row, and a row the test does not quote verbatim each fail', () => {
  const rows = fromSuite();
  const withExtra = [...rows, ['CP-33', 'A row no test meets']];
  assert.deepEqual(checkRows(table(withExtra), SUITE).findings, ['CP-33 has no test']);
  assert.deepEqual(checkRows(table(rows.slice(1)), SUITE).findings, ['the test CP-01 has no row in the table']);
  const altered = rows.map(([id, text]) => [id, id === 'CP-05' ? `${text}.` : text]);
  const findings = checkRows(table(altered), SUITE).findings;
  assert.equal(findings.length, 1);
  assert.match(findings[0], /^CP-05's test does not quote its row verbatim/);
});

test('row check: the script exits 0 on a matching table and 1 on a mismatch, printing each finding', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'row-check-'));
  const good = path.join(dir, 'good.md');
  const bad = path.join(dir, 'bad.md');
  fs.writeFileSync(good, table(fromSuite()));
  fs.writeFileSync(bad, table(fromSuite().slice(0, 31)));
  try {
    assert.match(execFileSync(process.execPath, [SCRIPT, good], { encoding: 'utf8' }), /32 rows, 32 tests, 0 findings/);
    assert.throws(() => execFileSync(process.execPath, [SCRIPT, bad], { encoding: 'utf8' }), err => {
      assert.equal(err.status, 1);
      assert.match(err.stdout, /FAIL the test CP-32 has no row in the table/);
      return true;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
