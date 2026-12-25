import assert from 'node:assert/strict';
import { test } from 'vitest';
import { q } from '../../../shared/certifiedRational.ts';
import type { BGuardCurrent } from '../types.ts';
import { yellowOpeningFloor, yellowOpeningInterval } from './yellowOpening.ts';
import { p0 } from './yellow/model.ts';
import { yellowByPieces } from './yellow/yellowByPieces.ts';

const priors = [q(1, 7), q(2, 7), q(3, 7), q(1, 7)];
const proof = { weeklyAfterShop: true, waitUpper: 1, anyUpper: 1, waitStopAllowance: 0, anyStopAllowance: 0 };

// The end-to-end test in earlyCertification.test.ts uses real WASM.
// Here only the scope fields and the exact success fraction are consumed.
function current(y: number) {
  const [numerator, denominator] = p0[y - 1]!;
  const preserve = y < 3;
  return {
    kit: preserve ? null : 'yellow', uses: preserve ? 0 : 1, pieces: preserve ? 0 : 10,
    status: preserve ? 'preserve' : 'use_certified', optimalActionMask: preserve ? 0 : 4,
    value: { successP: { numerator, denominator } }, certification: 'b_guard_exact_rational_v1', h7Applied: false,
  } as BGuardCurrent;
}

test('the common yellow opening accepts all residues up to the proven boundary only', () => {
  assert.equal(yellowByPieces.length, 90);
  let covered = 0;
  for (let y = 10; y < 100; y++) {
    const c = current(Math.floor(y / 10));
    const [first, ticks] = yellowByPieces[y - 10]!;
    covered += 150 - first;
    for (const s of [first - 1, first, 149]) {
      for (let i = 0; i < 100; ++i) {
        const lower = yellowOpeningFloor(proof, s, [i % 10, Math.floor(i / 10), y], priors, c);
        assert.equal(lower !== undefined && lower > 1 / 400, s >= first);
        if (s >= first) assert.equal(lower, ticks / 2 ** 40);
      }
    }
  }
  assert.equal(covered, 3800);
  assert.equal(yellowOpeningFloor(proof, 110, [6, 5, 71], priors, current(7)), 3368645554 / 2 ** 40);
  assert.equal(yellowOpeningFloor(proof, 110, [6, 5, 74], priors, current(7)), undefined);
  assert.equal(yellowOpeningFloor(proof, 149, [6, 5, 100], priors, current(9)), undefined);
});

test('changed calendar, weights, current action, fraction or usable colour bypass the table', () => {
  const c = current(3), changed = { ...c, kit: 'purple' as const };
  assert.equal(yellowOpeningFloor({ ...proof, weeklyAfterShop: false }, 110, [6, 5, 31], priors, c), undefined);
  assert.equal(yellowOpeningFloor(proof, 110, [6, 5, 31], priors.slice().reverse(), c), undefined);
  for (const u of [[10, 5, 31], [6, 10, 31], [6, 5, 80], [6, 5, 71], [6, 5, 10]] as const) {
    assert.equal(yellowOpeningFloor(proof, 110, [...u], priors, c), undefined);
  }
  assert.equal(yellowOpeningFloor(proof, 110, [6, 5, 31], priors, changed), undefined);
  c.value.successP.numerator = '1';
  assert.equal(yellowOpeningFloor(proof, 110, [6, 5, 31], priors, c), undefined);
});

test('two-sided yellow bounds preserve the individual thresholds and both utility scales', () => {
  let covered = 0, improved = 0;
  for (let y = 10; y < 100; ++y) {
    const c = current(Math.floor(y / 10));
    const [first, ticks] = yellowByPieces[y - 10]!;
    for (let s = 100; s < 150; ++s) {
      const range = yellowOpeningInterval(proof, s, [0, 0, y], priors, c);
      assert.equal(!!range, s >= first);
      if (!range) continue;
      assert.deepEqual(yellowOpeningInterval(proof, s, [9, 9, y], priors, c), range);
      const { lower, upper } = range;
      assert.ok(Number.isSafeInteger(lower * 2 ** 40) && Number.isSafeInteger(upper * 2 ** 19));
      assert.ok(lower >= ticks / 2 ** 40 && lower > 1 / 400 && lower <= upper && upper < 1 / 8);
      covered++;
      improved += Number(lower > ticks / 2 ** 40);
    }
  }
  assert.equal(covered, 3800);
  assert.equal(improved, 3594);
  assert.deepEqual(yellowOpeningInterval(proof, 110, [6, 5, 71], priors, current(7)),
    { lower: 3368645554 / 2 ** 40, upper: 17242 / 2 ** 19 });
  assert.deepEqual(yellowOpeningInterval(proof, 148, [0, 0, 30], priors, current(3)),
    { lower: 41780 / 2 ** 19, upper: 55305 / 2 ** 19 });
  // Same bucket as 71, but 74 pieces requires a later initial state.
  assert.equal(yellowOpeningInterval(proof, 110, [6, 5, 74], priors, current(7)), undefined);
  assert.equal(yellowOpeningInterval({ ...proof, weeklyAfterShop: false }, 110, [6, 5, 71], priors, current(7)), undefined);
  assert.equal(yellowOpeningInterval(proof, 110, [6, 5, 71], priors.slice().reverse(), current(7)), undefined);
  assert.equal(yellowOpeningInterval(proof, 110, [6, 5, 71], priors, current(6)), undefined);
});
