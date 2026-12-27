import assert from 'node:assert/strict';
import test from 'node:test';
import { displayResults } from './candidate.mjs';

test('跨位数的数值按升序排列并去重', () => {
  assert.deepEqual(displayResults([10, 2, 10]), [2, 10]);
});
