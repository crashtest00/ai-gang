// Each thread's own directory (Agent Runtime REQ-12; CP-21, CP-22), under the
// runtime's temporary directory and outside the project's checkout.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { copyAttachment, threadDir, threadRoot } from '../thread-dir.ts';
import { removeScratch, tempDir } from './support.js';

after(removeScratch);

// Each test runs with a temporary directory of its own, restored after it.
let scratchTmp;
function own(body) {
  return () => {
    const saved = process.env.TMPDIR;
    scratchTmp ??= tempDir('thread-dir-');
    process.env.TMPDIR = scratchTmp;
    try { body(); } finally { if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved; }
  };
}

test('REQ-12: a thread\'s directory is its own, under the runtime\'s temporary directory', own(() => {
  const root = threadRoot();
  assert.equal(root, path.join(scratchTmp, 'vertair-threads'));
  const a = threadDir('thread-a');
  const b = threadDir('thread-b');
  assert.notEqual(a.dir, b.dir);
  for (const dir of [a.attachments, a.steps]) assert.ok(fs.statSync(dir).isDirectory());
  assert.equal(path.dirname(a.dir), root);
}));

test('REQ-12: a thread id cannot name a directory outside the root', own(() => {
  for (const id of ['..', '../x', 'a/b', '.']) assert.equal(path.dirname(threadDir(id).dir), threadRoot(), id);
  assert.throws(() => threadDir(''), /thread id is required/);
}));

test('REQ-12: an attachment moves to another thread by copy, and the path given is in that thread\'s own directory', own(() => {
  const parent = threadDir('parent');
  fs.mkdirSync(path.join(parent.attachments, 'docs'));
  fs.writeFileSync(path.join(parent.attachments, 'docs', 'spec.md'), 'spec');
  const given = copyAttachment('parent', 'child', 'docs/spec.md');
  assert.equal(given, path.join(threadDir('child').attachments, 'docs', 'spec.md'));
  assert.equal(fs.readFileSync(given, 'utf8'), 'spec');
  assert.ok(fs.existsSync(path.join(parent.attachments, 'docs', 'spec.md')), 'the source keeps its copy');
  fs.writeFileSync(given, 'changed by the child');
  assert.equal(fs.readFileSync(path.join(parent.attachments, 'docs', 'spec.md'), 'utf8'), 'spec');
}));

test('REQ-12: an attachment path outside the source thread\'s attachments is refused', own(() => {
  threadDir('parent');
  for (const relative of ['../steps/x.log', '../../other/attachments/a', '/etc/passwd']) {
    assert.throws(() => copyAttachment('parent', 'child', relative), /outside thread parent's attachments/, relative);
  }
}));
