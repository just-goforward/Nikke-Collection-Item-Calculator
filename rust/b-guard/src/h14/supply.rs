use super::{check, spectral::{Category, Ledger}, Result, WireQ};
use crate::{allocation, BigInt, BigUint, Q};
use num_traits::{One, ToPrimitive, Zero};
use serde::Deserialize;
use serde_json::Value as Json;
use std::{collections::HashMap, rc::Rc};

mod convolve_grouping;
mod dispatch_integer;
mod rates;
mod v3_gate;

pub(super) type Pieces = [u64; 3];
pub(super) const SAFE: u64 = 9_007_199_254_740_991;
const MEMORY: &str = "joint_source_memory_limit";
const INVALID_PIECES: &str = "certified_law_raw_pieces_invalid";
const SUPPORT: usize = 25_000;
type Meter = Option<Ledger>;
type Dist = Rc<Vec<Outcome>>;

fn checked_sum(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).filter(|&sum| sum <= SAFE).ok_or(INVALID_PIECES)
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LawRef {
    pub law_id: String,
    pub count: usize,
}
#[derive(Deserialize)]
pub(super) struct Event {
    id: String,
    pub day: usize,
    pub refs: Vec<LawRef>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Law {
    id: String,
    kind: String,
    model_version: Option<Json>,
    outcomes: Option<Vec<Row>>,
    outcomes_by_cohort: Option<Vec<Vec<Row>>>,
}
#[derive(Deserialize)]
struct Row { pieces: Pieces, mass: WireQ }
#[derive(Clone, Deserialize)]
struct Class { weight: u32, keep: bool, raw: [usize; 5] }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Model {
    pub snapshot_version: String,
    pub events: Vec<Event>,
    laws: Vec<Law>,
    priors: Vec<WireQ>,
    population_prior: Vec<WireQ>,
    dispatch: Vec<LawRef>,
    shop: Vec<LawRef>,
    solo: Vec<LawRef>,
    cadence: WireQ,
    dispatch_expected: Vec<[WireQ; 3]>,
    classes: Vec<Class>,
}
pub(super) struct Outcome { pub pieces: Pieces, pub mass: Q }

pub(super) struct Supply {
    pub model: Model,
    pub priors: Vec<Q>,
    population_prior: Vec<Q>,
    cache: HashMap<(String, usize), Dist>,
    boxes: HashMap<(usize, usize), Dist>,
    pub deadline: f64,
    ticks: usize,
    pub meter: Meter,
}

fn integer_bytes(bits: u64) -> Result<usize> {
    // Two spare words and up to twice the normalized length for Vec growth.
    usize::try_from(bits.div_ceil(64)).ok().and_then(|n| n.checked_add(2))
        .and_then(|n| n.checked_mul(16)).ok_or("joint_source_integer_limit")
}
fn bytes<T>(n: usize) -> Result<usize> { n.checked_mul(size_of::<T>()).ok_or(MEMORY) }
fn plus(a: &mut usize, b: usize) -> Result<()> {
    *a = a.checked_add(b).ok_or(MEMORY)?;
    Ok(())
}

impl Supply {
    pub fn new(model: Model, deadline: f64) -> Result<Self> {
        v3_gate::validate_laws(&model)?;
        let fixed = model.snapshot_version == "certified-daily-v5";
        if model.population_prior.len() != if fixed { 3 } else { 4 } {
            return Err("invalid_population_prior");
        }
        let population_prior = model.population_prior.iter().map(WireQ::rational).collect::<Result<Vec<_>>>()?;
        if population_prior.iter().any(|q| q < &Q::zero()) || population_prior.iter().sum::<Q>() != Q::one()
            || !v3_gate::population_prior_is_allowed(&model.snapshot_version, &population_prior) {
            return Err("invalid_population_prior");
        }
        if !matches!(model.priors.len(), 3 | 4) || (fixed && model.priors.len() != 3)
            || model.dispatch_expected.len() != model.priors.len() {
            return Err("invalid_cohort_weights");
        }
        if model.laws.iter().any(|l| l.outcomes_by_cohort.as_ref().is_some_and(|rows| rows.len() != model.priors.len())) {
            return Err("certified_snapshot_cohort_law_invalid");
        }
        let priors = model.priors.iter().map(WireQ::rational).collect::<Result<Vec<_>>>()?;
        if priors.iter().any(|q| q < &Q::zero()) || priors.iter().sum::<Q>() != Q::one()
            || (fixed && priors != population_prior) {
            return Err("invalid_cohort_weights");
        }
        Ok(Self { model, priors, population_prior, cache: HashMap::new(), boxes: HashMap::new(),
            deadline, ticks: 0, meter: None })
    }

    fn check(&mut self) -> Result<()> {
        charge(&mut self.meter, 1)?;
        self.ticks += 1;
        if self.ticks % 32 == 0 { check(self.deadline)?; }
        Ok(())
    }

    pub fn clear_source_memos(&mut self) {
        self.cache = HashMap::new();
        self.boxes = HashMap::new();
    }
    pub fn source_model_footprint(&self) -> Result<(usize, usize)> {
        fn wire(q: &WireQ) -> usize { q.numerator.capacity() + q.denominator.capacity() }
        fn json_bytes(value: &Json) -> Result<usize> {
            let mut size = size_of::<Json>();
            match value {
                Json::String(s) => plus(&mut size, s.capacity())?,
                Json::Array(values) => {
                    plus(&mut size, bytes::<Json>(values.capacity())?)?;
                    for v in values { plus(&mut size, json_bytes(v)?)?; }
                }
                Json::Object(values) => {
                    for (key, v) in values {
                        plus(&mut size, 256 + key.capacity())?;
                        plus(&mut size, json_bytes(v)?)?;
                    }
                }
                _ => {}
            }
            Ok(size)
        }
        let m = &self.model;
        let mut size = size_of::<Self>() + m.snapshot_version.capacity();
        let mut rows = 0;
        plus(&mut size, bytes::<Law>(m.laws.capacity())?)?;
        for law in &m.laws {
            plus(&mut size, law.id.capacity() + law.kind.capacity())?;
            if let Some(metadata) = &law.model_version { plus(&mut size, json_bytes(metadata)?)?; }
            if let Some(cohorts) = &law.outcomes_by_cohort { plus(&mut size, bytes::<Vec<Row>>(cohorts.capacity())?)?; }
            for outcomes in law.outcomes.iter().chain(law.outcomes_by_cohort.iter().flatten()) {
                plus(&mut rows, outcomes.len())?;
                plus(&mut size, bytes::<Row>(outcomes.capacity())?)?;
                for row in outcomes { plus(&mut size, wire(&row.mass))?; }
            }
        }
        plus(&mut size, bytes::<Event>(m.events.capacity())?)?;
        for event in &m.events { plus(&mut size, event.id.capacity())?; }
        for refs in [&m.dispatch, &m.shop, &m.solo].into_iter().chain(m.events.iter().map(|e| &e.refs)) {
            plus(&mut size, bytes::<LawRef>(refs.capacity())?)?;
            for r in refs { plus(&mut size, r.law_id.capacity())?; }
        }
        for priors in [&m.priors, &m.population_prior] {
            plus(&mut size, bytes::<WireQ>(priors.capacity())?)?;
            for q in priors { plus(&mut size, wire(q))?; }
        }
        plus(&mut size, bytes::<[WireQ; 3]>(m.dispatch_expected.capacity())?)?;
        for row in &m.dispatch_expected { for q in row { plus(&mut size, wire(q))?; } }
        plus(&mut size, wire(&m.cadence))?;
        plus(&mut size, bytes::<Class>(m.classes.capacity())?)?;
        for priors in [&self.priors, &self.population_prior] {
            plus(&mut size, bytes::<Q>(priors.capacity())?)?;
            for q in priors {
                plus(&mut size, integer_bytes(q.numer().bits())?)?;
                plus(&mut size, integer_bytes(q.denom().bits())?)?;
            }
        }
        Ok((size, rows))
    }
    pub fn source_physical_rows(&self, id: &str) -> Result<usize> {
        if let Some(law) = self.finite_law(id) {
            return Ok(law.outcomes_by_cohort.as_ref().map(|c| c.iter().map(Vec::len).max().unwrap_or(0))
                .or_else(|| law.outcomes.as_ref().map(Vec::len)).unwrap_or(0));
        }
        if id != "dispatch-board-v1" { return Ok(16); }
        // Four nonreplacement draws have at most C(classes+4,4) count states.
        let n = self.model.classes.len();
        let mut states = 1usize;
        for k in 1..=4 {
            states = states.checked_mul(n.checked_add(k).ok_or(MEMORY)?)
                .map(|v| v / k).filter(|&v| v <= 1_000_000).ok_or(MEMORY)?;
        }
        let mut maxima = [0usize; 2];
        for c in &self.model.classes {
            for k in 0..2 { maxima[k] = maxima[k].max(c.raw[k+3].checked_mul(4).ok_or(MEMORY)?); }
        }
        let [r, i] = maxima;
        let regular = r.checked_add(1).and_then(|a| a.checked_mul(r.checked_add(2)?)).ok_or(MEMORY)? / 2;
        let ii = i.checked_add(1).and_then(|a| a.checked_mul(i.checked_add(2)?))
            .and_then(|a| a.checked_mul(i.checked_add(3)?)).ok_or(MEMORY)? / 6;
        regular.checked_mul(ii).and_then(|v| v.checked_mul(3))
            .and_then(|v| v.checked_add(4 * states + 50_000)).filter(|&v| v <= 1_000_000).ok_or(MEMORY)
    }
    pub fn source_cache_footprint(&self) -> Result<(usize, usize)> {
        fn table<K>(t: &HashMap<K, Dist>) -> Result<usize> {
            t.capacity().checked_mul(2).and_then(|n| n.checked_mul(size_of::<(K, Dist)>() + 1))
                .and_then(|n| n.checked_add(16)).ok_or(MEMORY)
        }
        let mut size = table(&self.cache)?;
        plus(&mut size, table(&self.boxes)?)?;
        for (id, _) in self.cache.keys() { plus(&mut size, id.capacity())?; }
        let mut rows = 0;
        for law in self.cache.values().chain(self.boxes.values()) {
            plus(&mut rows, law.len())?;
            plus(&mut size, bytes::<Outcome>(law.capacity())?)?;
            plus(&mut size, 2 * size_of::<usize>() + size_of::<Vec<Outcome>>())?;
            for atom in law.iter() {
                plus(&mut size, integer_bytes(atom.mass.numer().bits())?)?;
                plus(&mut size, integer_bytes(atom.mass.denom().bits())?)?;
            }
        }
        Ok((size, rows))
    }

    fn boxes(&mut self, regular: usize, ii: usize) -> Result<Dist> {
        charge(&mut self.meter, 18)?;
        if let Some(v) = self.boxes.get(&(regular, ii)) { return Ok(v.clone()); }
        let mut rows = vec![Outcome { pieces: [0; 3], mass: Q::one() }];
        let mut draw = |pieces, n: u32, d: u32| -> Result<Outcome> {
            Ok(Outcome { pieces, mass: source_ratio(n.into(), d.into(), &mut self.meter)? })
        };
        let basic = [draw([3, 0, 0], 4, 5)?, draw([0, 1, 0], 1, 5)?];
        let advanced = [draw([5, 0, 0], 7, 10)?, draw([0, 2, 0], 1, 5)?, draw([0, 0, 2], 1, 10)?];
        for _ in 0..regular { rows = self.convolve(&rows, &basic)?; }
        for _ in 0..ii { rows = self.convolve(&rows, &advanced)?; }
        let rows = Rc::new(rows);
        self.boxes.try_reserve(1).map_err(|_| MEMORY)?;
        self.boxes.insert((regular, ii), rows.clone());
        Ok(rows)
    }
    fn merge_board(&mut self, rows: &mut Vec<(Vec<usize>, Q)>, map: &mut HashMap<Vec<usize>, usize>,
        counts: Vec<usize>, mass: Q) -> Result<()> {
        charge(&mut self.meter, 1)?;
        if let Some(&i) = map.get(&counts) {
            rows[i].1 = source_add(&rows[i].1, &mass, &mut self.meter)?;
        } else {
            if rows.len() >= 1_000_000 { return Err(MEMORY); }
            rows.try_reserve(1).map_err(|_| MEMORY)?;
            map.try_reserve(1).map_err(|_| MEMORY)?;
            map.insert(counts.clone(), rows.len());
            rows.push((counts, mass));
        }
        Ok(())
    }
    fn dispatch(&mut self, cohort: usize) -> Result<Dist> {
        let classes = self.model.classes.clone();
        let mut kept = vec![(vec![0; classes.len()], Q::one())];
        for reroll in 0..=cohort {
            let mut buckets = vec![Vec::new(); 5];
            let mut maps = vec![HashMap::new(); 5];
            for (counts, mass) in kept {
                charge(&mut self.meter, counts.len() as u64)?;
                let size: usize = counts.iter().sum();
                self.merge_board(&mut buckets[size], &mut maps[size], counts, mass)?;
            }
            for size in 0..4 {
                for (counts, mass) in std::mem::take(&mut buckets[size]) {
                    self.check()?;
                    charge(&mut self.meter, (3 * classes.len()) as u64)?;
                    let weight = |i: usize| (4 - counts[i]) as u64 * u64::from(classes[i].weight);
                    let total: u64 = (0..classes.len()).map(weight).sum();
                    for i in 0..classes.len() {
                        if counts[i] == 4 { continue; }
                        charge(&mut self.meter, 5)?;
                        let prob = source_ratio(weight(i).into(), total.into(), &mut self.meter)?;
                        let mut next = counts.clone();
                        next[i] += 1;
                        let mass = source_multiply(&mass, &prob, &mut self.meter)?;
                        self.merge_board(&mut buckets[size+1], &mut maps[size+1], next, mass)?;
                    }
                }
            }
            kept = Vec::new();
            let mut map = HashMap::new();
            for (counts, mass) in std::mem::take(&mut buckets[4]) {
                let next = if reroll < cohort {
                    charge(&mut self.meter, counts.len() as u64)?;
                    counts.iter().enumerate().map(|(i, &v)| if classes[i].keep { v } else { 0 }).collect()
                } else {
                    charge(&mut self.meter, (10 * counts.len()) as u64)?;
                    (0..5).map(|k| counts.iter().enumerate().try_fold(0usize, |a, (i, n)| {
                        a.checked_add(n.checked_mul(classes[i].raw[k])?)
                    }).ok_or(INVALID_PIECES)).collect::<Result<Vec<_>>>()?
                };
                self.merge_board(&mut kept, &mut map, next, mass)?;
            }
        }
        let mut groups = convolve_grouping::Groups::default();
        for (raw, mass) in kept {
            let boxes = self.boxes(raw[3], raw[4])?;
            for b in boxes.iter() {
                self.check()?;
                charge(&mut self.meter, 6)?;
                let mut pieces = [0; 3];
                for k in 0..3 { pieces[k] = checked_sum(raw[k] as u64, b.pieces[k])?; }
                let prob = source_multiply(&mass, &b.mass, &mut self.meter)?;
                groups.push(pieces, prob, &mut self.meter)?;
            }
        }
        let rows = groups.finish();
        let mut total = Q::zero();
        for row in &rows { total = source_add(&total, &row.mass, &mut self.meter)?; }
        if total != Q::one() { return Err("certified_dispatch_mass_not_one"); }
        Ok(Rc::new(rows))
    }
    fn finite_law(&self, id: &str) -> Option<&Law> {
        self.model.laws.iter().find(|law| law.id == id && law.kind == "finite")
    }
    pub fn law(&mut self, id: &str, cohort: usize) -> Result<Dist> {
        self.check()?;
        charge(&mut self.meter, (id.len() + 1) as u64)?;
        if cohort >= self.priors.len() { return Err("certified_dispatch_cohort_invalid"); }
        let key = (id.to_owned(), cohort);
        if let Some(v) = self.cache.get(&key) { return Ok(v.clone()); }
        let result = if let Some(law) = self.model.laws.iter().find(|l| l.id == id && l.kind == "finite") {
            let rows = law.outcomes_by_cohort.as_ref().map(|a| &a[cohort])
                .or(law.outcomes.as_ref()).ok_or("certified_law_unknown")?;
            if rows.len() > SUPPORT { return Err("certified_supply_support_limit"); }
            let mut result = Vec::new();
            result.try_reserve_exact(rows.len()).map_err(|_| MEMORY)?;
            let mut total = Q::zero();
            for (i, row) in rows.iter().enumerate() {
                if i % 64 == 0 { check(self.deadline)?; }
                if row.pieces.iter().any(|&n| n > SAFE) { return Err(INVALID_PIECES); }
                charge(&mut self.meter, (3 * (row.mass.numerator.len() + row.mass.denominator.len()) + 4) as u64)?;
                let mass = if self.meter.is_some() {
                    let n = row.mass.numerator.parse().map_err(|_| "invalid_rational")?;
                    let d = row.mass.denominator.parse().map_err(|_| "invalid_rational")?;
                    if d <= BigInt::zero() { return Err("invalid_rational"); }
                    source_ratio(n, d, &mut self.meter)?
                } else { row.mass.rational()? };
                if mass < Q::zero() { return Err("certified_law_negative_mass"); }
                total = source_add(&total, &mass, &mut self.meter)?;
                if !mass.is_zero() { result.push(Outcome { pieces: row.pieces, mass }); }
            }
            if total != Q::one() { return Err("certified_law_mass_not_one"); }
            Rc::new(result)
        } else if id == "regular-box-v1" {
            self.boxes(1, 0)?
        } else if id == "box-ii-v1" {
            self.boxes(0, 1)?
        } else if id == "dispatch-board-v1" {
            if self.meter.is_some() && dispatch_integer::supported(&self.model.classes, cohort) {
                self.dispatch_integer(cohort)?
            } else {
                self.dispatch(cohort)?
            }
        } else if let Some(raw) = id.strip_prefix("deterministic:") {
            let mut parts = raw.split(',');
            let mut pieces = [0; 3];
            for v in &mut pieces {
                *v = parts.next().and_then(|s| s.parse().ok()).filter(|&n| n <= SAFE).ok_or(INVALID_PIECES)?;
            }
            if parts.next().is_some() { return Err(INVALID_PIECES); }
            Rc::new(vec![Outcome { pieces, mass: Q::one() }])
        } else { return Err("certified_law_unknown"); };
        self.cache.try_reserve(1).map_err(|_| MEMORY)?;
        self.cache.insert(key, result.clone());
        Ok(result)
    }
}

fn charge(meter: &mut Meter, amount: u64) -> Result<()> {
    if let Some(ledger) = meter {
        ledger.charge(Category::Physical, amount)?;
        // Transient products and division scratch of 2048-bit operands.
        if !allocation::can_admit(64 * 1024) { return Err("managed_payload_ceiling"); }
    }
    Ok(())
}

fn word_gcd(mut x: u64, mut y: u64, meter: &mut Meter) -> Result<u64> {
    while y != 0 {
        charge(meter, 1)?;
        (x, y) = (y, x % y);
    }
    Ok(x)
}

// Leading-word intervals certify consecutive ordinary Euclidean quotients.
// Charge each quotient, but apply their matrix in a single limb pass.
struct Limbs { digits: [u32; 128], len: usize }
impl Limbs {
    fn new(n: &BigUint) -> Self {
        let mut v = Self { digits: [0; 128], len: 0 };
        v.set(n);
        v
    }
    fn set(&mut self, n: &BigUint) {
        let words = n.iter_u32_digits();
        let len = words.len();
        if self.len > len { self.digits[len..self.len].fill(0); }
        for (out, word) in self.digits[..len].iter_mut().zip(words) { *out = word; }
        self.len = len;
    }
    fn big(&self) -> BigUint { BigUint::from_slice(&self.digits[..self.len]) }
    fn pair(&self, high: usize) -> u64 {
        (u64::from(self.digits[high]) << 32) | u64::from(self.digits[high-1])
    }
}

fn wide_gcd(n: &BigUint, d: &BigUint, meter: &mut Meter) -> Result<BigUint> {
    let (mut a, mut b) = (Limbs::new(n), Limbs::new(d));
    let (mut a, mut b) = (&mut a, &mut b);
    while b.len != 0 {
        if a.len < b.len {
            charge(meter, 1)?;
            std::mem::swap(&mut a, &mut b);
            continue;
        }
        if a.len <= 2 { return Ok(word_gcd(a.pair(1), b.pair(1), meter)?.into()); }
        if b.len == 1 {
            charge(meter, 1)?;
            let y = u64::from(b.digits[0]);
            let r = a.digits[..a.len].iter().rev().fold(0u64, |r, &w| ((r << 32) | u64::from(w)) % y);
            return Ok(word_gcd(y, r, meter)?.into());
        }
        let (x, y) = (a.pair(a.len-1) >> 1, b.pair(a.len-1) >> 1);
        let ((mut l, mut ld), (mut h, mut hd)) = ((x, y+1), (x+1, y));
        let (mut m, mut p) = ([1i64, 0i64], [0i64, 1i64]);
        let mut transformed = false;
        while ld != 0 && hd != 0 {
            let q = l / ld;
            if q > i32::MAX as u64 || q != h / hd { break; }
            let next = [m[0] - q as i64 * p[0], m[1] - q as i64 * p[1]];
            if next.iter().any(|v| v.abs() > i64::from(i32::MAX)) { break; }
            charge(meter, 1)?;
            (l, ld) = (ld, l - q * ld);
            (h, hd) = (hd, h - q * hd);
            (m, p) = (p, next);
            transformed = true;
        }
        if !transformed {
            charge(meter, 1)?;
            a.set(&(a.big() % b.big()));
            std::mem::swap(&mut a, &mut b);
        } else {
            let (mut mc, mut pc) = (0i64, 0i64);
            let len = a.len;
            (a.len, b.len) = (0, 0);
            for i in 0..len {
                let (u, v) = (i64::from(a.digits[i]), i64::from(b.digits[i]));
                mc += m[0] * u + m[1] * v;
                pc += p[0] * u + p[1] * v;
                a.digits[i] = mc as u32;
                b.digits[i] = pc as u32;
                if a.digits[i] != 0 { a.len = i + 1; }
                if b.digits[i] != 0 { b.len = i + 1; }
                mc >>= 32;
                pc >>= 32;
            }
            debug_assert_eq!((mc, pc), (0, 0));
        }
    }
    Ok(a.big())
}

fn source_ratio(n: BigInt, d: BigInt, meter: &mut Meter) -> Result<Q> {
    if meter.is_none() { return Ok(Q::new(n, d)); }
    if n.bits() > 4096 || d.bits() > 4096 || d <= BigInt::zero() || n < BigInt::zero() {
        return Err("joint_source_integer_limit");
    }
    let out = if let (Some(x), Some(y)) = (n.to_u64(), d.to_u64()) {
        let gcd = word_gcd(x, y, meter)?;
        charge(meter, 2)?;
        if gcd == 1 { Q::new_raw(n, d) } else { Q::new_raw((x/gcd).into(), (y/gcd).into()) }
    } else {
        let gcd = wide_gcd(n.magnitude(), d.magnitude(), meter)?;
        charge(meter, 2)?;
        if gcd.is_one() { Q::new_raw(n, d) } else {
            let gcd = BigInt::from(gcd);
            Q::new_raw(n / &gcd, d / gcd)
        }
    };
    if out.numer().bits() > 2048 || out.denom().bits() > 2048 { return Err("joint_source_integer_limit"); }
    Ok(out)
}

fn source_multiply(a: &Q, b: &Q, meter: &mut Meter) -> Result<Q> {
    if a.is_one() { return Ok(b.clone()); }
    if b.is_one() { return Ok(a.clone()); }
    if meter.is_none() { return Ok(a * b); }
    charge(meter, 2)?;
    source_ratio(a.numer() * b.numer(), a.denom() * b.denom(), meter)
}
fn source_add(a: &Q, b: &Q, meter: &mut Meter) -> Result<Q> {
    if a.is_zero() { return Ok(b.clone()); }
    if b.is_zero() { return Ok(a.clone()); }
    if meter.is_none() { return Ok(a + b); }
    if a.denom() == b.denom() {
        charge(meter, 1)?;
        return source_ratio(a.numer() + b.numer(), a.denom().clone(), meter);
    }
    charge(meter, 4)?;
    source_ratio(a.numer() * b.denom() + b.numer() * a.denom(), a.denom() * b.denom(), meter)
}
