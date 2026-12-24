const test = require('node:test');
const assert = require('node:assert');

test('refusal check: always fails, never merged', () => assert.fail('expected failure'));
