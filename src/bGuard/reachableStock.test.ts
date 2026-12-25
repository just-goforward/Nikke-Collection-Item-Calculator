import assert from 'node:assert/strict';
import { test as nodeTest } from 'node:test';
import { EDGES, KIT_INDICES, TERMINAL, type StateId } from '../certified/game.ts';
import { exchangeUpper } from '../serviceH14/adaptiveExchange.ts';
import { bandSpend, yellowLimit } from './reachableStock.ts';

const test: (name: string, body: () => void | Promise<void>) => void =
  process.env['VITEST'] ? (await import('vitest')).test : nodeTest;

test('stock window contains every feasible transition, including R to SR and all remainder classes', () => {
  // Each milestone resets the residues. Cover every start and every normal
  // path before the next one. Progress is at most 149, so larger inventories
  // cannot create new minimal spend combinations.
  for (let sid = 0; sid < TERMINAL; sid++) {
    const start = bandSpend(sid, sid);
    assert.deepEqual(start, { blue: 0, purple: 0, groups: 0 });
    const reach = new Uint8Array(TERMINAL + 1);
    reach[sid] = 1;
    for (let s = sid; s < TERMINAL; s++) {
      if (!reach[s]) continue;
      const from = bandSpend(sid, s);
      assert.ok(from.groups >= 0 && Number.isInteger(from.groups));
      for (const k of KIT_INDICES) {
        const [p, great, normal] = EDGES[s as StateId][k];
        reach[great] = 1;
        const g = bandSpend(sid, great);
        assert.ok(g.blue === 0 && g.purple === 0 && g.groups === 0);
        if (p === 1000) continue;
        reach[normal] = 1;
        const to = bandSpend(sid, normal);
        // Every feasible spend covers a minimal vector componentwise.
        for (let i = 0; i <= from.groups; ++i) {
          for (let j = 0; i + j <= from.groups; ++j) {
            const b = from.blue + 5 * i + Number(k === 0) - to.blue;
            const v = from.purple + 2 * j + Number(k === 1) - to.purple;
            const y = from.groups - i - j + Number(k === 2);
            if (b < 0 || v < 0 || yellowLimit(to.groups, b, v, y) < 0) {
              assert.fail(JSON.stringify({ sid, s, normal, k, i, j }));
            }
          }
        }
      }
    }
  }
});

// Each block can run within the ordinary test timeout on slower machines.
for (let first = 0; first < 420; first += 30) {
  test(`exchange upper stays above 1/8 before SR9 (states ${first}–${first + 29})`, () => {
    let live = 0;
    const budget = {
      reserve(n: number) { live += n; },
      release(n: number) { live -= n; },
      check() {},
    };
    for (let s = first; s < first + 30; s++) {
      for (const k of KIT_INDICES) {
        const bound = exchangeUpper(s as StateId, k, budget);
        assert.ok(bound > 1 / 8, JSON.stringify({ s, k, bound }));
        assert.equal(live, 0);
      }
    }
  });
}
