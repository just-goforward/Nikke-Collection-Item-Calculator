use crate::{
    budget::{filled, Workspace},
    game::{self, cap, certain, certain_mask, edge, exponent, same_level, CAPS},
    Budget, Decision, Model, Prices, Result, Units, Wire, TERMINAL,
};
use num_bigint::{BigInt, BigUint};
use num_traits::{One, Zero};
use std::{
    cell::{Cell, RefCell},
    cmp::Ordering,
    collections::HashMap,
};

const ATTEMPT_ONE: u64 = 1 << 45;
const RISK_ONE: u64 = 1 << 54;
const D_MASK: u64 = (1 << 55) - 1;
const USED_SHIFT: u32 = 55;
const USED_MASK: u64 = 7 << USED_SHIFT;
const D_CERTAIN: u64 = 1 << 62;
const YELLOW_ATT: u64 = 1 << 63;
const EXACT_CACHE_CAP: usize = 16 * 1024 * 1024;

const _: () = {
    let mut s = 0;
    while s <= TERMINAL {
        assert!(CAPS[s][0] as u128 * ATTEMPT_ONE as u128 * 1000 <= u64::MAX as u128);
        s += 1;
    }
    assert!(CAPS[0][0] < 256);
    assert!(RISK_ONE as u128 * 1000 <= u64::MAX as u128);
    assert!(RISK_ONE <= D_MASK);
    assert!((D_MASK & (USED_MASK | D_CERTAIN | YELLOW_ATT)) == 0);
    assert!((USED_MASK & (D_CERTAIN | YELLOW_ATT)) == 0);
};

#[inline(always)]
fn cost_bounds(v: f64, depth: usize) -> (f64, f64) {
    let steps = (depth + 1) as f64;
    let err = steps * (16.0 * f64::EPSILON) * v + steps * (8.0 * f64::MIN_POSITIVE);
    ((v - err).max(0.0), v + err)
}

trait Cost: Copy + Default {
    const ZERO: Self;
    fn combine(p: usize, x: Self, y: Self, k: usize, c: f64) -> Self;
    fn cmp_bounds(a: V<Self>, b: V<Self>, shifts: [usize; 3], depth: usize) -> Option<Ordering>;
}

#[derive(Default, Clone, Copy)]
struct ScalarCost(f64);

impl Cost for ScalarCost {
    const ZERO: Self = Self(0.0);

    #[inline(always)]
    fn combine(p: usize, x: Self, y: Self, _k: usize, c: f64) -> Self {
        let pf = p as f64;
        let qf = (1000 - p) as f64;
        Self(c + (pf * x.0 + qf * y.0) / 1000.0)
    }

    #[inline(always)]
    fn cmp_bounds(a: V<Self>, b: V<Self>, _shifts: [usize; 3], depth: usize) -> Option<Ordering> {
        let (a_lo, a_hi) = cost_bounds(a.c.0, depth);
        let (b_lo, b_hi) = cost_bounds(b.c.0, depth);
        if a_lo > b_hi {
            Some(Ordering::Greater)
        } else if a_hi < b_lo {
            Some(Ordering::Less)
        } else {
            None
        }
    }
}

#[derive(Default, Clone, Copy)]
struct VecCost([f64; 3]);

impl Cost for VecCost {
    const ZERO: Self = Self([0.0; 3]);

    #[inline(always)]
    fn combine(p: usize, x: Self, y: Self, k: usize, c: f64) -> Self {
        let pf = p as f64;
        let qf = (1000 - p) as f64;
        let mut out = [
            (pf * x.0[0] + qf * y.0[0]) / 1000.0,
            (pf * x.0[1] + qf * y.0[1]) / 1000.0,
            (pf * x.0[2] + qf * y.0[2]) / 1000.0,
        ];
        out[k] += c;
        Self(out)
    }

    #[inline(always)]
    fn cmp_bounds(a: V<Self>, b: V<Self>, shifts: [usize; 3], depth: usize) -> Option<Ordering> {
        let used_a = ((a.d & USED_MASK) >> USED_SHIFT) as u8;
        let used_b = ((b.d & USED_MASK) >> USED_SHIFT) as u8;
        let active = used_a | used_b;
        if active == 0 {
            return Some(Ordering::Equal);
        }
        if active.is_power_of_two() {
            let k = active.trailing_zeros() as usize;
            let (a_lo, a_hi) = if used_a != 0 {
                cost_bounds(a.c.0[k], depth)
            } else {
                (0.0, 0.0)
            };
            let (b_lo, b_hi) = if used_b != 0 {
                cost_bounds(b.c.0[k], depth)
            } else {
                (0.0, 0.0)
            };
            return if a_lo > b_hi {
                Some(Ordering::Greater)
            } else if a_hi < b_lo {
                Some(Ordering::Less)
            } else {
                None
            };
        }
        let mut min_s = usize::MAX;
        for k in 0..3 {
            if active & (1 << k) != 0 {
                min_s = min_s.min(shifts[k]);
            }
        }
        let mut sum_lo = 0.0f64;
        let mut sum_hi = 0.0f64;
        let mut sum_abs = 0.0f64;
        for k in 0..3 {
            if active & (1 << k) == 0 {
                continue;
            }
            let (a_lo, a_hi) = if used_a & (1 << k) != 0 {
                cost_bounds(a.c.0[k], depth)
            } else {
                (0.0, 0.0)
            };
            let (b_lo, b_hi) = if used_b & (1 << k) != 0 {
                cost_bounds(b.c.0[k], depth)
            } else {
                (0.0, 0.0)
            };
            let lo = a_lo - b_hi;
            let hi = a_hi - b_lo;
            let delta = shifts[k] - min_s;
            if delta == 0 {
                sum_lo += lo;
                sum_hi += hi;
                sum_abs += a_hi + b_hi;
            } else if delta <= 1022 {
                let scale = f64::from_bits(((1023 - delta) as u64) << 52);
                sum_lo += lo * scale - f64::MIN_POSITIVE;
                sum_hi += hi * scale + f64::MIN_POSITIVE;
                sum_abs += (a_hi + b_hi) * scale + f64::MIN_POSITIVE;
            } else {
                // Each normalized component is at most depth + 1 < 256, and 2^-delta <= 0.5 * MIN_POSITIVE.
                const TINY: f64 = 256.0 * f64::MIN_POSITIVE;
                if lo < 0.0 {
                    sum_lo -= TINY;
                }
                if hi > 0.0 {
                    sum_hi += TINY;
                }
                sum_abs += TINY;
            }
        }
        let round_err = 8.0 * f64::EPSILON * sum_abs + 8.0 * f64::MIN_POSITIVE;
        if sum_lo > round_err {
            Some(Ordering::Greater)
        } else if sum_hi < -round_err {
            Some(Ordering::Less)
        } else {
            None
        }
    }
}

#[derive(Default, Clone, Copy)]
struct V<C: Cost> {
    c: C,
    t: u64,
    d: u64,
}

impl<C: Cost> V<C> {
    const TERMINAL: Self = Self {
        c: C::ZERO,
        t: 0,
        d: YELLOW_ATT,
    };

    #[inline(always)]
    fn risk(self) -> u64 {
        self.d & D_MASK
    }

    #[inline(always)]
    fn d_certain(self) -> bool {
        (self.d & D_CERTAIN) != 0
    }

    #[inline(always)]
    fn yellow_attempts(self) -> bool {
        (self.d & YELLOW_ATT) != 0
    }
}

#[derive(Default, Clone, Copy)]
struct Pair<C: Cost> {
    a: V<C>,
    v: V<C>,
}

impl<C: Cost> Pair<C> {
    const TERMINAL: Self = Self {
        a: V::TERMINAL,
        v: V::TERMINAL,
    };
}

const _: () = {
    assert!(size_of::<Pair<ScalarCost>>() == 48);
};

#[derive(Clone, Copy, Default)]
struct Simple<C: Cost> {
    z: V<C>,
    need: Units,
    k: usize,
    ok: bool,
}

#[inline(always)]
fn comb<C: Cost>(
    p: usize,
    x: V<C>,
    y: V<C>,
    k: usize,
    c: f64,
    last: bool,
    yellow_step: bool,
) -> V<C> {
    let p64 = p as u64;
    let q64 = 1000 - p64;
    let xd = x.d & D_MASK;
    let yd = y.d & D_MASK;
    let d_val = if last {
        RISK_ONE
    } else {
        (p64 * xd + q64 * yd + 999) / 1000
    };
    let d_cert = last || ((x.d & D_CERTAIN) != 0 && (p64 == 1000 || (y.d & D_CERTAIN) != 0));
    let y_att = yellow_step && (x.d & YELLOW_ATT) != 0 && (p64 == 1000 || (y.d & YELLOW_ATT) != 0);
    let used = (((if p != 0 { x.d } else { 0 }) | (if p != 1000 { y.d } else { 0 })) & USED_MASK)
        | (1u64 << (USED_SHIFT + k as u32));
    V {
        c: C::combine(p, x.c, y.c, k, c),
        t: ATTEMPT_ONE + (p64 * x.t + q64 * y.t + 999) / 1000,
        d: d_val
            | used
            | if d_cert { D_CERTAIN } else { 0 }
            | if y_att { YELLOW_ATT } else { 0 },
    }
}

#[inline(always)]
fn has_slack(u: Units, need: Units) -> bool {
    (need[0] == 0 || need[0] < u[0])
        && (need[1] == 0 || need[1] < u[1])
        && (need[2] == 0 || need[2] < u[2])
}

#[inline(always)]
fn block_end(s: usize) -> usize {
    if s < 150 {
        s / 50 * 50 + 50
    } else {
        s / 150 * 150 + 150
    }
}

fn linear<C: Cost>(
    initial: Units,
    fixed: [f64; 3],
    a0_shifts: [usize; 3],
    budget: &Budget,
) -> Result<Vec<Simple<C>>> {
    let mut v = filled(TERMINAL + 1, Simple::<C>::default())?;
    v[TERMINAL].ok = true;
    v[TERMINAL].z = V::TERMINAL;
    if initial == [0, 0, 0] {
        return Ok(v);
    }
    for s in (0..TERMINAL).rev() {
        let depth = CAPS[s][0];
        let mut cand = [V::<C>::default(); 3];
        let mut best = None::<usize>;
        for k in 0..3 {
            if initial[k] == 0 {
                continue;
            }
            let [p, g, n] = edge(s, k);
            let xn = if p == 1000 || g == n { v[g].z } else { v[n].z };
            let yellow_step = k == 2 || p == 1000 || g == n;
            cand[k] = comb(p, v[g].z, xn, k, fixed[k], false, yellow_step);
            if best.is_none_or(|b| {
                C::cmp_bounds(cand[k], cand[b], a0_shifts, depth) == Some(Ordering::Less)
            }) {
                best = Some(k);
            }
        }
        let best = best.unwrap();
        let [p, g, n] = edge(s, best);
        let n = if p == 1000 || g == n { g } else { n };
        let ok = v[g].ok
            && v[n].ok
            && (0..3).all(|i| {
                i == best
                    || initial[i] == 0
                    || C::cmp_bounds(cand[i], cand[best], a0_shifts, depth)
                        == Some(Ordering::Greater)
            });
        let need = std::array::from_fn(|i| v[g].need[i].max(v[n].need[i]) + usize::from(i == best));
        v[s] = Simple {
            ok,
            need,
            z: cand[best],
            k: best,
        };
    }
    budget.tick()?;
    Ok(v)
}

fn forced_attempts<C: Cost>(initial: Units, simple: &[Simple<C>]) -> [bool; TERMINAL + 1] {
    let mut lower = [0u64; TERMINAL + 1];
    let mut forced = [false; TERMINAL + 1];
    forced[TERMINAL] = true;
    if initial == [0, 0, 0] {
        return forced;
    }
    for s in (0..TERMINAL).rev() {
        let mut vals = [u64::MAX; 3];
        let mut best = u64::MAX;
        for k in 0..3 {
            if initial[k] == 0 {
                continue;
            }
            let [p, g, n] = edge(s, k);
            let tn = if p == 1000 || g == n {
                lower[g]
            } else {
                lower[n]
            };
            let v = ATTEMPT_ONE + (p as u64 * lower[g] + (1000 - p) as u64 * tn) / 1000;
            vals[k] = v;
            best = best.min(v);
        }
        lower[s] = best;
        let a = simple[s];
        if a.ok {
            let [p, g, n] = edge(s, a.k);
            forced[s] = forced[g]
                && (p == 1000 || g == n || forced[n])
                && (0..3).all(|k| k == a.k || initial[k] == 0 || vals[k] > a.z.t);
        }
    }
    forced
}

fn scale_down_bounds(v: f64, delta: usize) -> (f64, f64) {
    if delta == 0 {
        (v, v)
    } else if delta <= 1022 {
        let s = v * f64::from_bits(((1023 - delta) as u64) << 52);
        ((s - f64::MIN_POSITIVE).max(0.0), s + f64::MIN_POSITIVE)
    } else {
        (0.0, f64::MIN_POSITIVE)
    }
}

fn guard_direct<C: Cost>(
    starts: &[usize],
    initial: Units,
    simple: &[Simple<C>],
    forced_t: &[bool; TERMINAL + 1],
    dynp: &[Vec<f64>; 3],
    guard_shifts: [usize; 3],
) -> bool {
    if !starts
        .iter()
        .all(|&s| simple[s].ok && has_slack(initial, simple[s].need))
    {
        return false;
    }
    if starts.iter().all(|&s| forced_t[s]) {
        return true;
    }
    let first = starts[0];
    let max_need: Units =
        std::array::from_fn(|k| starts.iter().map(|&s| simple[s].need[k]).max().unwrap_or(0));
    let mut min_s = usize::MAX;
    for k in 0..3 {
        if initial[k] != 0 {
            min_s = min_s.min(guard_shifts[k]);
        }
    }
    let p_min: [f64; 3] = std::array::from_fn(|k| {
        if initial[k] == 0 {
            1.0
        } else {
            scale_down_bounds(dynp[k][0], guard_shifts[k] - min_s).0
        }
    });
    let p_max: [f64; 3] = std::array::from_fn(|k| {
        if max_need[k] == 0 {
            0.0
        } else {
            scale_down_bounds(dynp[k][max_need[k] - 1], guard_shifts[k] - min_s).1
        }
    });
    let mut t_lower = [0u64; TERMINAL + 1];
    let mut c_lower = [0.0f64; TERMINAL + 1];
    let mut c_upper = [0.0f64; TERMINAL + 1];
    let mut forced = [false; TERMINAL + 1];
    forced[TERMINAL] = true;
    for s in (first..TERMINAL).rev() {
        let mut vt = [u64::MAX; 3];
        let mut vc = [f64::INFINITY; 3];
        let mut min_t = u64::MAX;
        let mut min_c = f64::INFINITY;
        for k in 0..3 {
            if initial[k] == 0 {
                continue;
            }
            let [p, g, n] = edge(s, k);
            let q = (1000 - p) as u64;
            let p64 = p as u64;
            let same = p == 1000 || g == n;
            let tn = if same { t_lower[g] } else { t_lower[n] };
            let cn = if same { c_lower[g] } else { c_lower[n] };
            vt[k] = ATTEMPT_ONE + (p64 * t_lower[g] + q * tn) / 1000;
            vc[k] = p_min[k] + (p as f64 * c_lower[g] + (1000 - p) as f64 * cn) / 1000.0;
            min_t = min_t.min(vt[k]);
            min_c = min_c.min(vc[k]);
        }
        t_lower[s] = min_t;
        c_lower[s] = min_c;
        let a = simple[s];
        if a.ok {
            let [p, g, n] = edge(s, a.k);
            let same = p == 1000 || g == n;
            if forced[g] && (same || forced[n]) {
                let un = if same { c_upper[g] } else { c_upper[n] };
                let up = p_max[a.k] + (p as f64 * c_upper[g] + (1000 - p) as f64 * un) / 1000.0;
                c_upper[s] = up;
                let depth = CAPS[s][0];
                let up_hi = cost_bounds(up, depth).1;
                forced[s] = (0..3).all(|k| {
                    k == a.k
                        || initial[k] == 0
                        || vt[k] > a.z.t
                        || cost_bounds(vc[k], depth).0 > up_hi
                });
            }
        }
    }
    starts.iter().all(|&s| forced[s])
}

struct Gate {
    first: usize,
    end: usize,
    w: usize,
    len: usize,
    base: Vec<usize>,
    stream: Vec<u8>,
    stride: usize,
}

impl Gate {
    fn new(first: usize, w: usize, cap: Units, budget: &Budget) -> Result<Self> {
        let end = block_end(first);
        let [b, p, y] = cap;
        let plane = (p + 1) * (y + 1);
        budget.reserve(plane * size_of::<usize>())?;
        let mut base = filled(plane, 0usize)?;
        let mut len = 0;
        for i in 0..=p {
            for j in 0..=y {
                let x = 5 * i + 10 * j;
                base[i * (y + 1) + j] = len;
                if x <= w {
                    len += 1 + b.min((w - x) / 2);
                }
            }
        }
        let stride = (end - first).div_ceil(2);
        let stream_bytes = stride.checked_mul(len).ok_or("managed_payload_ceiling")?;
        budget.reserve(stream_bytes)?;
        let stream = filled(stream_bytes, 0u8)?;
        Ok(Self {
            first,
            end,
            w,
            len,
            base,
            stream,
            stride,
        })
    }

    #[inline(always)]
    fn id(&self, pt: usize, b: usize) -> usize {
        self.base[pt] + b
    }
}

#[derive(Default, Clone, Copy)]
struct Run {
    lo: usize,
    hi: usize,
    t: usize,
}

struct RootInfo {
    start: usize,
    mask: u8,
    uses: usize,
    fail: BigUint,
    stream: Vec<u8>,
}

#[derive(Clone)]
struct ExactRow {
    e: usize,
    attempts: BigUint,
    risk: BigUint,
}

struct ExactCache {
    entries: HashMap<(u16, u8, u8, u8), ExactRow>,
    bytes: usize,
}

impl ExactCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            bytes: 0,
        }
    }

    fn clear(&mut self, budget: &Budget) {
        if self.bytes != 0 {
            budget.release(self.bytes);
            self.bytes = 0;
        }
        self.entries = HashMap::new();
    }
}

struct Trace {
    p: BigUint,
    t: BigUint,
    d: BigUint,
    used: [BigUint; 3],
    by: [BigUint; 3],
}

impl Default for Trace {
    fn default() -> Self {
        Self {
            p: BigUint::zero(),
            t: BigUint::zero(),
            d: BigUint::zero(),
            used: [BigUint::zero(), BigUint::zero(), BigUint::zero()],
            by: [BigUint::zero(), BigUint::zero(), BigUint::zero()],
        }
    }
}

struct Builder<'a, C: Cost> {
    initial: Units,
    cap: Units,
    pitch: usize,
    bs: usize,
    model: Model,
    prices: &'a Prices,
    uniform: bool,
    a0_shifts: [usize; 3],
    guard_shifts: [usize; 3],
    fixed: [f64; 3],
    dynp: [Vec<f64>; 3],
    simple: &'a [Simple<C>],
    forced_t: &'a [bool; TERMINAL + 1],
    guaranteed: bool,
    limit: usize,
    budget: &'a Budget,
    front: &'a mut [Gate],
    alive: Vec<Vec<u8>>,
    local: Vec<u8>,
    cache: RefCell<ExactCache>,
    cache_live: Cell<bool>,
}

impl<C: Cost> Drop for Builder<'_, C> {
    fn drop(&mut self) {
        if self.cache_live.get() {
            self.cache.borrow_mut().clear(self.budget);
        }
    }
}

impl<C: Cost> Builder<'_, C> {
    #[inline(always)]
    fn at(&self, z: Units) -> usize {
        (z[1] * self.pitch + z[2]) * self.bs + z[0]
    }

    #[inline(always)]
    fn left(&self, z: Units) -> Units {
        [
            self.initial[0] - z[0],
            self.initial[1] - z[1],
            self.initial[2] - z[2],
        ]
    }

    fn runs(&self, first: usize, end: usize, gate_idx: Option<(usize, usize)>, lo: &mut [usize], runs: &mut Vec<Run>) {
        runs.clear();
        lo.fill(usize::MAX);
        let d = gate_idx.map_or(0, |(_, d)| d);
        let len = end - first;
        let max = d + len - 1;
        for i in 0..=self.cap[1].min(max / 5) {
            for j in 0..=self.cap[2].min((max - 5 * i) / 10) {
                let t = i * self.pitch + j;
                let x = 5 * i + 10 * j;
                let hi = self.cap[0].min((max - x) / 2);
                let mut l = lo[t];
                match gate_idx {
                    None => {
                        if i == 0 && j == 0 {
                            l = 0;
                        }
                    }
                    Some((g, d)) => {
                        if x <= d && (d - x).is_multiple_of(2) {
                            let b = (d - x) / 2;
                            if b <= hi && self.alive[g][self.front[g].id(t, b)] != 0 {
                                l = l.min(b);
                            }
                        }
                    }
                }
                if l > hi {
                    continue;
                }
                runs.push(Run { lo: l, hi, t });
                let s = first + 2 * l + x - d;
                if i < self.cap[1] {
                    let [per, a, n] = edge(s, 1);
                    if per < 1000 && a != n {
                        lo[t + self.pitch] = lo[t + self.pitch].min(l);
                    }
                }
                if j < self.cap[2] {
                    let [per, a, n] = edge(s, 2);
                    if per < 1000 && a != n {
                        lo[t + 1] = lo[t + 1].min(l);
                    }
                }
            }
        }
    }

    fn mark_exits(&mut self, next_g: usize, runs: &[Run]) {
        let next = &self.front[next_g];
        let next_first = next.first;
        let alive = &mut self.alive[next_g];
        let init = self.initial;
        let guaranteed = self.guaranteed;
        let mark_span = |alive: &mut [u8], base: usize, lo: usize, hi: usize, p: usize, y: usize| {
            let mut end_b = hi + 1;
            if guaranteed {
                while end_b > lo
                    && !certain(next_first, [init[0] - (end_b - 1), init[1] - p, init[2] - y])
                {
                    end_b -= 1;
                }
            }
            if lo < end_b {
                alive[base + lo..base + end_b].fill(1);
            }
        };
        for &Run { lo: l, hi, t } in runs {
            let p = t / self.pitch;
            let y = t % self.pitch;
            if l < self.cap[0] {
                mark_span(alive, next.base[t], l + 1, (hi + 1).min(self.cap[0]), p, y);
            }
            if p < self.cap[1] {
                mark_span(alive, next.base[t + self.pitch], l, hi, p + 1, y);
            }
            if y < self.cap[2] {
                mark_span(alive, next.base[t + 1], l, hi, p, y + 1);
            }
        }
    }

    fn mark(&mut self, starts: &[usize], lo: &mut [usize], runs: &mut Vec<Run>) -> Result<()> {
        if self.front.len() <= 1 {
            return Ok(());
        }
        let end0 = self.front[0].end;
        for &anchor in starts {
            self.budget.tick()?;
            self.runs(anchor, end0, None, lo, runs);
            self.mark_exits(1, runs);
        }
        for g in 1..self.front.len() - 1 {
            let first = self.front[g].first;
            let end = self.front[g].end;
            let w = self.front[g].w;
            for d in 0..=w {
                self.budget.tick()?;
                self.runs(first, end, Some((g, d)), lo, runs);
                self.mark_exits(g + 1, runs);
            }
        }
        Ok(())
    }

    #[inline(always)]
    fn stream_kit(&self, g: usize, offset: usize, step: usize, model: Model, batch: bool) -> usize {
        let bits = self.front[g].stream[offset + step];
        let shift = match (self.model, model, batch) {
            (Model::A0, _, false) => 0,
            (Model::A0, _, true) => 2,
            (Model::Guard, Model::A0, _) => 0,
            (Model::Guard, Model::Guard, false) => 2,
            (Model::Guard, Model::Guard, true) => 4,
        };
        ((bits >> shift) & 3) as usize
    }

    fn exact_gate(&self, g: usize, z0: Units, model: Model) -> Result<ExactRow> {
        let key = (
            ((model == Model::Guard) as u16) * 8 + g as u16,
            z0[0] as u8,
            z0[1] as u8,
            z0[2] as u8,
        );
        if let Some(row) = self.cache.borrow().entries.get(&key) {
            return Ok(row.clone());
        }
        let gate = &self.front[g];
        let s0 = gate.first;
        let u0 = self.left(z0);
        let e0 = exponent(s0, u0);
        let offset = gate.stride * gate.id(z0[1] * self.pitch + z0[2], z0[0]);
        let row = self.exact_chain(g, s0, z0, model, None, offset, e0)?;
        let entry_bytes = size_of::<((u16, u8, u8, u8), ExactRow)>()
            + 32
            + (row.attempts.bits() + row.risk.bits()).div_ceil(8) as usize;
        let mut cache = self.cache.borrow_mut();
        if cache.bytes + entry_bytes > EXACT_CACHE_CAP || self.budget.reserve(entry_bytes).is_err() {
            cache.clear(self.budget);
            if self.budget.reserve(entry_bytes).is_ok()
                && cache.entries.try_reserve(1).is_ok()
            {
                cache.bytes += entry_bytes;
                cache.entries.insert(key, row.clone());
            }
        } else if cache.entries.try_reserve(1).is_ok() {
            cache.bytes += entry_bytes;
            cache.entries.insert(key, row.clone());
        } else {
            self.budget.release(entry_bytes);
        }
        Ok(row)
    }

    fn exact_chain(
        &self,
        g: usize,
        mut s: usize,
        mut z: Units,
        model: Model,
        forced: Option<usize>,
        offset: usize,
        e0: usize,
    ) -> Result<ExactRow> {
        let mut scratch = self.budget.workspace();
        let limb = self.budget.power(e0).bits().div_ceil(8) as usize + 16;
        scratch.add(6 * (size_of::<BigUint>() + limb))?;
        let mut prob_num = BigUint::one();
        let mut attempts = BigUint::zero();
        let mut risk = BigUint::zero();
        let mut already_depleted = false;
        let mut step = 0usize;
        loop {
            self.budget.tick()?;
            let k = if let Some(fk) = forced {
                if step == 0 {
                    fk
                } else {
                    let bits = self.local[self.at(z)];
                    let mask = if model == Model::Guard {
                        bits >> 3
                    } else {
                        bits & 7
                    };
                    if mask == 0 {
                        3
                    } else {
                        mask.trailing_zeros() as usize
                    }
                }
            } else {
                self.stream_kit(g, offset, step, model, false)
            };
            if k == 3 {
                break;
            }
            let u_k = self.initial[k] - z[k];
            let mass_here = &prob_num * self.budget.power(e0 - step);
            attempts += &mass_here;
            if !already_depleted && u_k == 1 {
                risk += &mass_here;
                already_depleted = true;
            }
            let [per, g_next, n_next] = edge(s, k);
            z[k] += 1;
            let done = per == 1000 || g_next == n_next;
            if g_next != TERMINAL {
                let part = self.exact_gate(g + 1, z, model)?;
                let weight = if done {
                    &prob_num * self.budget.power(e0 - step - part.e)
                } else {
                    (&prob_num * (per as u32)) * self.budget.power(e0 - step - 1 - part.e)
                };
                attempts += &part.attempts * &weight;
                if !already_depleted {
                    risk += &part.risk * &weight;
                }
            }
            if done {
                break;
            }
            prob_num *= (1000 - per) as u32;
            s = n_next;
            step += 1;
        }
        Ok(ExactRow {
            e: e0,
            attempts,
            risk,
        })
    }

    #[cold]
    fn admissible(&self, g: usize, s: usize, z: Units, k: usize, k0: usize) -> Result<bool> {
        let e0 = exponent(s, self.left(z));
        let a = self.exact_chain(g, s, z, Model::A0, Some(k0), 0, e0)?;
        let v = self.exact_chain(g, s, z, Model::Guard, Some(k), 0, e0)?;
        Ok(v.attempts <= a.attempts && v.risk <= a.risk)
    }

    #[cold]
    fn close(
        &self,
        g: usize,
        s: usize,
        z: Units,
        model: Model,
        first: V<C>,
        k: usize,
        second: V<C>,
        other: usize,
    ) -> Result<Ordering> {
        let u0 = self.left(z);
        if first.t == ATTEMPT_ONE && second.t == ATTEMPT_ONE {
            return Ok(self
                .prices
                .single(model, u0, k, other)
                .then(first.risk().cmp(&second.risk())));
        }
        if model == Model::A0 && self.uniform {
            if first.yellow_attempts() && second.yellow_attempts() {
                let r1 = first.risk();
                let r2 = second.risk();
                if r1 == 0 || r2 == 0 || r1.abs_diff(r2) > CAPS[s][0] as u64 {
                    return Ok(r1.cmp(&r2));
                }
            }
            let e0 = exponent(s, u0);
            let a = self.exact_chain(g, s, z, model, Some(k), 0, e0)?;
            let b = self.exact_chain(g, s, z, model, Some(other), 0, e0)?;
            return Ok(a.attempts.cmp(&b.attempts).then(a.risk.cmp(&b.risk)));
        }
        self.compare(g, s, z, model, k, other)
    }

    #[cold]
    fn compare(
        &self,
        origin: usize,
        start: usize,
        z0: Units,
        model: Model,
        first: usize,
        second: usize,
    ) -> Result<Ordering> {
        let u0 = self.left(z0);
        let e0 = exponent(start, u0);
        let unit = BigInt::from(self.budget.power(e0).clone());
        let slot = 96 + unit.bits().div_ceil(8) as usize;
        let mut temp = self.budget.workspace();
        temp.add(8 * slot)?;
        let mut terms = HashMap::<(usize, usize), BigInt>::new();
        let mut attempts = BigInt::zero();
        let mut risk = BigInt::zero();
        let mut current = HashMap::<Units, BigInt>::new();
        let mut push_local = |forced_k: usize, mut mass: BigInt| -> Result<()> {
            let mut s = start;
            let mut z = z0;
            let mut step = 0usize;
            loop {
                self.budget.tick()?;
                let k = if step == 0 {
                    forced_k
                } else {
                    let bits = self.local[self.at(z)];
                    let mask = if model == Model::Guard {
                        bits >> 3
                    } else {
                        bits & 7
                    };
                    if mask == 0 {
                        3
                    } else {
                        mask.trailing_zeros() as usize
                    }
                };
                if k == 3 {
                    break;
                }
                let left = self.left(z);
                let spent = if model == Model::A0 { 0 } else { z[k] };
                if !terms.contains_key(&(k, spent)) {
                    temp.add(slot)?;
                    terms
                        .try_reserve(1)
                        .map_err(|_| "managed_payload_ceiling")?;
                }
                *terms.entry((k, spent)).or_default() += &mass;
                attempts += &mass;
                if game::first_depletion(u0, left, k) {
                    risk += &mass;
                }
                let [per, g_next, n_next] = edge(s, k);
                z[k] += 1;
                let done = per == 1000 || g_next == n_next;
                let great = if done {
                    std::mem::take(&mut mass)
                } else {
                    let v = (&mass / 1000u32) * per;
                    mass -= &v;
                    v
                };
                if g_next != TERMINAL {
                    if !current.contains_key(&z) {
                        temp.add(slot)?;
                        current
                            .try_reserve(1)
                            .map_err(|_| "managed_payload_ceiling")?;
                    }
                    *current.entry(z).or_insert_with(BigInt::zero) += great;
                }
                if done {
                    break;
                }
                s = n_next;
                step += 1;
            }
            Ok(())
        };
        push_local(first, unit.clone())?;
        push_local(second, -unit)?;
        for blk in (origin + 1)..self.front.len() {
            if current.is_empty() {
                break;
            }
            self.budget.check()?;
            let gate = &self.front[blk];
            let old_len = current.len();
            let mut next = HashMap::<Units, BigInt>::new();
            for (mut z, mut mass) in current {
                if mass.is_zero() {
                    continue;
                }
                let mut s = gate.first;
                let offset = gate.stride * gate.id(z[1] * self.pitch + z[2], z[0]);
                let mut step = 0usize;
                loop {
                    self.budget.tick()?;
                    let k = self.stream_kit(blk, offset, step, model, false);
                    if k == 3 {
                        break;
                    }
                    let left = self.left(z);
                    let spent = if model == Model::A0 { 0 } else { z[k] };
                    if !terms.contains_key(&(k, spent)) {
                        temp.add(slot)?;
                        terms
                            .try_reserve(1)
                            .map_err(|_| "managed_payload_ceiling")?;
                    }
                    *terms.entry((k, spent)).or_default() += &mass;
                    attempts += &mass;
                    if game::first_depletion(u0, left, k) {
                        risk += &mass;
                    }
                    let [per, g_next, n_next] = edge(s, k);
                    z[k] += 1;
                    let done = per == 1000 || g_next == n_next;
                    let great = if done {
                        std::mem::take(&mut mass)
                    } else {
                        let v = (&mass / 1000u32) * per;
                        mass -= &v;
                        v
                    };
                    if g_next != TERMINAL {
                        if !next.contains_key(&z) {
                            temp.add(slot)?;
                            next.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                        }
                        *next.entry(z).or_insert_with(BigInt::zero) += great;
                    }
                    if done {
                        break;
                    }
                    s = n_next;
                    step += 1;
                }
            }
            temp.remove(old_len * slot);
            current = next;
        }
        drop(current);
        let [cost_ord, att_ord, risk_ord] =
            self.prices
                .compare_terms(model, terms, attempts, risk, slot, self.budget)?;
        Ok(cost_ord.then(att_ord).then(risk_ord))
    }

    fn record_gate(&mut self, g: usize, z0: Units) {
        let gate = &mut self.front[g];
        let off = gate.stride * gate.id(z0[1] * self.pitch + z0[2], z0[0]);
        let first = gate.first;
        let streams = if self.model == Model::Guard { 3 } else { 2 };
        for which in 0..streams {
            let mut z = z0;
            let mut s = first;
            let mut pending = None::<(usize, usize)>;
            let mut i = 0usize;
            let use_guard = self.model == Model::Guard && which >= 1;
            let use_batch = (self.model == Model::A0 && which == 1)
                || (self.model == Model::Guard && which == 2);
            loop {
                let bits = self.local[self.at(z)];
                let mask = if use_guard { bits >> 3 } else { bits & 7 };
                let canonical = if mask == 0 {
                    3
                } else {
                    mask.trailing_zeros() as usize
                };
                let (k, room) = pending
                    .filter(|&(k, _)| mask & (1u8 << k) != 0)
                    .unwrap_or((canonical, self.limit));
                self.front[g].stream[off + i] |= (k as u8) << (2 * which);
                if k == 3 {
                    break;
                }
                let [p, x, n] = edge(s, k);
                if p == 1000 || x == n {
                    break;
                }
                pending = if use_batch && room > 1 && same_level(s, n) {
                    Some((k, room - 1))
                } else {
                    None
                };
                z[k] += 1;
                s = n;
                i += 1;
            }
        }
    }

    fn record_root(&self, start: usize, fail: BigUint) -> Result<RootInfo> {
        let end = self.front[0].end;
        let bits = self.local[0];
        let mask = if self.model == Model::Guard {
            bits >> 3
        } else {
            bits & 7
        };
        let kit = (mask != 0).then(|| mask.trailing_zeros() as usize);
        let mut uses = 0usize;
        if let Some(k) = kit {
            let mut s = start;
            let mut z = [0usize; 3];
            loop {
                uses += 1;
                z[k] += 1;
                let [p, _, n] = edge(s, k);
                let next_mask = if n < end {
                    let b = self.local[self.at(z)];
                    if self.model == Model::Guard {
                        b >> 3
                    } else {
                        b & 7
                    }
                } else {
                    0
                };
                if uses == self.limit
                    || p == 1000
                    || n == TERMINAL
                    || !same_level(s, n)
                    || next_mask & (1 << k) == 0
                {
                    break;
                }
                s = n;
            }
        }
        let stride = (end - start).div_ceil(2);
        self.budget.reserve(stride)?;
        let mut stream = filled(stride, 0u8)?;
        for which in 0..2 {
            let mut z = [0usize; 3];
            let mut s = start;
            let mut pending = None::<(usize, usize)>;
            let mut i = 0usize;
            let use_batch = which == 1;
            loop {
                let bits = self.local[self.at(z)];
                let m = if self.model == Model::Guard {
                    bits >> 3
                } else {
                    bits & 7
                };
                let canonical = if m == 0 {
                    3
                } else {
                    m.trailing_zeros() as usize
                };
                let (k, room) = pending
                    .filter(|&(k, _)| m & (1u8 << k) != 0)
                    .unwrap_or((canonical, self.limit));
                stream[i] |= (k as u8) << (2 * which);
                if k == 3 {
                    break;
                }
                let [p, x, n] = edge(s, k);
                if p == 1000 || x == n {
                    break;
                }
                pending = if use_batch && room > 1 && same_level(s, n) {
                    Some((k, room - 1))
                } else {
                    None
                };
                z[k] += 1;
                s = n;
                i += 1;
            }
        }
        Ok(RootInfo {
            start,
            mask,
            uses,
            fail,
            stream,
        })
    }

    #[inline(always)]
    fn choose<const GUARD: bool>(
        &self,
        g: usize,
        s: usize,
        z: Units,
        u: Units,
        allow: u8,
        xy: &[(Pair<C>, Pair<C>, usize, bool); 3],
        dynp: [f64; 3],
    ) -> Result<(Pair<C>, u8)> {
        let r = self.simple[s];
        let depth = CAPS[s][0];
        let d = depth as u64;
        let mut a = V::<C>::default();
        let mut mask = 0u8;
        let slack = r.ok && has_slack(u, r.need);
        if slack {
            a = r.z;
            mask = 1 << r.k;
        } else {
            for k in 0..3 {
                if allow & (1 << k) == 0 {
                    continue;
                }
                let (x, y, p, ystep) = xy[k];
                let v = comb(p, x.a, y.a, k, self.fixed[k], u[k] == 1, ystep);
                if mask != 0 {
                    match C::cmp_bounds(v, a, self.a0_shifts, depth) {
                        Some(Ordering::Greater) => continue,
                        Some(Ordering::Less) => {}
                        Some(Ordering::Equal) | None => {
                            match self.close(
                                g,
                                s,
                                z,
                                Model::A0,
                                v,
                                k,
                                a,
                                mask.trailing_zeros() as usize,
                            )? {
                                Ordering::Greater => continue,
                                Ordering::Equal => {
                                    mask |= 1 << k;
                                    continue;
                                }
                                Ordering::Less => {}
                            }
                        }
                    }
                }
                a = v;
                mask = 1 << k;
            }
        }
        if !GUARD {
            return Ok((Pair { a, v: a }, mask));
        }
        let canon = mask.trailing_zeros() as usize;
        if slack && self.forced_t[s] {
            let (x, y, p, ystep) = xy[canon];
            let v = comb(p, x.v, y.v, canon, dynp[canon], u[canon] == 1, ystep);
            return Ok((Pair { a, v }, mask | (mask << 3)));
        }
        let mut val = V::<C>::default();
        let mut best = 0u8;
        let a_risk = a.risk();
        let a_d_cert = a.d_certain();
        let a_yatt = a.yellow_attempts();
        for j in 0..3 {
            let k = (canon + j) % 3;
            if allow & (1 << k) == 0 {
                continue;
            }
            let (x, y, p, ystep) = xy[k];
            let v = comb(p, x.v, y.v, k, dynp[k], u[k] == 1, ystep);
            if j != 0 {
                let v_risk = v.risk();
                let cost_ord = C::cmp_bounds(v, val, self.guard_shifts, depth);
                if cost_ord == Some(Ordering::Greater)
                    || v.t > a.t + d
                    || v_risk > a_risk + d
                    || (a_risk == 0 && v_risk != 0)
                {
                    continue;
                }
                let t_ok = v.t == ATTEMPT_ONE
                    || v.t + d <= a.t
                    || (a_yatt && v.yellow_attempts());
                let d_ok = v_risk == 0
                    || a_d_cert
                    || u[canon] == 1
                    || v_risk + d <= a_risk;
                if (!t_ok || !d_ok) && !self.admissible(g, s, z, k, canon)? {
                    continue;
                }
                if cost_ord != Some(Ordering::Less) {
                    let old = best.trailing_zeros() as usize;
                    match self.close(g, s, z, Model::Guard, v, k, val, old)? {
                        Ordering::Greater => continue,
                        Ordering::Equal => {
                            best |= 1 << k;
                            if k < old {
                                val = v;
                            }
                            continue;
                        }
                        Ordering::Less => {}
                    }
                }
            }
            best = 1 << k;
            val = v;
        }
        Ok((Pair { a, v: val }, mask | (best << 3)))
    }

    // Keep the colour constant so the WASM loop reads only that candidate's
    // Guard children. The regular transition and its rounding are unchanged.
    #[inline(always)]
    fn guard_candidate<const LAST: bool, const K: usize>(
        s: usize,
        left: usize,
        price: f64,
        work: &[Pair<C>],
        normal: usize,
        next: &[Pair<C>],
        great: usize,
    ) -> V<C> {
        let [p, g, n] = edge(s, K);
        let same = p == 1000 || g == n;
        let x = if LAST { V::TERMINAL } else { next[great].v };
        let y = if same { x } else { work[normal].v };
        comb(p, x, y, K, price, left == 1, K == 2 || same)
    }

    // All three colours reached the primary optimum. A0's strict
    // unrestricted winner fits with spare inventory, so its risk is zero.
    // Keep choose()'s cyclic order, and defer all ambiguous comparisons
    // (including potential ties) to the full path with exact replay.
    #[inline(always)]
    fn guard_with_slack(
        &self,
        r: Simple<C>,
        depth: usize,
        blue: V<C>,
        purple: V<C>,
        yellow: V<C>,
    ) -> Option<(Pair<C>, u8)> {
        debug_assert!(r.ok && r.z.risk() == 0);
        let (mut v, first, second) = match r.k {
            0 => (blue, purple, yellow),
            1 => (purple, yellow, blue),
            _ => (yellow, blue, purple),
        };
        let mut best = r.k;
        let d = depth as u64;
        let mut consider = |k, alt: V<C>| {
            if alt.risk() != 0 || alt.t > r.z.t + d {
                return Some(());
            }
            match C::cmp_bounds(alt, v, self.guard_shifts, depth) {
                Some(Ordering::Greater) => return Some(()),
                Some(Ordering::Less) => {}
                _ => return None,
            }
            if alt.t != ATTEMPT_ONE
                && alt.t + d > r.z.t
                && !(r.z.yellow_attempts() && alt.yellow_attempts())
            {
                return None;
            }
            best = k;
            v = alt;
            Some(())
        };
        consider((r.k + 1) % 3, first)?;
        consider((r.k + 2) % 3, second)?;
        Some((Pair { a: r.z, v }, (1 << r.k) | (8 << best)))
    }

    fn sweep_diagonal<const LAST: bool, const GUARD: bool>(
        &mut self,
        g: usize,
        first: usize,
        d: usize,
        runs: &[Run],
        work: &mut [Pair<C>],
        next: &[Pair<C>],
        fail: &mut [BigUint],
        nf: &[BigUint],
        mut dest: Option<&mut [Pair<C>]>,
        mut df: Option<&mut [BigUint]>,
        cp: &mut Vec<Units>,
    ) -> Result<()> {
        cp.clear();
        let guaranteed = self.guaranteed;
        let next_base = if LAST {
            &[][..]
        } else {
            &self.front[g + 1].base[..]
        };
        for &Run { lo: l, hi, t } in runs.iter().rev() {
            self.budget.tick()?;
            let p = t / self.pitch;
            let y = t % self.pitch;
            let x = 5 * p + 10 * y;
            let idx = y * self.bs;
            let p1 = if GUARD { self.dynp[1][p] } else { 0.0 };
            let p2 = if GUARD { self.dynp[2][y] } else { 0.0 };
            let (nb0, nb1, nb2) = if LAST {
                (0, 0, 0)
            } else {
                (
                    next_base[t],
                    if p < self.cap[1] {
                        next_base[t + self.pitch]
                    } else {
                        0
                    },
                    if y < self.cap[2] {
                        next_base[t + 1]
                    } else {
                        0
                    },
                )
            };
            for b in (l..=hi).rev() {
                let s = first + 2 * b + x - d;
                let z = [b, p, y];
                let u = self.left(z);
                let loc = t * self.bs + b;
                let caps = CAPS[s];
                let mut mask = if u[0] >= caps[0] || u[1] >= caps[1] || u[2] >= caps[2] {
                    (u[0] != 0) as u8 | (((u[1] != 0) as u8) << 1) | (((u[2] != 0) as u8) << 2)
                } else {
                    certain_mask(s, u)
                };
                let ix = idx + b;
                if !guaranteed {
                    if mask == 0 {
                        let e = u[0] + u[1] + u[2];
                        let mut best = self.budget.power(e).clone();
                        if e >= game::min_positive(s) {
                            for k in 0..3 {
                                if u[k] == 0 {
                                    continue;
                                }
                                let [per, a, n] = edge(s, k);
                                let mut v = if LAST {
                                    BigUint::zero()
                                } else {
                                    let nid = match k {
                                        0 => nb0 + b + 1,
                                        1 => nb1 + b,
                                        _ => nb2 + b,
                                    };
                                    &nf[nid] * (if n == a { 1000 } else { per } as u32)
                                };
                                if n != a && per < 1000 {
                                    v += &fail[ix + [1, 0, self.bs][k]] * ((1000 - per) as u32);
                                }
                                match v.cmp(&best) {
                                    Ordering::Less => {
                                        best = v;
                                        mask = 1 << k;
                                    }
                                    Ordering::Equal if mask != 0 => mask |= 1 << k,
                                    _ => {}
                                }
                            }
                        }
                        fail[ix] = best;
                    } else {
                        fail[ix].set_zero();
                    }
                    if s == first {
                        if let Some(df_slice) = df.as_deref_mut() {
                            df_slice[self.front[g].id(t, b)] = fail[ix].clone();
                        }
                    }
                }
                let (pair, bits) = if mask != 0 {
                    let r = self.simple[s];
                    let slack = r.ok && has_slack(u, r.need);
                    let quick = if GUARD && slack && mask == 7 && !self.forced_t[s] {
                        self.guard_with_slack(
                            r,
                            caps[0],
                            Self::guard_candidate::<LAST, 0>(
                                s, u[0], self.dynp[0][b], work, ix + 1, next, nb0 + b + 1,
                            ),
                            Self::guard_candidate::<LAST, 1>(
                                s, u[1], p1, work, ix, next, nb1 + b,
                            ),
                            Self::guard_candidate::<LAST, 2>(
                                s, u[2], p2, work, ix + self.bs, next, nb2 + b,
                            ),
                        )
                    } else {
                        None
                    };
                    if let Some(chosen) = quick {
                        chosen
                    } else if slack && (!GUARD || self.forced_t[s]) {
                        let m = 1u8 << r.k;
                        if !GUARD {
                            (Pair { a: r.z, v: r.z }, m)
                        } else {
                            let k = r.k;
                            let [per, a, n] = edge(s, k);
                            let great = if LAST {
                                Pair::TERMINAL
                            } else {
                                let nid = match k {
                                    0 => nb0 + b + 1,
                                    1 => nb1 + b,
                                    _ => nb2 + b,
                                };
                                next[nid]
                            };
                            let same = per == 1000 || a == n;
                            let normal = if same {
                                great
                            } else {
                                work[ix + [1, 0, self.bs][k]]
                            };
                            let pk = match k {
                                0 => self.dynp[0][b],
                                1 => p1,
                                _ => p2,
                            };
                            let v = comb(per, great.v, normal.v, k, pk, u[k] == 1, k == 2 || same);
                            (Pair { a: r.z, v }, m | (m << 3))
                        }
                    } else {
                        let mut xy = [(Pair::default(), Pair::default(), 0usize, false); 3];
                        for k in 0..3 {
                            if mask & (1 << k) == 0 {
                                continue;
                            }
                            let [per, a, n] = edge(s, k);
                            let great = if LAST {
                                Pair::TERMINAL
                            } else {
                                let nid = match k {
                                    0 => nb0 + b + 1,
                                    1 => nb1 + b,
                                    _ => nb2 + b,
                                };
                                next[nid]
                            };
                            let same = per == 1000 || a == n;
                            let normal = if same {
                                great
                            } else {
                                work[ix + [1, 0, self.bs][k]]
                            };
                            xy[k] = (great, normal, per, k == 2 || same);
                        }
                        let p0 = if GUARD { self.dynp[0][b] } else { 0.0 };
                        self.choose::<GUARD>(g, s, z, u, mask, &xy, [p0, p1, p2])?
                    }
                } else {
                    (Pair::default(), 0)
                };
                self.local[loc] = bits;
                work[ix] = pair;
                if s == first {
                    if let Some(dest_slice) = dest.as_deref_mut() {
                        dest_slice[self.front[g].id(t, b)] = pair;
                        cp.push(z);
                    }
                }
            }
        }
        Ok(())
    }

    fn sweep_block<const LAST: bool, const GUARD: bool>(
        &mut self,
        g: usize,
        lo: &mut [usize],
        runs: &mut Vec<Run>,
        work: &mut [Pair<C>],
        next: &[Pair<C>],
        fail: &mut [BigUint],
        nf: &[BigUint],
        cp: &mut Vec<Units>,
        dest_ws: &mut Workspace<'_>,
    ) -> Result<(Vec<Pair<C>>, Vec<BigUint>)> {
        let first = self.front[g].first;
        let end = self.front[g].end;
        let w = self.front[g].w;
        let plen = self.front[g].len;
        let fail_limb = if self.guaranteed {
            0
        } else {
            let depth = self.initial.into_iter().sum::<usize>().min(CAPS[first][0]);
            size_of::<BigUint>() + self.budget.power(depth).bits().div_ceil(8) as usize + 8
        };
        let bytes =
            plen * size_of::<Pair<C>>() + if self.guaranteed { 0 } else { plen * fail_limb };
        dest_ws.add(bytes)?;
        let mut dest = filled(plen, Pair::<C>::default())?;
        let mut df = if self.guaranteed {
            Vec::new()
        } else {
            filled(plen, BigUint::zero())?
        };
        for d in 0..=w {
            self.runs(first, end, Some((g, d)), lo, runs);
            self.sweep_diagonal::<LAST, GUARD>(
                g,
                first,
                d,
                runs,
                work,
                next,
                fail,
                nf,
                Some(&mut dest),
                if self.guaranteed { None } else { Some(&mut df) },
                cp,
            )?;
            for i in 0..cp.len() {
                let z = cp[i];
                self.record_gate(g, z);
            }
        }
        Ok((dest, df))
    }

    fn sweep_roots<const LAST: bool, const GUARD: bool>(
        &mut self,
        starts: &[usize],
        lo: &mut [usize],
        runs: &mut Vec<Run>,
        work: &mut [Pair<C>],
        next: &[Pair<C>],
        fail: &mut [BigUint],
        nf: &[BigUint],
        cp: &mut Vec<Units>,
    ) -> Result<Vec<RootInfo>> {
        let end0 = self.front[0].end;
        let fail_limb = if self.guaranteed {
            0
        } else {
            let depth = self.initial.into_iter().sum::<usize>().min(CAPS[starts[0]][0]);
            self.budget.power(depth).bits().div_ceil(8) as usize + 8
        };
        self.budget
            .reserve(starts.len() * (size_of::<RootInfo>() + fail_limb))?;
        let mut roots = Vec::new();
        roots
            .try_reserve_exact(starts.len())
            .map_err(|_| "managed_payload_ceiling")?;
        for &anchor in starts {
            self.runs(anchor, end0, None, lo, runs);
            self.sweep_diagonal::<LAST, GUARD>(
                0, anchor, 0, runs, work, next, fail, nf, None, None, cp,
            )?;
            let f = if self.guaranteed {
                BigUint::zero()
            } else {
                fail[0].clone()
            };
            roots.push(self.record_root(anchor, f)?);
        }
        Ok(roots)
    }
}

fn shift_bounds(shifts: [usize; 3], initial: Units) -> (usize, usize) {
    let mut lo = usize::MAX;
    let mut hi = 0usize;
    for k in 0..3 {
        if initial[k] != 0 {
            lo = lo.min(shifts[k]);
            hi = hi.max(shifts[k]);
        }
    }
    if lo == usize::MAX { (0, 0) } else { (lo, hi) }
}

pub(super) struct Checkpoint {
    initial: Units,
    pitch: usize,
    model: Model,
    direct: bool,
    direct_kit: Vec<u8>,
    front: Vec<Gate>,
    roots: Vec<RootInfo>,
}

impl Checkpoint {
    pub(super) fn new(
        starts: &[usize],
        initial: Units,
        prices: &Prices,
        model: Model,
        limit: usize,
        budget: &Budget,
    ) -> Result<Self> {
        let cap = cap(starts[0], initial);
        let a0_shifts = prices.shifts_for(cap, Model::A0);
        let guard_shifts = if model == Model::Guard {
            prices.shifts_for(cap, Model::Guard)
        } else {
            a0_shifts
        };
        let (a0_lo, a0_hi) = shift_bounds(a0_shifts, initial);
        let (g_lo, g_hi) = shift_bounds(guard_shifts, initial);
        if a0_hi - a0_lo > 20 || (model == Model::Guard && g_hi - g_lo > 20) {
            Self::build::<VecCost>(
                starts,
                initial,
                cap,
                prices,
                model,
                limit,
                a0_shifts,
                guard_shifts,
                budget,
            )
        } else {
            Self::build::<ScalarCost>(
                starts,
                initial,
                cap,
                prices,
                model,
                limit,
                [a0_lo; 3],
                [g_lo; 3],
                budget,
            )
        }
    }

    fn build<C: Cost>(
        starts: &[usize],
        initial: Units,
        cap: Units,
        prices: &Prices,
        model: Model,
        limit: usize,
        a0_shifts: [usize; 3],
        guard_shifts: [usize; 3],
        budget: &Budget,
    ) -> Result<Self> {
        let first = starts[0];
        let guaranteed = starts.iter().all(|&s| certain(s, initial));
        let pitch = cap[2] + 1;
        let bs = cap[0] + 1;
        let mut fixed = [1.0f64; 3];
        for k in 0..3 {
            if initial[k] != 0 {
                fixed[k] = prices.f64_scaled(Model::A0, k, 0, a0_shifts[k], budget)?;
            }
        }
        let mut scratch = budget.workspace();
        let mut dynp = [Vec::new(), Vec::new(), Vec::new()];
        if model == Model::Guard {
            for (k, vec) in dynp.iter_mut().enumerate() {
                let n = cap[k] + 1;
                scratch.add(n * size_of::<f64>())?;
                *vec = filled(n, 1.0f64)?;
                for spent in 0..cap[k] {
                    vec[spent] =
                        prices.f64_scaled(Model::Guard, k, spent, guard_shifts[k], budget)?;
                }
            }
        }
        let simple_bytes = (TERMINAL + 1) * size_of::<Simple<C>>();
        scratch.add(simple_bytes)?;
        let simple = linear::<C>(initial, fixed, a0_shifts, budget)?;
        let forced_t = forced_attempts(initial, &simple);
        let direct = if !guaranteed {
            false
        } else if model == Model::A0 {
            starts
                .iter()
                .all(|&s| simple[s].ok && has_slack(initial, simple[s].need))
        } else {
            guard_direct(starts, initial, &simple, &forced_t, &dynp, guard_shifts)
        };
        if direct {
            budget.reserve(TERMINAL + 1)?;
            let mut direct_kit = filled(TERMINAL + 1, 0u8)?;
            for s in 0..=TERMINAL {
                direct_kit[s] = simple[s].k as u8;
            }
            let mut front = Vec::new();
            let mut s = first;
            while s < TERMINAL {
                let end = block_end(s);
                front.push(Gate {
                    first: s,
                    end,
                    w: 0,
                    len: 0,
                    base: Vec::new(),
                    stream: Vec::new(),
                    stride: 0,
                });
                s = edge(s, 0)[1];
            }
            return Ok(Self {
                initial,
                pitch,
                model,
                direct: true,
                direct_kit,
                front,
                roots: Vec::new(),
            });
        }
        let max_w = 2 * cap[0] + 5 * cap[1] + 10 * cap[2];
        let mut front = Vec::new();
        let mut alive = Vec::new();
        let mut w = 0usize;
        let mut s = first;
        while s < TERMINAL {
            let end = block_end(s);
            if front.is_empty() {
                front.push(Gate {
                    first: s,
                    end,
                    w: 0,
                    len: 0,
                    base: Vec::new(),
                    stream: Vec::new(),
                    stride: 0,
                });
                alive.push(Vec::new());
            } else {
                let gate = Gate::new(s, w.min(max_w), cap, budget)?;
                scratch.add(gate.len)?;
                alive.push(filled(gate.len, 0u8)?);
                front.push(gate);
            }
            w += end - s + 9;
            s = edge(s, 0)[1];
        }
        let plane = (cap[1] + 1) * pitch;
        let local_bytes = plane.checked_mul(bs).ok_or("managed_payload_ceiling")?;
        scratch.add(local_bytes)?;
        let local = filled(local_bytes, 0u8)?;
        let work_len = bs * pitch;
        scratch.add(work_len * size_of::<Pair<C>>())?;
        let mut work = filled(work_len, Pair::<C>::default())?;
        let mut fail = if guaranteed {
            Vec::new()
        } else {
            let depth = initial.into_iter().sum::<usize>().min(CAPS[first][0]);
            let limb = size_of::<BigUint>() + budget.power(depth).bits().div_ceil(8) as usize + 8;
            scratch.add(work_len * limb)?;
            filled(work_len, BigUint::zero())?
        };
        scratch.add(plane * (size_of::<usize>() + size_of::<Run>() + size_of::<Units>()))?;
        let mut lo = filled(plane, usize::MAX)?;
        let mut runs = Vec::new();
        runs.try_reserve_exact(plane)
            .map_err(|_| "managed_payload_ceiling")?;
        let mut cp = Vec::new();
        cp.try_reserve_exact(plane)
            .map_err(|_| "managed_payload_ceiling")?;
        let mut active_iter = (0..3).filter(|&k| initial[k] != 0);
        let uniform = match active_iter.next() {
            None => true,
            Some(first_k) => active_iter
                .all(|k| prices.single(Model::A0, initial, first_k, k) == Ordering::Equal),
        };
        let mut builder = Builder {
            initial,
            cap,
            pitch,
            bs,
            model,
            prices,
            uniform,
            a0_shifts,
            guard_shifts,
            fixed,
            dynp,
            simple: &simple,
            forced_t: &forced_t,
            guaranteed,
            limit,
            budget,
            front: &mut front,
            alive,
            local,
            cache: RefCell::new(ExactCache::new()),
            cache_live: Cell::new(true),
        };
        builder.mark(starts, &mut lo, &mut runs)?;
        let mut next = Vec::new();
        let mut nf = Vec::new();
        let mut next_ws = budget.workspace();
        let blocks = builder.front.len();
        for g in (1..blocks).rev() {
            let last = g + 1 == blocks;
            let mut cur_ws = budget.workspace();
            let (dest, df) = match (last, model == Model::Guard) {
                (true, true) => builder.sweep_block::<true, true>(
                    g, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp, &mut cur_ws,
                )?,
                (true, false) => builder.sweep_block::<true, false>(
                    g, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp, &mut cur_ws,
                )?,
                (false, true) => builder.sweep_block::<false, true>(
                    g, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp, &mut cur_ws,
                )?,
                (false, false) => builder.sweep_block::<false, false>(
                    g, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp, &mut cur_ws,
                )?,
            };
            drop(next);
            drop(nf);
            drop(next_ws);
            next = dest;
            nf = df;
            next_ws = cur_ws;
        }
        let last0 = blocks == 1;
        let roots = match (last0, model == Model::Guard) {
            (true, true) => builder.sweep_roots::<true, true>(
                starts, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp,
            )?,
            (true, false) => builder.sweep_roots::<true, false>(
                starts, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp,
            )?,
            (false, true) => builder.sweep_roots::<false, true>(
                starts, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp,
            )?,
            (false, false) => builder.sweep_roots::<false, false>(
                starts, &mut lo, &mut runs, &mut work, &next, &mut fail, &nf, &mut cp,
            )?,
        };
        drop(next);
        drop(nf);
        drop(next_ws);
        drop(builder);
        drop(scratch);
        Ok(Self {
            initial,
            pitch,
            model,
            direct: false,
            direct_kit: Vec::new(),
            front,
            roots,
        })
    }

    #[inline(always)]
    fn gate_kit(&self, g: usize, offset: usize, step: usize, batch: bool) -> usize {
        let bits = self.front[g].stream[offset + step];
        let shift = match (self.model, batch) {
            (Model::A0, false) => 0,
            (Model::A0, true) => 2,
            (Model::Guard, false) => 2,
            (Model::Guard, true) => 4,
        };
        ((bits >> shift) & 3) as usize
    }

    fn trace_root(&self, start: usize, root: Option<&RootInfo>, batch: bool, budget: &Budget) -> Result<Trace> {
        let e = exponent(start, self.initial);
        let unit = budget.power(e);
        let slot = 96 + unit.bits().div_ceil(8) as usize;
        let mut scratch = budget.workspace();
        scratch.add(9 * (size_of::<BigUint>() + (unit.bits() + 12).div_ceil(8) as usize))?;
        scratch.add(slot)?;
        let mut tr = Trace::default();
        let mut current = HashMap::<Units, BigUint>::new();
        current
            .try_reserve(1)
            .map_err(|_| "managed_payload_ceiling")?;
        current.insert([0, 0, 0], unit.clone());
        for g in 0..self.front.len() {
            if current.is_empty() {
                break;
            }
            budget.check()?;
            let gate = &self.front[g];
            let old_len = current.len();
            let mut next = HashMap::<Units, BigUint>::new();
            for (mut z, mut m) in current {
                let mut s = if g == 0 { start } else { gate.first };
                let offset = if g == 0 || self.direct {
                    0
                } else {
                    gate.stride * gate.id(z[1] * self.pitch + z[2], z[0])
                };
                let mut step = 0usize;
                loop {
                    budget.tick()?;
                    let k = if self.direct {
                        self.direct_kit[s] as usize
                    } else if g == 0 {
                        let bits = root.unwrap().stream[step];
                        ((bits >> if batch { 2 } else { 0 }) & 3) as usize
                    } else {
                        self.gate_kit(g, offset, step, batch)
                    };
                    if k == 3 {
                        break;
                    }
                    tr.t += &m;
                    tr.used[k] += &m;
                    if z[k] + 1 == self.initial[k] {
                        tr.by[k] += &m;
                        if !(0..3).any(|j| self.initial[j] > 0 && z[j] == self.initial[j]) {
                            tr.d += &m;
                        }
                    }
                    let [p, x, n] = edge(s, k);
                    z[k] += 1;
                    let done = p == 1000 || x == n;
                    let great = if done {
                        std::mem::take(&mut m)
                    } else {
                        let v = (&m / 1000u32) * p;
                        m -= &v;
                        v
                    };
                    if x == TERMINAL {
                        tr.p += great;
                    } else {
                        if !next.contains_key(&z) {
                            scratch.add(slot)?;
                            next.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                        }
                        *next.entry(z).or_insert_with(BigUint::zero) += great;
                    }
                    if done {
                        break;
                    }
                    s = n;
                    step += 1;
                }
            }
            scratch.remove(old_len * slot);
            current = next;
        }
        Ok(tr)
    }

    pub(super) fn decide(&self, start: usize, limit: usize, budget: &Budget) -> Result<Decision> {
        let (mask, kit, uses, root) = if self.direct {
            let k = self.direct_kit[start] as usize;
            let mut s = start;
            let mut uses = 0usize;
            loop {
                uses += 1;
                let [p, _, n] = edge(s, k);
                if uses == limit
                    || p == 1000
                    || n == TERMINAL
                    || !same_level(s, n)
                    || self.direct_kit[n] as usize != k
                {
                    break;
                }
                s = n;
            }
            (1u8 << k, Some(k), uses, None)
        } else {
            let r = self
                .roots
                .iter()
                .find(|r| r.start == start)
                .ok_or("missing_policy_row")?;
            let kit = (r.mask != 0).then(|| r.mask.trailing_zeros() as usize);
            (r.mask, kit, r.uses, Some(r))
        };
        let a = self.trace_root(start, root, false, budget)?;
        let v = self.trace_root(start, root, true, budget)?;
        if a.t != v.t || a.d != v.d {
            return Err("batch_policy_mismatch");
        }
        let unit = budget.power(exponent(start, self.initial));
        let expected_fail = root.map_or_else(BigUint::zero, |r| r.fail.clone());
        if &v.p + &expected_fail != *unit {
            return Err("policy_lost_success_probability");
        }
        let wire = |n| Wire::ratio(n, unit);
        Ok(Decision {
            kit,
            mask,
            uses,
            p: wire(v.p),
            total: wire(v.t * 10u32),
            depleted: wire(v.d),
            consumed: v.used.map(|n| wire(n * 10u32)),
            by_color: v.by.map(wire),
        })
    }
}
