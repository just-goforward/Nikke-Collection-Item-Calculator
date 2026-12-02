//! Axis 2: exact endpoint solver with STOP contracts, objectives, and legal n_max<=15 batches.
use crate::policy_game::*;
use crate::{wire, Edge, Json, Result, Units, WireQ, Q, TERMINAL};
use num_bigint::BigInt;
use num_traits::{One, Zero};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{cmp::Ordering, collections::HashMap};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum StopPolicy {
    #[default]
    Allowed,
    OnlyWhenNoAction,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Objective {
    Sr15,
    Milestones,
    Target(usize),
}

impl Objective {
    fn target(self) -> usize {
        match self {
            Self::Target(sid) => sid,
            _ => TERMINAL,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BatchCap {
    Cap10,
    NMax,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Endpoint {
    pub(crate) p15: Q,
    pub(crate) p10: Q,
    pub(crate) p5: Q,
    pub(crate) p_target: Q,
    pub(crate) b: Q,
    pub(crate) c: Q,
    pub(crate) consumed: [Q; 3],
    pub(crate) wasted_exp: Q,
    pub(crate) mask: u8,
}

// Numerator order: p15, p10, p5, pTarget, burden, pieces, pieces by kit, waste.
type Numerators = [BigInt; 10];

// At most 16K retained rows across the two tables. The live-heap check also
// covers wide rational prices and the ABI's lower, host-adjusted ceiling.
const fn table_limit() -> usize { 8192 }

fn check_headroom(price_bytes: usize) -> Result<()> {
    #[cfg(any(test, target_arch = "wasm32"))]
    if !crate::allocation::can_admit((2usize << 20).saturating_add(price_bytes.saturating_mul(32))) {
        return Err("managed_payload_ceiling");
    }
    #[cfg(not(any(test, target_arch = "wasm32")))]
    let _ = price_bytes;
    Ok(())
}

fn reserve_row<T>(memo: &mut HashMap<(usize, Units), T>, limit: usize, price_bytes: usize) -> Result<()> {
    if memo.len() >= limit {
        return Err("exact_memo_limit");
    }
    memo.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
    check_headroom(price_bytes)
}

#[derive(Clone)]
struct Row {
    values: Numerators,
    exponent: usize,
    mask: u8,
}

pub(crate) struct EndpointSolver {
    objective: Objective,
    stop: StopPolicy,
    edges: Vec<[Edge; 3]>,
    caps: Vec<Units>,
    min_uses: Vec<usize>,
    powers: Vec<BigInt>,
    scale: BigInt,
    spend: [BigInt; 3],
    table_limit: usize,
    price_bytes: usize,
    memo: HashMap<(usize, Units), Row>,
}

impl EndpointSolver {
    pub(crate) fn new(prices: [Q; 3], objective: Objective, stop: StopPolicy) -> Result<Self> {
        if prices.iter().any(|p| p < &Q::zero()) {
            return Err("invalid_price");
        }
        let target = objective.target();
        if target > TERMINAL {
            return Err("invalid_target");
        }
        let price_bytes = prices.iter().map(|p| {
            (p.numer().bits() + p.denom().bits()).div_ceil(8) as usize
        }).sum();
        check_headroom(price_bytes)?;
        let edges = canonical_edges();
        let mut caps = vec![[0usize; 3]; TERMINAL + 1];
        let mut min_uses = vec![0usize; TERMINAL + 1];
        for s in (0..target).rev() {
            let next = if objective == Objective::Milestones {
                [encode(true, 5, 0), encode(true, 10, 0), TERMINAL]
                    .into_iter().find(|&goal| s < goal).unwrap()
            } else {
                target
            };
            let mut shortest = usize::MAX;
            for (k, [p, g, n]) in edges[s].into_iter().enumerate() {
                for (mass, child) in [(p, g), (1000 - p, n)] {
                    if mass == 0 {
                        continue;
                    }
                    shortest = shortest.min(1 + if child >= next { 0 } else { min_uses[child] });
                    for j in 0..3 {
                        caps[s][j] = caps[s][j].max(caps[child][j] + usize::from(k == j));
                    }
                }
            }
            min_uses[s] = shortest;
        }
        let scale: BigInt = prices.iter().map(Q::denom).product();
        let spend = prices.map(|p| p.numer() * (&scale / p.denom()) * 10);
        Ok(Self {
            objective, stop, edges, caps, min_uses, powers: vec![BigInt::one()],
            scale, spend, table_limit: table_limit(), price_bytes, memo: HashMap::new(),
        })
    }

    fn stop_values(&self, s: usize, denominator: &BigInt) -> Numerators {
        let mut values = Numerators::default();
        for (v, goal) in values.iter_mut().zip([
            TERMINAL, encode(true, 10, 0), encode(true, 5, 0), self.objective.target(),
        ]) {
            if s >= goal {
                v.clone_from(denominator);
            }
        }
        values
    }

    fn compare(&self, a: &Numerators, b: &Numerators) -> Ordering {
        let probability = if self.objective == Objective::Milestones {
            a[..3].cmp(&b[..3])
        } else {
            a[3].cmp(&b[3])
        };
        probability.then_with(|| b[4].cmp(&a[4])).then_with(|| b[5].cmp(&a[5]))
    }

    fn visit(&mut self, s: usize, units: Units) -> Result<Row> {
        check_headroom(self.price_bytes)?;
        let u: Units = std::array::from_fn(|k| units[k].min(self.caps[s][k]));
        let exponent = u.iter().sum::<usize>();
        if exponent == 0 || (self.stop == StopPolicy::Allowed && exponent < self.min_uses[s]) {
            return Ok(Row { values: self.stop_values(s, &self.powers[0]), exponent: 0, mask: 0 });
        }
        if let Some(row) = self.memo.get(&(s, u)) {
            return Ok(row.clone());
        }
        while self.powers.len() <= exponent {
            self.powers.push(self.powers.last().unwrap() * 1000);
        }
        let mut best = Row { values: self.stop_values(s, &self.powers[exponent]), exponent, mask: 0 };
        for k in 0..3 {
            if u[k] == 0 {
                continue;
            }
            let mut left = u;
            left[k] -= 1;
            let [p, great, normal] = self.edges[s][k];
            let g = self.visit(great, left)?;
            let mut v = if p == 1000 || great == normal {
                let lift = &self.powers[exponent - g.exponent];
                g.values.map(|n| n * lift)
            } else {
                let n = self.visit(normal, left)?;
                let wg = &self.powers[exponent - 1 - g.exponent] * p;
                let wn = &self.powers[exponent - 1 - n.exponent] * (1000 - p);
                std::array::from_fn(|j| &wg * &g.values[j] + &wn * &n.values[j])
            };
            let d = &self.powers[exponent];
            v[4] += d * &self.spend[k];
            v[5] += d * 10;
            v[6 + k] += d * 10;
            v[9] += &self.powers[exponent - 1] * ((1000 - p) * normal_boundary_waste(s, k));
            match if self.stop == StopPolicy::OnlyWhenNoAction && best.mask == 0 {
                Ordering::Greater
            } else {
                self.compare(&v, &best.values)
            } {
                Ordering::Greater => { best.values = v; best.mask = 1 << k; }
                Ordering::Equal => best.mask |= 1 << k,
                Ordering::Less => {}
            }
        }
        reserve_row(&mut self.memo, self.table_limit, self.price_bytes)?;
        self.memo.insert((s, u), best.clone());
        Ok(best)
    }

    fn row(&mut self, sid: usize, stock: Units) -> Result<Row> {
        if sid > TERMINAL {
            return Err("invalid_state");
        }
        self.visit(sid, stock.map(|pieces| pieces / 10))
    }

    pub(crate) fn solve(&mut self, sid: usize, stock: Units) -> Result<Endpoint> {
        let row = self.row(sid, stock)?;
        let d = &self.powers[row.exponent];
        let [p15, p10, p5, p_target, b, c, blue, purple, gold, wasted_exp] = row.values;
        let q = |v| Q::new(v, d.clone());
        Ok(Endpoint {
            p15: q(p15), p10: q(p10), p5: q(p5), p_target: q(p_target),
            b: Q::new(b, d * &self.scale), c: q(c), consumed: [blue, purple, gold].map(q),
            wasted_exp: q(wasted_exp), mask: row.mask,
        })
    }

    pub(crate) fn batch_action(&mut self, sid: usize, stock: Units, cap: BatchCap) -> Result<BatchAction> {
        let mask = self.row(sid, stock)?.mask;
        if mask == 0 {
            return Ok(BatchAction::Stop);
        }
        let kit = mask.trailing_zeros() as usize;
        let legal = legal_batch_max(sid, stock, kit);
        let limit = if cap == BatchCap::Cap10 { legal.min(10) } else { legal };
        let (mut s, mut left, mut uses) = (sid, stock, 1);
        while uses < limit {
            let [p, _, normal] = self.edges[s][kit];
            if p == 1000 {
                break;
            }
            s = normal;
            left[kit] -= 10;
            if self.row(s, left)?.mask & (1 << kit) == 0 {
                break;
            }
            uses += 1;
        }
        Ok(BatchAction::Batch { kit, uses })
    }
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum BatchAction {
    Stop,
    Batch { kit: usize, uses: usize },
}

#[derive(Clone, Debug, Default)]
pub(crate) struct BatchOutcome {
    pub(crate) p15: Q,
    pub(crate) p10: Q,
    pub(crate) p5: Q,
    pub(crate) p_target: Q,
    pub(crate) confirmations: Q,
    pub(crate) gs_attempt_inputs: Q,
    pub(crate) consumed: [Q; 3],
    pub(crate) c: Q,
    pub(crate) wasted_exp: Q,
}

impl BatchOutcome {
    fn add_branch(&mut self, mass: &Q, child: Self, kit: usize, used: usize, waste: usize, gs_input: bool) {
        self.p15 += mass * child.p15;
        self.p10 += mass * child.p10;
        self.p5 += mass * child.p5;
        self.p_target += mass * child.p_target;
        self.confirmations += mass * child.confirmations;
        self.gs_attempt_inputs += mass * child.gs_attempt_inputs;
        if gs_input {
            self.gs_attempt_inputs += mass;
        }
        for (total, consumed) in self.consumed.iter_mut().zip(child.consumed) {
            *total += mass * consumed;
        }
        self.consumed[kit] += mass * BigInt::from(10 * used);
        self.wasted_exp += mass * (child.wasted_exp + BigInt::from(waste));
    }
}

pub(crate) fn evaluate_batch_policy(
    solver: &mut EndpointSolver, sid: usize, stock: Units, cap: BatchCap,
) -> Result<BatchOutcome> {
    fn visit(
        solver: &mut EndpointSolver, sid: usize, stock: Units, cap: BatchCap,
        memo: &mut HashMap<(usize, Units), BatchOutcome>,
    ) -> Result<BatchOutcome> {
        check_headroom(solver.price_bytes)?;
        if let Some(outcome) = memo.get(&(sid, stock)) {
            return Ok(outcome.clone());
        }
        let mut out = BatchOutcome::default();
        match solver.batch_action(sid, stock, cap)? {
            BatchAction::Stop => {
                let e = solver.solve(sid, stock)?;
                out.p15 = e.p15;
                out.p10 = e.p10;
                out.p5 = e.p5;
                out.p_target = e.p_target;
            }
            BatchAction::Batch { kit, uses } => {
                out.confirmations = Q::one();
                let (mut s, mut left, mut mass, mut waste) = (sid, stock, Q::one(), 0);
                for used in 1..=uses {
                    let [p, great, normal] = solver.edges[s][kit];
                    left[kit] -= 10;
                    let gs = &mass * Q::new(p.into(), 1000.into());
                    let child = visit(solver, great, left, cap, memo)?;
                    out.add_branch(&gs, child, kit, used, waste, uses > 1);
                    if p == 1000 {
                        break;
                    }
                    mass -= gs;
                    waste += normal_boundary_waste(s, kit);
                    s = normal;
                    if used == uses {
                        let child = visit(solver, s, left, cap, memo)?;
                        out.add_branch(&mass, child, kit, used, waste, false);
                    }
                }
                out.c = out.consumed.iter().sum();
            }
        }
        reserve_row(memo, solver.table_limit, solver.price_bytes)?;
        memo.insert((sid, stock), out.clone());
        Ok(out)
    }
    visit(solver, sid, stock, cap, &mut HashMap::new())
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum WireObjective {
    Sr15,
    Milestones,
    Target { sid: usize },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BatchCommandRequest {
    sid: usize,
    stock: Units,
    prices: [WireQ; 3],
    objective: WireObjective,
    #[serde(default)]
    stop_policy: StopPolicy,
    cap: Json,
    #[serde(default = "table_limit")]
    max_memo_entries: usize,
}

pub(crate) fn handle_batch_command(req: BatchCommandRequest) -> Result<Json> {
    if !(1..=table_limit()).contains(&req.max_memo_entries) {
        return Err("invalid_work_limits");
    }
    check_headroom(req.prices.iter().map(|p| p.numerator.len() + p.denominator.len()).sum())?;
    let [blue, purple, gold] = req.prices;
    let objective = match req.objective {
        WireObjective::Sr15 => Objective::Sr15,
        WireObjective::Milestones => Objective::Milestones,
        WireObjective::Target { sid } => Objective::Target(sid),
    };
    let cap = match req.cap {
        Json::String(s) if s == "n_max" => BatchCap::NMax,
        Json::Number(n) if n.as_u64() == Some(10) => BatchCap::Cap10,
        _ => return Err("invalid_batch_cap"),
    };
    let mut solver = EndpointSolver::new(
        [blue.rational()?, purple.rational()?, gold.rational()?], objective, req.stop_policy,
    )?;
    solver.table_limit = req.max_memo_entries;
    let e = solver.solve(req.sid, req.stock)?;
    let action = solver.batch_action(req.sid, req.stock, cap)?;
    let out = evaluate_batch_policy(&mut solver, req.sid, req.stock, cap)?;
    let price_bytes = solver.price_bytes;
    drop(solver);
    check_headroom(price_bytes)?;
    Ok(json!({
        "endpoint": {
            "p15": wire(&e.p15), "p10": wire(&e.p10), "p5": wire(&e.p5), "pTarget": wire(&e.p_target),
            "b": wire(&e.b), "c": wire(&e.c), "consumed": e.consumed.each_ref().map(wire),
            "wastedExp": wire(&e.wasted_exp), "mask": e.mask,
        },
        "action": action,
        "outcome": {
            "p15": wire(&out.p15), "p10": wire(&out.p10), "p5": wire(&out.p5), "pTarget": wire(&out.p_target),
            "confirmations": wire(&out.confirmations), "gsAttemptInputs": wire(&out.gs_attempt_inputs),
            "consumed": out.consumed.each_ref().map(wire), "c": wire(&out.c), "wastedExp": wire(&out.wasted_exp),
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(n: i64, d: i64) -> Q { Q::new(n.into(), d.into()) }
    fn prices() -> [Q; 3] { [q(1, 5), q(1, 3), q(1, 2)] }

    fn oracle(
        s: usize, raw: Units, edges: &[[Edge; 3]], prices: &[Q; 3],
        objective: Objective, stop: StopPolicy,
    ) -> Endpoint {
        let target = match objective { Objective::Target(t) => t, _ => TERMINAL };
        let reached = |t| q(i64::from(s >= t), 1);
        let mut best = Endpoint {
            p15: reached(TERMINAL), p10: reached(encode(true, 10, 0)), p5: reached(encode(true, 5, 0)),
            p_target: reached(target), b: Q::zero(), c: Q::zero(), mask: 0,
            consumed: Default::default(), wasted_exp: Q::zero(),
        };
        if s >= target {
            return best;
        }
        for k in 0..3 {
            if raw[k] < 10 {
                continue;
            }
            let mut left = raw;
            left[k] -= 10;
            let [p, great, normal] = edges[s][k];
            let g = oracle(great, left, edges, prices, objective, stop);
            let n = oracle(normal, left, edges, prices, objective, stop);
            let mix = |a: &Q, b: &Q| q(p as i64, 1000) * a + q(1000 - p as i64, 1000) * b;
            let mut candidate = Endpoint {
                p15: mix(&g.p15, &n.p15), p10: mix(&g.p10, &n.p10), p5: mix(&g.p5, &n.p5),
                p_target: mix(&g.p_target, &n.p_target), b: mix(&g.b, &n.b) + q(10, 1) * &prices[k],
                c: mix(&g.c, &n.c) + q(10, 1), mask: 1 << k,
                consumed: std::array::from_fn(|j| mix(&g.consumed[j], &n.consumed[j])),
                wasted_exp: mix(&g.wasted_exp, &(n.wasted_exp + q(normal_boundary_waste(s, k) as i64, 1))),
            };
            candidate.consumed[k] += q(10, 1);
            let order = if objective == Objective::Milestones {
                (&candidate.p15, &candidate.p10, &candidate.p5).cmp(&(&best.p15, &best.p10, &best.p5))
            } else {
                candidate.p_target.cmp(&best.p_target)
            }.then_with(|| best.b.cmp(&candidate.b)).then_with(|| best.c.cmp(&candidate.c));
            if (stop == StopPolicy::OnlyWhenNoAction && best.mask == 0) || order.is_gt() {
                best = candidate;
            } else if order.is_eq() {
                best.mask |= candidate.mask;
            }
        }
        best
    }

    #[test]
    fn integer_endpoint_matches_unpruned_rational_tree() {
        let edges = canonical_edges();
        for stop in [StopPolicy::Allowed, StopPolicy::OnlyWhenNoAction] {
            for obj in [Objective::Sr15, Objective::Milestones, Objective::Target(encode(true, 14, 200))] {
                let mut solver = EndpointSolver::new(prices(), obj, stop).unwrap();
                for s in [encode(false, 4, 900), encode(false, 14, 900), encode(true, 9, 2900),
                    encode(true, 14, 0), encode(true, 14, 2900), TERMINAL] {
                    for raw in [[9, 8, 7], [10, 0, 0], [11, 21, 19]] {
                        assert_eq!(solver.solve(s, raw).unwrap(), oracle(s, raw, &edges, &prices(), obj, stop),
                            "{s} {raw:?} {obj:?} {stop:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn endpoint_keeps_tied_kits_and_stops_at_intermediate_target() {
        let target = encode(true, 14, 100);
        let mut solver = EndpointSolver::new([Q::one(), Q::one(), Q::one()], Objective::Target(target),
            StopPolicy::OnlyWhenNoAction).unwrap();
        let e = solver.solve(encode(true, 13, 2900), [10, 10, 0]).unwrap();
        assert_eq!((e.p_target, e.c, e.mask), (Q::one(), q(10, 1), 3));
        assert_eq!(solver.solve(target, [10, 10, 0]).unwrap().mask, 0);
    }

    #[test]
    fn unreachable_sr15_spends_only_under_mandatory_play() {
        let sid = encode(false, 14, 0);
        for (stop, p5, c, mask) in [(StopPolicy::Allowed, Q::zero(), Q::zero(), 0),
            (StopPolicy::OnlyWhenNoAction, q(2, 5), q(10, 1), 1)] {
            let mut solver = EndpointSolver::new(prices(), Objective::Sr15, stop).unwrap();
            let e = solver.solve(sid, [10, 0, 0]).unwrap();
            assert_eq!((e.p15, e.p5, e.c, e.mask), (Q::zero(), p5, c, mask));
        }
    }

    #[test]
    fn one_long_batch_removes_second_confirmation_without_changing_spend() {
        let sid = encode(true, 14, 0);
        let stock = [150, 0, 0];
        let mut solver = EndpointSolver::new(prices(), Objective::Sr15, StopPolicy::Allowed).unwrap();
        let gs = Q::one() - q(9_i64.pow(15), 10_i64.pow(15));
        let pieces = &gs * q(100, 1);
        for (cap, uses, confirmations) in [
            (BatchCap::Cap10, 10, q(13_486_784_401, 10_000_000_000)),
            (BatchCap::NMax, 15, Q::one()),
        ] {
            assert_eq!(solver.batch_action(sid, stock, cap).unwrap(), BatchAction::Batch { kit: 0, uses });
            let out = evaluate_batch_policy(&mut solver, sid, stock, cap).unwrap();
            assert_eq!(out.confirmations, confirmations);
            assert_eq!(out.gs_attempt_inputs, gs);
            assert_eq!(out.c, pieces);
            assert_eq!(out.consumed, [pieces.clone(), Q::zero(), Q::zero()]);
            assert_eq!((out.p15, out.wasted_exp), (Q::one(), Q::zero()));
        }
    }

    #[test]
    fn batch_ends_when_a_normal_roll_changes_the_optimal_kit() {
        let sid = encode(true, 14, 2300);
        let stock = [20, 10, 0];
        let mut solver = EndpointSolver::new([Q::one(), q(6, 1), Q::one()], Objective::Sr15,
            StopPolicy::Allowed).unwrap();
        assert_eq!(solver.batch_action(sid, stock, BatchCap::NMax).unwrap(), BatchAction::Batch { kit: 0, uses: 1 });
        let out = evaluate_batch_policy(&mut solver, sid, stock, BatchCap::NMax).unwrap();
        assert_eq!(out.consumed, [q(10, 1), q(9, 1), Q::zero()]);
        assert_eq!((out.p15, out.confirmations, out.gs_attempt_inputs), (Q::one(), q(19, 10), Q::zero()));
    }

    #[test]
    fn batch_command_charges_only_discarded_normal_exp() {
        for (level, expected) in [(4, 180), (13, 0), (14, 220)] {
            let req = serde_json::from_value(json!({
                "sid": encode(true, level, 2900), "stock": [0, 10, 0],
                "prices": prices().each_ref().map(wire), "objective": {"kind": "sr15"},
                "stopPolicy": "only-when-no-action", "cap": "n_max",
            })).unwrap();
            let result = handle_batch_command(req).unwrap();
            for field in ["endpoint", "outcome"] {
                assert_eq!(result[field]["wastedExp"], json!(wire(&q(expected, 1))));
            }
        }
    }

    #[test]
    fn over_budget_endpoint_or_batch_returns_a_structured_error() {
        for stock in [[20, 0, 0], [10, 0, 0]] {
            let req = serde_json::from_value(json!({
                "sid": encode(true, 14, 0), "stock": stock,
                "prices": prices().each_ref().map(wire), "objective": {"kind": "sr15"},
                "cap": 10, "maxMemoEntries": 1,
            })).unwrap();
            assert_eq!(handle_batch_command(req), Err("exact_memo_limit"));
        }
    }
}
