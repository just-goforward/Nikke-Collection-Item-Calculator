use crate::game::{cap, certain_mask, edge, CAPS};
use crate::{Budget, Result, Units, TERMINAL};
use std::{
    cell::RefCell,
    collections::HashMap,
    hash::{BuildHasherDefault, Hasher},
};

mod fixed_witness;

const UNIT: u64 = 1 << 32;
const BLOCK: usize = 32;
const BLOCKS: usize = TERMINAL.div_ceil(BLOCK);
type Prices = [Vec<u64>; 3];

// Even 1000 times the longest path at price 1 + 1/8 fits in u64.
const fn mix(p: usize, g: u64, n: u64) -> u64 {
    (p as u64 * g + (1000 - p) as u64 * n) / 1000
}

struct Grid<T> {
    pages: Vec<Option<Box<[T; BLOCK]>>>,
    page_bytes: usize,
    source: Option<fn(&mut Cache) -> &mut Grid<T>>,
    stride: usize,
    empty: T,
}

impl<T: Copy> Grid<T> {
    fn new(prices: &Prices, empty: T, budget: &Budget) -> Result<Self> {
        let stride = prices[2].len() + 1;
        let len = (prices[1].len() + 1) * stride * BLOCKS;
        budget.reserve(len * size_of::<Option<Box<[T; BLOCK]>>>())?;
        Ok(Self {
            pages: crate::budget::filled(len, None)?,
            page_bytes: 0,
            source: None,
            stride,
            empty,
        })
    }

    fn bytes(&self) -> usize {
        self.page_bytes + self.pages.capacity() * size_of::<Option<Box<[T; BLOCK]>>>()
    }

    fn take(&mut self, s: usize, p: usize, y: usize) -> Option<Box<[T; BLOCK]>> {
        if y >= self.stride {
            return None;
        }
        let i = self.row(p, y) + s / BLOCK;
        let page = self.pages.get_mut(i)?.take()?;
        self.page_bytes -= size_of::<[T; BLOCK]>();
        Some(page)
    }

    fn row(&self, p: usize, y: usize) -> usize {
        (p * self.stride + y) * BLOCKS
    }

    fn allocated(&mut self, row: usize, s: usize) -> &mut T {
        &mut self.pages[row + s / BLOCK].as_mut().unwrap()[s % BLOCK]
    }

    fn cell(&mut self, s: usize, p: usize, y: usize, budget: &Budget) -> Result<&mut T> {
        let row = self.row(p, y);
        let page = &mut self.pages[row + s / BLOCK];
        if page.is_none() {
            // Move only pages actually needed. Untouched pages remain evictable
            // and a transferred page is already charged to this request.
            let saved = self.source.and_then(|source| {
                let mut previous = budget.previous.borrow_mut();
                source(previous.as_mut()?).take(s, p, y)
            });
            *page = Some(if let Some(saved) = saved {
                saved
            } else {
                budget.reserve(size_of::<[T; BLOCK]>())?;
                crate::budget::filled(BLOCK, self.empty)?
                    .into_boxed_slice()
                    .try_into()
                    .map_err(|_| "invalid_bound_page")?
            });
            self.page_bytes += size_of::<[T; BLOCK]>();
        }
        Ok(self.allocated(row, s))
    }
}

// Q32 cost needs at most 42 bits, the pathwise blue count at most 10.
#[derive(Clone, Copy, Default)]
struct Choice(u64);

impl Choice {
    fn cost(self) -> u64 {
        self.0 >> 13
    }

    fn blue(self) -> usize {
        (self.0 >> 3) as usize & 1023
    }

    fn mask(self) -> u8 {
        self.0 as u8 & 7
    }
}

#[derive(Default)]
struct KeyMix(u64);

impl Hasher for KeyMix {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        for &v in bytes {
            self.0 = (self.0 ^ v as u64).wrapping_mul(0x9e3779b97f4a7c15);
        }
    }

    fn write_u32(&mut self, key: u32) {
        self.0 = (key as u64).wrapping_mul(0x9e3779b97f4a7c15);
    }
}

const _: () = {
    let mut i = 0;
    while i <= TERMINAL {
        assert!(CAPS[i][0] < 256 && CAPS[i][1] < 128 && CAPS[i][2] < 64);
        i += 1;
    }
};

struct Fixed {
    prices: [u64; 3],
    projected: Grid<Choice>,
    refined: HashMap<u32, Choice, BuildHasherDefault<KeyMix>>,
}

impl Fixed {
    fn action(
        &mut self,
        s: usize,
        mut u: Units,
        k: usize,
        budget: &Budget,
    ) -> Result<(u64, usize)> {
        let [p, g, n] = edge(s, k);
        u[k] -= 1;
        let great = self.value(g, u, budget)?;
        let normal = if p == 1000 {
            Choice::default()
        } else {
            self.value(n, u, budget)?
        };
        let cost = self.prices[k] + mix(p, great.cost(), normal.cost());
        let blue = usize::from(k == 0) + great.blue().max(normal.blue());
        Ok((cost, blue))
    }

    fn value(&mut self, s: usize, u: Units, budget: &Budget) -> Result<Choice> {
        if s == TERMINAL {
            return Ok(Choice::default());
        }
        let u = cap(s, u);
        let [b, p, y] = u;
        let key = (((s * 256 + b) * 128 + p) * 64 + y) as u32;
        let unlimited = [CAPS[s][0], p, y];
        let mut order = [0, 1, 2];
        let mut lower = [0; 3];
        let allowed = if u == unlimited {
            let saved = *self.projected.cell(s, p, y, budget)?;
            if saved.mask() != 0 {
                return Ok(saved);
            }
            1 | (u8::from(p != 0) << 1) | (u8::from(y != 0) << 2)
        } else {
            let relaxed = self.value(s, unlimited, budget)?;
            // Only the price mask transfers. Depletion ties are still resolved
            // with the real stock, so using the last blue is permitted here.
            if relaxed.blue() <= b {
                return Ok(relaxed);
            }
            if let Some(&saved) = self.refined.get(&key) {
                return Ok(saved);
            }
            let allowed = certain_mask(s, u);
            for (k, bound) in lower.iter_mut().enumerate() {
                *bound = if allowed & (1 << k) == 0 {
                    u64::MAX
                } else {
                    self.action(s, unlimited, k, budget)?.0
                };
            }
            order.sort_unstable_by_key(|&k| lower[k]);
            allowed
        };
        budget.tick()?;
        // Each step floors one price and one mixture. The cheapest rounded
        // policy plus this gap bounds the exact optimum from above.
        let gap = 2 * CAPS[s][0] as u64;
        let mut best = u64::MAX;
        let mut costs = [u64::MAX; 3];
        let mut uses = [0; 3];
        for k in order {
            if allowed & (1 << k) == 0 || lower[k] > best.saturating_add(gap) {
                continue;
            }
            (costs[k], uses[k]) = self.action(s, u, k, budget)?;
            best = best.min(costs[k]);
        }
        if best == u64::MAX {
            return Err("no_price_bound");
        }
        let mut mask = 0;
        let mut blue = 0;
        for k in 0..3 {
            if costs[k] <= best + gap {
                mask |= 1 << k;
                blue = blue.max(uses[k]);
            }
        }
        let result = Choice((best << 13) | ((blue as u64) << 3) | mask);
        if u == unlimited {
            *self.projected.cell(s, p, y, budget)? = result;
        } else {
            budget.reserve(size_of::<(u32, Choice)>() + 32)?;
            self.refined
                .try_reserve(1)
                .map_err(|_| "managed_payload_ceiling")?;
            self.refined.insert(key, result);
        }
        Ok(result)
    }
}

static FREE: ([u64; TERMINAL + 1], [u16; TERMINAL + 1]) = {
    let mut yellow = [u16::MAX; TERMINAL + 1];
    yellow[TERMINAL] = 0;
    let mut values = [0; TERMINAL + 1];
    let mut s = TERMINAL;
    while s > 0 {
        s -= 1;
        let mut best = u64::MAX;
        let mut k = 0;
        while k < 3 {
            let [p, g, n] = edge(s, k);
            let cost = UNIT + mix(p, values[g], values[n]);
            if cost <= best {
                best = cost;
                if k == 2 {
                    let normal = if p == 1000 { 0 } else { yellow[n] };
                    yellow[s] =
                        (if yellow[g] > normal { yellow[g] } else { normal }).saturating_add(1);
                }
            }
            k += 1;
        }
        values[s] = best;
    }
    (values, yellow)
};

struct Attempts {
    compact: Grid<u64>,
}

impl Attempts {
    fn lower(&mut self, s: usize, u: Units, budget: &Budget) -> Result<u64> {
        let mut u = cap(s, u);
        if u[2] >= FREE.1[s] as usize {
            return Ok(FREE.0[s]);
        }
        let saved = *self.compact.cell(s, u[1], u[2], budget)?;
        if saved != 0 {
            return Ok(saved);
        }
        budget.tick()?;
        u[0] = CAPS[s][0];
        let mut best = u64::MAX;
        for k in 0..3 {
            if u[k] == 0 {
                continue;
            }
            let [p, g, n] = edge(s, k);
            let mut rest = u;
            rest[k] -= 1;
            let great = self.lower(g, rest, budget)?;
            let normal = if p == 1000 {
                0
            } else {
                self.lower(n, rest, budget)?
            };
            best = best.min(UNIT + mix(p, great, normal));
        }
        *self.compact.cell(s, u[1], u[2], budget)? = best;
        Ok(best)
    }
}

// Only blue is unlimited. Purple and yellow keys count actual uses since
// the root, never the difference between two capped inventories.
struct Projection<const N: usize> {
    blue: u64,
    fees: [u64; N],
    cells: Grid<[u64; N]>,
}

impl<const N: usize> Projection<N> {
    fn lower(
        &mut self,
        s: usize,
        spent: Units,
        prices: &Prices,
        budget: &Budget,
    ) -> Result<[u64; N]> {
        if s == TERMINAL {
            return Ok([0; N]);
        }
        let saved = *self.cells.cell(s, spent[1], spent[2], budget)?;
        if saved[0] != u64::MAX {
            return Ok(saved);
        }
        // Within a block blue advances by two without changing any price.
        // Great successors are constant; each other normal successor advances
        // by the same two until it merges with great or loses all mass.
        let mut actions = [None; 3];
        for (k, action) in actions.iter_mut().enumerate() {
            let mut next = spent;
            let price = if k == 0 {
                self.blue
            } else if let Some(&price) = prices[k].get(spent[k]) {
                next[k] += 1;
                price
            } else {
                continue;
            };
            let [p, g, n] = edge(s, k);
            let great = self.lower(g, next, prices, budget)?;
            if k != 0 && p != 1000 && n != g {
                self.lower(n, next, prices, budget)?;
            }
            *action = Some((price, great, next));
        }
        let mut t = s;
        let mut blue = loop {
            let [_, g, n] = edge(t, 0);
            if n == g {
                break [0; N];
            }
            let saved = *self.cells.cell(n, spent[1], spent[2], budget)?;
            if saved[0] != u64::MAX {
                break saved;
            }
            t = n;
        };
        let row = self.cells.row(spent[1], spent[2]);
        loop {
            budget.tick()?;
            let mut best = [u64::MAX; N];
            for (k, action) in actions.iter().enumerate() {
                let Some((price, great, child)) = *action else {
                    continue;
                };
                let [p, g, n] = edge(t, k);
                let value = if p == 1000 || n == g {
                    great
                } else {
                    let normal = if k == 0 {
                        blue
                    } else {
                        // A reused page need not be accompanied by its suffix.
                        let tail = *self.cells.cell(n, child[1], child[2], budget)?;
                        if tail[0] == u64::MAX {
                            self.lower(n, child, prices, budget)?
                        } else {
                            tail
                        }
                    };
                    std::array::from_fn(|i| mix(p, great[i], normal[i]))
                };
                for i in 0..N {
                    best[i] = best[i].min(price + self.fees[i] + value[i]);
                }
            }
            *self.cells.allocated(row, t) = best;
            if t == s {
                return Ok(best);
            }
            blue = best;
            t -= 2;
        }
    }

    fn mixture(
        &mut self,
        [p, g, n]: Units,
        spent: Units,
        prices: &Prices,
        budget: &Budget,
    ) -> Result<[u64; N]> {
        let a = self.lower(g, spent, prices, budget)?;
        let b = if p == 1000 {
            [0; N]
        } else {
            self.lower(n, spent, prices, budget)?
        };
        Ok(std::array::from_fn(|i| mix(p, a[i], b[i])))
    }
}

pub(crate) struct Cache {
    prices: Prices,
    attempts: Grid<u64>,
    cells: Grid<[u64; 3]>,
}

impl Cache {
    pub(crate) fn bytes(&self) -> usize {
        self.attempts.bytes()
            + self.cells.bytes()
            + self.prices.iter().map(|v| v.capacity() * size_of::<u64>()).sum::<usize>()
    }
}

thread_local! {
    pub(crate) static PREVIOUS: RefCell<Option<Cache>> = const { RefCell::new(None) };
}

pub(crate) struct Bounds {
    witness: fixed_witness::Witness,
    initial: Units,
    prices: Prices,
    fixed: Fixed,
    attempts: Attempts,
    projected: Projection<3>,
    repriced: Vec<Option<Projection<3>>>,
}

impl Bounds {
    pub(crate) fn new(
        initial: Units,
        fixed: [u64; 3],
        dynamic: Prices,
        budget: &Budget,
    ) -> Result<Self> {
        budget.reserve(
            dynamic
                .iter()
                .map(|v| v.capacity() * size_of::<u64>())
                .sum(),
        )?;
        let mut compact = Grid::new(&dynamic, 0, budget)?;
        let mut cells = Grid::new(&dynamic, [u64::MAX; 3], budget)?;
        if let Some(cache) = budget.previous.borrow().as_ref() {
            compact.source = Some(|c| &mut c.attempts);
            // Only the unrepriced projection is retained. It reads one blue
            // price and the complete purple and yellow marginal Q32 vectors.
            if cache.prices[0].first() == dynamic[0].first() && cache.prices[1..] == dynamic[1..] {
                cells.source = Some(|c| &mut c.cells);
            }
        }
        Ok(Self {
            witness: Default::default(),
            initial,
            fixed: Fixed {
                prices: fixed,
                projected: Grid::new(&dynamic, Choice::default(), budget)?,
                refined: HashMap::default(),
            },
            attempts: Attempts { compact },
            projected: Projection {
                blue: dynamic[0].first().copied().unwrap_or(UNIT),
                fees: [UNIT / 32, UNIT / 8, 0],
                cells,
            },
            repriced: Vec::new(),
            prices: dynamic,
        })
    }

    pub(crate) fn retain(self) {
        if self.attempts.compact.page_bytes != 0 || self.projected.cells.page_bytes != 0 {
            PREVIOUS.set(Some(Cache {
                prices: self.prices,
                attempts: self.attempts.compact,
                cells: self.projected.cells,
            }));
        }
    }

    pub(crate) fn fixed_candidates(&mut self, s: usize, u: Units, budget: &Budget) -> Result<u8> {
        if let Some(mask) = self.witness.mask(s, u, self.fixed.prices, budget)? {
            return Ok(mask);
        }
        Ok(self.fixed.value(s, u, budget)?.mask())
    }

    pub(crate) fn min_attempts(
        &mut self,
        s: usize,
        purple: usize,
        yellow: usize,
        budget: &Budget,
    ) -> Result<u64> {
        self.attempts.lower(s, [0, purple, yellow], budget)
    }

    pub(crate) fn excludes(
        &mut self,
        rest: Units,
        edge: [usize; 3],
        max_cost: u64,
        max_attempts: u64,
        budget: &Budget,
    ) -> Result<bool> {
        let [p, g, n] = edge;
        let a = self.min_attempts(g, rest[1], rest[2], budget)?;
        let b = if p == 1000 {
            0
        } else {
            self.min_attempts(n, rest[1], rest[2], budget)?
        };
        let minimum = mix(p, a, b);
        if minimum > max_attempts {
            return Ok(true);
        }
        let spent: Units = std::array::from_fn(|k| self.initial[k] - rest[k]);
        let prices: [u64; 3] =
            std::array::from_fn(|k| self.prices[k].get(spent[k]).copied().unwrap_or(UNIT));
        // Every remaining use costs at least the cheapest current marginal price.
        let cheapest = *prices.iter().min().unwrap();
        if (minimum as u128 * cheapest as u128) / UNIT as u128 > max_cost as u128 {
            return Ok(true);
        }
        // Every ten blue uses certify a higher lower bound on all remaining marginal prices.
        let step = spent[0] / 10;
        let table = if step == 0 {
            &mut self.projected
        } else {
            if self.repriced.len() < step {
                let extra = step - self.repriced.len();
                budget.reserve(extra * size_of::<Option<Projection<3>>>())?;
                self.repriced
                    .try_reserve_exact(extra)
                    .map_err(|_| "managed_payload_ceiling")?;
                self.repriced.resize_with(step, || None);
            }
            let slot = &mut self.repriced[step - 1];
            if slot.is_none() {
                *slot = Some(Projection {
                    blue: self.prices[0].get(step * 10).copied().unwrap_or(UNIT),
                    fees: self.projected.fees,
                    cells: Grid::new(&self.prices, [u64::MAX; 3], budget)?,
                });
            }
            slot.as_mut().unwrap()
        };
        let lower = table.mixture(edge, spent, &self.prices, budget)?;
        // For a feasible continuation C + fee*T <= max_cost + fee*max_attempts.
        // Neither side includes the already forced use.
        let excludes = |bound: u64, fee: u64| {
            let penalty = (fee as u128 * max_attempts as u128).div_ceil(UNIT as u128);
            bound as u128 > max_cost as u128 + penalty
        };
        Ok(lower
            .into_iter()
            .zip(self.projected.fees)
            .any(|(cost, fee)| excludes(cost, fee)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds(prices: Prices, budget: &Budget) -> Bounds {
        let initial = prices.each_ref().map(Vec::len);
        let fixed = prices
            .each_ref()
            .map(|v| v.first().copied().unwrap_or(UNIT));
        Bounds::new(initial, fixed, prices, budget).unwrap()
    }

    #[test]
    fn fixed_tie_survives_flooring_but_not_loss_of_the_second_blue() {
        let budget = Budget::new();
        let mut b = bounds(
            [
                vec![3 * UNIT / 10, 3 * UNIT / 7],
                vec![57 * UNIT / 100],
                vec![],
            ],
            &budget,
        );
        // At SR14:2600, 1.9 blue attempts at 0.30 tie one purple at 0.57.
        assert_eq!(b.fixed_candidates(596, [2, 1, 0], &budget), Ok(3));
        assert_eq!(b.fixed_candidates(596, [1, 1, 0], &budget), Ok(2));
    }

    #[test]
    fn after_a_forced_use_surplus_does_not_change_the_spent_index() {
        let budget = Budget::new();
        let mut b = bounds(
            [vec![], vec![UNIT / 4, UNIT / 3, UNIT / 2], vec![]],
            &budget,
        );
        let e = edge(593, 1);
        // Only a miss (55%) needs a final purple, at 1/3 or 1/2.
        let cost = (55 * UNIT).div_ceil(300);
        let attempts = (55 * UNIT).div_ceil(100);
        assert_eq!(b.excludes([0, 2, 0], e, cost, attempts, &budget), Ok(false));
        assert_eq!(b.excludes([0, 1, 0], e, cost, attempts, &budget), Ok(true));
    }

    #[test]
    fn projected_runs_attain_the_one_step_minimum_even_with_cached_suffixes() -> Result<()> {
        let budget = Budget::new();
        let mut b = bounds(
            [
                vec![UNIT / 8],
                vec![UNIT / 16, UNIT / 5],
                vec![UNIT / 4, UNIT / 3],
            ],
            &budget,
        );
        let table = &mut b.projected;
        for s in [579, 292, 133].into_iter().chain(0..=TERMINAL) {
            for p in 0..=b.prices[1].len() {
                for y in 0..=b.prices[2].len() {
                    let spent = [0, p, y];
                    let cost = table.lower(s, spent, &b.prices, &budget)?;
                    if s == TERMINAL {
                        assert_eq!(cost, [0; 3]);
                        continue;
                    }
                    let mut attained = [false; 3];
                    let children = [[0, p, y], [0, p + 1, y], [0, p, y + 1]];
                    for (k, next) in children.into_iter().enumerate() {
                        let Some(&price) = b.prices[k].get(spent[k]) else {
                            continue;
                        };
                        let tail = table.mixture(edge(s, k), next, &b.prices, &budget)?;
                        for i in 0..3 {
                            let candidate = price + table.fees[i] + tail[i];
                            assert!(cost[i] <= candidate);
                            attained[i] |= cost[i] == candidate;
                        }
                    }
                    assert_eq!(attained, [true; 3], "s={s} spent={spent:?}");
                }
            }
        }
        Ok(())
    }

    #[test]
    fn scarce_yellow_prevents_using_the_unlimited_attempt_minimum() {
        let budget = Budget::new();
        let mut b = bounds(
            [vec![UNIT / 4, UNIT / 3, UNIT / 2], vec![], vec![UNIT / 2]],
            &budget,
        );
        let e = edge(594, 0);
        // After a miss, finishing takes 1.9 expected blues or one yellow.
        let limit = 3 * UNIT / 2;
        assert_eq!(b.excludes([2, 0, 0], e, u64::MAX, limit, &budget), Ok(true));
        assert_eq!(
            b.excludes([2, 0, 1], e, u64::MAX, limit, &budget),
            Ok(false)
        );
    }

    #[test]
    fn fee_certificates_separate_incompatible_cost_and_attempt_limits() {
        let budget = Budget::new();
        let e = edge(594, 0);
        for (purple, cost) in [(UNIT / 16, 36 * UNIT / 1000), (UNIT / 7, 6 * UNIT / 100)] {
            let mut b = bounds(
                [vec![UNIT / 64, UNIT / 63, UNIT / 62], vec![purple], vec![]],
                &budget,
            );
            assert_eq!(
                b.excludes([2, 1, 0], e, cost, 27 * UNIT / 20, &budget),
                Ok(true)
            );
        }
    }

    #[test]
    fn current_blue_price_preserves_an_exact_cost_tie_after_a_miss() {
        let budget = Budget::new();
        let mut b = bounds(
            [vec![5 * UNIT / 23, 5 * UNIT / 18], vec![], vec![]],
            &budget,
        );
        let e = edge(596, 0);
        // The last blue costs 5/18 with probability 9/10.
        let test = |cap, b: &mut Bounds| b.excludes([1, 0, 0], e, cap, UNIT, &budget);
        assert_eq!(test(UNIT / 4, &mut b), Ok(false));
        assert_eq!(test(6 * UNIT / 25, &mut b), Ok(true));
    }

    #[test]
    fn zero_mass_normal_cannot_exclude_an_exact_zero_continuation() {
        let budget = Budget::new();
        let mut b = bounds([vec![], vec![], vec![UNIT / 2]], &budget);
        assert_eq!(b.excludes([0; 3], edge(570, 2), 0, 0, &budget), Ok(false));
    }
}
