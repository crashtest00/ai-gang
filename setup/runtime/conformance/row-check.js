#!/usr/bin/env node
// The conformance suite's row check (Agent Runtime REQ-02): compares a core
// conformance profile table with the suite's test names. Each row of the
// table, `| CP-nn | <requirement> | <side> | <met by> |`, must have one test
// named `CP-nn | <requirement>`, the requirement quoted verbatim; a row
// without a test, a test without a row, or a test whose text differs from its
// row's fails the check.
//
//   node setup/runtime/conformance/row-check.js <table.md> [suite.js]
//
// The table is read from the file the first argument names (the
// specification's REQ-02 table); the suite defaults to conformance.test.js
// beside this script. Prints each finding and exits 1 on any.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROW = /^\| (CP-\d+) \| (.+?) \| [^|]+ \| [^|]+ \|$/;

// The rows of every profile table in a Markdown text.
export function tableRows(markdown) {
  const rows = new Map();
  for (const line of markdown.split('\n')) {
    const m = ROW.exec(line.trim());
    if (m) rows.set(m[1], m[2]);
  }
  return rows;
}

// The names of the suite's tests: the first argument of each `test(` call,
// a single-quoted string literal.
export function suiteNames(source) {
  const names = [];
  for (const m of source.matchAll(/^test\('((?:[^'\\]|\\.)*)'/gm)) names.push(m[1].replace(/\\(.)/g, '$1'));
  return names;
}

export function checkRows(markdown, source) {
  const rows = tableRows(markdown);
  const tests = new Map();
  const findings = [];
  for (const name of suiteNames(source)) {
    const m = /^(CP-\d+) \| (.*)$/.exec(name);
    if (!m) continue;
    if (tests.has(m[1])) findings.push(`${m[1]} has more than one test`);
    tests.set(m[1], m[2]);
  }
  if (!rows.size) findings.push('the table has no CP-nn row');
  for (const [row, text] of rows) {
    if (!tests.has(row)) findings.push(`${row} has no test`);
    else if (tests.get(row) !== text) findings.push(`${row}'s test does not quote its row verbatim:\n  row:  ${text}\n  test: ${tests.get(row)}`);
  }
  for (const row of tests.keys()) if (!rows.has(row)) findings.push(`the test ${row} has no row in the table`);
  return { rows: rows.size, tests: tests.size, findings };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [table, suite = path.join(path.dirname(fileURLToPath(import.meta.url)), 'conformance.test.js')] = process.argv.slice(2);
  if (!table) {
    console.error('usage: row-check.js <table.md> [suite.js]');
    process.exit(2);
  }
  const { rows, tests, findings } = checkRows(fs.readFileSync(table, 'utf8'), fs.readFileSync(suite, 'utf8'));
  for (const f of findings) console.log(`FAIL ${f}`);
  console.log(`${rows} rows, ${tests} tests, ${findings.length} findings`);
  process.exit(findings.length ? 1 : 0);
}
