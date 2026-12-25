use crate::{
    bounds::Bounds,
    game::{certain, certain_mask, edge, exponent, CAPS},
    primary::Primary,
    Budget, Decision, Model, Prices, Result, Units, TERMINAL,
};
use num_bigint::BigUint;
use num_traits::Zero;
use std::{cmp::Ordering, collections::HashMap};

mod checkpoint;
mod rank_table;

#[derive(Clone)]
pub(crate) struct Row {
    pub(crate) e: usize,
    pub(crate) attempts: BigUint,
    pub(crate) risk: BigUint,
    pub(crate) kit: Option<usize>,
    pub(crate) mask: u8,
}

impl Row {
    fn stop() -> Self {
        Self {
            e: 0,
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

// One downward rounding each for price and transition, one upward rounding
// for T and D. At depth e, cost is short by <= 2e ticks and T,D high by <= e.
#[derive(Clone, Copy, Default)]
struct Plan {
    cost: u64,
    attempts: u64,
    risk: u64,
    mask: u8,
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
    bounds: Option<Bounds>,
    rows: HashMap<Key, Row>,
    table: Option<rank_table::Table>,
    checkpoint: Option<checkpoint::Checkpoint>,
}

impl Policy {
    pub(crate) fn new(
        starts: &[usize],
        initial: Units,
        prices: Prices,
        model: Model,
        limit: usize,
        budget: &Budget,
    ) -> Result<Self> {
        let table = rank_table::Table::new(starts[0], initial, budget)?;
        let (primary, bounds, checkpoint) = if table.is_some() {
            (
                Primary::from_starts(starts, initial, budget)?,
                Some(prices.bounds(budget)?),
                None,
            )
        } else {
            budget.discard_previous();
            let cp = checkpoint::Checkpoint::new(starts, initial, &prices, model, limit, budget)?;
            (Primary::default(), None, Some(cp))
        };
        Ok(Self {
            initial,
            prices,
            primary,
            bounds,
            rows: HashMap::new(),
            table,
            checkpoint,
        })
    }

    pub(crate) fn decide(
        &mut self,
        start: usize,
        model: Model,
        limit: usize,
        budget: &Budget,
    ) -> Result<Decision> {
        if let Some(cp) = &self.checkpoint {
            return cp.decide(start, limit, budget);
        }
        let optimum = self.primary.success(start, self.initial, budget)?;
        crate::replay::decide(self, start, self.initial, model, limit, &optimum, budget)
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
        if let Some(bounds) = self.bounds {
            bounds.retain();
        }
    }

    pub(super) fn action(
        &mut self,
        s: usize,
        u: Units,
        model: Model,
        budget: &Budget,
    ) -> Result<(Option<usize>, u8)> {
        if s != TERMINAL {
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
        let mask = self.rank(s, u, model, budget)?.mask;
        let mut row = if mask == 0 {
            Row::stop()
        } else {
            self.forced(s, u, model, mask.trailing_zeros() as usize, budget)?
        };
        row.mask = mask;
        let bytes: usize = [&row.attempts, &row.risk]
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
        let p = if g == n { 1000 } else { p };
        for (child, per) in [(g, p), (n, 1000 - p)] {
            if per == 0 || child == TERMINAL {
                continue;
            }
            let part = self.value(child, rest, model, budget)?;
            let weight = budget.power(e - 1 - part.e) * per;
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
        let [cost, attempts, risk] =
            self.prices
                .compare(s, u, model, first, second, budget, |id, left| {
                    let key = self.key(id, left, model);
                    let mask = self.table.as_ref().unwrap().get(key).mask;
                    Ok((mask != 0).then(|| mask.trailing_zeros() as usize))
                })?;
        Ok(cost.then(attempts).then(risk))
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
        if plan.attempts > base.attempts + e
            || plan.risk > base.risk + e
            || (base.risk == 0 && plan.risk != 0)
        {
            return Ok(false);
        }
        let t_ok = plan.attempts == ATTEMPT || plan.attempts + e <= base.attempts;
        let d_ok = plan.risk == 0 || u[base.kit()] == 1 || plan.risk + e <= base.risk;
        if t_ok && d_ok {
            return Ok(true);
        }
        let a = self.forced(s, u, Model::A0, base.kit(), budget)?;
        let v = self.forced(s, u, Model::Guard, plan.kit(), budget)?;
        Ok(v.attempts <= a.attempts && v.risk <= a.risk)
    }

    fn rank(&mut self, s: usize, u: Units, model: Model, budget: &Budget) -> Result<Plan> {
        if s == TERMINAL {
            return Ok(Plan::default());
        }
        let key = self.key(s, u, model);
        let plan = self.table.as_ref().unwrap().get(key);
        if plan.mask != 0 {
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
                mask &= self
                    .bounds
                    .as_mut()
                    .unwrap()
                    .fixed_candidates(s, u, budget)?;
            }
        }
        let depth = exponent(s, u) as u64;
        let gap = depth * 2;
        let mut best: Option<Plan> = None;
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
                    if self.bounds.as_mut().unwrap().excludes(
                        rest,
                        [p, g, n],
                        cost,
                        attempts,
                        budget,
                    )? {
                        continue;
                    }
                }
                Some((cost, attempts, limit.risk))
            } else {
                None
            };
            let great = self.rank(g, rest, model, budget)?;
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
                    && self.bounds.as_mut().unwrap().excludes(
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
            let mut candidate = Plan {
                cost: price + weighted(p, great.cost, normal.cost) / 1000,
                attempts: ATTEMPT + weighted(p, great.attempts, normal.attempts).div_ceil(1000),
                risk: if rest[k] == 0 {
                    RISK
                } else {
                    weighted(p, great.risk, normal.risk).div_ceil(1000)
                },
                mask: 1 << k,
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
            best = Some(candidate);
        }
        let winner = best.ok_or("no_feasible_guard_action")?;
        self.table.as_mut().unwrap().save(key, winner);
        Ok(winner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{budget::MANAGED, Q};
    use num_traits::One;

    #[test]
    fn block_sweep_matches_individual_rankings_across_promotion_and_ties() -> Result<()> {
        for (stock, basis) in [
            ([39, 21, 18], [54, 30, 21]),
            ([55, 0, 44], [64, 0, 64]),
            ([20, 20, 20], [20, 20, 20]),
        ] {
            let rates = std::array::from_fn(|_| Q::one());
            let initial = stock.map(|n| n / 10);
            for block in [0, 50, 100, 150, 300, 450] {
                let width = if block < 150 { 10 } else { 30 };
                let starts = [1, 2, 3, 4, 5].map(|i| block + i * width - 1);
                let budget = Budget::new();
                for model in [Model::A0, Model::Guard] {
                    let prices_r = Prices::new(stock, basis, &rates, &budget)?;
                    let mut ranked = Policy::new(&starts, initial, prices_r, model, 15, &budget)?;
                    let prices_c = Prices::new(stock, basis, &rates, &budget)?;
                    let cp = checkpoint::Checkpoint::new(
                        &starts, initial, &prices_c, model, 15, &budget,
                    )?;
                    for start in starts {
                        let expected = ranked.decide(start, model, 15, &budget)?;
                        let actual = cp.decide(start, 15, &budget)?;
                        assert_eq!(
                            serde_json::json!(actual),
                            serde_json::json!(expected),
                            "{stock:?}, state {start}, {model:?}"
                        );
                    }
                }
            }
        }
        Ok(())
    }

    #[test]
    fn guard_slack_and_exact_fallback_match_individual_rankings() -> Result<()> {
        // Small enough for the independent rank table, but also exercise the
        // three-colour sweep, changes from A0, and overlapping attempt bounds.
        for (s, stock) in [
            (510, [450, 42, 25]),
            (535, [124, 133, 63]),
            (546, [124, 133, 63]),
            (575, [41, 65, 25]),
        ] {
            let budget = Budget::new();
            let rates = std::array::from_fn(|_| Q::one());
            let initial = stock.map(|n| n / 10);
            let prices = Prices::new(stock, stock, &rates, &budget)?;
            let mut ranked = Policy::new(&[s], initial, prices, Model::Guard, 15, &budget)?;
            assert!(ranked.table.is_some());
            let expected = ranked.decide(s, Model::Guard, 15, &budget)?;
            let prices = Prices::new(stock, stock, &rates, &budget)?;
            let cp = checkpoint::Checkpoint::new(&[s], initial, &prices, Model::Guard, 15, &budget)?;
            let actual = cp.decide(s, 15, &budget)?;
            assert_eq!(
                serde_json::json!(actual),
                serde_json::json!(expected),
                "{stock:?}, state {s}"
            );
        }
        Ok(())
    }

    #[test]
    fn interior_rankings_leave_room_for_exact_replay_under_pressure() -> Result<()> {
        let budget = Budget::new();
        let stock = [2250, 0, 0];
        let initial = [225, 0, 0];
        let rates = std::array::from_fn(|_| Q::one());
        let prices = Prices::new(stock, stock, &rates, &budget)?;
        let mut policy = Policy::new(&[150], initial, prices, Model::Guard, 10, &budget)?;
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
