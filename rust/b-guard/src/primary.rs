use crate::{game, Budget, Result, Units, Q, TERMINAL};
use num_bigint::BigUint;
use num_traits::{One, Zero};
use std::collections::HashMap;

const ACTIONS: u8 = 7;
const PROVED: u8 = 8;
const NEEDED: u8 = 16;
const WINDOW: usize = 11;
const SWEEP_LIMIT: usize = 24 << 20;
const HEADROOM: usize = 32 << 20;

fn insufficient(s: usize, u: Units) -> bool {
    u.iter().sum::<usize>() < game::min_positive(s)
}

struct Sweep {
    first: usize,
    max: Units,
    volume: usize,
    masks: Vec<u8>,
}

impl Sweep {
    fn index(&self, [b, p, y]: Units) -> usize {
        (b * (self.max[1] + 1) + p) * (self.max[2] + 1) + y
    }

    fn stock(&self, i: usize) -> Units {
        let purple = self.max[2] + 1;
        let blue = (self.max[1] + 1) * purple;
        [i / blue, (i % blue) / purple, i % purple]
    }

    fn tag(&self, s: usize, u: Units) -> u8 {
        if s < self.first || s >= TERMINAL || (0..3).any(|k| u[k] > self.max[k]) {
            return 0;
        }
        self.masks[(s - self.first) * self.volume + self.index(u)]
    }

    fn build(starts: &[usize], initial: Units, budget: &Budget) -> Result<Option<Self>> {
        let first = starts[0];
        // Within one block, the earliest root bounds every kit cap and the depth.
        let max = game::cap(first, initial);
        if max.iter().filter(|&&n| n > 0).count() < 2
            || starts.iter().all(|&s| {
                let u = game::cap(s, initial);
                insufficient(s, u) || game::certain(s, u)
            })
        {
            return Ok(None);
        }
        let layout = size_of::<[usize; TERMINAL]>() + 512;
        if !budget.make_room(layout + HEADROOM) {
            return Ok(None);
        }
        let mut scratch = budget.workspace();
        scratch.add(layout)?;
        let mut rows = [0; TERMINAL];
        let mut slots = WINDOW;
        // Pin every successor that could be overwritten before its predecessor
        // reads it, including ordinary outcomes that cross the grade promotion.
        for s in first..TERMINAL {
            for k in 0..3 {
                let [p, g, n] = game::edge(s, k);
                for t in [g, if p < 1000 { n } else { g }] {
                    if t < TERMINAL && t >= s + WINDOW && rows[t] == 0 {
                        rows[t] = slots;
                        slots += 1;
                    }
                }
            }
        }
        let depth = game::exponent(first, max);
        let volume = max.into_iter().map(|n| n + 1).product::<usize>();
        let fixed = layout + 128 + size_of::<f64>() * (depth + 1);
        let per_stock = TERMINAL - first + size_of::<f64>() * slots;
        if volume > (SWEEP_LIMIT - fixed) / per_stock {
            return Ok(None);
        }
        let count = (TERMINAL - first) * volume;
        let retained = count + 128;
        let floats = slots * volume + depth + 1;
        let payload = retained + size_of::<f64>() * floats;
        if !budget.make_room(payload + HEADROOM) {
            return Ok(None);
        }
        scratch.add(payload)?;
        let mut masks = Vec::new();
        let mut floating = Vec::new();
        if masks.try_reserve_exact(count).is_err() || floating.try_reserve_exact(floats).is_err() {
            return Ok(None);
        }
        masks.resize(count, 0);
        floating.resize(floats, 0.0_f64);
        let (values, quantum) = floating.split_at_mut(slots * volume);
        quantum[0] = 1.0;
        for e in 1..=depth {
            quantum[e] = (quantum[e - 1] / 1000.0).next_down().max(0.0);
        }
        for (s, row) in rows.iter_mut().enumerate().skip(first) {
            *row = if *row == 0 { s % WINDOW } else { *row } * volume;
        }
        let mut sweep = Self {
            first,
            max,
            volume,
            masks,
        };
        sweep.mark(starts, budget)?;
        sweep.solve(&rows, values, quantum, budget)?;
        budget.check()?;
        // Only masks outlive the sweep; all reservations are temporary on error.
        scratch.remove(retained);
        budget.reserve(retained)?;
        Ok(Some(sweep))
    }

    fn mark_needed(&mut self, s: usize, u: Units) {
        if s < TERMINAL {
            let j = (s - self.first) * self.volume + self.index(game::cap(s, u));
            self.masks[j] = NEEDED;
        }
    }

    fn mark(&mut self, starts: &[usize], budget: &Budget) -> Result<()> {
        for &s in starts {
            self.mark_needed(s, self.max);
        }
        for s in self.first..TERMINAL {
            let base = (s - self.first) * self.volume;
            for i in 0..self.volume {
                if i % 1024 == 0 {
                    budget.check()?;
                }
                if self.masks[base + i] != NEEDED {
                    continue;
                }
                let u = self.stock(i);
                if insufficient(s, u) {
                    self.masks[base + i] = PROVED;
                } else if game::certain(s, u) {
                    self.masks[base + i] = PROVED | game::certain_mask(s, u);
                } else {
                    for k in 0..3 {
                        if u[k] == 0 {
                            continue;
                        }
                        let [p, g, n] = game::edge(s, k);
                        let mut rem = u;
                        rem[k] -= 1;
                        self.mark_needed(g, rem);
                        if p < 1000 && n != g {
                            self.mark_needed(n, rem);
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn solve(
        &mut self,
        rows: &[usize],
        values: &mut [f64],
        quantum: &[f64],
        budget: &Budget,
    ) -> Result<()> {
        for s in (self.first..TERMINAL).rev() {
            let base = (s - self.first) * self.volume;
            for i in 0..self.volume {
                if i % 1024 == 0 {
                    budget.check()?;
                }
                let tag = self.masks[base + i];
                if tag == 0 {
                    continue;
                }
                let dest = rows[s] + i;
                if tag != NEEDED {
                    values[dest] = if tag == PROVED { 1.0 } else { 0.0 };
                    continue;
                }
                let u = self.stock(i);
                let e = game::exponent(s, u);
                // At most four roundings per positive weighted sum; taking a
                // minimum is nonexpansive. MIN_POSITIVE covers subnormal ulps.
                let radius = (e + 1) as f64 * (8.0 * f64::EPSILON);
                let mut bounds = [(f64::INFINITY, 0.0); 3];
                let mut best = 1.0_f64;
                let mut upper = f64::INFINITY;
                for k in 0..3 {
                    if u[k] == 0 {
                        continue;
                    }
                    let [p, g, n] = game::edge(s, k);
                    let mut rem = u;
                    rem[k] -= 1;
                    let failure = |t: usize| {
                        if t == TERMINAL {
                            0.0
                        } else {
                            values[rows[t] + self.index(game::cap(t, rem))]
                        }
                    };
                    let v = if p == 1000 || g == n {
                        failure(g)
                    } else {
                        (p as f64 * failure(g) + (1000 - p) as f64 * failure(n)) / 1000.0
                    };
                    let err = radius * (v + f64::MIN_POSITIVE);
                    let hi = (v + err).next_up();
                    bounds[k] = ((v - err).next_down().max(0.0), hi);
                    upper = upper.min(hi);
                    best = best.min(v);
                }
                values[dest] = best;
                let mut mask = 0_u8;
                let mut low = f64::INFINITY;
                let mut high = 0.0_f64;
                for (k, (lo, hi)) in bounds.into_iter().enumerate() {
                    if lo <= upper {
                        mask |= 1 << k;
                        low = low.min(lo);
                        high = high.max(hi);
                    }
                }
                // Distinct exact failures are at least 1000^-e apart.
                if mask.count_ones() == 1
                    || (quantum[e] > 0.0 && (high - low).next_up() < quantum[e])
                {
                    mask |= PROVED;
                }
                self.masks[base + i] = mask;
            }
        }
        Ok(())
    }
}

#[derive(Clone)]
struct Row {
    p: BigUint,
    exponent: usize,
    mask: u8,
}

#[derive(Default)]
pub(crate) struct Primary {
    sweep: Option<Sweep>,
    memo: HashMap<(usize, Units), Row>,
}

impl Primary {
    #[cfg(test)]
    pub(crate) fn new(s: usize, u: Units, budget: &Budget) -> Result<Self> {
        Self::from_starts(&[s], u, budget)
    }

    #[cfg(all(feature = "grid", test))]
    pub(crate) fn for_grid(starts: &[usize], initial: Units, budget: &Budget) -> Result<Self> {
        Self::from_starts(starts, initial, budget)
    }

    pub(crate) fn from_starts(starts: &[usize], initial: Units, budget: &Budget) -> Result<Self> {
        budget.check()?;
        Ok(Self {
            sweep: Sweep::build(starts, initial, budget)?,
            memo: HashMap::new(),
        })
    }

    fn tag(&self, s: usize, u: Units) -> u8 {
        self.sweep.as_ref().map_or(0, |sweep| sweep.tag(s, u))
    }

    pub(crate) fn mask(&mut self, s: usize, u: Units, budget: &Budget) -> Result<u8> {
        if s == TERMINAL {
            return Ok(0);
        }
        let u = game::cap(s, u);
        let tag = self.tag(s, u);
        if tag & PROVED != 0 {
            budget.tick()?;
            return Ok(tag & ACTIONS);
        }
        Ok(self.exact(s, u, budget)?.mask)
    }

    pub(crate) fn success(&mut self, s: usize, u: Units, budget: &Budget) -> Result<Q> {
        let row = self.exact(s, u, budget)?;
        Ok(Q::new(
            row.p.into(),
            budget.power(row.exponent).clone().into(),
        ))
    }

    fn exact(&mut self, s: usize, u: Units, budget: &Budget) -> Result<Row> {
        budget.tick()?;
        if s == TERMINAL {
            return Ok(Row {
                p: BigUint::one(),
                exponent: 0,
                mask: 0,
            });
        }
        let u = game::cap(s, u);
        if insufficient(s, u) {
            return Ok(Row {
                p: BigUint::zero(),
                exponent: 0,
                mask: 0,
            });
        }
        if game::certain(s, u) {
            return Ok(Row {
                p: BigUint::one(),
                exponent: 0,
                mask: game::certain_mask(s, u),
            });
        }
        if let Some(row) = self.memo.get(&(s, u)) {
            return Ok(row.clone());
        }
        let tag = self.tag(s, u);
        let candidates = if tag == 0 {
            ACTIONS
        } else if tag & PROVED != 0 {
            // One representative determines the numerator, not the full tie mask.
            tag & tag.wrapping_neg()
        } else {
            tag
        };
        let exponent = game::exponent(s, u);
        let mut scratch = budget.workspace();
        let bits = 10 * exponent + 1;
        scratch.add(192 + 8 * (24 + bits.div_ceil(8)))?;
        let mut best = BigUint::zero();
        let mut mask = 0;
        for k in 0..3 {
            if u[k] == 0 || candidates & (1 << k) == 0 {
                continue;
            }
            let [p, g, n] = game::edge(s, k);
            let mut rem = u;
            rem[k] -= 1;
            let great = self.exact(g, rem, budget)?;
            let mut value = great.p * budget.power(exponent - 1 - great.exponent) * p;
            if p < 1000 {
                let normal = self.exact(n, rem, budget)?;
                value += normal.p * budget.power(exponent - 1 - normal.exponent) * (1000 - p);
            }
            if value > best {
                best = value;
                mask = 1 << k;
            } else if value == best && !best.is_zero() {
                mask |= 1 << k;
            }
        }
        if tag & PROVED != 0 && !best.is_zero() {
            mask = tag & ACTIONS;
        }
        let row = Row {
            p: best,
            exponent,
            mask,
        };
        budget.memo(80 + row.p.bits().div_ceil(8) as usize)?;
        self.memo
            .try_reserve(1)
            .map_err(|_| "managed_payload_ceiling")?;
        self.memo.insert((s, u), row.clone());
        Ok(row)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "grid")]
    #[test]
    fn grid_proves_full_stock_masks_across_sr11_and_the_final_cap() -> Result<()> {
        let budget = Budget::new();
        let u = [2, 1, 0];
        let mut primary = Primary::for_grid(&[478, 480, 599], u, &budget)?;
        // At 478 either normal reaches SR11, so save purple for its larger rate increase.
        // At 480 every order ties; at 599 either kit finishes immediately.
        for (s, failure, mask) in [
            (478, 988 * 978 * 901, 0b001),
            (480, 978 * 978 * 901, 0b011),
            (599, 0, 0b011),
        ] {
            let entries = budget.entries.get();
            assert_eq!(primary.mask(s, u, &budget)?, mask);
            assert_eq!(budget.entries.get(), entries);
            let expected = Q::new((1_000_000_000 - failure).into(), 1_000_000_000.into());
            assert_eq!(primary.success(s, u, &budget)?, expected);
        }
        Ok(())
    }

    #[test]
    fn success_preserves_every_tied_first_kit() -> Result<()> {
        let budget = Budget::new();
        let u = [1, 1, 1];
        let mut primary = Primary::new(450, u, &budget)?;
        // All normal outcomes stay in SR10, so order cannot change the failure product.
        let failure = 988 * 946 * 850;
        let expected = Q::new((1_000_000_000 - failure).into(), 1_000_000_000.into());
        assert_eq!(primary.success(450, u, &budget)?, expected);
        assert_eq!(primary.mask(450, u, &budget)?, 0b111);
        Ok(())
    }

    #[test]
    fn resolves_overlapping_actions_across_promotion() -> Result<()> {
        let budget = Budget::new();
        let u = [1, 1, 3];
        let mut primary = Primary::new(0, u, &budget)?;
        // Five greats are required. 176*500 = 550*160; yellow wins the last three gates.
        assert_eq!(primary.mask(0, u, &budget)?, 0b011);
        assert_eq!(
            primary.success(0, u, &budget)?,
            Q::new(264.into(), 100_000.into())
        );
        Ok(())
    }

    #[test]
    fn exact_fallback_prefers_blue_before_crossing_into_sr11() -> Result<()> {
        let budget = Budget::until(f64::INFINITY, 1 << 20);
        let u = [1, 1, 0];
        let mut primary = Primary::new(478, u, &budget)?;
        assert_eq!(primary.mask(478, u, &budget)?, 0b001);
        assert_eq!(
            primary.success(478, u, &budget)?,
            Q::new(109_812.into(), 1_000_000.into())
        );
        Ok(())
    }
}
