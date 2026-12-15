'use strict';

// The evaluation set's recorded digests, and the refusal to score a set that
// differs from them (Semantic Retrieval REQ-12: "The scoring harness MUST
// refuse to score a set whose digest differs from the recorded one").
//
// RECORDED is the specification's table of the set's files, copied as a
// checksum list: a path relative to the set's directory and the SHA-256 of that
// file's bytes. It is not text from any document. A change to the set needs the
// product owner's recorded decision and a new table here (REQ-12).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RECORDED = Object.freeze({
  'corpus/crew-planning.md': 'e4f85fd3b6aebc8dee8c833fb17529002bae995fb26edf0524ae53d906c5b19c',
  'corpus/customer-returns.md': '4ce0ee4ac145d8e08c8d0e442875d5b57917b204b0f3eba9a23904f878449b09',
  'corpus/haulier-letter.md': 'dc9050cd2e9e2e5e13f32f36de8672f8b08c0cb5510b718e41c1dbb7dd210f5b',
  'corpus/lot-recall.md': '9bfba57bf4b046efb0e5c75cdc726dafab812352689fd24e2afb6c2ce1c05640',
  'corpus/night-shift-runbook.md': '3235eb84b7d0f47a35afd5b3ef2fec31341af3cff6c0c6d73264589e3425d8d9',
  'corpus/ops-meeting-notes.md': 'c293b0231da91e98f8ed0abe57566abc8de154c56568f83bf8f6cc98216bd3b1',
  'corpus/pick-sequencing.md': 'd4dcb4967e2ebdd61247ea42255b40c1ef90013879180d9358b46d669ad53644',
  'corpus/product-requirements.md': 'c0bc362a8289576769acf72aaf158c731c62047eafd27e4c7869c052f9d64125',
  'corpus/quality-memo.md': '897b01b34e0a351a05557241bc1fbf352b7e7995689e5013e6d7bf96987f85ca',
  'corpus/recall-review.md': '2b6ec0e3eda07fa291d68f7e6eac74d29c264abe2829b58805bfa449f05e7fd8',
  'corpus/receiving-desk-handbook.md': 'ed9241107e2e5be5d530c0391feb24cacb8392ee91a1c6c2ba2518c3bf7bd748',
  'corpus/release-2-brief.md': '0912315b0506d5fc3ba6d1e187084a75f90372993a0f0ac138acb51949a043a3',
  'corpus/storage-billing.md': '54f697f5b2f9cb9b1e6016220873ff1fbe12814f9d43954c7232c2e79ae318f7',
  'corpus/temperature-watch.md': '99b615b16f6790e101071c34b07dbc3ce47f4dcea4d5d9f7b2f5694d499b3882',
  'corpus/yard-appointments.md': '2f1252ea968ebe19b32de179009515fa67711f067ecfae9e381df11c45756832',
  'items.json': '83353c04b1c6e6b38c8dd43150cea4226d2c7ce1cd62a774d089a396580b7d81',
  'manifest.json': 'cbdf0c451797b1dc21939886f4c9c6f77c8506c653e38df6087f8f8ff563706a',
  'platform/sampling-temperature.md': '3df3dcc8aaaf2edac4df118c7c2f1e3ba5f52f07ae5f85a5e7c2d2cf5a1ee8c4',
  'records.json': '8d3e034779f4bb9b75c8b4080db1f632fc629370052741ab33109e226ebc35f9',
});

class DigestRefusal extends Error {
  constructor(file, recorded, actual) {
    super(`refusing to score: ${file} has SHA-256 ${actual}, but the recorded digest is ${recorded}`);
    this.name = 'DigestRefusal';
    this.file = file;
    this.recorded = recorded;
    this.actual = actual;
  }
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

// Throws DigestRefusal for the first file (in recorded order) whose digest
// differs, or that is missing (its "actual" digest is then `missing`).
// `table` is injectable for tests; production always uses RECORDED.
function verifySet(dir, table = RECORDED) {
  const digests = {};
  for (const [file, recorded] of Object.entries(table)) {
    let actual;
    try {
      actual = sha256(fs.readFileSync(path.join(dir, file)));
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      throw new DigestRefusal(file, recorded, 'missing');
    }
    if (actual !== recorded) throw new DigestRefusal(file, recorded, actual);
    digests[file] = actual;
  }
  return digests;
}

// One digest over the whole table, so a run file names the set it scored.
function setDigest(digests) {
  return sha256(Object.keys(digests).sort().map(f => `${f} ${digests[f]}\n`).join(''));
}

module.exports = { RECORDED, DigestRefusal, verifySet, setDigest, sha256 };
