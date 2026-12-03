//! Axis 3: v4 M2 direct log-residual solver and observation-based reactive CEM/SAA policies.
//! `op`: `m2Solve`, `cemTrain`, `cemAct`, `saaAct`, or `benchmark`. Rationals
//! use the crate wire format; a non-finite M2 loss is the string `"Infinity"`.
//! Benchmark worlds are the TS metricsHarness tapes (`receipts`, `recovery`,
//! `rollSeed`), so callers can replay the same worlds across implementations.
use crate::policy_game::*;
use crate::{wire, Edge, Json, Result, Units, WireQ, Q, TERMINAL};
use num_traits::{One, ToPrimitive, Zero};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::array::from_fn;
use std::cmp::Ordering;
use std::collections::{BTreeMap, HashMap};
use std::cell::{Cell, OnceCell, RefCell};
use num_bigint::BigUint;
use std::rc::Rc;
mod adaptive_wait;
mod endpoint;
mod rb_endpoint;
mod fixed_cem;
mod horizon_endpoint;
mod horizon_boxes;
mod horizon_supply;
mod horizon_gap;
#[cfg(test)]
mod horizon_oracle_tests;
use endpoint::Endpoint;

type Triple = [f64; 3];
const DAY: f64 = 86_400_000.0;
const MAX_SAFE: u64 = (1 << 53) - 1;
const MAX_ROWS: usize = 64_000;
const MAX_WORK: usize = 5_000_000;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limits { max_memo_entries: Option<usize>, max_transitions: Option<usize> }

struct Budget { rows: Cell<usize>, work: Cell<usize> }
type SharedBudget = Rc<Budget>;

impl Limits {
    fn budget(self) -> Result<SharedBudget> {
        let rows = self.max_memo_entries.unwrap_or(MAX_ROWS);
        let work = self.max_transitions.unwrap_or(MAX_WORK);
        if rows > MAX_ROWS || work > MAX_WORK { return Err("invalid_v4_work_limits"); }
        Ok(Rc::new(Budget { rows: Cell::new(rows), work: Cell::new(work) }))
    }
}

fn admit(bytes: usize) -> Result<()> {
    #[cfg(target_arch="wasm32")]
    if !crate::allocation::can_admit(bytes.saturating_add(2 * 1024 * 1024)) {
        return Err("managed_payload_ceiling");
    }
    let _ = bytes;
    Ok(())
}

impl Budget {
    fn tick(&self) -> Result<()> {
        self.work.set(self.work.get().checked_sub(1).ok_or("v4_transition_limit")?);
        admit(0)
    }

    fn memo(&self) -> Result<()> {
        self.rows.set(self.rows.get().checked_sub(1).ok_or("v4_memo_limit")?);
        admit(0)
    }
}

fn number(q: &Q) -> f64 {
    q.to_f64().unwrap()
}

fn valid_stock(stock: Units) -> bool {
    stock.iter().all(|&x| x as u64 <= MAX_SAFE)
}

fn add_stock(mut stock: Units, receipt: Units) -> Result<Units> {
    for k in 0..3 {
        stock[k] = stock[k].checked_add(receipt[k]).ok_or("stock_overflow")?;
    }
    valid_stock(stock).then_some(stock).ok_or("stock_overflow")
}

fn valid_gain(g: Triple) -> bool {
    g.iter().all(|x| x.is_finite() && *x >= 0.)
}

fn piece_q(x: usize) -> Q {
    Q::from_integer(x.into())
}

fn rate(p: usize) -> Q {
    Q::new(p.into(), 1000.into())
}

// The host ln_1p differs from the TS runtime by one ULP at 10/16. That
// difference is observable in the exact rational objective. These are the
// positive-input fdlibm log/log1p kernels used by the reference V8 runtime.
//
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this software is freely
// granted, provided that this notice is preserved.
mod reference_log {
    const HI: f64 = f64::from_bits(0x3fe62e42fee00000);
    const LO: f64 = f64::from_bits(0x3dea39ef35793c76);
    const A: [f64; 7] = [
        f64::from_bits(0x3fe5555555555593), f64::from_bits(0x3fd999999997fa04),
        f64::from_bits(0x3fd2492494229359), f64::from_bits(0x3fcc71c51d8e78af),
        f64::from_bits(0x3fc7466496cb03de), f64::from_bits(0x3fc39a09d078c69f),
        f64::from_bits(0x3fc2f112df3e5244),
    ];

    fn reduced(x: f64, half: bool) -> f64 {
        let mantissa = x.to_bits() & ((1u64 << 52) - 1);
        f64::from_bits(mantissa | ((1023 - half as u64) << 52)) - 1.
    }

    pub(super) fn ln(mut x: f64) -> f64 {
        let mut k = 0;
        if x < f64::MIN_POSITIVE {
            x *= (1u64 << 54) as f64;
            k -= 54;
        }
        let high = (x.to_bits() >> 32) as i32;
        let mantissa = high & 0xfffff;
        let half = mantissa + 0x95f64 >= 0x100000;
        k += (high >> 20) - 1023 + i32::from(half);
        let dk = k as f64;
        let f = reduced(x,half);
        if (mantissa+2) & 0xfffff < 3 {
            if f == 0. { return dk*HI + dk*LO; }
            let r = f*f*(0.5 - (1./3.)*f);
            return if k == 0 { f-r } else { dk*HI - ((r-dk*LO)-f) };
        }
        let s = f/(2.+f);
        let z = s*s;
        let w = z*z;
        let r = z*(A[0]+w*(A[2]+w*(A[4]+w*A[6]))) + w*(A[1]+w*(A[3]+w*A[5]));
        if (0x6147a..=0x6b851).contains(&mantissa) {
            let h = 0.5*f*f;
            if k == 0 { f-(h-s*(h+r)) } else { dk*HI-((h-(s*(h+r)+dk*LO))-f) }
        } else {
            let t = s*(f-r);
            if k == 0 { f-t } else { dk*HI-((t-dk*LO)-f) }
        }
    }

    pub(super) fn ln_1p(x: f64) -> f64 {
        let high = (x.to_bits() >> 32) as u32;
        if high < 0x3c900000 { return x; }
        if high < 0x3e200000 { return x-x*x*0.5; }
        let (k,f,c,tiny) = if high < 0x3fda827a {
            (0.,x,0.,false)
        } else {
            let u = if high < 0x43400000 { 1.+x } else { x };
            let word = (u.to_bits() >> 32) as i32;
            let e = (word >> 20) - 1023;
            let c = if high >= 0x43400000 { 0. } else if e > 0 { (1.-(u-x))/u } else { (x-(u-1.))/u };
            let h = word & 0xfffff;
            let half = h >= 0x6a09e;
            ((e+i32::from(half)) as f64,reduced(u,half),c,h == 0 || (0x100000-h) >> 2 == 0)
        };
        let h = 0.5*f*f;
        if tiny {
            if f == 0. { return k*HI+(c+k*LO); }
            let r = h*(1.-(2./3.)*f);
            return if k == 0. { f-r } else { k*HI-((r-(k*LO+c))-f) };
        }
        let s = f/(2.+f);
        let z = s*s;
        let r = z*(A[0]+z*(A[1]+z*(A[2]+z*(A[3]+z*(A[4]+z*(A[5]+z*A[6]))))));
        if k == 0. { f-(h-s*(h+r)) } else { k*HI-((h-(s*(h+r)+(k*LO+c)))-f) }
    }
}

fn step_loss(remaining: usize, gain: f64) -> f64 {
    let residual = (remaining - 10) as f64 + gain;
    if residual == 0. {
        f64::INFINITY
    } else if residual < 1. {
        reference_log::ln(10. + residual) - reference_log::ln(residual)
    } else {
        reference_log::ln_1p(10. / residual)
    }
}

#[derive(Clone, Copy, Deserialize, Default, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
enum StopPolicy {
    #[default]
    Allowed,
    OnlyWhenNoAction,
}

// Each numerator is over 1000^decimal * 2^binary. Aligning scales never
// requires reduction, even for mixtures of subnormal IEEE inputs.
#[derive(Clone)]
struct Scaled { n: BigUint, decimal: u32, binary: u32 }

impl Scaled {
    fn float(x: f64) -> Self {
        if x == 0. { return Self { n:0u8.into(), decimal:0,binary:0 }; }
        let bits = x.to_bits();
        let biased = ((bits >> 52) & 2047) as i32;
        let mut mant = (bits & ((1<<52)-1)) | (u64::from(biased != 0)<<52);
        let shift = mant.trailing_zeros();
        mant >>= shift;
        let exp = biased.max(1)-1075+shift as i32;
        Self { n:BigUint::from(mant) << exp.max(0) as usize, decimal:0, binary:(-exp).max(0) as u32 }
    }

    fn aligned(&self, d:u32, b:u32, weight:u32) -> BigUint {
        if self.n.is_zero() { return BigUint::zero(); }
        let shift = b-self.binary;
        let exp = d-self.decimal;
        if let Some(v) = self.n.to_u128().and_then(|v| v.checked_mul(weight.into()))
            .and_then(|v| v.checked_mul(1000u128.checked_pow(exp)?))
            .filter(|v| v.leading_zeros() >= shift && shift < 128) {
            return (v << shift).into();
        }
        let mut v = &self.n * weight;
        if exp != 0 { v *= BigUint::from(1000u16).pow(exp); }
        v << shift
    }

    fn combine(&self, rhs:&Self, p:Option<u32>) -> Self {
        let d = self.decimal.max(rhs.decimal);
        let b = self.binary.max(rhs.binary);
        let n = self.aligned(d,b,p.unwrap_or(1)) + rhs.aligned(d,b,p.map_or(1,|p| 1000-p));
        Self { n, decimal:d+u32::from(p.is_some()),binary:b }
    }

    fn cmp(&self,rhs:&Self) -> Ordering {
        let d = self.decimal.max(rhs.decimal);
        let b = self.binary.max(rhs.binary);
        self.aligned(d,b,1).cmp(&rhs.aligned(d,b,1))
    }

    fn rational(&self) -> Q {
        crate::rational(&self.n,&(BigUint::from(1000u16).pow(self.decimal) << self.binary))
    }
}

#[derive(Clone)]
struct Value(Rc<Expression>);
struct Expression { lo:f64, hi:f64, operands:Option<(Value,Value,Option<u32>)>, exact:OnceCell<Scaled> }
impl Value {
    fn point(x:f64) -> Self {
        Self(Rc::new(Expression { lo:x,hi:x,operands:None,exact:Default::default() }))
    }

    fn exact(&self) -> &Scaled {
        self.0.exact.get_or_init(|| match &self.0.operands {
            None => Scaled::float(self.0.lo),
            Some((a,b,p)) => a.exact().combine(b.exact(),*p)
        })
    }

    fn combine(&self,rhs:&Self,p:Option<u32>) -> Self {
        if let Some(w) = p {
            if w == 1000 || Rc::ptr_eq(&self.0,&rhs.0) ||
                (self.0.lo == self.0.hi && self.0.lo == rhs.0.lo && rhs.0.lo == rhs.0.hi) { return self.clone(); }
            if w == 0 { return rhs.clone(); }
        }
        // Inputs are nonnegative; all operations are monotone. Round each
        // endpoint outward after *every* primitive operation.
        let bound = |a:f64,b:f64,upper:bool| {
            let out = |x:f64| if upper { x.next_up() } else { x.next_down().max(0.) };
            match p {
                None => out(a+b),
                Some(w) => out(out(out(a*w as f64)+out(b*(1000-w) as f64))/1000.)
            }
        };
        Self(Rc::new(Expression { lo:bound(self.0.lo,rhs.0.lo,false),hi:bound(self.0.hi,rhs.0.hi,true),
            operands:Some((self.clone(),rhs.clone(),p)),exact:Default::default() }))
    }

    fn cmp(&self,b:&Self) -> Ordering {
        if self.0.hi < b.0.lo { Ordering::Less }
        else if self.0.lo > b.0.hi { Ordering::Greater }
        else if Rc::ptr_eq(&self.0,&b.0) { Ordering::Equal }
        else { self.exact().cmp(b.exact()) }
    }
}

#[derive(Clone)]
struct LogRow {
    p: Value,
    loss: Option<Value>,
    pieces: Value,
    kit: Option<usize>,
}

impl LogRow {
    fn compare(&self, b: &Self, pieces_only: bool) -> Ordering {
        self.p.cmp(&b.p).then_with(|| match (&self.loss, &b.loss) {
            _ if pieces_only => Ordering::Equal,
            (Some(a), Some(b)) => b.cmp(a),
            (a, b) => a.is_some().cmp(&b.is_some()),
        }).then_with(|| b.pieces.cmp(&self.pieces))
    }
}

type Node = (usize, Units);
struct LogResidualSolver {
    budget: SharedBudget,
    gain: Triple,
    stop: StopPolicy,
    edges: Vec<[Edge; 3]>,
    increments: [HashMap<usize, Option<Value>>; 3],
    rows: [HashMap<Node, LogRow>; 2],
}

impl LogResidualSolver {
    fn new(gain: Triple, stop: StopPolicy, budget: SharedBudget) -> Result<Self> {
        if !valid_gain(gain) { return Err("invalid_forecast_gain"); }
        Ok(Self { budget, gain, stop, edges: canonical_edges(), increments: Default::default(), rows: Default::default() })
    }

    fn row(&mut self, sid: usize, stock: Units, pieces_only: bool) -> Result<LogRow> {
        let mode = pieces_only as usize;
        self.budget.tick()?;
        if let Some(hit) = self.rows[mode].get(&(sid, stock)) { return Ok(hit.clone()); }
        self.budget.memo()?;
        let mut best = (self.stop == StopPolicy::Allowed || sid == TERMINAL || stock.iter().all(|&s| s < 10))
            .then(|| LogRow { p: Value::point(u8::from(sid == TERMINAL) as f64), loss: Some(Value::point(0.)), pieces: Value::point(0.), kit: None });
        if sid < TERMINAL {
            for k in 0..3 {
                if stock[k] < 10 { continue; }
                let mut left = stock;
                left[k] -= 10;
                let [p, g, n] = self.edges[sid][k];
                let great = self.row(g, left, pieces_only)?;
                let normal = if p == 1000 || n == g { great.clone() } else { self.row(n, left, pieces_only)? };
                let mix = |a: &Value, b: &Value| a.combine(b,Some(p as u32));
                let success = mix(&great.p,&normal.p);
                if best.as_ref().is_some_and(|b| success.cmp(&b.p).is_lt()) { continue; }
                let step = self.increments[k].entry(stock[k])
                    .or_insert_with(|| {
                        let x = step_loss(stock[k],self.gain[k]);
                        x.is_finite().then(|| Value::point(x))
                    });
                let loss = match (step.as_ref(), great.loss.as_ref(), normal.loss.as_ref()) {
                    (Some(s), Some(a), Some(b)) => Some(s.combine(&mix(a,b),None)),
                    _ => None,
                };
                let candidate = LogRow {
                    p: success, loss,
                    pieces: Value::point(10.).combine(&mix(&great.pieces, &normal.pieces),None), kit: Some(k),
                };
                if best.as_ref().is_none_or(|b| candidate.compare(b, pieces_only).is_gt()) { best = Some(candidate); }
            }
        }
        let mut best = best.unwrap();
        if !pieces_only && best.loss.is_none() { best = self.row(sid, stock, true)?; }
        self.rows[mode].try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
        self.rows[mode].insert((sid, stock), best.clone());
        Ok(best)
    }

    fn action(&mut self, mut sid: usize, mut stock: Units, limit: usize) -> Result<Action> {
        let root = self.row(sid, stock, false)?;
        let Some(kit) = root.kit else { return Ok(Action::Wait) };
        let max = limit.min(legal_batch_max(sid, stock, kit));
        let mut len = 1;
        while len < max {
            let [p, _, n] = self.edges[sid][kit];
            if p == 1000 { break; }
            stock[kit] -= 10;
            sid = n;
            if self.row(sid, stock, root.loss.is_none())?.kit != Some(kit) { break; }
            len += 1;
        }
        Ok(Action::Use(kit, len))
    }

    fn solve(&mut self, sid: usize, stock: Units, first_action_only: bool) -> Result<Json> {
        if sid > TERMINAL || !valid_stock(stock) { return Err("invalid_research_root"); }
        let root = self.row(sid, stock, false)?;
        let len = match self.action(sid, stock, usize::MAX)? { Action::Wait => 0, Action::Use(_, n) => n };
        let loss = root.loss.as_ref().map(|v| v.exact().rational());
        let mut result = json!({
            "p15":wire(&root.p.exact().rational()), "pieces":wire(&root.pieces.exact().rational()), "firstKit":root.kit,
            "expectedLoss":loss.as_ref().map_or_else(|| json!("Infinity"), |q| json!(number(q))),
            "exactExpectedLoss":loss.as_ref().map(wire), "policyPreservingBatchLen":len
        });
        if first_action_only { return Ok(result); }
        let mut layer = BTreeMap::from([((sid, stock), Q::one())]);
        let mut terminals = Vec::new();
        let mut consumed: [Q; 3] = Default::default();
        let mut depletion: [Q; 3] = Default::default();
        while !layer.is_empty() {
            let mut next: BTreeMap<Node, Q> = BTreeMap::new();
            for ((s, mut left), mass) in layer {
                if let Some(k) = self.row(s, left, root.loss.is_none())?.kit {
                    left[k] -= 10;
                    let [p, g, n] = self.edges[s][k];
                    for (child, weight) in [(g, p), (n, 1000-p)] {
                        if weight > 0 { *next.entry((child, left)).or_default() += &mass * rate(weight); }
                    }
                } else {
                    for k in 0..3 {
                        consumed[k] += &mass * piece_q(stock[k] - left[k]);
                        if left[k] < 10 { depletion[k] += &mass; }
                    }
                    terminals.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                    terminals.push(json!({"sid": s, "remaining": left, "mass": wire(&mass)}));
                }
            }
            layer = next;
        }
        result["terminals"] = Json::Array(terminals);
        result["expectedConsumed"] = json!(consumed.each_ref().map(wire));
        result["depletion"] = json!(depletion.each_ref().map(wire));
        Ok(result)
    }
}

#[derive(Deserialize)]
struct Outcome { pieces: Units, mass: WireQ }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpochInput { at: i64, by_cohort: Vec<Vec<Outcome>> }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Problem {
    sid: usize, stock: Units, as_of: i64, deadline: i64,
    epochs: Option<Vec<EpochInput>>, prior: Option<Vec<WireQ>>, #[serde(default)] use_cached_supply: bool,
    gain: Option<Triple>, batch_limit: Option<usize>,
}

fn log_q(q: &Q) -> f64 {
    if q.is_zero() { return f64::NEG_INFINITY; }
    let ns = q.numer().bits().saturating_sub(53);
    let ds = q.denom().bits().saturating_sub(53);
    let n = (q.numer() >> ns).to_f64().unwrap();
    let d = (q.denom() >> ds).to_f64().unwrap();
    reference_log::ln(n / d) + (ns as f64 - ds as f64) * std::f64::consts::LN_2
}

fn category(cdf: &[f64], u: f64) -> usize {
    cdf.partition_point(|p| *p <= u).min(cdf.len() - 1)
}

struct Law {
    likelihood: HashMap<Units, RawMass>, mean: Triple, cdf: Vec<f64>, pieces: Vec<Units>,
}

struct RawMass { n: BigUint, d: BigUint, log: OnceCell<f64> }

impl RawMass {
    fn parse(q: WireQ) -> Result<Self> {
        let digits = q.numerator.strip_prefix('-').unwrap_or(&q.numerator);
        if !digits.bytes().chain(q.denominator.bytes()).all(|b| b.is_ascii_digit()) { return Err("invalid_rational"); }
        let n: BigUint = digits.parse().map_err(|_| "invalid_rational")?;
        let d: BigUint = q.denominator.parse().map_err(|_| "invalid_rational")?;
        if d.is_zero() { return Err("invalid_rational"); }
        if !n.is_zero() && q.numerator.starts_with('-') { return Err("invalid_receipt_law"); }
        Ok(Self { n,d,log: Default::default() })
    }

    fn add(&mut self, other: &Self) -> Result<()> {
        if self.d == other.d { self.n += &other.n; return Ok(()); }
        if (&self.d % &other.d).is_zero() {
            self.n += &other.n * (&self.d / &other.d);
            return Ok(());
        }
        if self.n.is_zero() { self.n.clone_from(&other.n); self.d.clone_from(&other.d); return Ok(()); }
        // Strip synthetic common factors using fast binary GCD before extending the denominator.
        let red_other = crate::rational(&other.n, &other.d);
        let on = red_other.numer().magnitude();
        let od = red_other.denom().magnitude();
        let red_den = crate::rational(&self.d, od);
        let self_over_shared = red_den.numer().magnitude();
        let scale = red_den.denom().magnitude();
        let bits = self.d.bits().saturating_add(scale.bits()).max(self.n.bits().saturating_add(scale.bits()));
        admit(usize::try_from(bits.div_ceil(8)).unwrap_or(usize::MAX))?;
        self.n = &self.n * scale + on * self_over_shared;
        self.d *= scale;
        Ok(())
    }

    fn float(&self) -> f64 {
        number(&Q::new_raw(self.n.clone().into(),self.d.clone().into()))
    }

    fn log(&self) -> f64 {
        *self.log.get_or_init(|| {
            if self.n.bits().max(self.d.bits()) <= 53 { return reference_log::ln(self.float()); }
            log_q(&crate::rational(&self.n, &self.d))
        })
    }
}

impl Law {
    fn compile(rows: Vec<Outcome>, budget: &Budget) -> Result<Self> {
        let mut likelihood = HashMap::<Units, RawMass>::new();
        let mut sum = RawMass { n:BigUint::zero(), d:BigUint::one(), log:Default::default() };
        let (mut cdf, mut pieces, mut mean) = (Vec::new(), Vec::new(), [0.; 3]);
        for r in rows {
            budget.tick()?;
            admit(r.mass.numerator.len().saturating_add(r.mass.denominator.len()).saturating_mul(16))?;
            let mass = RawMass::parse(r.mass)?;
            if !valid_stock(r.pieces) { return Err("invalid_receipt_law"); }
            if mass.n.is_zero() { continue; }
            sum.add(&mass)?;
            if sum.n > sum.d { return Err("invalid_receipt_law"); }
            cdf.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
            pieces.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
            likelihood.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
            cdf.push(sum.float());
            pieces.push(r.pieces);
            let p = mass.float();
            for k in 0..3 { mean[k] += p * r.pieces[k] as f64; }
            match likelihood.entry(r.pieces) {
                std::collections::hash_map::Entry::Occupied(mut e) => e.get_mut().add(&mass)?,
                std::collections::hash_map::Entry::Vacant(e) => { e.insert(mass); }
            }
        }
        if sum.n != sum.d { return Err("invalid_receipt_law"); }
        Ok(Self { likelihood, mean, cdf, pieces })
    }

    fn sample(&self, u: f64) -> Units { self.pieces[category(&self.cdf, u)] }
}

struct Epoch { at: i64, laws: Vec<Law> }

#[derive(Clone)]
struct Belief { exact: Option<Vec<Q>>, weights: Vec<f64>, logs: Vec<f64> }

impl Belief {
    fn exact(q: Vec<Q>) -> Self {
        Self { weights: q.iter().map(number).collect(), logs: q.iter().map(log_q).collect(), exact: Some(q) }
    }
}

#[derive(Clone)]
struct Observation { sid: usize, stock: Units, received: usize, belief: Rc<Belief> }

struct Supply { epochs: Vec<Epoch>, suffix: Vec<Vec<Triple>>, prior: Rc<Belief> }
thread_local! { static SUPPLY: RefCell<Option<Rc<Supply>>> = const { RefCell::new(None) }; }
pub(crate) fn clear_v4_cache() { SUPPLY.with(|s| s.replace(None)); }

struct ReactiveModel {
    budget: SharedBudget,
    initial: Observation, edges: Vec<[Edge; 3]>, supply: Rc<Supply>, start: usize, end: usize, window_suffix: Option<Vec<Vec<Triple>>>,
    gain: Triple, initial_remaining: Triple, as_of: i64, deadline: i64, batch_limit: usize,
}

impl Supply {
    fn compile(input: impl Iterator<Item=EpochInput>, raw: Vec<WireQ>, budget: &Budget) -> Result<Rc<Self>> {
        admit(raw.iter().fold(0usize, |s,q| s.saturating_add(128).saturating_add(q.numerator.len()).saturating_add(q.denominator.len())).saturating_mul(16))?;
        let prior = raw.iter().map(WireQ::rational).collect::<Result<Vec<_>>>()?;
        if prior.iter().any(|q| q < &Q::zero()) || !prior.iter().sum::<Q>().is_one() {
            return Err("invalid_reactive_root");
        }
        let mut epochs = Vec::<Epoch>::new();
        for e in input {
            if e.by_cohort.len() != prior.len() || epochs.last().is_some_and(|last| e.at <= last.at) {
                return Err("invalid_receipt_epochs");
            }
            epochs.push(Epoch { at: e.at, laws: e.by_cohort.into_iter().map(|l| Law::compile(l,&budget)).collect::<Result<_>>()? });
        }
        let suffix = Self::suffix(&epochs,prior.len())?;
        Ok(Rc::new(Self { epochs,suffix,prior:Rc::new(Belief::exact(prior)) }))
    }

    fn suffix(epochs: &[Epoch], cohorts: usize) -> Result<Vec<Vec<Triple>>> {
        admit((epochs.len()+1).saturating_mul(cohorts+1).saturating_mul(std::mem::size_of::<Triple>()))?;
        let mut suffix = vec![vec![[0.; 3]; cohorts]; epochs.len() + 1];
        for i in (0..epochs.len()).rev() {
            for (c, law) in epochs[i].laws.iter().enumerate() {
                suffix[i][c] = from_fn(|k| law.mean[k] + suffix[i+1][c][k]);
            }
        }
        Ok(suffix)
    }
}

impl ReactiveModel {
    fn epochs(&self) -> &[Epoch] { &self.supply.epochs[self.start..self.end] }
    fn new(p: Problem, budget: SharedBudget) -> Result<Self> {
        let limit = p.batch_limit.unwrap_or(10);
        if p.sid > TERMINAL || !valid_stock(p.stock) || p.deadline < p.as_of ||
            [p.as_of,p.deadline].iter().any(|t| t.unsigned_abs() > MAX_SAFE) || !(1..=1000).contains(&limit) { return Err("invalid_reactive_root"); }
        let supply = if p.use_cached_supply || (p.epochs.is_none() && p.prior.is_none()) {
            SUPPLY.with(|s| s.borrow().clone()).ok_or("v4_supply_not_configured")?
        } else {
            Supply::compile(p.epochs.ok_or("invalid_receipt_epochs")?.into_iter().filter(|e| e.at > p.as_of && e.at <= p.deadline),
                p.prior.ok_or("invalid_reactive_root")?,&budget)?
        };
        let start = supply.epochs.partition_point(|e| e.at <= p.as_of);
        let end = supply.epochs.partition_point(|e| e.at <= p.deadline);
        let window_suffix = (end < supply.epochs.len()).then(|| Supply::suffix(&supply.epochs[start..end],supply.prior.weights.len())).transpose()?;
        let initial = Observation { sid:p.sid, stock:p.stock, received:0, belief:supply.prior.clone() };
        let mut m = Self { budget, initial, supply,start,end,window_suffix, edges: canonical_edges(), as_of: p.as_of,
            deadline: p.deadline, gain: [0.; 3], initial_remaining: [0.; 3], batch_limit: limit };
        m.initial_remaining = m.remaining_supply(&m.initial);
        m.gain = p.gain.unwrap_or(m.initial_remaining);
        if !valid_gain(m.gain) { return Err("invalid_forecast_gain"); }
        Ok(m)
    }

    fn remaining_supply(&self, o: &Observation) -> Triple {
        let suffix = self.window_suffix.as_ref().map_or_else(|| &self.supply.suffix[self.start+o.received],|s| &s[o.received]);
        from_fn(|k| o.belief.weights.iter().zip(suffix).map(|(w, e)| w * e[k]).sum())
    }

    fn remaining_cover(&self, o: &Observation) -> Triple {
        let rem = self.remaining_supply(o);
        from_fn(|k| (self.gain[k] - (self.initial_remaining[k] - rem[k]).max(0.)).max(0.))
    }

    fn at(&self, received: usize) -> i64 {
        if received == 0 { self.as_of } else { self.epochs()[received-1].at }
    }

    fn receive(&self, o: &mut Observation, pieces: Units) -> Result<()> {
        self.budget.tick()?;
        let laws = &self.epochs().get(o.received).ok_or("no_next_receipt")?.laws;
        let prior = o.belief.exact.as_ref().ok_or("exact_posterior_required")?;
        let joint: Vec<_> = laws.iter().zip(prior).map(|(l, p)|
            l.likelihood.get(&pieces).map_or_else(Q::zero, |q| p * crate::rational(&q.n,&q.d))).collect();
        let mass: Q = joint.iter().sum();
        if mass.is_zero() { return Err("receipt_outside_forecast_support"); }
        o.stock = add_stock(o.stock, pieces)?;
        o.belief = Rc::new(Belief::exact(joint.into_iter().map(|q| q / &mass).collect()));
        o.received += 1;
        Ok(())
    }

    fn receive_fast(&self, o: &mut Observation, pieces: Units) -> Result<()> {
        self.budget.tick()?;
        let laws = &self.epochs().get(o.received).ok_or("no_next_receipt")?.laws;
        let mut logs: Vec<_> = laws.iter().zip(&o.belief.logs).map(|(l, p)|
            l.likelihood.get(&pieces).map_or(f64::NEG_INFINITY, |q| p + q.log())).collect();
        let max = logs.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        if !max.is_finite() { return Err("receipt_outside_forecast_support"); }
        let mut weights: Vec<_> = logs.iter().map(|v| (v-max).exp()).collect();
        let norm: f64 = weights.iter().sum();
        let log_norm = max + reference_log::ln(norm);
        weights.iter_mut().for_each(|w| *w /= norm);
        logs.iter_mut().for_each(|w| *w -= log_norm);
        o.stock = add_stock(o.stock, pieces)?;
        o.belief = Rc::new(Belief { exact: None, weights, logs });
        o.received += 1;
        Ok(())
    }

    fn observation(&self, input: Option<Observed>) -> Result<Observation> {
        let mut o = self.initial.clone();
        if let Some(x) = input {
            if x.sid > TERMINAL || !valid_stock(x.stock) { return Err("invalid_observation"); }
            for receipt in x.receipts {
                o.stock = [0; 3];
                self.receive(&mut o, receipt)?;
            }
            o.sid = x.sid;
            o.stock = x.stock;
        }
        Ok(o)
    }

    fn legal_actions(&self, o: &Observation) -> impl Iterator<Item = Action> {
        let limits: Units = from_fn(|k| legal_batch_max(o.sid, o.stock, k).min(self.batch_limit)
            .min(if self.edges[o.sid][k][0] == 1000 { 1 } else { usize::MAX }));
        std::iter::once(Action::Wait).chain(limits.into_iter().enumerate()
            .flat_map(|(k, max)| (1..=max).map(move |n| Action::Use(k,n))))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action { Wait, Use(usize, usize) }

impl Action {
    fn json(self) -> Json {
        match self { Self::Wait => json!("WAIT"), Self::Use(k,n) => json!({"kit":k,"batchLen":n}) }
    }
}

fn hash(mut n: u32) -> u32 {
    n = (n ^ (n >> 16)).wrapping_mul(0x21f0aaad);
    n = (n ^ (n >> 15)).wrapping_mul(0x735a2d97);
    n ^ (n >> 15)
}

#[derive(Clone, Copy)]
enum Stream { Training = 1, Validation = 2, Planning = 3, Parameters = 5 }

fn draws(seed: i64, stream: Stream, scenario: usize) -> impl Fn(usize, usize) -> f64 {
    let id = hash(hash(hash(seed as u32) ^ stream as u32) ^ scenario as u32);
    move |channel,index| (hash(hash(id ^ channel as u32) ^ index as u32) as f64 + 0.5) / 4294967296.
}

const BASELINE: [f64; 9] = [0., 2., 0.1, 0., 0., 0., 0.01, 0., 0.];

fn parameterized(m: &ReactiveModel, o: &Observation, w: &[f64; 9]) -> Action {
    let state = decode(o.sid);
    let future = m.remaining_supply(o);
    let days = (m.deadline - m.at(o.received)) as f64 / DAY;
    let mut high = w[7] * (days / (1. + days)) + w[8] * reference_log::ln_1p(future.iter().sum::<f64>() / 10.);
    let mut best = Action::Wait;
    for a in m.legal_actions(o) {
        let Action::Use(k,n) = a else { continue };
        let p = m.edges[o.sid][k][0] as f64 / 1000.;
        let stock = o.stock[k] as f64;
        let cover = stock / (10. + stock + future[k]);
        let score = w[0] + w[1]*p + w[2]*cover + w[3]*p*state.grade as f64 +
            w[4]*p*state.level as f64/15. + w[5]*p*state.exp as f64/required_exp(state.grade) as f64 +
            w[6]*n as f64/m.batch_limit as f64;
        if score > high { high = score; best = a; }
    }
    best
}

fn recourse(m: &ReactiveModel, o: &Observation) -> Action {
    let cover = m.remaining_cover(o);
    let mut best = Action::Wait;
    let mut high = f64::NEG_INFINITY;
    for k in 0..3 {
        if o.stock[k] < 10 { continue; }
        let score = m.edges[o.sid][k][0] as f64 / (1. + step_loss(o.stock[k], cover[k]));
        if score > high { high = score; best = Action::Use(k,1); }
    }
    best
}

#[derive(Default, Clone, Copy)]
struct Score { successes: usize, loss: f64, pieces: u64, j: f64 }

impl Score {
    fn compare(&self, b: &Self) -> Ordering {
        self.successes.cmp(&b.successes).then_with(|| b.loss.total_cmp(&self.loss)).then_with(|| b.pieces.cmp(&self.pieces))
    }
    fn rank(&self,b:&Self,fixed:bool)->Ordering {
        if !fixed {return self.compare(b);}
        self.j.total_cmp(&b.j).then(self.successes.cmp(&b.successes)).then(b.pieces.cmp(&self.pieces))
    }
    fn finish_j(&mut self,won:bool,elapsed:i64) {
        self.j += u8::from(won) as f64-elapsed as f64/DAY/400.;
    }
}

struct Sampler { seed: i64, stream: Stream, scenarios: usize }
const CAP: &str = "cem_transition_cap";

// `next_receipt` and `roll` know the world; `choose` only sees the observation.
fn play(
    m: &ReactiveModel, mut o: Observation, mut first: Option<Action>,
    mut choose: impl FnMut(&Observation) -> Result<Action>,
    mut next_receipt: impl FnMut(usize) -> Units, mut roll: impl FnMut() -> f64,
    mut tick: impl FnMut() -> Result<()>, score: &mut Score, mut path: Option<&mut Path>,
) -> Result<Observation> {
    while o.sid != TERMINAL {
        m.budget.tick()?;
        let action = match first.take() { Some(a) => a, None => choose(&o)? };
        if let Some(p) = path.as_deref_mut() { p.calls += 1; }
        match action {
            Action::Wait => {
                tick()?;
                if o.received == m.epochs().len() { break; }
                let pieces = next_receipt(o.received);
                m.receive_fast(&mut o, pieces)?;
                if let Some(p) = path.as_deref_mut() { p.transitions += 1; }
            }
            Action::Use(k, n) => {
                let cover = m.remaining_cover(&o)[k];
                if let Some(p) = path.as_deref_mut() { p.batches += 1; }
                for _ in 0..n {
                    m.budget.tick()?;
                    tick()?;
                    let [rate,g,normal] = m.edges[o.sid][k];
                    let great = roll()*1000. < rate as f64;
                    let sid = if great { g } else { normal };
                    score.loss += step_loss(o.stock[k], cover);
                    score.pieces += 10;
                    if let Some(p) = path.as_deref_mut() {
                        let st = decode(o.sid);
                        let boundary = next_boundary(st.level)/5 - 1;
                        let (ledger, waste) = if great { (&mut p.cleared, st.exp) }
                            else { (&mut p.overflow, normal_boundary_waste(o.sid,k)) };
                        ledger[boundary] += waste;
                        if sid == TERMINAL { ledger[3] += waste; }
                        p.spent[k] += 10;
                        p.attempts += usize::from(great && n > 1);
                        p.transitions += 1;
                    }
                    o.stock[k] -= 10;
                    o.sid = sid;
                    if great || sid == TERMINAL { break; }
                }
            }
        }
    }
    score.successes += usize::from(o.sid == TERMINAL);
    Ok(o)
}

fn simulate(
    m: &ReactiveModel, o: &Observation, sample: Sampler, first: Option<Action>,
    mut choose: impl FnMut(&Observation) -> Result<Action>, used: &mut u64, cap: u64, fixed:bool,
) -> Result<Score> {
    let mut sum = 0.;
    let cdf: Vec<_> = o.belief.weights.iter().map(|w| { sum += w; sum }).collect();
    let mut score = Score::default();
    for i in 0..sample.scenarios {
        m.budget.tick()?;
        let u = draws(sample.seed, sample.stream, i);
        let c = category(&cdf, u(0,0));
        let mut index = 0;
        let end = play(m, o.clone(), first, &mut choose,
            |e| m.epochs()[e].laws[c].sample(u(1,e)),
            || { let x = u(2,index); index += 1; x },
            || { if *used >= cap { return Err(CAP); } *used += 1; Ok(()) }, &mut score, None)?;
        if fixed {score.finish_j(end.sid==TERMINAL,m.at(end.received)-m.as_of);}
    }
    Ok(score)
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CemOptions {
    mode: Option<CemMode>,
    seed: i64, generations: usize, population: usize, elite_count: usize,
    training_scenarios: usize, validation_scenarios: usize, max_transitions: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CemPolicy {
    parameters: Vec<f64>, completed_generations: usize, capped: bool, transitions: Counts,
}

#[derive(Default, Serialize)]
struct Counts { training: u64, validation: u64, planning: u64, inference: u64, decisions: u64 }

#[derive(Clone,Copy,Deserialize)]
enum CemMode { #[serde(rename="fixedInteriorJ1")] Fixed }

fn train_cem_policy(m:&ReactiveModel, opts:CemOptions, v:&mut Endpoint)->Result<CemPolicy>{
    if opts.mode.is_some() {
        train(m,opts,fixed_cem::BASE,|o,w| fixed_cem::act(m,o,w,v))
    } else {
        train(m,opts,BASELINE,|o,w| Ok(parameterized(m,o,w)))
    }
}

fn cem_action(m:&ReactiveModel,o:&Observation,w:&[f64],mode:Option<CemMode>,v:&mut Endpoint)->Result<Action>{
    if !w.iter().all(|x| x.is_finite()) {return Err("invalid_cem_parameters");}
    if mode.is_some() {
        fixed_cem::act(m,o,w.try_into().map_err(|_| "invalid_cem_parameters")?,v)
    } else {
        Ok(parameterized(m,o,w.try_into().map_err(|_| "invalid_cem_parameters")?))
    }
}

fn train<const N:usize>(m: &ReactiveModel, opts: CemOptions, base:[f64;N],
    mut choose:impl FnMut(&Observation,&[f64;N])->Result<Action>) -> Result<CemPolicy> {
    if opts.seed.unsigned_abs() > MAX_SAFE || opts.elite_count == 0 || opts.elite_count > opts.population ||
        opts.training_scenarios == 0 || opts.validation_scenarios == 0 { return Err("invalid_cem_search"); }
    let mut policy = CemPolicy { parameters: base.to_vec(), completed_generations: 0, transitions: Counts::default(), capped: false };
    let cap = opts.max_transitions.unwrap_or(u64::MAX);
    let counts = &mut policy.transitions;
    let fixed=opts.mode.is_some();
    let mut eval = |w: &[f64;N], phase, counts: &mut Counts| {
        let (n, available, used) = match phase {
            Stream::Training => (opts.training_scenarios, cap-counts.validation, &mut counts.training),
            _ => (opts.validation_scenarios, cap-counts.training, &mut counts.validation),
        };
        simulate(m,&m.initial,Sampler { seed:opts.seed, stream:phase, scenarios:n },None,
            |o| choose(o,w),used,available,fixed)
    };
    let result = (|| {
        if cap == 0 { return Err(CAP); }
        let mut validation = eval(&base, Stream::Validation, counts)?;
        let mut mean = base;
        let mut sd = [1.;N];
        for g in 0..opts.generations {
            let mut candidates: Vec<([f64;N],Score)> = Vec::new();
            let u = draws(opts.seed,Stream::Parameters,g);
            for i in 0..opts.population {
                m.budget.tick()?;
                candidates.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                if counts.training + counts.validation >= cap { return Err(CAP); }
                let params = from_fn(|j| mean[j] + sd[j] * (-2.*reference_log::ln(u(i,2*j))).sqrt()
                    * (std::f64::consts::TAU * u(i,2*j+1)).cos());
                let value = eval(&params, Stream::Training, counts)?;
                if candidates.iter().all(|(_,v)| value.rank(v,fixed).is_gt()) {
                    let v = eval(&params, Stream::Validation, counts)?;
                    if v.rank(&validation,fixed).is_gt() { policy.parameters = params.to_vec(); validation = v; }
                }
                candidates.push((params,value));
            }
            admit(candidates.len().saturating_mul(std::mem::size_of::<([f64;N],Score)>()))?;
            candidates.sort_by(|a,b| b.1.rank(&a.1,fixed));
            let elites = &candidates[..opts.elite_count];
            let n = elites.len() as f64;
            mean = from_fn(|j| elites.iter().map(|c| c.0[j]).sum::<f64>() / n);
            sd = from_fn(|j| ((sd[j]*sd[j] + elites.iter().map(|c| (c.0[j]-mean[j]).powi(2)).sum::<f64>() / n) / 2.).sqrt());
            policy.completed_generations += 1;
        }
        Ok(())
    })();
    match result { Err(CAP) => policy.capped = true, other => other? }
    Ok(policy)
}

#[derive(Clone, Copy, Deserialize)]
struct SaaOptions { seed: i64, scenarios: usize, mode:Option<SaaMode> }
#[derive(Clone,Copy,Deserialize)]
enum SaaMode { #[serde(rename="rbEndpointV1")] Rb }

struct SaaPolicy { options: SaaOptions, planning: u64, endpoint:Endpoint, follow:usize }

fn create_saa_policy(options: SaaOptions) -> Result<SaaPolicy> {
    if options.scenarios == 0 || options.seed.unsigned_abs() > MAX_SAFE { return Err("invalid_saa_sample"); }
    Ok(SaaPolicy { options, planning: 0, endpoint:Endpoint::default(), follow:0 })
}

impl SaaPolicy {
    fn act(&mut self, m: &ReactiveModel, o: &Observation) -> Result<Action> {
        if self.options.mode.is_some() {
            let (act,e)=rb_endpoint::act(m,o,self.options,&mut self.endpoint)?;
            self.follow=e;
            return Ok(act);
        }
        if o.sid == TERMINAL || o.stock.iter().all(|&x| x < 10) { return Ok(Action::Wait); }
        let mut best = Action::Wait;
        let mut value: Option<Score> = None;
        for first in m.legal_actions(o) {
            let sample = Sampler { seed:self.options.seed, stream:Stream::Planning, scenarios:self.options.scenarios };
            let v = simulate(m,o,sample,Some(first),|o| Ok(recourse(m,o)),&mut self.planning,u64::MAX,false)?;
            if value.is_none_or(|b| v.compare(&b).is_gt() ||
                (v.compare(&b).is_eq() && best == Action::Wait && first != Action::Wait)) {
                value = Some(v); best = first;
            }
        }
        Ok(best)
    }
}

#[derive(Deserialize)]
struct Observed { sid: usize, stock: Units, receipts: Vec<Units> }

#[derive(Deserialize)]
struct Receipt { at: i64, pieces: Units }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Scenario { roll_seed: u32, receipts: Vec<Receipt>, recovery: Vec<Receipt> }

fn roll_tape(mut seed: u32) -> impl FnMut() -> f64 {
    move || {
        seed = seed.wrapping_add(0x6d2b79f5);
        let mut x = (seed ^ (seed >> 15)).wrapping_mul(seed | 1);
        x ^= x.wrapping_add((x ^ (x >> 7)).wrapping_mul(x | 61));
        (x ^ (x >> 14)) as f64 / 4294967296.
    }
}

#[derive(Default)]
struct Path {
    reached: Option<i64>, spent: Units, remaining: Units, debt: Units, recovery: Option<f64>,
    calls: usize, transitions: usize, batches: usize, attempts: usize, overflow: [usize;4], cleared: [usize;4],
}

fn benchmark_path(
    m: &ReactiveModel, world: &Scenario, reference: Units, choose: &mut impl FnMut(&Observation) -> Result<Action>,
) -> Result<Path> {
    let mut path = Path::default();
    let mut score = Score::default();
    let o = play(m, m.initial.clone(), None, choose, |i| world.receipts[i].pieces, roll_tape(world.roll_seed),
        || Ok(()), &mut score, Some(&mut path))?;
    path.reached = (o.sid == TERMINAL).then(|| m.at(o.received));
    path.remaining = world.receipts[o.received..].iter().try_fold(o.stock, |s,r| add_stock(s,r.pieces))?;
    path.debt = from_fn(|k| reference[k].saturating_sub(path.remaining[k]));
    let mut short = path.debt;
    if short == [0;3] { path.recovery = Some(0.); }
    else {
        for r in &world.recovery {
            short = from_fn(|k| short[k].saturating_sub(r.pieces[k]));
            if short == [0;3] { path.recovery = Some((r.at-m.deadline) as f64 / DAY); break; }
        }
    }
    Ok(path)
}

fn summarize(m: &ReactiveModel, paths: &[Path], prices: Triple, ms: f64) -> Json {
    let n = paths.len() as f64;
    let mean = |f: &dyn Fn(&Path) -> usize| paths.iter().map(|p| f(p) as f64).sum::<f64>() / n;
    let success = |at| mean(&|p| usize::from(p.reached.is_some_and(|t| t <= at)));
    let trajectory: Vec<_> = (0..=m.epochs().len()).map(|i| json!({"at":m.at(i),"probability":success(m.at(i))})).collect();
    let consumption: Triple = from_fn(|k| mean(&|p| p.spent[k]));
    let total = consumption.iter().sum::<f64>();
    let remaining: Triple = from_fn(|k| mean(&|p| p.remaining[k]));
    let depletion: Triple = from_fn(|k| mean(&|p| usize::from(p.remaining[k] < 10)));
    let debt: Triple = from_fn(|k| mean(&|p| p.debt[k]));
    let tails: [Json;3] = from_fn(|k| {
        let mut sorted: Vec<_> = paths.iter().map(|p| p.remaining[k]).collect();
        sorted.sort_unstable();
        let quantile = |q:f64| sorted[(n*q).ceil() as usize - 1];
        json!({"min":sorted[0],"p10":quantile(0.1),"p50":quantile(0.5),"p90":quantile(0.9)})
    });
    let recovered: Vec<_> = paths.iter().filter_map(|p| p.recovery).collect();
    let days = (!recovered.is_empty()).then(|| recovered.iter().sum::<f64>() / recovered.len() as f64);
    let waste = |i:usize| {
        let normal = mean(&|p| p.overflow[i]);
        let great = mean(&|p| p.cleared[i]);
        json!({"normalOverflow":normal,"clearedOnGreat":great,"total":normal+great})
    };
    json!({
        "success":{"deadline":success(m.deadline),"d0":success(m.as_of),"trajectory":trajectory},
        "spending":{"totalUses":total/10.,"totalPieces":total},"consumption":consumption,
        "inventory":{"depletion":depletion,"remainingMean":remaining,"tails":tails},
        "economics":{"fixedPrices":prices,"burden":(0..3).map(|k| prices[k]*consumption[k]).sum::<f64>(),
            "stockDebt":debt,"recoveredRate":recovered.len() as f64/n,"daysAmongRecovered":days,
            "recoveryDays":if recovered.len()==paths.len() {days} else {None}},
        "convenience":{"batchConfirmations":mean(&|p| p.batches),"gsAttemptInputs":mean(&|p| p.attempts)},
        "execution":{"policyCalls":mean(&|p| p.calls),"stateTransitions":mean(&|p| p.transitions),"ms":ms},
        "wastedExp":{"at5":waste(0),"at10":waste(1),"at15":waste(2),"sr15":waste(3)}
    })
}

#[cfg(target_arch="wasm32")]
fn bench_ms() -> f64 { crate::now() }
#[cfg(not(target_arch="wasm32"))]
fn bench_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs_f64()*1000.
}

#[derive(Deserialize)]
#[serde(tag="kind", rename_all="camelCase", rename_all_fields="camelCase")]
enum BenchPolicy {
    SolverB { prices: [WireQ;3] },
    M2 { #[serde(default)] stop_policy: StopPolicy },
    Cem { options: CemOptions },
    Saa { options: SaaOptions },
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Benchmark {
    problem: Problem, scenarios: Vec<Scenario>, prices: [WireQ;3],
    reference_stock: Option<Units>, policies: BTreeMap<String,BenchPolicy>,
}

fn benchmark(input: Benchmark, budget: SharedBudget) -> Result<Json> {
    let m = ReactiveModel::new(input.problem,budget)?;
    let reference = input.reference_stock.unwrap_or(m.initial.stock);
    let prices = input.prices.iter().map(WireQ::rational).collect::<Result<Vec<_>>>()?;
    let prices: Triple = from_fn(|k| number(&prices[k]));
    if !valid_stock(reference) || !valid_gain(prices) || input.scenarios.is_empty() || input.policies.is_empty() {
        return Err("invalid_benchmark");
    }
    for w in &input.scenarios {
        m.budget.tick()?;
        if w.receipts.len() != m.epochs().len() || w.receipts.iter().zip(m.epochs()).any(|(r,e)| r.at != e.at || !valid_stock(r.pieces)) ||
            w.recovery.iter().any(|r| r.at < m.deadline || r.at.unsigned_abs() > MAX_SAFE || !valid_stock(r.pieces)) ||
            w.recovery.windows(2).any(|rs| rs[1].at <= rs[0].at) { return Err("invalid_benchmark_world"); }
    }
    let mut results = serde_json::Map::new();
    for (name, spec) in input.policies {
        let eval = |mut choose: Box<dyn FnMut(&Observation) -> Result<Action> + '_>| -> Result<Json> {
            let start = bench_ms();
            let mut paths = Vec::new();
            paths.try_reserve_exact(input.scenarios.len()).map_err(|_| "managed_payload_ceiling")?;
            for w in &input.scenarios { paths.push(benchmark_path(&m,w,reference,&mut choose)?); }
            admit(paths.len().saturating_mul(32).saturating_add(m.epochs().len().saturating_mul(1024)))?;
            let inference: u64 = paths.iter().map(|p| {
                // ReactivePolicies counts the final WAIT without a receipt as an inference tick.
                p.transitions as u64 + u64::from(p.reached.is_none())
            }).sum();
            Ok(json!({"metrics":summarize(&m,&paths,prices,bench_ms()-start),"inferenceTransitions":inference}))
        };
        let result = match spec {
            BenchPolicy::M2 { stop_policy } => {
                let mut solver = LogResidualSolver::new(m.gain,stop_policy,m.budget.clone())?;
                eval(Box::new(|o| solver.action(o.sid,o.stock,m.batch_limit)))?
            }
            BenchPolicy::Cem { options } => {
                let start = bench_ms();
                let mut v=Endpoint::default();
                let trained = train_cem_policy(&m,options,&mut v)?;
                let train_ms = bench_ms()-start;
                let mut result = eval(Box::new(|o| cem_action(&m,o,&trained.parameters,options.mode,&mut v)))?;
                result["training"] = json!(trained);
                if options.mode.is_some() {
                    result["training"]["mode"]=json!("fixedInteriorJ1");
                    result["endpointCells"]=json!(v.cells);
                    result["prefixEvaluations"]=json!(v.prefixes);
                }
                result["trainMs"] = json!(train_ms);
                result
            }
            BenchPolicy::Saa { options } => {
                let mut policy = create_saa_policy(options)?;
                let mut cache = HashMap::<(usize, Units, usize, Vec<u64>), Action>::new();
                let mut result = eval(Box::new(|o| {
                    let key = (o.sid, o.stock, o.received, o.belief.logs.iter().map(|x| x.to_bits()).collect());
                    if let Some(&act) = cache.get(&key) { return Ok(act); }
                    let act = policy.act(&m, o)?;
                    if cache.len() < m.budget.rows.get() { cache.insert(key, act); }
                    Ok(act)
                }))?;
                result["planningTransitions"] = json!(policy.planning);
                if options.mode.is_some() {
                    result["endpointCells"]=json!(policy.endpoint.cells);
                    result["prefixEvaluations"]=json!(policy.endpoint.prefixes);
                }
                result
            }
            BenchPolicy::SolverB { prices } => {
                let mut engine = crate::Engine::new(crate::Init { weights: prices, edges: m.edges.clone(),
                    caps: canonical_caps(&m.edges), deadline_at: f64::MAX, max_memo_entries: m.budget.rows.get(), max_support_points: 25_000 })?;
                eval(Box::new(|o| {
                    let mask = |engine: &mut crate::Engine,s,stock:Units| engine.get(s,stock.map(|x| x/10),true).map(|v| v.mask);
                    let bits = mask(&mut engine,o.sid,o.stock)?;
                    if bits == 0 { return Ok(Action::Wait); }
                    let k = bits.trailing_zeros() as usize;
                    let mut s = o.sid;
                    let mut stock = o.stock;
                    let mut len = 1;
                    let limit = legal_batch_max(s,stock,k).min(m.batch_limit);
                    while len < limit {
                        let [p,_,n] = m.edges[s][k];
                        if p == 1000 { break; }
                        s = n;
                        stock[k] -= 10;
                        if mask(&mut engine,s,stock)? & (1 << k) == 0 { break; }
                        len += 1;
                    }
                    Ok(Action::Use(k,len))
                }))?
            }
        };
        results.insert(name,result);
    }
    Ok(Json::Object(results))
}

#[derive(Deserialize)]
#[serde(tag="op", rename_all="camelCase", rename_all_fields="camelCase")]
enum Command {
    HorizonGapSolve(horizon_gap::Request),
    ConfigureHorizonSupply { supply: horizon_supply::Input },
    ClearHorizonSupply,
    ConfigureSupply { epochs: Vec<EpochInput>, prior: Vec<WireQ> },
    AdaptiveWaitBound { problem: Problem },
    M2Solve { sid: usize, stock: Units, gain: Triple, #[serde(default)] stop_policy: StopPolicy, #[serde(default)] first_action_only: bool },
    CemTrain { problem: Problem, options: CemOptions, observation: Option<Observed> },
    CemAct { problem: Problem, parameters: Vec<f64>, mode:Option<CemMode>, observation: Option<Observed> },
    SaaAct { problem: Problem, options: SaaOptions, observation: Option<Observed> },
    Benchmark(Benchmark),
}

#[derive(Deserialize)]
pub(crate) struct V4CommandRequest {
    #[serde(flatten)] command: Command,
    #[serde(default)] limits: Limits,
}

pub(crate) fn handle_v4_command(req: V4CommandRequest) -> Result<Json> {
    if matches!(req.command,Command::ConfigureSupply { .. }) { clear_v4_cache(); }
    let budget = req.limits.budget()?;
    admit(0)?;
    match req.command {
        Command::HorizonGapSolve(input) => horizon_gap::solve(input,budget),
        Command::ConfigureHorizonSupply { supply } => horizon_supply::configure(supply,&budget),
        Command::ClearHorizonSupply => Ok(horizon_supply::clear()),
        Command::AdaptiveWaitBound { problem } => adaptive_wait::bound(&ReactiveModel::new(problem,budget)?),
        Command::ConfigureSupply { epochs,prior } => {
            let supply = Supply::compile(epochs.into_iter(),prior,&budget)?;
            SUPPLY.with(|s| s.replace(Some(supply)));
            Ok(json!({"configured":true}))
        }
        Command::M2Solve { sid, stock, gain, stop_policy, first_action_only } =>
            LogResidualSolver::new(gain,stop_policy,budget)?.solve(sid,stock,first_action_only),
        Command::CemTrain { problem, options, observation } => {
            let m = ReactiveModel::new(problem,budget)?;
            let o = m.observation(observation)?;
            let mut v=Endpoint::default();
            let mut trained = train_cem_policy(&m,options,&mut v)?;
            let action = cem_action(&m,&o,&trained.parameters,options.mode,&mut v)?;
            trained.transitions.decisions += 1;
            let mut result = json!(trained);
            if options.mode.is_some() {
                result["mode"]=json!("fixedInteriorJ1");
                result["endpointCells"]=json!(v.cells);
                result["prefixEvaluations"]=json!(v.prefixes);
            }
            result["action"] = action.json();
            Ok(result)
        }
        Command::CemAct { problem, parameters, observation, mode } => {
            let m = ReactiveModel::new(problem,budget)?;
            let mut v=Endpoint::default();
            let mut r=json!({"action":cem_action(&m,&m.observation(observation)?,&parameters,mode,&mut v)?.json()});
            if mode.is_some() {
                r["mode"]=json!("fixedInteriorJ1");
                r["endpointCells"]=json!(v.cells);
                r["prefixEvaluations"]=json!(v.prefixes);
            }
            Ok(r)
        }
        Command::SaaAct { problem, options, observation } => {
            let m = ReactiveModel::new(problem,budget)?;
            let mut p = create_saa_policy(options)?;
            let action = p.act(&m,&m.observation(observation)?)?;
            let mut r=json!({"action":action.json(),"planningTransitions":p.planning});
            if options.mode.is_some() {
                r["endpointCells"]=json!(p.endpoint.cells);
                r["prefixEvaluations"]=json!(p.endpoint.prefixes);
                r["selectedFollowUpEpoch"]=json!(p.follow);
            }
            Ok(r)
        }
        Command::Benchmark(input) => benchmark(input,budget),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn command(value: Json) -> Json {
        handle_v4_command(serde_json::from_value(value).unwrap()).unwrap()
    }

    fn fraction(n: usize, d: usize) -> Json { json!(wire(&Q::new(n.into(),d.into()))) }
    fn endpoint_problem() -> Json {
        json!({"sid":570,"stock":[19,0,0],"asOf":0,"deadline":10*86400000,
            "batchLimit":15,"prior":[fraction(1,1)],"epochs":(1..=10).map(|day|
                json!({"at":day*86400000,"byCohort":[certain([match day {1=>1,2=>10,_=>0},0,0])]})).collect::<Vec<_>>()})
    }

    #[test]
    fn rb_matches_python_before_and_after_receipt() {
        for (observed,n) in [(Json::Null,1),(json!({"sid":570,"stock":[20,0,0],"receipts":[[1,0,0]]}),2)] {
            let r=command(json!({"op":"saaAct","problem":endpoint_problem(),"observation":observed,
                "options":{"mode":"rbEndpointV1","seed":20261203,"scenarios":4}}));
            assert_eq!(r["action"],json!({"kit":0,"batchLen":n}));
            assert_eq!(r["selectedFollowUpEpoch"],2);
            assert_eq!(r["endpointCells"],31*4);
            assert!(r["prefixEvaluations"].as_u64().unwrap()>0);
        }
    }

    #[test]
    fn endpoint_matches_two_attempt_rational_tree_and_rejects_oversize() {
        let m=ReactiveModel::new(serde_json::from_value(endpoint_problem()).unwrap(),Limits::default().budget().unwrap()).unwrap();
        let mut v=Endpoint::default();
        v.ensure(&m,570,[29,0,0]).unwrap();
        assert!((v.val(570,[29,0,0])-19./100.).abs()<1e-15);
        assert_eq!(v.ensure(&m,570,[usize::MAX;3]),Err(endpoint::LIMIT));
        assert_eq!(v.ensure(&m,570,[1_500_000,0,0]),Err(endpoint::LIMIT));
        m.budget.work.set(0);
        assert_eq!(v.ensure(&m,570,[30,0,0]),Err(endpoint::LIMIT));
    }

    #[test]
    fn endpoint_incremental_growth_matches_oneshot_without_recharging() {
        let m_inc=ReactiveModel::new(serde_json::from_value(endpoint_problem()).unwrap(),Limits::default().budget().unwrap()).unwrap();
        let m_one=ReactiveModel::new(serde_json::from_value(endpoint_problem()).unwrap(),Limits::default().budget().unwrap()).unwrap();
        let mut inc=Endpoint::default();
        for hi in [[20,10,10],[40,20,10],[60,30,20]] { inc.ensure(&m_inc,500,hi).unwrap(); }
        let mut one=Endpoint::default();
        one.ensure(&m_one,500,[60,30,20]).unwrap();
        assert_eq!(inc.cells, one.cells);
        assert_eq!(m_inc.budget.work.get(), m_one.budget.work.get());
        for s in [500, 550, 570, 599, 600] {
            for b in (0..=60).step_by(10) {
                for p in (0..=30).step_by(10) {
                    for y in (0..=20).step_by(10) {
                        assert_eq!(inc.val(s,[b,p,y]).to_bits(), one.val(s,[b,p,y]).to_bits());
                    }
                }
            }
        }
    }

    #[test]
    fn fixed_training_round_trips_and_selects_interior_length() {
        let mut p=endpoint_problem();
        p["stock"]=json!([150,0,0]);
        let r=command(json!({"op":"cemTrain","problem":p,"options":{"mode":"fixedInteriorJ1","seed":17,
            "trainingScenarios":2,"validationScenarios":2,"generations":1,"population":2,"eliteCount":1}}));
        assert_eq!(r["parameters"].as_array().unwrap().len(),15);
        let mut req=json!({"op":"cemAct","problem":p,"mode":r["mode"],"parameters":r["parameters"]});
        assert_eq!(command(req.clone())["action"],r["action"]);
        let mut w=[0.;15]; w[0]=1.; w[6]=0.5;
        req["parameters"]=json!(w);
        assert_eq!(command(req)["action"],json!({"kit":0,"batchLen":8}));
    }

    #[test]
    fn fixed_ranking_charges_failure_elapsed_time() {
        let mut a=Score {successes:1,..Score::default()};
        a.finish_j(true,0); a.finish_j(false,500*86400000i64);
        let b=Score::default();
        assert!(a.rank(&b,true).is_lt());
        assert!(a.rank(&b,false).is_gt());
    }
    fn solve(s: usize, stock: Units, gain: Triple) -> Json {
        command(json!({"op":"m2Solve","sid":s,"stock":stock,"gain":gain}))
    }

    #[test]
    fn sr10_reversal_beats_best_fixed_order() {
        let stock = [30,180,100];
        let gain = [473.912,55.808,24.736];
        let start = encode(true,10,0);
        let graph = canonical_edges();
        let mut best = (f64::INFINITY, [0;3]);
        for first in 0..3 {
            for second in (0..3).filter(|k| *k != first) {
                let order = [first,second,3-first-second];
                let mut left = stock;
                let (mut sid, mut mass, mut loss) = (start, 1., 0.);
                while sid < TERMINAL && mass > 0. {
                    let k = *order.iter().find(|k| left[**k] >= 10).unwrap();
                    let [p,g,n] = graph[sid][k];
                    assert_eq!(g,TERMINAL);
                    loss += mass * ((left[k] as f64 + gain[k])/(left[k] as f64 - 10. + gain[k])).ln();
                    mass *= (1000-p) as f64 / 1000.;
                    left[k] -= 10;
                    sid = n;
                }
                if loss < best.0 { best = (loss, order); }
            }
        }
        assert_eq!(best.1,[2,1,0]);
        assert!((best.0-0.5140348904226753).abs() < 1e-13);
        let r = solve(start,stock,gain);
        assert_eq!(r["p15"],fraction(1,1));
        assert!((r["expectedLoss"].as_f64().unwrap()-0.45857024059781293).abs() < 1e-14);
        assert_eq!(r["firstKit"],2);
    }

    #[test]
    fn terminal_mass_prices_random_last_spend_pathwise() {
        let r = solve(encode(true,14,0),[21,0,0],[5.,0.,0.]);
        assert_eq!(r["expectedConsumed"],json!([fraction(19,1),fraction(0,1),fraction(0,1)]));
        assert_eq!(r["depletion"],json!([fraction(9,10),fraction(1,1),fraction(1,1)]));
        assert_eq!(r["policyPreservingBatchLen"],2);
        let loss = r["expectedLoss"].as_f64().unwrap();
        assert_eq!(r["exactExpectedLoss"],json!({"numerator":"30810344253899269","denominator":"22517998136852480"}));
        assert!((loss - (0.1*(26f64/16.).ln()+0.9*(26f64/6.).ln())).abs() < 1e-14);
        assert!(loss > (26f64/7.).ln());
        let masses: Q = r["terminals"].as_array().unwrap().iter().map(|t|
            serde_json::from_value::<WireQ>(t["mass"].clone()).unwrap().rational().unwrap()).sum();
        assert_eq!(masses,Q::one());
        assert_eq!(solve(encode(true,14,0),[150,0,0],[1.;3])["policyPreservingBatchLen"],15);
    }

    #[test]
    fn infinite_price_never_overrides_success_or_forced_continuation() {
        let stock = [0,0,10];
        let gain = [0.;3];
        let r = solve(encode(true,14,0),stock,gain);
        assert_eq!(r["expectedLoss"],"Infinity");
        assert_eq!(r["p15"],fraction(1,1));
        let sid = encode(false,10,0);
        assert_eq!(solve(sid,stock,gain)["pieces"],fraction(0,1));
        let forced = command(json!({"op":"m2Solve","sid":sid,"stock":stock,"gain":gain,"stopPolicy":"only-when-no-action"}));
        assert_eq!(forced["expectedLoss"],"Infinity");
        assert_eq!(forced["pieces"],fraction(10,1));
        let r = solve(encode(false,14,500),[10,41,21],gain);
        assert_eq!(r["expectedLoss"],"Infinity");
        assert_eq!(r["pieces"],json!({"numerator":"19574876671","denominator":"312500000"}));
    }

    #[test]
    fn subnormal_forecast_cover_has_finite_reference_price() {
        let r = solve(encode(true,14,2900),[10,0,0],[f64::from_bits(1),0.,0.]);
        assert_eq!(r["expectedLoss"].as_f64().unwrap().to_bits(),0x408755f0f6292718);
    }

    fn outcome(q: &Q, pieces: Units) -> Json { json!({"pieces":pieces,"mass":wire(q)}) }
    fn certain(pieces: Units) -> Json { json!([outcome(&Q::one(),pieces)]) }
    #[test]
    fn mixed_denominators_preserve_prefixes_and_aggregate_likelihood() {
        let rows = json!([
            {"pieces":[6,0,0],"mass":{"numerator":"2","denominator":"12"}},
            {"pieces":[0,3,0],"mass":{"numerator":"1","denominator":"3"}},
            {"pieces":[6,0,0],"mass":{"numerator":"1","denominator":"2"}}
        ]);
        let l = Law::compile(serde_json::from_value(rows).unwrap(),&Limits::default().budget().unwrap()).unwrap();
        assert_eq!(l.cdf,[1./6.,0.5,1.]);
        assert_eq!(l.mean,[4.,1.,0.]);
        assert_eq!(l.likelihood[&[6,0,0]].log(),log_q(&Q::new(2.into(),3.into())));
        assert_eq!(l.sample(l.cdf[0]),[0,3,0]);
        for (n,bits,rounded) in [((BigUint::one()<<53)+BigUint::one(),54,0.5f64.to_bits()),
            (BigUint::one(),1075,0),(3u8.into(),1075,2)] {
            let d:BigUint = BigUint::one()<<bits as usize;
            let rows=json!([{"pieces":[1,0,0],"mass":{"numerator":n.to_string(),"denominator":d.to_string()}},
                {"pieces":[0,0,0],"mass":{"numerator":(&d-&n).to_string(),"denominator":d.to_string()}}]);
            let l=Law::compile(serde_json::from_value(rows).unwrap(),&Limits::default().budget().unwrap()).unwrap();
            assert_eq!(l.cdf[0].to_bits(),rounded);
            assert_eq!(l.mean[0].to_bits(),rounded);
            assert_eq!(l.sample(l.cdf[0]),[0;3]);
        }
    }

    #[test]
    fn cached_supply_matches_stateless_planning_and_clears() {
        let epochs = json!([{"at":1,"byCohort":[certain([0,10,0])]}]);
        let prior = json!([fraction(1,1)]);
        command(json!({"op":"configureSupply","epochs":epochs,"prior":prior}));
        let mut req = json!({"op":"saaAct","options":{"seed":13,"scenarios":5},
            "problem":{"sid":570,"stock":[30,0,0],"asOf":0,"deadline":1}});
        let cached = command(req.clone());
        clear_v4_cache();
        command(json!({"op":"configureSupply","epochs":[],"prior":prior}));
        let invalid=json!({"op":"configureSupply","epochs":[],"prior":[]});
        assert!(handle_v4_command(serde_json::from_value(invalid).unwrap()).is_err());
        assert_eq!(handle_v4_command(serde_json::from_value(req.clone()).unwrap()),Err("v4_supply_not_configured"));
        req["problem"]["epochs"] = epochs;
        req["problem"]["prior"] = prior;
        assert_eq!(cached,command(req));
    }

    #[test]
    fn interval_policy_matches_rational_bellman_oracle() {
        type R = (Q,Option<Q>,Q,Option<usize>);
        fn oracle(edges:&[[Edge;3]], sid:usize, stock:Units,gain:Triple,mode:bool,memo:&mut HashMap<(Node,bool),R>) -> R {
            if let Some(r) = memo.get(&((sid,stock),mode)) { return r.clone(); }
            let mut best = (piece_q(usize::from(sid==TERMINAL)),Some(Q::zero()),Q::zero(),None);
            if sid != TERMINAL {
                for k in 0..3 {
                    if stock[k] < 10 { continue; }
                    let [p,g,n] = edges[sid][k];
                    let mut left = stock;
                    left[k] -= 10;
                    let a = oracle(edges,g,left,gain,mode,memo);
                    let b = if p==1000 {a.clone()} else {oracle(edges,n,left,gain,mode,memo)};
                    let mix = |x:&Q,y:&Q| rate(p)*x+rate(1000-p)*y;
                    let r = (mix(&a.0,&b.0),a.1.zip(b.1).and_then(|(x,y)| Q::from_float(step_loss(stock[k],gain[k])).map(|s| s+mix(&x,&y))),
                        piece_q(10)+mix(&a.2,&b.2),Some(k));
                    if r.0.cmp(&best.0).then_with(|| if mode {Ordering::Equal} else {match (&r.1,&best.1) {
                        (Some(x),Some(y))=>y.cmp(x),(x,y)=>x.is_some().cmp(&y.is_some())
                    }}).then_with(||best.2.cmp(&r.2)).is_gt() { best=r; }
                }
            }
            if !mode && best.1.is_none() {best=oracle(edges,sid,stock,gain,true,memo);}
            memo.insert(((sid,stock),mode),best.clone());
            best
        }
        for (sid,stock,gain) in [(encode(true,14,2900),[10;3],[1.;3]),
            (encode(false,14,500),[10,41,21],[0.;3]),(encode(true,14,0),[150,10,0],[f64::from_bits(1);3])] {
            let mut solver=LogResidualSolver::new(gain,StopPolicy::Allowed,Limits::default().budget().unwrap()).unwrap();
            for mode in [false,true] {
                let want=oracle(&solver.edges,sid,stock,gain,mode,&mut HashMap::new());
                let r=solver.row(sid,stock,mode).unwrap();
                assert_eq!((r.p.exact().rational(),r.loss.map(|v| v.exact().rational()),r.pieces.exact().rational(),r.kit),want);
            }
        }
    }
    fn model(p: Json) -> ReactiveModel {
        ReactiveModel::new(serde_json::from_value(p).unwrap(),Limits::default().budget().unwrap()).unwrap()
    }

    #[test]
    fn receipts_transfer_cover_without_erasing_spending() {
        let p = json!({"sid":encode(true,9,0),"stock":[0,0,20],"gain":[0,0,20],"asOf":0,"deadline":1,
            "prior":[fraction(1,1)],"epochs":[{"at":1,"byCohort":[certain([0,0,10])]}]});
        let m = model(p.clone());
        let mut o = m.initial.clone();
        let first = step_loss(o.stock[2],m.remaining_cover(&o)[2]);
        o.stock[2] -= 10;
        m.receive(&mut o,[0,0,10]).unwrap();
        let second = step_loss(o.stock[2],m.remaining_cover(&o)[2]);
        assert!((first+second-(40f64/20.).ln()).abs() < 1e-14);
        let mut p = p;
        p["gain"] = Json::Null;
        p["stock"] = json!([0,0,0]);
        let m = model(p);
        let mut o = m.initial.clone();
        m.receive_fast(&mut o,[0,0,10]).unwrap();
        assert_eq!(step_loss(o.stock[2],m.remaining_cover(&o)[2]),f64::INFINITY);
    }

    #[test]
    fn log_bayes_preserves_underflowed_joint_and_recovers_float_zero() {
        let tiny = |n| Q::new(1.into(),num_bigint::BigInt::from(10).pow(n));
        let rare = tiny(300);
        let ll = tiny(330);
        let even_rarer = tiny(630);
        let mix = |p:&Q| json!([outcome(p,[10,0,0]),outcome(&(Q::one()-p),[0;3])]);
        let m = model(json!({"sid":570,"stock":[0,0,0],"asOf":0,"deadline":3,
            "prior":[wire(&(Q::one()-&rare)),wire(&rare)],"epochs":[
                {"at":1,"byCohort":[mix(&even_rarer),mix(&ll)]},
                {"at":2,"byCohort":[certain([10,0,0]),mix(&ll)]},
                {"at":3,"byCohort":[certain([0;3]),certain([0,10,0])]}]}));
        let mut ex = m.initial.clone();
        let mut fast = ex.clone();
        m.receive(&mut ex,[10,0,0]).unwrap();
        m.receive_fast(&mut fast,[10,0,0]).unwrap();
        assert_eq!(ex.belief.weights,[0.5,0.5]);
        assert!((fast.belief.weights[1]-ex.belief.weights[1]).abs() < 1e-12);
        // The tiny likelihood is now paired with a common alternative.
        let mut fast = m.initial.clone();
        m.receive_fast(&mut fast,[0;3]).unwrap();
        m.receive_fast(&mut fast,[10,0,0]).unwrap();
        assert_eq!(fast.belief.weights,[1.,0.]);
        m.receive_fast(&mut fast,[0,10,0]).unwrap();
        assert_eq!(fast.belief.weights,[0.,1.]);
    }

    #[test]
    fn action_only_skips_distribution_and_request_limits_are_errors() {
        let mut req = json!({"op":"m2Solve","sid":570,"stock":[21,0,0],"gain":[5,0,0],"firstActionOnly":true});
        let action = command(req.clone());
        assert_eq!(action["firstKit"],0);
        assert_eq!(action["policyPreservingBatchLen"],2);
        assert!(!action.as_object().unwrap().contains_key("terminals"));
        for (limit,error) in [("maxMemoEntries","v4_memo_limit"),("maxTransitions","v4_transition_limit")] {
            req["limits"] = json!({(limit):0});
            assert_eq!(handle_v4_command(serde_json::from_value(req.clone()).unwrap()),Err(error));
        }
    }

    #[test]
    fn seeded_cem_and_saa_match_ts_actions_and_work() {
        let problem = json!({"sid":570,"stock":[30,20,10],"asOf":0,"deadline":86400000,
            "epochs":[],"prior":[fraction(1,1)],"gain":[100,5,1],"batchLimit":10});
        let mut opts = json!({"seed":13,"generations":3,"population":10,"eliteCount":3,"trainingScenarios":12,"validationScenarios":16});
        let c = command(json!({"op":"cemTrain","problem":problem,"options":opts}));
        assert_eq!(c["action"],json!({"kit":2,"batchLen":1}));
        assert_eq!(c["transitions"]["training"],372);
        assert_eq!(c["transitions"]["validation"],64);
        assert_eq!(c["completedGenerations"],3);
        let act = command(json!({"op":"cemAct","problem":problem,"parameters":c["parameters"]}));
        assert_eq!(act["action"],c["action"]);
        opts["maxTransitions"] = json!(100);
        let capped = command(json!({"op":"cemTrain","problem":problem,"options":opts}));
        assert_eq!(capped["capped"],true);
        assert_eq!(capped["transitions"]["training"].as_u64().unwrap()+capped["transitions"]["validation"].as_u64().unwrap(),100);
        let s = command(json!({"op":"saaAct","problem":problem,"options":{"seed":17,"scenarios":24}}));
        assert_eq!(s,json!({"action":{"kit":1,"batchLen":2},"planningTransitions":355}));
    }

    #[test]
    fn solver_b_confirmations_respect_configured_limit() {
        let prices = [fraction(1,1),fraction(1,1),fraction(1,1)];
        for (limit, count) in [(10,2.),(15,1.)] {
            let r = command(json!({"op":"benchmark","problem":{"sid":570,"stock":[150,0,0],
                "asOf":0,"deadline":0,"batchLimit":limit,"prior":[fraction(1,1)],"epochs":[]},
                "scenarios":[{"rollSeed":2,"receipts":[],"recovery":[]}],"prices":prices,
                "policies":{"B":{"kind":"solverB","prices":prices}}}));
            assert_eq!(r["B"]["metrics"]["convenience"]["batchConfirmations"],count);
        }
    }

    #[test]
    fn paired_benchmark_credits_unplayed_receipts_and_recovery() {
        let prices = [fraction(1,1),fraction(2,1),fraction(3,1)];
        let r = command(json!({"op":"benchmark","problem":{"sid":encode(true,14,2900),"stock":[0,0,10],
            "asOf":0,"deadline":86400000,"prior":[fraction(1,1)],"epochs":[{"at":1,"byCohort":[certain([0,10,0])]}]},
            "scenarios":[{"rollSeed":13,"receipts":[{"at":1,"pieces":[0,10,0]}],"recovery":[{"at":172800000,"pieces":[0,0,10]}]}],
            "prices":prices,"policies":{"B":{"kind":"solverB","prices":prices},"M2":{"kind":"m2"}}}));
        for name in ["B","M2"] {
            let m = &r[name]["metrics"];
            assert_eq!(m["success"]["d0"],1.);
            assert_eq!(m["spending"]["totalPieces"],10.);
            assert_eq!(m["consumption"],json!([0.,0.,10.]));
            assert_eq!(m["inventory"]["depletion"],json!([1.,0.,1.]));
            assert_eq!(m["economics"]["burden"],30.);
            assert_eq!(m["economics"]["recoveryDays"],1.);
            assert_eq!(m["convenience"]["batchConfirmations"],1.);
            assert_eq!(m["execution"]["stateTransitions"],1.);
            assert_eq!(m["wastedExp"]["sr15"]["clearedOnGreat"],2900.);
        }
    }
}
