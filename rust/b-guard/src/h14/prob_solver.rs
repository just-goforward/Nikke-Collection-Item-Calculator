use super::{check, supply::Pieces, WireQ};
use crate::{allocation, game, BigUint, Result, Units, Q, TERMINAL};
use num_traits::{One, ToPrimitive, Zero};
use serde::Serialize;
use std::{
    cmp::Ordering,
    collections::{HashMap, TryReserveError},
    hash::{BuildHasherDefault, Hasher},
};

pub(super) const BATCH: usize = 32;
const MEMORY: &str = "managed_payload_ceiling";
const REGRET: &str = "batch_regret_input";
const INCONSISTENT: &str = "batch_regret_inconsistent";
type Cell = (f64, bool);
type Exact = (BigUint, usize);
type Interval = [f64; 2];
type Table<T> = HashMap<usize, T, BuildHasherDefault<PageHash>>;

#[derive(Default)]
struct PageHash(u64);
impl Hasher for PageHash {
    fn finish(&self) -> u64 { self.0 }
    fn write_usize(&mut self, key: usize) {
        self.0 = (key as u64).wrapping_mul(0x9e3779b97f4a7c15);
    }
    fn write(&mut self, bytes: &[u8]) {
        for &b in bytes { self.0 = (self.0 ^ u64::from(b)).wrapping_mul(0x100000001b3); }
    }
}

#[derive(Default)]
struct Page {
    occupied: u64,
    exact: u64,
    cells: Vec<f64>,
}
impl Page {
    fn rank(&self, bit: u64) -> usize { (self.occupied & (bit - 1)).count_ones() as usize }
    fn get(&self, bit: u64) -> Option<Cell> {
        (self.occupied & bit != 0).then(|| (self.cells[self.rank(bit)], self.exact & bit != 0))
    }
}

struct Errors { relative: f64, lower: f64, upper: f64, absolute: f64 }
impl Errors {
    fn new(depth: usize) -> Self {
        let operations = (4 * depth + 4) as f64;
        let nu = operations * (f64::EPSILON / 2.);
        let relative = (nu / (1. - nu).next_down()).next_up();
        let lower = (1. / (1. + relative).next_up()).next_down();
        let upper = (1. / (1. - relative).next_down()).next_up();
        let absolute = ((operations * f64::from_bits(1)) * upper).next_up();
        Self { relative, lower, upper, absolute }
    }
    fn bounds(&self, (value, exact): Cell) -> Interval {
        if exact { return [value; 2]; }
        [
            ((value * self.lower).next_down() - self.absolute).next_down().max(0.),
            ((value * self.upper).next_up() + self.absolute).next_up().min(1.),
        ]
    }
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Stats {
    endpoint_implementation: &'static str,
    endpoint_states: usize,
    endpoint_cache_hits: usize,
    endpoint_transitions: usize,
    endpoint_pages: usize,
    endpoint_page_bytes: usize,
    endpoint_exact_refinements: usize,
    endpoint_threshold_refinements: usize,
    endpoint_relative_error: f64,
    endpoint_batches: usize,
    exact_memo_entries: usize,
    exact_transitions: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Tail<'a> { exact_p: Vec<Option<WireQ>>, stats: &'a Stats }

pub(super) struct ProbSolver {
    sid: usize,
    max: Units,
    layout: Vec<Units>,
    errors: Errors,
    pages: Table<Page>,
    cell_bytes: usize,
    memo: Table<Exact>,
    powers: Vec<BigUint>,
    visits: usize,
    stats: Stats,
    pub deadline: f64,
    pub current_request: (usize, Pieces, usize),
}

fn reserve(memo: &mut Table<Exact>, mut attempt: impl FnMut() -> std::result::Result<(), TryReserveError>) -> Result<()> {
    let prior = allocation::b_guard_allocation_denied();
    if attempt().is_ok() { return Ok(()); }
    if memo.capacity() == 0 { return Err(MEMORY); }
    *memo = Table::default();
    allocation::finish_fallible_retry(prior, attempt()).map_err(|_| MEMORY)
}

impl ProbSolver {
    pub fn new(sid: usize, max: Units) -> Result<Self> {
        if sid > TERMINAL { return Err("fused_invalid_init"); }
        let max = game::cap(sid, max);
        let mut layout = Vec::new();
        layout.try_reserve_exact(TERMINAL).map_err(|_| MEMORY)?;
        let mut offset = 0usize;
        for s in 0..TERMINAL {
            let [b, p, y] = game::cap(s, max).map(|n| n + 1);
            layout.push([offset, p * y, y]);
            offset = offset.checked_add(b * p * y).ok_or("fused_key_overflow")?;
        }
        let errors = Errors::new(game::CAPS[sid][0]);
        let stats = Stats {
            endpoint_implementation: "b-guard-prob-v1",
            endpoint_relative_error: errors.relative,
            ..Stats::default()
        };
        Ok(Self {
            sid, max, layout, errors, stats, pages: Table::default(), cell_bytes: 0,
            memo: Table::default(), powers: Vec::new(), visits: 0, deadline: f64::MAX,
            current_request: (sid, [0; 3], 0),
        })
    }
    fn key(&self, s: usize, [b, p, y]: Units) -> usize {
        let [offset, bs, ps] = self.layout[s];
        offset + b * bs + p * ps + y
    }
    fn store(&mut self, key: usize, cell: Cell) -> Result<Cell> {
        let bit = 1u64 << (key & 63);
        let index = key >> 6;
        let page = if let Some(page) = self.pages.get_mut(&index) {
            page
        } else {
            if self.pages.len() == self.pages.capacity() {
                reserve(&mut self.memo, || self.pages.try_reserve(1))?;
            }
            self.pages.entry(index).or_default()
        };
        let old = page.cells.capacity();
        if page.cells.len() == old {
            reserve(&mut self.memo, || page.cells.try_reserve_exact(4))?;
            self.cell_bytes += (page.cells.capacity() - old) * size_of::<f64>();
        }
        page.cells.insert(page.rank(bit), cell.0);
        page.occupied |= bit;
        if cell.1 { page.exact |= bit; }
        self.stats.endpoint_states += 1;
        Ok(cell)
    }
    fn base(s: usize, raw: Units) -> std::result::Result<Units, bool> {
        if s == TERMINAL || game::certain(s, raw) { return Err(true); }
        let u = game::cap(s, raw);
        if u[0] + u[1] + u[2] < game::min_positive(s) { return Err(false); }
        Ok(u)
    }
    fn action(&mut self, s: usize, mut u: Units, k: usize) -> Result<Cell> {
        u[k] -= 1;
        let [p, g, n] = game::edge(s, k);
        let great = self.visit(g, u)?;
        let normal = if p == 1000 || g == n { great } else { self.visit(n, u)? };
        self.stats.endpoint_transitions += 1;
        if great.1 && normal.1 && great.0 == normal.0 { return Ok(great); }
        let weighted = p as f64 * great.0 + (1000 - p) as f64 * normal.0;
        Ok(((weighted / 1000.).min(1.), false))
    }
    fn visit(&mut self, s: usize, raw: Units) -> Result<Cell> {
        self.visits += 1;
        if self.visits % 128 == 0 { check(self.deadline)?; }
        let u = match Self::base(s, raw) {
            Ok(u) => u,
            Err(one) => return Ok((u8::from(one) as f64, true)),
        };
        let key = self.key(s, u);
        if let Some(cell) = self.pages.get(&(key >> 6)).and_then(|p| p.get(1 << (key & 63))) {
            self.stats.endpoint_cache_hits += 1;
            return Ok(cell);
        }
        let mut best = 0.0f64;
        for k in 0..3 {
            if u[k] != 0 { best = best.max(self.action(s, u, k)?.0); }
        }
        // The maximum is monotone: overlap cannot introduce any additional
        // rounding error. Only structural certificates may mark zero or one.
        self.store(key, (best, false))
    }
    fn root(&mut self, raw: Units) -> Result<(Cell, Units)> {
        check(self.deadline)?;
        let u = game::cap(self.sid, raw);
        if (0..3).any(|k| u[k] > self.max[k]) { return Err("fused_units_outside_domain"); }
        Ok((self.visit(self.sid, u)?, u))
    }
    pub fn discard_exact(&mut self) { self.memo = Table::default(); }
    fn exact_space(&mut self) -> Result<()> {
        // Includes the live recursion chain, integer division and rational
        // reduction scratch. The actual allocations remain allocator charged.
        if !allocation::can_admit(crate::budget::OUTPUT) {
            self.discard_exact();
            if !allocation::can_admit(crate::budget::OUTPUT) { return Err(MEMORY); }
        }
        Ok(())
    }
    fn remember(&mut self, key: usize, value: &Exact) -> Result<()> {
        if self.memo.len() == self.memo.capacity() {
            let prior = allocation::b_guard_allocation_denied();
            if self.memo.try_reserve(1).is_err() {
                if self.memo.capacity() == 0 { return Err(MEMORY); }
                self.discard_exact();
                allocation::finish_fallible_retry(prior, self.memo.try_reserve(1)).map_err(|_| MEMORY)?;
            }
            if !allocation::can_admit(crate::budget::OUTPUT) {
                self.discard_exact();
                return Ok(());
            }
        }
        self.memo.insert(key, value.clone());
        Ok(())
    }
    fn exact_prob(&mut self, s: usize, raw: Units) -> Result<Exact> {
        if self.stats.exact_transitions % 16 == 0 { check(self.deadline)?; }
        let u = match Self::base(s, raw) {
            Ok(u) => u,
            Err(one) => {
                if !allocation::can_admit(super::ERROR_SPACE) { return Err(MEMORY); }
                return Ok((BigUint::from(u8::from(one)), 0));
            }
        };
        self.exact_space()?;
        let key = self.key(s, u);
        if let Some(v) = self.memo.get(&key) { return Ok(v.clone()); }
        let mut upper = [0.; 3];
        let mut best_lower = 0.0f64;
        for k in 0..3 {
            if u[k] == 0 { continue; }
            let action = self.action(s, u, k)?;
            let [lo, hi] = self.errors.bounds(action);
            best_lower = best_lower.max(lo);
            upper[k] = hi;
        }
        self.exact_space()?;
        let exponent = game::exponent(s, u);
        if self.powers.is_empty() {
            self.powers.push(BigUint::one());
        }
        while self.powers.len() <= exponent {
            self.powers.push(self.powers.last().unwrap() * 1000u32);
        }
        let mut best = BigUint::zero();
        for k in 0..3 {
            if u[k] == 0 || upper[k] < best_lower { continue; }
            self.stats.exact_transitions += 1;
            let mut rest = u;
            rest[k] -= 1;
            let [p, g, n] = game::edge(s, k);
            let (a, ea) = self.exact_prob(g, rest)?;
            let mut value = a * &self.powers[exponent - 1 - ea] * p;
            if p != 1000 {
                let (b, eb) = self.exact_prob(n, rest)?;
                value += b * &self.powers[exponent - 1 - eb] * (1000 - p);
            }
            best = best.max(value);
        }
        let value = (best, exponent);
        self.remember(key, &value)?;
        Ok(value)
    }
    fn rational(&self, (n, e): Exact) -> Q {
        if e == 0 { Q::from_integer(n.into()) } else { Q::new(n.into(), self.powers[e].clone().into()) }
    }
    fn exact_q(&mut self, s: usize, u: Units) -> Result<Q> {
        let v = self.exact_prob(s, u)?;
        Ok(self.rational(v))
    }
    pub fn threshold(&mut self, raw: Units, q: Q) -> Result<Ordering> {
        let (cell, u) = self.root(raw)?;
        let [lo, hi] = self.errors.bounds(cell);
        if cell.1 { return Ok(Q::from_float(lo).unwrap().cmp(&q)); }
        if Q::from_float(lo).unwrap() > q { return Ok(Ordering::Greater); }
        if Q::from_float(hi).unwrap() < q { return Ok(Ordering::Less); }
        self.stats.endpoint_threshold_refinements += 1;
        Ok(self.exact_q(self.sid, u)?.cmp(&q))
    }
    pub fn batch(&mut self, units: &[Units], evidence: usize) -> Result<Vec<u8>> {
        if !(1..=BATCH).contains(&units.len()) || evidence > 2 { return Err("fused_batch_input"); }
        self.stats.endpoint_batches += 1;
        let mut output = Vec::new();
        // A reduced probability has at most 3*depth+1 digits in either term.
        let wire = if evidence == 0 { 5 } else { 6 * game::CAPS[self.sid][0] + 48 };
        reserve(&mut self.memo, || output.try_reserve_exact(1024 + units.len() * (24 + wire)))?;
        output.extend_from_slice(&(units.len() as u32).to_le_bytes());
        output.extend_from_slice(&0u32.to_le_bytes());
        let mut exact_p = Vec::new();
        reserve(&mut self.memo, || exact_p.try_reserve_exact(units.len()))?;
        for &raw in units {
            let (cell, u) = self.root(raw)?;
            let [lo, hi] = self.errors.bounds(cell);
            for v in [cell.0, lo, hi] { output.extend_from_slice(&v.to_le_bytes()); }
            let proof = if evidence == 0 {
                None
            } else if cell.1 && (evidence == 2 || allocation::can_admit(super::ERROR_SPACE)) {
                let (n, _) = self.exact_prob(self.sid, u)?;
                Some(WireQ { numerator: n.to_string(), denominator: "1".into() })
            } else if evidence == 2 {
                self.stats.endpoint_exact_refinements += 1;
                Some(WireQ::from(&self.exact_q(self.sid, u)?))
            } else if allocation::can_admit(crate::budget::OUTPUT) {
                self.memo.get(&self.key(self.sid, u)).map(|v| WireQ::from(&self.rational(v.clone())))
            } else { None };
            exact_p.push(proof);
        }
        self.stats.endpoint_pages = self.pages.len();
        self.stats.endpoint_page_bytes = self.pages.len() * size_of::<Page>() + self.cell_bytes;
        self.stats.exact_memo_entries = self.memo.len();
        let start = output.len();
        serde_json::to_writer(&mut output, &Tail { exact_p, stats: &self.stats }).map_err(|_| "fused_encoding")?;
        let tail_len = (output.len() - start) as u32;
        output[4..8].copy_from_slice(&tail_len.to_le_bytes());
        check(self.deadline)?;
        Ok(output)
    }

    fn batch_regret(&mut self, raw: Units, kit: usize, steps: &[Units], ticks: usize) -> Result<(Interval, Option<bool>)> {
        let (root, u) = self.root(raw).map_err(|e| if e == "fused_units_outside_domain" { REGRET } else { e })?;
        if u[kit] < steps.len() { return Err("batch_regret_infeasible"); }
        let remaining = |spent| {
            let mut rest = u;
            rest[kit] -= spent;
            rest
        };
        if root == (1., true) {
            let [p, g, n] = *steps.last().unwrap();
            // Earlier great leaves reach the same boundary with no fewer kits.
            if game::certain(if p == 1000 { g } else { n }, remaining(steps.len())) {
                return Ok(([0.; 2], Some(false)));
            }
        }
        let mut tail = [0.; 2];
        for (i, &[p, g, n]) in steps.iter().enumerate().rev() {
            let rest = remaining(i + 1);
            let great = self.visit(g, rest)?;
            let a = self.errors.bounds(great);
            if p == 1000 { tail = a; continue; }
            if i + 1 == steps.len() {
                let normal = self.visit(n, rest)?;
                tail = self.errors.bounds(normal);
            }
            let (x, y) = (p as f64, (1000-p) as f64);
            tail = [
                (((x*a[0]).next_down() + (y*tail[0]).next_down()).next_down() / 1000.).next_down().max(0.),
                (((x*a[1]).next_up() + (y*tail[1]).next_up()).next_up() / 1000.).next_up().min(1.),
            ];
        }
        let [lo, hi] = self.errors.bounds(root);
        let r = [(lo - tail[1]).next_down().max(0.), (hi - tail[0]).next_up().min(1.)];
        if r[0] > r[1] { return Err(INCONSISTENT); }
        let h = ticks as f64 / 10_000.;
        if r[0] > h.next_up() { return Ok((r, Some(true))); }
        if r[1] < h.next_down() { return Ok((r, Some(false))); }
        let prior = allocation::b_guard_allocation_denied();
        self.stats.endpoint_threshold_refinements += 1;
        let result = (|| {
            let optimum = self.exact_q(self.sid, u)?;
            let mut forced = Q::zero();
            for (i, &[p, g, n]) in steps.iter().enumerate().rev() {
                let rest = remaining(i + 1);
                let great = self.exact_q(g, rest)?;
                if p == 1000 { forced = great; continue; }
                if i + 1 == steps.len() { forced = self.exact_q(n, rest)?; }
                let prob = Q::new(p.into(), 1000.into());
                forced = &prob * great + (Q::one() - prob) * forced;
            }
            let exact = optimum - forced;
            if exact < Q::zero() || exact > Q::one() { return Err(INCONSISTENT); }
            let rounded = exact.to_f64().ok_or(INCONSISTENT)?;
            let tight = match Q::from_float(rounded).ok_or(INCONSISTENT)?.cmp(&exact) {
                Ordering::Greater => [rounded.next_down(), rounded],
                Ordering::Less => [rounded, rounded.next_up()],
                Ordering::Equal => [rounded; 2],
            };
            Ok((tight, Some(exact > Q::new(ticks.into(), 10_000.into()))))
        })();
        match result {
            Err(MEMORY | "exact_memo_limit") => {
                allocation::restore_handled_denial(prior);
                Ok((r, None))
            }
            other => other,
        }
    }
    pub fn batch_regret_rows(&mut self, units: &[Units], day: usize, kit: usize, uses: usize, ticks: usize) -> Result<Vec<u8>> {
        if !(1..=BATCH).contains(&units.len()) || !(1..=14).contains(&day) || !(1..=10_000).contains(&ticks) {
            return Err(REGRET);
        }
        let (sid, stock, limit) = self.current_request;
        if sid != self.sid || kit >= 3 || uses == 0 || uses > limit || uses as u64 > stock[kit] / 10 {
            return Err("batch_regret_current_binding");
        }
        // A level spans at most 30 steps of experience and each use gains at least two.
        let mut steps = [[0; 3]; 15];
        let steps = steps.get_mut(..uses).ok_or(REGRET)?;
        let mut s = sid;
        for (i, step) in steps.iter_mut().enumerate() {
            if s >= TERMINAL { return Err(REGRET); }
            *step = game::edge(s, kit);
            let [p, _, n] = *step;
            if i + 1 < uses && (p == 1000 || n == TERMINAL || !game::same_level(sid, n)) {
                return Err(REGRET);
            }
            s = n;
        }
        let mut output = Vec::new();
        reserve(&mut self.memo, || output.try_reserve_exact((20 * units.len()).max(super::ERROR_SPACE)))?;
        for &u in units {
            let (bounds, above) = self.batch_regret(u, kit, steps, ticks)?;
            for v in bounds { output.extend_from_slice(&v.to_le_bytes()); }
            output.extend_from_slice(&above.map_or(-1, i32::from).to_le_bytes());
        }
        check(self.deadline)?;
        Ok(output)
    }
}

#[cfg(test)]
mod tests;
