//! Axis 1: exact raid-cutoff recourse solver and economic WAIT classifier.
use crate::policy_game::*;
use crate::{rational, wire, Edge, Json, Result, Units, Value, WireQ, Q, TERMINAL};
use num_bigint::{BigInt, BigUint};
use num_traits::{One, Zero};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::cell::{OnceCell, RefCell};
use std::cmp::{Ordering, Reverse};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::rc::Rc;

fn read_q<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Q, D::Error> {
    WireQ::deserialize(d)?.rational().map_err(serde::de::Error::custom)
}

fn read_qs<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Vec<Q>, D::Error> {
    Vec::<WireQ>::deserialize(d)?.iter().map(WireQ::rational)
        .collect::<Result<_>>().map_err(serde::de::Error::custom)
}

fn read_prices<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<[Q; 3], D::Error> {
    let [a, b, c] = <[WireQ; 3]>::deserialize(d)?;
    let parse = |v: WireQ| v.rational().map_err(serde::de::Error::custom);
    Ok([parse(a)?, parse(b)?, parse(c)?])
}

fn read_optional_q<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Option<Q>, D::Error> {
    Option::<WireQ>::deserialize(d)?.map(|v| v.rational()).transpose().map_err(serde::de::Error::custom)
}

fn write_q<S: Serializer>(q: &Q, s: S) -> std::result::Result<S::Ok, S::Error> {
    wire(q).serialize(s)
}

fn write_qs<S: Serializer>(qs: &[Q], s: S) -> std::result::Result<S::Ok, S::Error> {
    s.collect_seq(qs.iter().map(wire))
}

#[derive(Deserialize)]
pub(crate) struct Controls {
    #[serde(deserialize_with = "read_q")]
    pub(crate) lambda: Q,
    #[serde(deserialize_with = "read_q")]
    pub(crate) epsilon: Q,
}

#[derive(Clone, Copy)]
pub(crate) enum PriceModel {
    OneDayRecurring,
    FullRaidSupply,
}

pub(crate) fn price_weights(basis: Units, model: PriceModel, recurring: &[Q; 3], raid: &[Q; 3]) -> [Q; 3] {
    let supply = match model {
        PriceModel::OneDayRecurring => recurring,
        PriceModel::FullRaidSupply => raid,
    };
    std::array::from_fn(|k| {
        let denominator = &supply[k] + BigInt::from(basis[k]);
        if denominator.is_zero() { Q::zero() } else { denominator.recip() }
    })
}

pub(crate) fn utility(p: &Q, delay: &Q, lambda: &Q) -> Q {
    p - lambda * delay
}

pub(crate) fn compare_economic(a: &Choice, b: &Choice) -> Ordering {
    a.score.cmp(&b.score)
        .then_with(|| b.b.cmp(&a.b))
        .then_with(|| b.c.cmp(&a.c))
        .then_with(|| b.delay.cmp(&a.delay))
}

pub(crate) struct Interval {
    pub(crate) lower: Q,
    pub(crate) upper: Q,
}

#[derive(Serialize)]
pub(crate) struct Classification {
    pub(crate) mathematical: &'static str,
    pub(crate) actionable: &'static str,
}

pub(crate) fn classify_advantage(delta: &Interval, controls: &Controls) -> Classification {
    Classification {
        mathematical: if delta.lower > Q::zero() { "wait" }
            else if delta.upper <= Q::zero() { "use-now" } else { "ambiguous" },
        actionable: if delta.lower > controls.epsilon { "wait" }
            else if delta.upper <= controls.epsilon { "no-material-wait" } else { "ambiguous" },
    }
}

pub(crate) struct EarlyCertificate {
    pub(crate) universal_upper: Q,
    pub(crate) wait_upper: Q,
    pub(crate) advantage_upper: Q,
    pub(crate) mathematical_now: bool,
    pub(crate) no_material_wait: bool,
}

pub(crate) fn certify_early(now_lower: &Q, delta: &Q, controls: &Controls, success_upper: &Q) -> Result<EarlyCertificate> {
    let probability = Q::zero()..=Q::one();
    if !probability.contains(now_lower) || !probability.contains(success_upper) || delta <= &Q::zero()
        || controls.lambda < Q::zero() || controls.epsilon < Q::zero() {
        return Err("invalid_early_certification_evidence");
    }
    let universal_upper = utility(&Q::one(), delta, &controls.lambda);
    let wait_upper = utility(success_upper, delta, &controls.lambda);
    let advantage_upper = &wait_upper - now_lower;
    Ok(EarlyCertificate {
        mathematical_now: advantage_upper <= Q::zero(),
        no_material_wait: advantage_upper <= controls.epsilon,
        universal_upper, wait_upper, advantage_upper,
    })
}

pub(crate) struct Checkpoint {
    pub(crate) day: usize,
    pub(crate) elapsed: Q,
    pub(crate) probability: Interval,
}

pub(crate) enum ThresholdCrossing {
    Crossed { day: usize, advantage: Interval },
    Ambiguous { day: usize, advantage: Interval },
    NotCrossedInPrefix,
}

pub(crate) fn first_threshold_crossing(now: &Interval, rows: &[Checkpoint], controls: &Controls) -> ThresholdCrossing {
    for row in rows {
        let upper = utility(&row.probability.upper, &row.elapsed, &controls.lambda) - &now.lower;
        if upper <= controls.epsilon { continue; }
        let lower = utility(&row.probability.lower, &row.elapsed, &controls.lambda) - &now.upper;
        let advantage = Interval { lower, upper };
        return if advantage.lower > controls.epsilon {
            ThresholdCrossing::Crossed { day: row.day, advantage }
        } else {
            ThresholdCrossing::Ambiguous { day: row.day, advantage }
        };
    }
    ThresholdCrossing::NotCrossedInPrefix
}

#[derive(Deserialize)]
struct Receipt {
    pieces: Units,
    mass: Mass,
}

struct Mass { n: BigInt, d: BigInt }

impl<'de> Deserialize<'de> for Mass {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        let w = WireQ::deserialize(d)?;
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if !digits(w.numerator.strip_prefix('-').unwrap_or(&w.numerator)) || !digits(&w.denominator) {
            return Err(serde::de::Error::custom("invalid_rational"));
        }
        let n = w.numerator.parse().map_err(|_| serde::de::Error::custom("invalid_rational"))?;
        let d: BigInt = w.denominator.parse().map_err(|_| serde::de::Error::custom("invalid_rational"))?;
        if d.is_zero() { return Err(serde::de::Error::custom("invalid_rational")); }
        Ok(Self { n, d })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptEpoch {
    #[serde(deserialize_with = "read_q")]
    elapsed: Q,
    #[serde(alias = "by_cohort")]
    by_cohort: Vec<Vec<Receipt>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecourseCommandRequest {
    sid: usize,
    stock: Units,
    #[serde(default, deserialize_with = "read_qs")]
    prior: Vec<Q>,
    #[serde(default)]
    epochs: Vec<ReceiptEpoch>,
    #[serde(default)]
    use_cached_epochs: bool,
    // Without a cutoff the caller supplies the already partitioned spending epochs.
    #[serde(default, alias = "cutoff_elapsed", deserialize_with = "read_optional_q")]
    cutoff_elapsed: Option<Q>,
    #[serde(deserialize_with = "read_prices")]
    prices: [Q; 3],
    controls: Controls,
    #[serde(alias = "max_states")]
    max_states: usize,
}

// Multipliers for lifting a/b-denominator integer grids onto their LCM.
fn grid_factors(a: &BigInt, b: &BigInt) -> (BigInt, BigInt) {
    if a == b { return (BigInt::one(), BigInt::one()); }
    if a > b && (a % b).is_zero() { return (BigInt::one(), a / b); }
    if b > a && (b % a).is_zero() { return (b / a, BigInt::one()); }
    Q::new(b.clone(), a.clone()).into_raw()
}

type Scales<'a> = HashMap<&'a BigInt, (BigInt, BigInt)>;

fn common_grid<'a>(terms: impl Iterator<Item = (&'a BigInt, &'a BigInt)> + Clone, budget: &Budget)
    -> Result<(BigInt, Scales<'a>)> {
    let terms = terms.filter(|(n, _)| !n.is_zero());
    budget.room(0)?;
    let mut grid = terms.clone().max_by(|(_, a), (_, b)| a.cmp(b)).map_or_else(BigInt::one,
        |(n, d)| Q::new(n.clone(), d.clone()).into_raw().1);
    for (n, d) in terms.clone() {
        budget.room(0)?;
        if d == &grid || (&grid % d).is_zero() { continue; }
        // Only factors missing from the grid can cause growth. Cancel them
        // against n first: p_i/(N*p_i) must not introduce a product of p_i.
        let (missing, left) = grid_factors(&grid, d);
        let (growth, _) = grid_factors(n, &missing);
        if !growth.is_one() {
            let effective = d / (&missing / growth);
            grid = budget.product(&left, &effective)?;
        }
    }
    let mut scales = HashMap::new();
    for (_, d) in terms {
        if scales.contains_key(d) { continue; }
        budget.room(0)?;
        scales.try_reserve(1).map_err(|_| HEAP)?;
        scales.insert(d, grid_factors(d, &grid));
    }
    Ok((grid, scales))
}

fn scaled_n(n: &BigInt, (mul, div): &(BigInt, BigInt), budget: &Budget) -> Result<BigInt> {
    if div.is_one() { budget.product(n, mul) } else { budget.product(&(n / div), mul) }
}

struct ScaledEpoch {
    elapsed: Q,
    denom: BigInt,
    by_cohort: Vec<Vec<(Units, BigInt)>>,
}

#[derive(Clone, PartialEq, Eq)]
struct Belief(Rc<[Q]>);

// All stored beliefs are reduced; Ratio's general-purpose hash Euclid-divides
// its operands on every state lookup to support noncanonical fractions.
impl Hash for Belief {
    fn hash<H: Hasher>(&self, h: &mut H) {
        self.0.len().hash(h);
        for q in self.0.iter() { q.numer().hash(h); q.denom().hash(h); }
    }
}

struct Model {
    prior: Belief,
    epochs: Vec<ScaledEpoch>,
    bits: usize,
    first: OnceCell<Rc<Branches>>,
}

fn q_bits(q: &Q) -> usize { (q.numer().bits() + q.denom().bits()) as usize }

impl Model {
    fn prepare(prior: &[Q], epochs: &[ReceiptEpoch], max: usize) -> Result<Self> {
        let bits = prior.iter().map(q_bits).chain(epochs.iter().flat_map(|e|
            std::iter::once(q_bits(&e.elapsed)).chain(e.by_cohort.iter().flatten()
                .filter(|r| !r.mass.n.is_zero()).map(|r| (r.mass.n.bits() + r.mass.d.bits()) as usize))))
            .fold(0usize, usize::saturating_add);
        let budget = Budget::new(max, bits)?;
        budget.room(prior.len().saturating_mul(std::mem::size_of::<Q>() * 2))?;
        if epochs.is_empty() || prior.iter().any(|v| v < &Q::zero()) || prior.iter().sum::<Q>() != Q::one() {
            return Err("invalid_recourse_model");
        }
        let mut scaled = Vec::new();
        scaled.try_reserve_exact(epochs.len()).map_err(|_| HEAP)?;
        for (i, epoch) in epochs.iter().enumerate() {
            if epoch.elapsed < Q::zero() || (i != 0 && epoch.elapsed <= epochs[i-1].elapsed)
                || epoch.by_cohort.len() != prior.len() {
                return Err("invalid_recourse_epoch");
            }
            let terms = epoch.by_cohort.iter().flatten();
            if terms.clone().any(|r| r.mass.n < BigInt::zero()) { return Err("invalid_recourse_epoch"); }
            let (denom, scales) = common_grid(terms.map(|r| (&r.mass.n, &r.mass.d)), &budget)?;
            let mut cohorts = Vec::new();
            cohorts.try_reserve_exact(prior.len()).map_err(|_| HEAP)?;
            for rows in &epoch.by_cohort {
                let mut total = BigInt::zero();
                let mut scaled_rows = Vec::new();
                scaled_rows.try_reserve_exact(rows.len()).map_err(|_| HEAP)?;
                for r in rows {
                    budget.room(0)?;
                    if r.mass.n.is_zero() { continue; }
                    let n = scaled_n(&r.mass.n, &scales[&r.mass.d], &budget)?;
                    total += &n;
                    scaled_rows.push((r.pieces, n));
                }
                if total != denom { return Err("invalid_recourse_epoch"); }
                cohorts.push(scaled_rows);
            }
            budget.room(0)?;
            scaled.push(ScaledEpoch { elapsed: epoch.elapsed.clone(), denom, by_cohort: cohorts });
        }
        budget.room(prior.len().saturating_mul(std::mem::size_of::<Q>() * 2))?;
        Ok(Self { prior: Belief(prior.into()), epochs: scaled, bits, first: OnceCell::new() })
    }
}

#[derive(Deserialize)]
struct ModelInput {
    #[serde(deserialize_with = "read_qs")]
    prior: Vec<Q>,
    epochs: Vec<ReceiptEpoch>,
}

thread_local! { static CACHE: RefCell<Option<Rc<Model>>> = const { RefCell::new(None) }; }

// Decode the replacement after invalidation: even a malformed rational must
// not leave a previous session's model available for subsequent queries.
pub(crate) type RecourseCacheRequest = Json;

pub(crate) fn configure_recourse_cache(req: RecourseCacheRequest) -> Result<Json> {
    clear_recourse_cache();
    let req: ModelInput = serde_json::from_value(req).map_err(|_| "invalid_wasm_request")?;
    let model = Model::prepare(&req.prior, &req.epochs, usize::MAX)?;
    CACHE.with(|cache| cache.replace(Some(Rc::new(model))));
    Ok(Json::Null)
}

pub(crate) fn clear_recourse_cache() { CACHE.with(|cache| cache.replace(None)); }

struct Branch {
    pieces: Units,
    weight: BigInt,
    mass: OnceCell<Q>,
    posterior: Belief,
}

struct Branches {
    rows: Vec<Branch>,
    denom: BigInt,
}

fn receipt_branches(epoch: &ScaledEpoch, belief: &Belief, budget: &mut Budget) -> Result<Branches> {
    let prior = &belief.0;
    let (prior_d, scales) = common_grid(prior.iter().map(|q| (q.numer(), q.denom())), budget)?;
    let mut weights = Vec::new();
    weights.try_reserve_exact(prior.len()).map_err(|_| HEAP)?;
    for q in prior.iter() {
        weights.push(if q.is_zero() { BigInt::zero() } else { scaled_n(q.numer(), &scales[q.denom()], budget)? });
    }
    let mut index = HashMap::new();
    let mut observed = Vec::new();
    for (i, rows) in epoch.by_cohort.iter().enumerate() {
        if weights[i].is_zero() { continue; }
        for (pieces, n) in rows {
            let pos = if let Some(&pos) = index.get(pieces) { pos } else {
                budget.charge()?;
                index.try_reserve(1).map_err(|_| HEAP)?;
                observed.try_reserve(1).map_err(|_| HEAP)?;
                budget.room(prior.len().saturating_mul(std::mem::size_of::<Q>() + 32))?;
                observed.push((*pieces, vec![BigInt::zero(); prior.len()]));
                index.insert(*pieces, observed.len() - 1);
                observed.len() - 1
            };
            budget.room(0)?;
            observed[pos].1[i] += n;
        }
    }
    let mut branches = Vec::new();
    branches.try_reserve_exact(observed.len()).map_err(|_| HEAP)?;
    let active = weights.iter().position(|n| !n.is_zero()).unwrap();
    for (pieces, mut likelihood) in observed {
        budget.room(likelihood.len().saturating_mul(std::mem::size_of::<Q>()))?;
        let (weight, posterior) = if likelihood.iter().zip(&weights)
            .all(|(n, w)| w.is_zero() || *n == likelihood[active]) {
            (budget.product(&likelihood[active], &prior_d)?, belief.clone())
        } else {
            for (n, w) in likelihood.iter_mut().zip(&weights) { *n = budget.product(n, w)?; }
            let weight: BigInt = likelihood.iter().sum();
            let mut qs = Vec::new();
            qs.try_reserve_exact(prior.len()).map_err(|_| HEAP)?;
            for n in likelihood {
                budget.room(0)?;
                qs.push(Q::new(n, weight.clone()));
            }
            budget.room(qs.len().saturating_mul(std::mem::size_of::<Q>()))?;
            (weight, Belief(qs.into()))
        };
        branches.push(Branch { pieces, weight, mass: OnceCell::new(), posterior });
    }
    Ok(Branches { rows: branches, denom: budget.product(&prior_d, &epoch.denom)? })
}

const HEAP: &str = "managed_payload_ceiling";

fn admit(_bytes: usize) -> Result<()> {
    #[cfg(target_arch = "wasm32")]
    if !crate::allocation::can_admit(_bytes) { return Err(HEAP); }
    Ok(())
}

struct Budget {
    used: usize,
    max: usize,
    scratch: usize,
}

impl Budget {
    fn new(max: usize, input_bits: usize) -> Result<Self> {
        if max == 0 { return Err("recourse_max_states_exceeded"); }
        // The joint path denominator divides the product of input denominators
        // times 1000^depth. Conditioning divides by a prefix mass on that grid.
        // Include all input numerators for prices/tolls and the endpoint's
        // longer (three separately capped colors) integer ladder.
        let bits = input_bits.saturating_add(30 * TERMINAL + 64);
        // Space for a row, cross products and bigint division/GCD temporaries.
        let scratch = bits.div_ceil(8).saturating_mul(128);
        Ok(Self { used: 0, max, scratch })
    }

    fn room(&self, extra: usize) -> Result<()> { admit(self.scratch.saturating_add(extra)) }

    fn product(&self, a: &BigInt, b: &BigInt) -> Result<BigInt> {
        let limbs = a.bits().saturating_add(b.bits()).div_ceil(32);
        self.room(usize::try_from(limbs).unwrap_or(usize::MAX).saturating_mul(4))?;
        Ok(a * b)
    }

    fn charge(&mut self) -> Result<()> {
        if self.used == self.max { return Err("recourse_max_states_exceeded"); }
        self.room(0)?;
        self.used += 1;
        Ok(())
    }
}

struct Endpoint {
    edges: Vec<[Edge; 3]>,
    caps: Vec<Units>,
    weights: [BigUint; 3],
    powers: Vec<BigUint>,
    memo: HashMap<(usize, Units), Rc<Value>>,
}

impl Endpoint {
    fn new(prices: &[Q; 3]) -> Self {
        let edges = canonical_edges();
        let scale: BigInt = prices.iter().map(Q::denom).product();
        let weights = std::array::from_fn(|k|
            (prices[k].numer() * (&scale / prices[k].denom())).to_biguint().unwrap());
        Self { caps: canonical_caps(&edges), edges, weights, powers: vec![BigUint::one()], memo: HashMap::new() }
    }

    fn row(&mut self, sid: usize, units: Units, budget: &mut Budget) -> Result<Rc<Value>> {
        if sid == TERMINAL { return Ok(Rc::new(Value::complete())); }
        let available: Units = std::array::from_fn(|k| self.caps[sid][k].min(units[k]));
        let exponent = available.iter().sum::<usize>();
        if exponent < min_positive_uses(sid) { return Ok(Rc::new(Value::zero())); }
        if let Some(saved) = self.memo.get(&(sid, available)) { return Ok(saved.clone()); }
        budget.charge()?;
        while self.powers.len() <= exponent {
            self.powers.try_reserve(1).map_err(|_| HEAP)?;
            budget.room(0)?;
            self.powers.push(self.powers.last().unwrap() * 1000u32);
        }
        let mut best = Value { exponent, ..Value::zero() };
        for k in 0..3 {
            if available[k] == 0 { continue; }
            let [rate, great, normal] = self.edges[sid][k];
            let mut left = available;
            left[k] -= 1;
            let g = self.row(great, left, budget)?;
            let n = if rate == 1000 || great == normal { g.clone() } else { self.row(normal, left, budget)? };
            budget.room(0)?;
            let wg = &self.powers[exponent - 1 - g.exponent] * rate;
            let wn = &self.powers[exponent - 1 - n.exponent] * (1000 - rate);
            let p = &wg * &g.p + &wn * &n.p;
            if p < best.p || p.is_zero() { continue; }
            let mut c: [BigUint; 3] = std::array::from_fn(|i| &wg * &g.c[i] + &wn * &n.c[i]);
            c[k] += &self.powers[exponent] * 10u32;
            let burden = |v: &[BigUint; 3]| (0..3).map(|i| &self.weights[i] * &v[i]).sum::<BigUint>();
            let order = p.cmp(&best.p)
                .then_with(|| burden(&best.c).cmp(&burden(&c)))
                .then_with(|| best.c.iter().sum::<BigUint>().cmp(&c.iter().sum()));
            if order.is_gt() { best = Value { p, c, exponent, mask: 1 << k }; }
            else if order.is_eq() { best.mask |= 1 << k; }
        }
        let saved = Rc::new(best);
        self.memo.try_reserve(1).map_err(|_| HEAP)?;
        self.memo.insert((sid, available), saved.clone());
        Ok(saved)
    }

    fn finish(&mut self, sid: usize, stock: Units, budget: &mut Budget) -> Result<Outcome> {
        budget.room(0)?;
        let row = self.row(sid, cap_units(&self.caps, sid, stock), budget)?;
        budget.room(0)?;
        let denom = &self.powers[row.exponent];
        Ok(Outcome {
            p: rational(&row.p, denom),
            by_color: std::array::from_fn(|i| rational(&row.c[i], denom)),
            delay: Q::zero(),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Action { FinishNow, Wait, Kit(usize) }

impl Serialize for Action {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Self::FinishNow => s.serialize_str("finish-now"),
            Self::Wait => s.serialize_str("wait"),
            Self::Kit(k) => k.serialize(s),
        }
    }
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Outcome {
    #[serde(serialize_with = "write_q")]
    pub(crate) p: Q,
    #[serde(serialize_with = "write_qs")]
    pub(crate) by_color: [Q; 3],
    #[serde(serialize_with = "write_q")]
    pub(crate) delay: Q,
}

#[derive(Clone, Serialize)]
pub(crate) struct Choice {
    pub(crate) action: Action,
    #[serde(flatten)]
    pub(crate) value: Outcome,
    #[serde(serialize_with = "write_q")]
    pub(crate) score: Q,
    #[serde(serialize_with = "write_q")]
    pub(crate) b: Q,
    #[serde(serialize_with = "write_q")]
    pub(crate) c: Q,
}

impl std::ops::Deref for Choice {
    type Target = Outcome;
    fn deref(&self) -> &Outcome { &self.value }
}

fn choice(action: Action, value: Outcome, req: &RecourseCommandRequest) -> Choice {
    Choice {
        score: utility(&value.p, &value.delay, &req.controls.lambda),
        b: (0..3).map(|k| &value.by_color[k] * &req.prices[k]).sum(),
        c: value.by_color.iter().sum(),
        action, value,
    }
}

#[derive(Clone, Hash, PartialEq, Eq)]
struct State {
    index: usize,
    sid: usize,
    stock: Units,
    belief: Belief,
    can_roll: bool,
}

struct Graph {
    ids: HashMap<State, usize>,
    states: Vec<State>,
}

impl Graph {
    fn intern(&mut self, state: State, budget: &mut Budget) -> Result<usize> {
        if let Some(&id) = self.ids.get(&state) { return Ok(id); }
        budget.charge()?;
        let id = self.states.len();
        self.states.try_reserve(1).map_err(|_| HEAP)?;
        self.ids.try_reserve(1).map_err(|_| HEAP)?;
        self.states.push(state.clone());
        self.ids.insert(state, id);
        Ok(id)
    }
}

fn received(mut stock: Units, pieces: Units) -> Result<Units> {
    for i in 0..3 {
        stock[i] = stock[i].checked_add(pieces[i]).ok_or("recourse_stock_overflow")?;
    }
    Ok(stock)
}

enum Law { Receipts(Rc<Branches>), Roll(usize) }
struct Move { action: Action, children: Vec<usize>, law: Law }

impl Move {
    fn mix(&self, values: &[Option<Choice>], budget: &Budget) -> Result<Outcome> {
        let value = |id: usize| &values[id].as_ref().unwrap().value;
        if self.children.len() == 1 { return Ok(value(self.children[0]).clone()); }
        let mut groups = HashMap::new();
        let mut add = |id, weight: &BigInt| -> Result<()> {
            budget.room(0)?;
            let v = value(id);
            let key = [&v.p, &v.delay, &v.by_color[0], &v.by_color[1], &v.by_color[2]]
                .map(|q| (q.numer(), q.denom()));
            groups.try_reserve(1).map_err(|_| HEAP)?;
            *groups.entry(key).or_insert_with(BigInt::zero) += weight;
            Ok(())
        };
        let thousand = BigInt::from(1000);
        let denom = match &self.law {
            Law::Receipts(branches) => {
                for (&id, row) in self.children.iter().zip(&branches.rows) { add(id, &row.weight)?; }
                &branches.denom
            }
            Law::Roll(rate) => {
                for (&id, w) in self.children.iter().zip([*rate, 1000 - rate]) { add(id, &w.into())?; }
                &thousand
            }
        };
        if groups.len() == 1 { return Ok(value(self.children[0]).clone()); }
        let mut mixed = Outcome::default();
        for (k, out) in [&mut mixed.p, &mut mixed.delay].into_iter().chain(mixed.by_color.iter_mut()).enumerate() {
            let mut num = BigInt::zero();
            let mut grid = BigInt::one();
            for (key, weight) in &groups {
                let (n, d) = key[k];
                if n.is_zero() { continue; }
                budget.room(0)?;
                if d.is_one() {
                    num += budget.product(&budget.product(n, weight)?, &grid)?;
                } else if *d == grid {
                    num += budget.product(n, weight)?;
                } else {
                    // Cancel a child's conditional mass before combining different
                    // posteriors; their uncancelled denominators need not share a grid.
                    let (w, d) = grid_factors(d, weight);
                    let (left, right) = grid_factors(&grid, &d);
                    num = budget.product(&num, &left)? + budget.product(&budget.product(n, &w)?, &right)?;
                    grid = budget.product(&right, &d)?;
                }
            }
            budget.room(0)?;
            if !num.is_zero() { *out = Q::new(num, budget.product(&grid, denom)?); }
        }
        Ok(mixed)
    }
}

#[derive(Serialize)]
pub(crate) struct FirstReceipt {
    pub(crate) pieces: Units,
    #[serde(serialize_with = "write_q")]
    pub(crate) mass: Q,
    #[serde(serialize_with = "write_qs")]
    pub(crate) posterior: Rc<[Q]>,
    pub(crate) next: Action,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecourseResult {
    pub(crate) now: Choice,
    pub(crate) wait: Option<Choice>,
    #[serde(serialize_with = "write_q")]
    pub(crate) delta: Q,
    pub(crate) probability_delay: Classification,
    pub(crate) mathematical: &'static str,
    pub(crate) actionable: &'static str,
    pub(crate) alternatives: Vec<Choice>,
    pub(crate) optimal_now_actions: Vec<Action>,
    pub(crate) first_receipt: Vec<FirstReceipt>,
    pub(crate) state_count: usize,
}

fn best<'a>(moves: impl Iterator<Item = &'a Choice>) -> &'a Choice {
    moves.reduce(|a, b| if compare_economic(b, a).is_gt() { b } else { a }).unwrap()
}

pub(crate) fn solve_recourse(req: &RecourseCommandRequest) -> Result<RecourseResult> {
    if req.max_states == 0 { return Err("recourse_max_states_exceeded"); }
    if req.sid > TERMINAL || req.cutoff_elapsed.as_ref().is_some_and(|t| t <= &Q::zero())
        || req.controls.lambda < Q::zero() || req.controls.epsilon < Q::zero()
        || req.prices.iter().any(|p| p < &Q::zero()) { return Err("invalid_recourse_model"); }
    if req.use_cached_epochs {
        if !req.prior.is_empty() || !req.epochs.is_empty() { return Err("invalid_recourse_model"); }
        let model = CACHE.with(|cache| cache.borrow().clone()).ok_or("recourse_cache_not_configured")?;
        return solve_model(req, &model);
    }
    solve_model(req, &Model::prepare(&req.prior, &req.epochs, req.max_states)?)
}

fn solve_model(req: &RecourseCommandRequest, model: &Model) -> Result<RecourseResult> {
    let bits = req.prices.iter().chain([&req.controls.lambda, &req.controls.epsilon]).map(q_bits)
        .fold(model.bits, usize::saturating_add);
    let mut budget = Budget::new(req.max_states, bits)?;
    budget.room((TERMINAL + 1) * (std::mem::size_of::<[Edge; 3]>() + std::mem::size_of::<Units>()))?;
    let last = req.cutoff_elapsed.as_ref().map_or(model.epochs.len(), |cutoff|
        model.epochs.partition_point(|e| &e.elapsed < cutoff));
    let mut endpoint = Endpoint::new(&req.prices);
    let mut graph = Graph { ids: HashMap::new(), states: Vec::new() };
    let root = State { sid: req.sid, stock: req.stock, index: 0, belief: model.prior.clone(), can_roll: true };
    graph.intern(root.clone(), &mut budget)?;
    let mut branches = HashMap::new();
    let mut transitions = Vec::new();
    while transitions.len() < graph.states.len() {
        budget.room(0)?;
        let state = graph.states[transitions.len()].clone();
        let mut moves = Vec::new();
        if state.sid != TERMINAL && state.index < last {
            branches.try_reserve(1).map_err(|_| HEAP)?;
            let receipts = match branches.entry((state.index, state.belief.clone())) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    let rows = if state.index == 0 {
                        if let Some(rows) = model.first.get() {
                            if rows.rows.len() > budget.max - budget.used { return Err("recourse_max_states_exceeded"); }
                            budget.used += rows.rows.len();
                            rows.clone()
                        } else {
                            let rows = Rc::new(receipt_branches(&model.epochs[0], &state.belief, &mut budget)?);
                            model.first.get_or_init(|| rows.clone());
                            rows
                        }
                    } else {
                        Rc::new(receipt_branches(&model.epochs[state.index], &state.belief, &mut budget)?)
                    };
                    entry.insert(rows)
                }
            };
            let mut children = Vec::new();
            children.try_reserve_exact(receipts.rows.len()).map_err(|_| HEAP)?;
            for branch in &receipts.rows {
                let child = State { index: state.index + 1, stock: received(state.stock, branch.pieces)?,
                    sid: state.sid, belief: branch.posterior.clone(), can_roll: true };
                let child_id = graph.intern(child, &mut budget)?;
                budget.room(0)?;
                children.push(child_id);
            }
            moves.push(Move { action: Action::Wait, children, law: Law::Receipts(receipts.clone()) });
            if state.can_roll {
                for k in 0..3 {
                    if state.stock[k] < 10 { continue; }
                    let [rate, great, normal] = endpoint.edges[state.sid][k];
                    let mut left = state.stock;
                    left[k] -= 10;
                    let mut children = Vec::new();
                    for (sid, mass) in [(great, rate), (normal, 1000 - rate)] {
                        if mass == 0 { continue; }
                        let child = State { sid, stock: left, can_roll: false, ..state.clone() };
                        let id = graph.intern(child, &mut budget)?;
                        budget.room(0)?;
                        children.push(id);
                    }
                    moves.push(Move { action: Action::Kit(k), children, law: Law::Roll(rate) });
                }
            }
        }
        transitions.try_reserve(1).map_err(|_| HEAP)?;
        transitions.push(moves);
    }

    // WAIT advances the epoch; a kit at the same epoch consumes its roll permission.
    // This reverse topological order keeps stack depth independent of the raid horizon.
    budget.room(graph.states.len().saturating_mul(std::mem::size_of::<usize>() + std::mem::size_of::<Option<Choice>>()))?;
    let mut order: Vec<_> = (0..graph.states.len()).collect();
    order.sort_unstable_by_key(|&id| (Reverse(graph.states[id].index), graph.states[id].can_roll));
    let mut values: Vec<Option<Choice>> = vec![None; graph.states.len()];
    let mut alternatives = Vec::new();
    for id in order {
        let s = &graph.states[id];
        let mut choices = vec![choice(Action::FinishNow, endpoint.finish(s.sid, s.stock, &mut budget)?, req)];
        for next in &transitions[id] {
            budget.room(0)?;
            let mut mix = next.mix(&values, &budget)?;
            match next.action {
                Action::Wait => {
                    mix.delay += &model.epochs[s.index].elapsed;
                    if s.index > 0 { mix.delay -= &model.epochs[s.index - 1].elapsed; }
                }
                Action::Kit(k) => mix.by_color[k] += BigInt::from(10),
                Action::FinishNow => unreachable!(),
            }
            choices.push(choice(next.action, mix, req));
        }
        values[id] = Some(best(choices.iter()).clone());
        if id == 0 { alternatives = choices; }
    }
    let now_moves = || alternatives.iter().filter(|v| v.action != Action::Wait);
    let now = best(now_moves()).clone();
    let optimal_now_actions = now_moves().filter(|v| compare_economic(v, &now).is_eq()).map(|v| v.action).collect();
    let wait = alternatives.iter().find(|v| v.action == Action::Wait).cloned();
    let mut first_receipt = Vec::new();
    if let Some(receipts) = branches.get(&(0, root.belief)) {
        first_receipt.try_reserve_exact(receipts.rows.len()).map_err(|_| HEAP)?;
        for (branch, child) in receipts.rows.iter().zip(&transitions[0][0].children) {
            budget.room(0)?;
            let mass = branch.mass.get_or_init(|| Q::new(branch.weight.clone(), receipts.denom.clone()));
            first_receipt.push(FirstReceipt { pieces: branch.pieces, mass: mass.clone(),
                posterior: branch.posterior.0.clone(), next: values[*child].as_ref().unwrap().action });
        }
    }
    let delta = wait.as_ref().map_or_else(Q::zero, |w| &w.score - &now.score);
    let prefer_wait = wait.as_ref().is_some_and(|w| compare_economic(w, &now).is_gt());
    let material = if req.controls.epsilon.is_zero() { prefer_wait } else { delta > req.controls.epsilon };
    let probability_delay = classify_advantage(&Interval { lower: delta.clone(), upper: delta.clone() }, &req.controls);
    Ok(RecourseResult { now, wait, delta, probability_delay, alternatives, first_receipt, optimal_now_actions,
        mathematical: if prefer_wait { "wait" } else { "use-now" },
        actionable: if material { "wait" } else { "no-material-wait" },
        state_count: budget.used })
}

pub(crate) fn handle_recourse_command(req: RecourseCommandRequest) -> Result<Json> {
    let result = solve_recourse(&req)?;
    #[cfg(target_arch = "wasm32")]
    {
        // Two decimal strings plus JSON object/array nodes per wire rational.
        let wire_bytes = |q: &Q| 4096usize.saturating_add((q.numer().bits() + q.denom().bits()) as usize);
        let mut bytes = 8192usize;
        for choice in result.alternatives.iter().chain([&result.now]).chain(result.wait.iter()) {
            for q in choice.by_color.iter().chain([&choice.p,&choice.b,&choice.c,&choice.delay,&choice.score]) {
                bytes = bytes.saturating_add(wire_bytes(q));
            }
        }
        for row in &result.first_receipt {
            for q in row.posterior.iter().chain([&row.mass]) { bytes = bytes.saturating_add(wire_bytes(q)); }
        }
        admit(bytes.saturating_add(wire_bytes(&result.delta)))?;
    }
    serde_json::to_value(result).map_err(|_| "recourse_serialization_failed")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn q(n: i64, d: i64) -> Q { Q::new(n.into(), d.into()) }
    fn receipt(pieces: Units, n: i64, d: i64) -> Receipt { Receipt { pieces, mass: Mass { n: n.into(), d: d.into() } } }

    fn certain_finish_wire() -> Json {
        json!({
            "sid": encode(true, 14, 2900), "stock": [0,0,10], "prior": [wire(&Q::one())],
            "prices": [wire(&q(1,100)),wire(&q(1,50)),wire(&q(1,10))],
            "epochs": [{"elapsed":wire(&Q::one()),"byCohort":[[{"pieces":[10,0,0],"mass":wire(&Q::one())}]]}],
            "controls": {"lambda":wire(&Q::zero()),"epsilon":wire(&Q::zero())}, "maxStates": 1000
        })
    }

    fn certain_finish() -> RecourseCommandRequest {
        serde_json::from_value(certain_finish_wire()).unwrap()
    }

    fn query(request: Json) -> Result<Json> {
        handle_recourse_command(serde_json::from_value(request).unwrap())
    }

    fn multiple_denominators() -> Json {
        let mut req = certain_finish_wire();
        req["stock"] = json!([0, 0, 0]);
        req["prior"] = json!([wire(&q(1,3)), wire(&q(2,3)), wire(&Q::zero())]);
        let row = |red, n: &str, d: &str| json!({
            "pieces": [red,0,0], "mass": {"numerator":n, "denominator":d}
        });
        req["epochs"][0]["byCohort"] = json!([
            [row(20,"-0","991"),row(10,"101","606"),row(0,"103","309"),row(10,"107","214")],
            [row(0,"109","436"),row(11,"113","226"),row(10,"127","508")],
            [row(21,"1","1")]
        ]);
        req
    }

    #[test]
    fn different_grids_preserve_order_posteriors_and_weighted_costs() {
        let result = query(multiple_denominators()).unwrap();
        let w = |n,d| json!(wire(&q(n,d)));
        assert_eq!(result["wait"]["p"], w(13,18));
        assert_eq!(result["delta"], w(13,18));
        assert_eq!(result["wait"]["byColor"], json!([w(65,9),w(0,1),w(0,1)]));
        let expected = [(10, w(7,18), w(4,7), w(3,7)), (0, w(5,18), w(2,5), w(3,5)),
                        (11, w(1,3), w(0,1), w(1,1))].map(|(red, mass, a, b)| json!({
            "pieces":[red,0,0], "mass":mass, "posterior":[a,b,w(0,1)], "next":"finish-now"
        }));
        assert_eq!(result["firstReceipt"], json!(expected));
    }

    #[test]
    fn session_cutoffs_and_state_limits_match_full_requests() {
        let mut full = multiple_denominators();
        let finish = json!([{"pieces":[10,0,0],"mass":wire(&Q::one())}]);
        full["epochs"].as_array_mut().unwrap().push(json!({
            "elapsed":wire(&q(2,1)), "byCohort":[finish,finish,finish]
        }));
        let mut cached = full.clone();
        let fields = cached.as_object_mut().unwrap();
        configure_recourse_cache(json!({"epochs":fields.remove("epochs"),"prior":fields.remove("prior")})).unwrap();
        cached["useCachedEpochs"] = json!(true);
        for (cutoff, p) in [(1, None), (2, Some(q(13,18))), (3, Some(Q::one())), (2, Some(q(13,18)))] {
            full["cutoffElapsed"] = json!(wire(&q(cutoff,1)));
            cached["cutoffElapsed"] = full["cutoffElapsed"].clone();
            let stateless = query(full.clone()).unwrap();
            let wait_p = p.map_or(Json::Null, |p| json!(wire(&p)));
            assert_eq!(stateless["wait"]["p"], wait_p);
            let count = stateless["stateCount"].as_u64().unwrap();
            cached["maxStates"] = json!(count);
            assert_eq!(query(cached.clone()).unwrap(), stateless);
            cached["maxStates"] = json!(count - 1);
            assert_eq!(query(cached.clone()).unwrap_err(), "recourse_max_states_exceeded");
        }
        clear_recourse_cache();
    }

    #[test]
    fn failed_reconfiguration_and_clear_invalidate_the_previous_model() {
        let mut a = certain_finish_wire();
        let mut cached = a.clone();
        cached.as_object_mut().unwrap().remove("prior");
        cached.as_object_mut().unwrap().remove("epochs");
        cached["useCachedEpochs"] = json!(true);
        let missing = "recourse_cache_not_configured";
        for (field, value, error) in [
            ("numerator", "-1", "invalid_recourse_epoch"), ("denominator", "0", "invalid_wasm_request"),
            ("numerator", "+1", "invalid_wasm_request"), ("denominator", "-1", "invalid_wasm_request")
        ] {
            configure_recourse_cache(a.clone()).unwrap();
            assert_eq!(query(cached.clone()).unwrap(), query(a.clone()).unwrap());
            let mut invalid = a.clone();
            invalid["epochs"][0]["byCohort"][0][0]["mass"][field] = json!(value);
            assert_eq!(configure_recourse_cache(invalid).unwrap_err(), error);
            assert_eq!(query(cached.clone()).unwrap_err(), missing);
        }
        configure_recourse_cache(a.clone()).unwrap();
        clear_recourse_cache();
        assert_eq!(query(cached.clone()).unwrap_err(), missing);
        a["epochs"][0]["byCohort"][0][0]["pieces"] = json!([0,10,0]);
        configure_recourse_cache(a.clone()).unwrap();
        assert_eq!(query(cached).unwrap(), query(a).unwrap());
        clear_recourse_cache();
    }

    #[test]
    fn economic_wait_at_certain_success_does_not_claim_probability_gain() {
        let r = handle_recourse_command(certain_finish()).unwrap();
        assert_eq!(r["now"]["p"], json!(wire(&Q::one())));
        assert_eq!(r["wait"]["p"], r["now"]["p"]);
        assert_eq!(r["now"]["b"], json!(wire(&Q::one())));
        assert_eq!(r["wait"]["b"], json!(wire(&q(1, 10))));
        assert_eq!(r["delta"], json!(wire(&Q::zero())));
        assert_eq!(r["probabilityDelay"], json!({"mathematical":"use-now","actionable":"no-material-wait"}));
        assert_eq!(r["mathematical"], "wait");
        assert_eq!(r["actionable"], "wait");

        let mut req = certain_finish();
        req.controls.epsilon = q(1, 100);
        let r = solve_recourse(&req).unwrap();
        assert_eq!((r.mathematical, r.actionable), ("wait", "no-material-wait"));
    }

    #[test]
    fn posterior_from_raw_subkit_receipts_controls_later_waits() {
        let mut req = certain_finish();
        req.stock = [0; 3];
        req.prior = vec![q(1, 2); 2];
        req.controls.lambda = q(1, 4);
        let a = [0, 1, 0];
        let b = [0, 2, 0];
        req.epochs = vec![
            ReceiptEpoch { elapsed: q(1,1), by_cohort: vec![
                vec![receipt(a,1,2),receipt(a,1,4),receipt(b,1,4)],
                vec![receipt(a,1,4),receipt(b,3,4)]] },
            ReceiptEpoch { elapsed: q(2,1), by_cohort: vec![vec![receipt([0;3],1,1)],vec![receipt([0;3],1,1)]] },
            ReceiptEpoch { elapsed: q(3,1), by_cohort: vec![vec![receipt([10,0,0],1,1)],vec![receipt([0;3],1,1)]] },
        ];
        let r = solve_recourse(&req).unwrap();
        let wait = r.wait.unwrap();
        assert_eq!((wait.value.p, wait.value.delay), (q(3,8), q(2,1)));
        assert_eq!(r.first_receipt.len(), 2);
        for (row, (signal, posterior, action)) in r.first_receipt.iter().zip([
            (a,[q(3,4),q(1,4)],Action::Wait), (b,[q(1,4),q(3,4)],Action::FinishNow)]) {
            assert_eq!((row.pieces, &row.mass, row.next), (signal, &q(1,2), action));
            assert_eq!(&*row.posterior, &posterior);
        }
    }

    #[test]
    fn optimal_now_includes_every_exact_tie_with_distinct_color_costs() {
        let mut req = certain_finish();
        req.stock = [10; 3];
        req.prices = [Q::one(), Q::one(), Q::one()];
        let r = solve_recourse(&req).unwrap();
        assert_eq!(r.now.action, Action::FinishNow);
        assert_eq!(r.optimal_now_actions, [Action::FinishNow, Action::Kit(0), Action::Kit(1), Action::Kit(2)]);
        assert_eq!(r.now.by_color, [q(10,1),Q::zero(),Q::zero()]);
    }

    #[test]
    fn adaptive_now_pays_future_cost_and_delay_only_after_normal_roll() {
        let mut req = certain_finish();
        req.sid = encode(true,14,0);
        req.stock = [10,0,0];
        req.epochs[0].by_cohort = vec![vec![receipt([0,0,10],1,1)]];
        req.controls.lambda = q(1,10);
        let r = solve_recourse(&req).unwrap();
        assert_eq!(r.now.action, Action::Kit(0));
        assert_eq!(r.now.by_color, [q(10,1),Q::zero(),q(9,1)]);
        assert_eq!((r.now.p.clone(), r.now.delay.clone(), r.now.c, r.delta),
            (Q::one(), q(9,10), q(19,1), q(-1,100)));
    }

    #[test]
    fn budget_refuses_partial_values_including_endpoint_work() {
        let mut req = certain_finish();
        req.max_states = 1;
        assert_eq!(solve_recourse(&req).err(), Some("recourse_max_states_exceeded"));
        req.sid = TERMINAL;
        assert!(solve_recourse(&req).unwrap().wait.is_none());
        req.sid = encode(true,14,0);
        req.stock = [100,100,100];
        req.cutoff_elapsed = Some(Q::one());
        assert_eq!(solve_recourse(&req).err(), Some("recourse_max_states_exceeded"));
    }

    #[test]
    fn subkit_stock_combines_with_asof_receipt_but_not_cutoff_receipt() {
        let mut req = certain_finish();
        req.stock = [9,0,0];
        req.cutoff_elapsed = Some(Q::one());
        req.epochs[0].by_cohort = vec![vec![receipt([1,0,0],1,1)]];
        assert!(solve_recourse(&req).unwrap().wait.is_none());
        req.epochs[0].elapsed = Q::zero();
        assert_eq!(solve_recourse(&req).unwrap().wait.unwrap().p, Q::one());
    }

    #[test]
    fn early_evidence_and_first_strict_crossing_respect_materiality() {
        let controls = Controls { lambda: q(1,100), epsilon: q(1,50) };
        let c = certify_early(&q(49,50), &Q::one(), &controls, &Q::one()).unwrap();
        assert_eq!((c.universal_upper,c.wait_upper,c.advantage_upper), (q(99,100),q(99,100),q(1,100)));
        assert!(!c.mathematical_now && c.no_material_wait);
        let interval = |l,h| Interval { lower: q(l,100), upper: q(h,100) };
        let now = interval(50,50);
        let mut rows = [Checkpoint { day: 1, elapsed: Q::one(), probability: interval(53,53) },
            Checkpoint { day: 2, elapsed: q(2,1), probability: interval(55,55) }];
        assert!(matches!(first_threshold_crossing(&now,&rows,&controls),
            ThresholdCrossing::Crossed { day: 2, advantage } if advantage.lower == q(3,100)));
        rows[0].probability = interval(52,54);
        assert!(matches!(first_threshold_crossing(&now,&rows,&controls),
            ThresholdCrossing::Ambiguous { day: 1, advantage } if advantage.upper == q(3,100)));
    }

    #[test]
    fn prices_use_only_selected_supply_and_allow_absent_colors() {
        let recurring = [q(2,1),q(3,1),Q::zero()];
        let raid = [q(20,1),q(3,1),q(10,1)];
        assert_eq!(price_weights([10,20,0],PriceModel::OneDayRecurring,&recurring,&raid), [q(1,12),q(1,23),Q::zero()]);
        assert_eq!(price_weights([10,20,0],PriceModel::FullRaidSupply,&recurring,&raid), [q(1,30),q(1,23),q(1,10)]);
    }
}
