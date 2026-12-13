use crate::{
    bounds::Bounds,
    game::{certain, certain_mask, edge, exponent, CAPS},
    primary::Primary,
    Budget, Model, Prices, Result, Units, TERMINAL,
};
use num_bigint::BigUint;
use num_traits::Zero;
use std::{cmp::Ordering, collections::HashMap};

mod rank_table;
mod stripe;

#[derive(Clone)]
pub(crate) struct Row {
    pub(crate) e: usize,
    pub(crate) lower: BigUint,
    pub(crate) attempts: BigUint,
    pub(crate) risk: BigUint,
    pub(crate) kit: Option<usize>,
    pub(crate) mask: u8,
}

impl Row {
    fn stop() -> Self {
        Self {
            e: 0,
            lower: BigUint::zero(),
            attempts: BigUint::zero(),
            risk: BigUint::zero(),
            kit: None,
            mask: 0,
        }
    }
}

// Even before dividing by 1000, 225 attempts or one unit of risk fit in u64.
const PAGE: u64 = 1 << 32;
const ATTEMPT: u64 = 1 << 45;
const RISK: u64 = 1 << 54;

const _: () = {
    let mut s = 0;
    while s <= TERMINAL {
        assert!(CAPS[s][0] as u128 * ATTEMPT as u128 * 1000 <= u64::MAX as u128);
        assert!(CAPS[s][0] as u128 * (PAGE as u128) < (1u128 << 40));
        assert!(CAPS[s][0] as u128 * (ATTEMPT as u128) < (1u128 << 53));
        s += 1;
    }
    assert!(RISK as u128 * 1000 <= u64::MAX as u128);
    assert!(crate::MAX_STOCK / 10 < 1 << 14);
};

fn weighted(p: usize, great: u64, normal: u64) -> u64 {
    p as u64 * great + (1000 - p) as u64 * normal
}

fn risk_sum(p: usize, great: u64, normal: u64) -> u64 {
    (p as u128 * great as u128 + (1000 - p) as u128 * normal as u128) as u64
}

// One downward rounding each for price and transition, one upward rounding
// for T and D. At depth e, cost is short by <= 2e ticks and T,D high by <= e.
#[derive(Clone, Copy, Default)]
struct Plan {
    cost: u64,
    attempts: u64,
    risk: u64,
    mask: u8,
    floor: u16,
    upper: u16,
}

impl Plan {
    fn kit(self) -> usize {
        self.mask.trailing_zeros() as usize
    }
}

type Key = [u16; 4];

pub(crate) struct Policy {
    initial: Units,
    prices: Prices,
    primary: Primary,
    bounds: Bounds,
    rows: HashMap<Key, Row>,
    table: rank_table::Table,
    stripe: Option<stripe::Stripe>,
}

impl Policy {
    pub(crate) fn new(initial: Units, prices: Prices, primary: Primary, bounds: Bounds) -> Self {
        Self {
            initial,
            prices,
            primary,
            bounds,
            rows: HashMap::new(),
            table: rank_table::Table::default(),
            stripe: None,
        }
    }

    #[cfg(all(feature = "grid", any(target_arch = "wasm32", test)))]
    pub(super) fn root_success(&mut self, start: usize, budget: &Budget) -> Result<crate::Q> {
        self.primary.success(start, self.initial, budget)
    }

    fn key(&self, s: usize, u: Units, model: Model) -> Key {
        // A single spare beyond the longest path distinguishes depletion.
        // Dynamic prices instead distinguish every actual use.
        let [b, p, y]: Units = std::array::from_fn(|k| match model {
            Model::A0 => u[k].min(CAPS[s][k] + 1),
            Model::Guard => self.initial[k] - u[k],
        });
        let id = if model == Model::Guard {
            s + TERMINAL
        } else {
            s
        };
        [id as u16, b as u16, p as u16, y as u16]
    }

    pub(crate) fn retain_bounds(self) {
        self.bounds.retain();
    }

    pub(super) fn action(
        &mut self,
        s: usize,
        u: Units,
        model: Model,
        budget: &Budget,
    ) -> Result<(Option<usize>, u8)> {
        if s != TERMINAL {
            if let Some(stripe) = &self.stripe {
                let mask = stripe.mask(s, u, model)?;
                return Ok((Some(mask.trailing_zeros() as usize), mask));
            }
            if let Some(row) = self.rows.get(&self.key(s, u, model)) {
                return Ok((row.kit, row.mask));
            }
        }
        let row = self.value(s, u, model, budget)?;
        Ok((row.kit, row.mask))
    }

    pub(crate) fn value(
        &mut self,
        s: usize,
        u: Units,
        model: Model,
        budget: &Budget,
    ) -> Result<Row> {
        if s == TERMINAL {
            return Ok(Row::stop());
        }
        let key = self.key(s, u, model);
        if let Some(row) = self.rows.get(&key) {
            return Ok(row.clone());
        }
        budget.tick()?;
        let mask = if let Some(stripe) = &self.stripe {
            stripe.mask(s, u, model)?
        } else {
            self.rank(s, u, model, budget)?.mask
        };
        let mut row = if mask == 0 {
            Row::stop()
        } else {
            self.forced(s, u, model, mask.trailing_zeros() as usize, budget)?
        };
        row.mask = mask;
        let bytes: usize = [&row.lower, &row.attempts, &row.risk]
            .into_iter()
            .map(|n| n.bits().div_ceil(8) as usize)
            .sum();
        budget.memo(size_of::<(Key, Row)>() + bytes)?;
        self.rows
            .try_reserve(1)
            .map_err(|_| "managed_payload_ceiling")?;
        self.rows.insert(key, row.clone());
        Ok(row)
    }

    fn forced(
        &mut self,
        s: usize,
        u: Units,
        model: Model,
        k: usize,
        budget: &Budget,
    ) -> Result<Row> {
        let e = exponent(s, u);
        let unit = budget.power(e);
        let mut scratch = budget.workspace();
        scratch.add(12 * (size_of::<BigUint>() + unit.bits().div_ceil(8) as usize + 10))?;
        let mut rest = u;
        rest[k] -= 1;
        let mut row = Row {
            e,
            lower: unit * self.prices.floor(model, u, k),
            attempts: unit.clone(),
            risk: if rest[k] == 0 {
                unit.clone()
            } else {
                BigUint::zero()
            },
            kit: Some(k),
            mask: 1 << k,
        };
        let [p, g, n] = edge(s, k);
        for (child, per) in [(g, p), (n, 1000 - p)] {
            if per == 0 || child == TERMINAL {
                continue;
            }
            let part = self.value(child, rest, model, budget)?;
            let weight = budget.power(e - 1 - part.e) * per;
            row.lower += part.lower * &weight;
            row.attempts += part.attempts * &weight;
            if rest[k] != 0 {
                row.risk += part.risk * weight;
            }
        }
        Ok(row)
    }

    fn compare(
        &mut self,
        s: usize,
        u: Units,
        model: Model,
        first: usize,
        second: usize,
        budget: &Budget,
    ) -> Result<Ordering> {
        let a = self.forced(s, u, model, first, budget)?;
        let b = self.forced(s, u, model, second, budget)?;
        if &a.lower + &a.attempts < b.lower {
            return Ok(Ordering::Less);
        }
        if &b.lower + &b.attempts < a.lower {
            return Ok(Ordering::Greater);
        }
        let cost = self
            .prices
            .compare(s, u, model, first, second, budget, |id, left| {
                self.rows
                    .get(&self.key(id, left, model))
                    .map(|row| row.kit)
                    .ok_or("missing_policy_row")
            })?;
        Ok(cost
            .then_with(|| a.attempts.cmp(&b.attempts))
            .then_with(|| a.risk.cmp(&b.risk)))
    }

    // Close admission checks need only T and D, not permanent exact cost rows.
    fn resources(
        &mut self,
        s: usize,
        mut u: Units,
        model: Model,
        k: usize,
        mass: &BigUint,
        budget: &Budget,
    ) -> Result<[BigUint; 2]> {
        budget.tick()?;
        u[k] -= 1;
        let mut attempts = mass.clone();
        let mut risk = if u[k] == 0 {
            mass.clone()
        } else {
            BigUint::zero()
        };
        let [p, g, n] = edge(s, k);
        let per = if g == n { 1000 } else { p };
        for (child, w) in [(g, per), (n, 1000 - per)] {
            if child == TERMINAL || w == 0 {
                continue;
            }
            let kit = if let Some(stripe) = &self.stripe {
                Some(stripe.mask(child, u, model)?.trailing_zeros() as usize)
            } else if let Some(row) = self.rows.get(&self.key(child, u, model)) {
                row.kit
            } else {
                let plan = self.rank(child, u, model, budget)?;
                (plan.mask != 0).then(|| plan.kit())
            };
            let Some(kit) = kit else { continue };
            let portion = if w == 1000 {
                mass.clone()
            } else {
                (mass / 1000u32) * w
            };
            let [a, d] = self.resources(child, u, model, kit, &portion, budget)?;
            attempts += a;
            if u[k] != 0 {
                risk += d;
            }
        }
        Ok([attempts, risk])
    }

    fn admissible(
        &mut self,
        s: usize,
        u: Units,
        plan: Plan,
        base: Plan,
        budget: &Budget,
    ) -> Result<bool> {
        let e = exponent(s, u) as u64;
        if plan.attempts > base.attempts + e || plan.risk > base.risk + e {
            return Ok(false);
        }
        let t_ok = plan.attempts == ATTEMPT || plan.attempts + e <= base.attempts;
        let d_ok = plan.risk == 0 || u[base.kit()] == 1 || plan.risk + e <= base.risk;
        if t_ok && d_ok {
            return Ok(true);
        }
        let unit = budget.power(e as usize);
        let mut scratch = budget.workspace();
        scratch.add(
            (3 * e as usize + 6) * (size_of::<BigUint>() + unit.bits().div_ceil(8) as usize + 1),
        )?;
        let [a, d] = self.resources(s, u, Model::A0, base.kit(), unit, budget)?;
        let [t, r] = self.resources(s, u, Model::Guard, plan.kit(), unit, budget)?;
        Ok(t <= a && r <= d)
    }

    fn rank(&mut self, s: usize, u: Units, model: Model, budget: &Budget) -> Result<Plan> {
        if s == TERMINAL {
            return Ok(Plan::default());
        }
        let key = self.key(s, u, model);
        let blue = u[0] as u16;
        if let Some(plan) = self.table.find(key, blue) {
            return Ok(plan);
        }
        budget.tick()?;
        let mut mask = certain_mask(s, u);
        let guaranteed = mask != 0;
        if !guaranteed {
            mask = self.primary.mask(s, u, budget)?;
        }
        if mask == 0 {
            return Ok(Plan::default());
        }
        let mut base = None;
        if mask.count_ones() > 1 {
            if model == Model::Guard {
                base = Some(self.rank(s, u, Model::A0, budget)?);
            } else if guaranteed {
                mask &= self.bounds.fixed_candidates(s, u, budget)?;
            }
        }
        let depth = exponent(s, u) as u64;
        let gap = depth * 2;
        let mut best: Option<Plan> = None;
        // At P=1 reducing blue cannot improve a discarded fixed-price action.
        // Guard additionally preserves A0 and every inspected continuation;
        // a blue incumbent would itself reprice and forbids this reuse.
        let mut floor = if guaranteed {
            base.map_or(0, |x| x.floor)
        } else {
            blue
        };
        let start = base.map_or(0, Plan::kit);
        for i in 0..3 {
            let k = (start + i) % 3;
            if mask & (1 << k) == 0 {
                continue;
            }
            let [p, g, n] = edge(s, k);
            let mut rest = u;
            rest[k] -= 1;
            let price = self.prices.floor(model, u, k) >> 32;
            // The fixed winner with guarded children is feasible by induction.
            let ceiling = if let (Some(limit), Some(current)) = (base, best) {
                if (rest[k] == 0 && limit.risk < RISK) || price > current.cost + gap {
                    continue;
                }
                let cost = current.cost + gap - price;
                let attempts = (limit.attempts - ATTEMPT).div_ceil(ATTEMPT / PAGE);
                if guaranteed {
                    if limit.risk == 0 {
                        let available = rest.map(|x| x.saturating_sub(1));
                        if !certain(if p == 1000 { g } else { n }, available) {
                            continue;
                        }
                    }
                    if self
                        .bounds
                        .excludes(rest, [p, g, n], cost, attempts, budget)?
                    {
                        continue;
                    }
                }
                Some((cost, attempts, limit.risk))
            } else {
                None
            };
            let used = u16::from(k == 0);
            let great = self.rank(g, rest, model, budget)?;
            if model == Model::Guard {
                floor = floor.max(great.floor + used);
            }
            if let Some((cost, attempts, risk)) = ceiling {
                let t = p as u64 * (great.attempts.saturating_sub(depth) / (ATTEMPT / PAGE));
                let c = p as u64 * great.cost;
                if p as u128 * great.risk.saturating_sub(depth) as u128 > 1000 * risk as u128
                    || t > 1000 * attempts
                    || c > 1000 * cost
                {
                    continue;
                }
                // The actual great continuation tightens the remaining
                // ceilings for the normal branch alone.
                let q = (1000 - p) as u64;
                if guaranteed
                    && q != 0
                    && g != TERMINAL
                    && g != n
                    && self.bounds.excludes(
                        rest,
                        [1000, n, n],
                        (1000 * cost - c).div_ceil(q),
                        (1000 * attempts - t).div_ceil(q),
                        budget,
                    )?
                {
                    continue;
                }
            }
            let normal = if p == 1000 || g == n {
                great
            } else {
                self.rank(n, rest, model, budget)?
            };
            if model == Model::Guard {
                floor = floor.max(normal.floor + used);
            }
            let mut candidate = Plan {
                cost: price + weighted(p, great.cost, normal.cost) / 1000,
                attempts: ATTEMPT + weighted(p, great.attempts, normal.attempts).div_ceil(1000),
                risk: if rest[k] == 0 {
                    RISK
                } else {
                    risk_sum(p, great.risk, normal.risk).div_ceil(1000)
                },
                mask: 1 << k,
                floor: 0,
                upper: blue,
            };
            if let Some(current) = best {
                if candidate.cost > current.cost + gap {
                    continue;
                }
                if let Some(limit) = base {
                    if !self.admissible(s, u, candidate, limit, budget)? {
                        continue;
                    }
                }
                if candidate.cost + gap >= current.cost {
                    match self.compare(s, u, model, k, current.kit(), budget)? {
                        Ordering::Greater => continue,
                        Ordering::Equal => {
                            floor = blue;
                            let ties = candidate.mask | current.mask;
                            if current.kit() < k {
                                candidate = current;
                            }
                            candidate.mask = ties;
                        }
                        Ordering::Less => {}
                    }
                }
            }
            if model == Model::Guard && k == 0 {
                floor = blue;
            } else if model == Model::A0 && guaranteed && candidate.mask.count_ones() == 1 {
                floor = (great.floor.max(normal.floor) + used)
                    .max(2 * used)
                    .min(blue);
            }
            best = Some(candidate);
        }
        let mut winner = best.ok_or("no_feasible_guard_action")?;
        winner.floor = floor;
        self.table.save(key, winner, self.initial, budget)?;
        Ok(winner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{budget::MANAGED, Q};
    use num_traits::One;

    #[test]
    fn interior_rankings_leave_room_for_exact_replay_under_pressure() -> Result<()> {
        let budget = Budget::new();
        let stock = [2250, 0, 0];
        let initial = [225, 0, 0];
        let rates = std::array::from_fn(|_| Q::one());
        let prices = Prices::new(stock, stock, &rates, &budget)?;
        let bounds = prices.bounds(&budget)?;
        let primary = Primary::new(150, initial, &budget)?;
        let mut policy = Policy::new(initial, prices, primary, bounds);
        budget.reserve(MANAGED - budget.peak.get() - 4096)?;
        let s = crate::game::encode("SR", 14, 2800)?;
        for blue in 1..=225 {
            policy.rank(s, [blue, 0, 0], Model::Guard, &budget)?;
        }
        for (blue, depleted) in [(1, true), (2, false)] {
            let row = policy.value(s, [blue, 0, 0], Model::Guard, &budget)?;
            assert_eq!(row.kit, Some(0));
            assert_eq!(row.mask, 1);
            assert_eq!(&row.attempts, budget.power(row.e));
            assert_eq!(row.risk.is_zero(), !depleted);
        }
        Ok(())
    }
}
