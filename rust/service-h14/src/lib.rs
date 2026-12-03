//! Current contract, not the reference package's deadline/pricing contract.
//! Exact denominator-ladder DP derives from src/certified/integerTable.ts and
//! the compatible BigUint recurrence in certified-boundary-v1. No host math.
#[cfg(any(target_arch = "wasm32", test))]
mod allocation;

// These optional buffers have an exact fallback. A returned capacity failure
// is handled here, not evidence for classifying an unrelated later trap.
fn optional_reserve_exact<T>(buffer: &mut Vec<T>, additional: usize) -> bool {
    #[cfg(any(target_arch = "wasm32", test))]
    let prior = allocation::certified_allocation_denied();
    #[cfg(all(test, not(target_arch = "wasm32")))]
    let reserved = allocation::optional_reserve_probe::run(|| buffer.try_reserve_exact(additional));
    #[cfg(not(all(test, not(target_arch = "wasm32"))))]
    let reserved = buffer.try_reserve_exact(additional);
    if reserved.is_ok() { return true; }
    #[cfg(any(target_arch = "wasm32", test))]
    allocation::restore_handled_denial(prior);
    false
}
mod fused;
mod failure_screen;
mod joint_source;
mod guidance;
mod minimum_wait;
mod policy_batch;
mod policy_game;
mod policy_recourse;
mod policy_v4;
mod reachability;
mod risk_summary;
mod spectral;
mod spectral_roots;
mod supply;
mod waiting;
use num_bigint::{BigInt, BigUint};
use num_rational::BigRational as Q;
use num_traits::{One, Zero};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};
use std::cmp::Ordering;
use std::collections::HashMap;

type Result<T> = std::result::Result<T, &'static str>;
type Units = [usize; 3];
type Edge = [usize; 3];
const TERMINAL: usize = 600;

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "certified")]
extern "C" {
    fn now_ms() -> f64;
}
fn now() -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        unsafe { now_ms() }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0.0
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct WireQ {
    numerator: String,
    denominator: String,
}
impl WireQ {
    fn rational(&self) -> Result<Q> {
        let numerator = self.numerator.strip_prefix('-').unwrap_or(&self.numerator);
        if numerator.is_empty()
            || !numerator.bytes().all(|byte| byte.is_ascii_digit())
            || self.denominator.is_empty()
            || !self.denominator.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err("invalid_rational");
        }
        let n: BigInt = self.numerator.parse().map_err(|_| "invalid_rational")?;
        let d: BigInt = self.denominator.parse().map_err(|_| "invalid_rational")?;
        if d <= BigInt::zero() {
            return Err("invalid_rational");
        }
        Ok(Q::new(n, d))
    }
}
fn wire(q: &Q) -> WireQ {
    WireQ {
        numerator: q.numer().to_string(),
        denominator: q.denom().to_string(),
    }
}
fn rational(n: &BigUint, d: &BigUint) -> Q {
    Q::new(n.clone().into(), d.clone().into())
}

#[derive(Clone)]
struct Value {
    p: BigUint,
    c: [BigUint; 3],
    exponent: usize,
    mask: u8,
}
impl Value {
    fn memo_clone_headroom(&self) -> usize {
        let payload = 128 + (self.p.bits() + self.c.iter().map(|n| n.bits()).sum::<u64>()) as usize / 8;
        2 * payload + 2 * 1024 * 1024
    }
    fn zero() -> Self {
        Self {
            p: BigUint::zero(),
            c: std::array::from_fn(|_| BigUint::zero()),
            exponent: 0,
            mask: 0,
        }
    }
    fn complete() -> Self {
        Self {
            p: BigUint::one(),
            ..Self::zero()
        }
    }
}
struct Relaxed {
    value: Value,
    bound: Units,
    actions: [Value; 3],
    cost_order: [usize; 3],
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Init {
    edges: Vec<[Edge; 3]>,
    caps: Vec<Units>,
    weights: [WireQ; 3],
    deadline_at: f64,
    max_memo_entries: usize,
    max_support_points: usize,
}
#[derive(Serialize)]
struct PublicValue {
    p: WireQ,
    b: WireQ,
    c: WireQ,
    consumed: [WireQ; 3],
    mask: u8,
}
#[derive(Clone, Deserialize, Serialize)]
struct Row {
    pieces: supply::Pieces,
    mass: WireQ,
}

struct Engine {
    edges: Vec<[Edge; 3]>,
    caps: Vec<Units>,
    depth: Vec<usize>,
    powers: Vec<BigUint>,
    quantum: Vec<f64>,
    prices: [BigUint; 3],
    scale: BigUint,
    relaxed: Vec<Option<Relaxed>>,
    memo: HashMap<(usize, Units), Value>,
    deadline: f64,
    max_memo: usize,
    max_support: usize,
    ticks: usize,
    transitions: usize,
    support_peak: usize,
    current_root: Option<Value>,
    current_request: Option<(usize, Units, usize)>,
    configured_source_root: Option<(usize, Units)>,
    current_choice: Option<minimum_wait::Batch>,
    minimum_stage: bool,
    kernel_calls: usize,
    #[cfg(test)]
    waiting_endpoint_solves: usize,
    completion: Vec<u16>,
    completion_rows: Vec<[usize; 3]>,
    sweep: Option<guidance::Sweep>,
    suffix: Option<fused::sr14::Suffix>,
    arena: Option<guidance::Arena>,
    screen: Option<failure_screen::Screen>,
    screen_retired: bool,
    primary: HashMap<(usize, Units), guidance::Primary>,
    guidance_scale: BigUint,
    price_bounds: [guidance::Interval; 3],
    relaxed_cost: Vec<Option<guidance::Interval>>,
}
impl Engine {
    fn new(input: Init) -> Result<Self> {
        if input.edges.len() != 601
            || input.caps.len() != 601
            || !input.deadline_at.is_finite()
            || input.max_memo_entries == 0
            || input.max_memo_entries > 250_000
            || input.max_support_points == 0
            || input.max_support_points > 25_000
        {
            return Err("invalid_work_limits");
        }
        let weights: Vec<Q> = input
            .weights
            .iter()
            .map(WireQ::rational)
            .collect::<Result<_>>()?;
        if weights.iter().any(|q| q < &Q::zero()) {
            return Err("invalid_price");
        }
        let common: BigInt = weights.iter().map(|q| q.denom()).product();
        let prices: [BigUint; 3] = std::array::from_fn(|k| {
            (weights[k].numer() * (&common / weights[k].denom()))
                .to_biguint()
                .unwrap()
        });
        let guidance_scale =
            BigUint::one() << prices.iter().map(|p| p.bits()).max().unwrap().max(1) as usize;
        let price_bounds = std::array::from_fn(|k| guidance::ratio(&prices[k], &guidance_scale));
        let mut depth = vec![0; 601];
        for s in (0..TERMINAL).rev() {
            for [p, g, n] in input.edges[s] {
                if p == 0 || p > 1000 || g <= s || g > TERMINAL || n <= s || n > TERMINAL {
                    return Err("certified_game_not_acyclic");
                }
                depth[s] = depth[s].max(depth[g] + 1);
                if p < 1000 {
                    depth[s] = depth[s].max(depth[n] + 1);
                }
            }
        }
        let powers = (0..=depth.iter().copied().max().unwrap())
            .map(|n| BigUint::from(1000u32).pow(n as u32))
            .collect::<Vec<_>>();
        let mut quantum=vec![1.;powers.len()];
        for i in 1..quantum.len() {quantum[i]=fused::down(quantum[i-1]/1000.).max(0.);}
        // Exact P=1 feasibility: on the ordered game domains a fixed sequence
        // completing the all-worst branch completes every positive branch.
        // This is the current TS CertainCompletion recurrence, not a heuristic.
        let completion_p = input.caps.iter().map(|u| u[1]).max().unwrap() + 1;
        let completion_y = input.caps.iter().map(|u| u[2]).max().unwrap() + 1;
        let mut completion_rows = vec![[0,1,1]; TERMINAL+1];
        let mut completion = vec![0u16];
        for s in (0..TERMINAL).rev() {
            if now() >= input.deadline_at {
                return Err("request_budget_exhausted");
            }
            let worst: [usize; 3] = std::array::from_fn(|k| {
                let [p, g, n] = input.edges[s][k];
                if p == 1000 {
                    g
                } else {
                    n
                }
            });
            // Beyond the single-color all-worst path length the threshold is already zero.
            let np = (1+completion_rows[worst[1]][1]).min(completion_p);
            let ny = (1+completion_rows[worst[2]][2]).min(completion_y);
            let base = completion.len();
            completion_rows[s] = [base,np,ny];
            completion.resize(base+np*ny,0);
            let child = worst.map(|t| completion_rows[t]);
            for p in 0..np {
                for y in 0..ny {
                    let index = |[base,np,ny]: [usize;3], p:usize,y:usize| base+p.min(np-1)*ny+y.min(ny-1);
                    let mut need = 1 + completion[index(child[0],p,y)];
                    if p > 0 {
                        need = need.min(completion[index(child[1],p-1,y)]);
                    }
                    if y > 0 {
                        need = need.min(completion[index(child[2],p,y-1)]);
                    }
                    if need==0 {break;}
                    completion[base+p*ny+y] = need;
                }
            }
        }
        let suffix=fused::sr14::Suffix::new(&input.edges,&prices);
        Ok(Self {
            edges: input.edges,
            caps: input.caps,
            depth,
            powers,
            quantum,
            prices,
            scale: common.to_biguint().unwrap(),
            relaxed: (0..601).map(|_| None).collect(),
            memo: HashMap::new(),
            deadline: input.deadline_at,
            max_memo: input.max_memo_entries,
            max_support: input.max_support_points,
            ticks: 0,
            transitions: 0,
            support_peak: 0,
            current_root: None,
            current_request: None,
            configured_source_root: None,
            screen: None,
            screen_retired: false,
            current_choice: None,
            minimum_stage: false,
            kernel_calls: 0,
            #[cfg(test)]
            waiting_endpoint_solves: 0,
            completion,
            completion_rows,
            sweep: None,
            suffix,
            arena: None,
            primary: HashMap::new(),
            guidance_scale,
            price_bounds,
            relaxed_cost: vec![None; 601],
        })
    }
    fn check(&mut self) -> Result<()> {
        self.ticks += 1;
        if self.ticks % 32 == 0 && now() >= self.deadline {
            return Err("request_budget_exhausted");
        }
        Ok(())
    }
    fn burden(&self, v: &Value) -> BigUint {
        (0..3).map(|k| &v.c[k] * &self.prices[k]).sum()
    }
    fn total(v: &Value) -> BigUint {
        v.c.iter().sum()
    }
    fn compare(&self, a: &Value, b: &Value) -> Ordering {
        // All action candidates share an exponent; STOP is identically zero.
        let primary = a.p.cmp(&b.p);
        if primary != Ordering::Equal { return primary; }
        // Cancel equal consumption before multiplying by potentially very
        // wide exact prices. Signs alone certify a componentwise dominance;
        // a genuine tradeoff uses at most three products instead of six.
        let delta: [Ordering; 3] = std::array::from_fn(|k| b.c[k].cmp(&a.c[k]));
        let mut more = false;
        let mut less = false;
        for k in 0..3 {
            if self.prices[k].is_zero() { continue; }
            more |= delta[k] == Ordering::Greater;
            less |= delta[k] == Ordering::Less;
        }
        let burden = match (more, less) {
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => Ordering::Equal,
            (true, true) => {
                let (mut positive, mut negative) = (BigUint::zero(), BigUint::zero());
                for k in 0..3 {
                    match delta[k] {
                        Ordering::Greater => positive += (&b.c[k] - &a.c[k]) * &self.prices[k],
                        Ordering::Less => negative += (&a.c[k] - &b.c[k]) * &self.prices[k],
                        Ordering::Equal => {}
                    }
                }
                positive.cmp(&negative)
            }
        };
        burden.then_with(|| {
            if delta.iter().all(|&d| d == Ordering::Equal) { Ordering::Equal }
            else { Self::total(b).cmp(&Self::total(a)) }
        })
    }
    fn lift(&self, v: &Value, exponent: usize) -> Value {
        if exponent == v.exponent { return v.clone(); }
        if exponent > v.exponent {
            let f = &self.powers[exponent - v.exponent];
            Value {
                p: &v.p * f,
                c: std::array::from_fn(|k| &v.c[k] * f),
                exponent,
                mask: v.mask,
            }
        } else {
            // A feasible unlimited policy may have a shorter path than the
            // state's maximum depth. All its numerators divide this factor.
            let f = &self.powers[v.exponent - exponent];
            assert!((&v.p % f).is_zero() && v.c.iter().all(|n| (n % f).is_zero()));
            Value {
                p: &v.p / f,
                c: std::array::from_fn(|k| &v.c[k] / f),
                exponent,
                mask: v.mask,
            }
        }
    }
    fn combine(
        &mut self,
        p: usize,
        g: &Value,
        n: &Value,
        exponent: usize,
        k: usize,
    ) -> Result<Value> {
        self.check()?;
        self.transitions += 1;
        // Only one distinct continuation: the two branch weights sum to
        // exactly 1000. Lift that integer vector directly to the parent scale.
        if p == 1000 || std::ptr::eq(g,n) {
            let mut value = self.lift(g, exponent);
            value.c[k] += &self.powers[exponent] * 10u32;
            value.mask = 1 << k;
            return Ok(value);
        }
        let gm = &self.powers[exponent - 1 - g.exponent] * p;
        let nm = &self.powers[exponent - 1 - n.exponent] * (1000 - p);
        let mut c = std::array::from_fn(|j| &g.c[j] * &gm + &n.c[j] * &nm);
        c[k] += &self.powers[exponent] * 10u32;
        Ok(Value {
            p: &g.p * gm + &n.p * nm,
            c,
            exponent,
            mask: 1 << k,
        })
    }
    fn ensure_relaxed(&mut self, s: usize) -> Result<()> {
        if self.relaxed[s].is_some() {
            return Ok(());
        }
        if s == TERMINAL {
            self.relaxed[s] = Some(Relaxed {
                value: Value::complete(),
                bound: [0; 3],
                actions: std::array::from_fn(|_| Value::zero()),
                cost_order: [0,1,2],
            });
            return Ok(());
        }
        let mut best = Value::zero();
        let mut chosen = 0;
        let mut actions = std::array::from_fn(|_| Value::zero());
        for k in 0..3 {
            let [p, g, n] = self.edges[s][k];
            self.ensure_relaxed(g)?;
            let gv = self.relaxed[g].as_ref().unwrap().value.clone();
            let nv = if p < 1000 {
                self.ensure_relaxed(n)?;
                self.relaxed[n].as_ref().unwrap().value.clone()
            } else {
                Value::zero()
            };
            let v = self.combine(p, &gv, &nv, self.depth[s], k)?;
            match self.compare(&v, &best) {
                Ordering::Greater => {
                    best = v.clone();
                    chosen = k;
                }
                Ordering::Equal => best.mask |= v.mask,
                _ => {}
            }
            actions[k] = v;
        }
        let [p, g, n] = self.edges[s][chosen];
        let gb = self.relaxed[g].as_ref().unwrap().bound;
        let nb = if p < 1000 {
            self.relaxed[n].as_ref().unwrap().bound
        } else {
            [0; 3]
        };
        let bound = std::array::from_fn(|k| gb[k].max(nb[k]) + usize::from(chosen == k));
        // The unrestricted action values and the request's exact prices do
        // not depend on finite inventory. Avoid three large price products
        // per sort comparison at every exact finite state.
        let costs=actions.each_ref().map(|v|self.burden(v));
        let mut cost_order=[0,1,2];
        cost_order.sort_unstable_by(|&a,&b|costs[a].cmp(&costs[b])
            .then_with(||Self::total(&actions[a]).cmp(&Self::total(&actions[b]))).then(a.cmp(&b)));
        self.relaxed[s] = Some(Relaxed {
            value: best,
            bound,
            actions,
            cost_order,
        });
        Ok(())
    }
    // Only called for a full table. try_reserve charges the actual bucket and
    // control layout while the old table is still live.
    fn reserve_exact_memo_slot(&mut self) -> Result<()> {
        self.memo.try_reserve(1).map_err(|_| "managed_payload_ceiling")
    }
    fn suffix_value(&mut self,s:usize,u:Units)->Result<Option<Value>> {
        if !(570..TERMINAL).contains(&s) {return Ok(None);}
        let exponent=self.depth[s].min(u.iter().sum());
        self.suffix.as_mut().map(|suffix|suffix.solve(&self.prices,s,u,exponent)).transpose()
    }
    fn get(&mut self, s: usize, raw: Units, root: bool) -> Result<Value> {
        self.check()?;
        if s == TERMINAL {
            return Ok(Value::complete());
        }
        let u: Units = std::array::from_fn(|k| raw[k].min(self.caps[s][k]));
        let total = u.iter().sum::<usize>();
        if self.insufficient(s,u) {
            return Ok(Value::zero());
        }
        if let Some(v) = self.memo.get(&(s, u)) {
            return Ok(v.clone());
        }
        let exponent = total.min(self.depth[s]);
        self.ensure_relaxed(s)?;
        let relaxed = self.relaxed[s].as_ref().unwrap();
        if !root && (0..3).all(|k| u[k] >= relaxed.bound[k]) {
            return Ok(self.lift(&relaxed.value, exponent));
        }
        let order=relaxed.cost_order;
        if let Some(v)=self.suffix_value(s,u)? {return self.cache_value(s,u,v);}
        let mut best = Value::zero();
        let mut chosen = 3;
        let mut incumbent_burden = None;
        let certain = self.certain(s, u);
        let candidates = if let Some(mask) = self.swept_mask(s,u)? {
            // A certain subtree needs no P-only memo. Preserve the sweep's
            // primary traversal everywhere else: those entries survive Current.
            if certain && mask.count_ones()>1 { self.guided_candidates(s,u)? } else { mask }
        } else if self.arena.as_ref().is_some_and(|a| a.supports(s, u)) {
            self.guided_candidates(s, u)?
        } else {
            7
        };
        for k in order {
            if u[k] == 0 || candidates & (1 << k) == 0 {
                continue;
            }
            if certain {
                let [p, g, n] = self.edges[s][k];
                let mut remaining = u;
                remaining[k] -= 1;
                if !self.certain(if p == 1000 { g } else { n }, remaining) {
                    continue;
                }
            }
            // Unlimited action is an exact lower cost bound when P=1.
            if best.p == self.powers[exponent] {
                let relaxed = self.relaxed[s].as_ref().unwrap();
                let bound = &relaxed.actions[k];
                let factor = &self.powers[bound.exponent - exponent];
                let left = self.burden(bound);
                let right = &*incumbent_burden.get_or_insert_with(|| self.burden(&best) * factor);
                if &left > right
                    || (&left == right
                        && Self::total(bound) > Self::total(&best) * factor)
                {
                    continue;
                }
            }
            let mut remaining = u;
            remaining[k] -= 1;
            let [p, g, n] = self.edges[s][k];
            let gv = self.get(g, remaining, false)?;
            let nv = if p < 1000 {
                self.get(n, remaining, false)?
            } else {
                Value::zero()
            };
            let v = self.combine(p, &gv, &nv, exponent, k)?;
            match self.compare(&v, &best) {
                Ordering::Greater => {
                    best = v;
                    incumbent_burden = None;
                    chosen = k;
                }
                Ordering::Equal => {
                    let mask = best.mask | v.mask;
                    if k < chosen {
                        best = v;
                        chosen = k;
                    }
                    best.mask = mask;
                }
                _ => {}
            }
        }
        self.cache_value(s,u,best)
    }
    fn cache_value(&mut self,s:usize,u:Units,best:Value)->Result<Value> {
        if self.memo.len() >= self.max_memo {
            return Err("exact_memo_limit");
        }
        if self.memo.len()+self.primary.len()>=self.max_memo {self.primary=HashMap::new();}
        if self.memo.len() == self.memo.capacity() {
            self.reserve_exact_memo_slot()?;
        }
        #[cfg(target_arch = "wasm32")]
        if !allocation::can_admit(best.memo_clone_headroom()) {
            return Err("managed_payload_ceiling");
        }
        self.memo.insert((s, u), best.clone());
        Ok(best)
    }
    fn certain(&self, s: usize, u: Units) -> bool {
        let [base,np,ny]=self.completion_rows[s];
        u[0] >= self.completion[base+u[1].min(np-1)*ny+u[2].min(ny-1)] as usize
    }
    fn view(&self, v: &Value) -> PublicValue {
        let d = &self.powers[v.exponent];
        PublicValue {
            p: wire(&rational(&v.p, d)),
            b: wire(&rational(&self.burden(v), d)),
            c: wire(&rational(&Self::total(v), d)),
            consumed: std::array::from_fn(|k| wire(&rational(&v.c[k], d))),
            mask: v.mask,
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Command {
    ConfigureSupply {
        model: supply::Model,
        basis: Units,
        stock: Units,
        sid: usize,
        deadline: f64,
    },
    Init {
        input: Init,
    },
    Current {
        sid: usize,
        stock: Units,
        batch: usize,
    },
    Waiting {
        sid: usize,
        stock: Units,
        complete: bool,
        #[serde(default, rename = "includeCompletedDates")]
        include_completed_dates: bool,
        #[serde(default, rename = "includeRiskSummaries")]
        include_risk_summaries: bool,
    },
    MinimumWait {
        sid: usize,
        stock: Units,
        complete: bool,
    },
    MinimumWaitProbe {
        sid: usize,
        stock: Units,
        kit: usize,
        uses: usize,
        complete: bool,
    },
    Value {
        sid: usize,
        units: Units,
        root: bool,
    },
    Unlimited {
        sid: usize,
    },
    ResearchBatch {
        request: policy_batch::BatchCommandRequest,
    },
    ResearchRecourse {
        request: policy_recourse::RecourseCommandRequest,
    },
    ResearchRecourseConfigure {
        request: policy_recourse::RecourseCacheRequest,
    },
    ResearchRecourseClear,
    ResearchV4 {
        request: policy_v4::V4CommandRequest,
    },
}
fn execute(
    engine: &mut Option<Engine>,
    supply: &mut Option<supply::Supply>,
    command: Command,
) -> Result<Json> {
    if let Command::ResearchBatch { request } = command {
        return policy_batch::handle_batch_command(request);
    }
    if let Command::ResearchRecourse { request } = command {
        return policy_recourse::handle_recourse_command(request);
    }
    if let Command::ResearchRecourseConfigure { request } = command {
        return policy_recourse::configure_recourse_cache(request);
    }
    if let Command::ResearchRecourseClear = command {
        policy_recourse::clear_recourse_cache();
        return Ok(Json::Null);
    }
    if let Command::ResearchV4 { request } = command {
        return policy_v4::handle_v4_command(request);
    }
    if let Command::ConfigureSupply {
        model,
        basis,
        stock,
        sid,
        deadline,
    } = command
    {
        if sid > TERMINAL || !deadline.is_finite() {
            return Err("invalid_wasm_request");
        }
        let mut source = supply::Supply::new(model, deadline)?;
        let (rates, weights) = source.pricing(basis, stock, sid)?;
        source.configured_source_root = Some((sid, stock));
        let result = json!({"basisStock":basis,"recurringRate":rates.iter().map(wire).collect::<Vec<_>>(),
            "weights":weights.iter().map(wire).collect::<Vec<_>>(),"cohortWeights":source.priors.iter().map(wire).collect::<Vec<_>>()});
        *supply = Some(source);
        return Ok(result);
    }
    if let Command::Init { input } = command {
        let mut initialized = Engine::new(input)?;
        initialized.configured_source_root = supply.as_ref().and_then(|s| s.configured_source_root);
        *engine = Some(initialized);
        return Ok(Json::Null);
    }
    let e = engine.as_mut().ok_or("wasm_not_initialized")?;
    if now() >= e.deadline {
        return Err("request_budget_exhausted");
    }
    match command {
        Command::Current { sid, stock, batch } => {
            if sid > TERMINAL || batch == 0 || batch > 1000 {
                return Err("invalid_wasm_request");
            }
            e.kernel_calls += 1;
            e.current(sid, stock, batch)
        }
        Command::Waiting {
            sid,
            stock,
            complete,
            include_completed_dates,
            include_risk_summaries,
        } => {
            if sid > TERMINAL {
                return Err("invalid_state");
            }
            e.waiting_with_summaries(
                supply.as_mut().ok_or("supply_not_initialized")?,
                sid,
                stock,
                complete,
                include_completed_dates,
                include_risk_summaries,
            )
        }
        Command::MinimumWait {
            sid,
            stock,
            complete,
        } => {
            if sid > TERMINAL {
                return Err("invalid_state");
            }
            e.minimum_stage = true;
            let result = e.minimum_wait(
                supply.as_mut().ok_or("supply_not_initialized")?,
                sid,
                stock,
                complete,
            );
            // Bound pages are shaped for the label's seven-day support box.
            // H56 owns a different box; retain exact memos, not this scratch.
            e.arena = None;
            e.minimum_stage = false;
            result
        }
        Command::MinimumWaitProbe {
            sid,
            stock,
            kit,
            uses,
            complete,
        } => {
            if sid > TERMINAL || kit >= 3 || uses == 0 || uses > 1000 {
                return Err("invalid_wasm_request");
            }
            e.minimum_stage = true;
            let result = e.minimum_wait_probe(
                supply.as_mut().ok_or("supply_not_initialized")?,
                sid,
                stock,
                kit,
                uses,
                complete,
            );
            e.arena = None;
            e.minimum_stage = false;
            result
        }
        Command::Value { sid, units, root } => {
            if sid > TERMINAL {
                return Err("invalid_state");
            }
            if units.iter().sum::<usize>() > 36 || e.arena.is_some() {
                e.ensure_guidance(sid, units);
            }
            let v = e.get(sid, units, root)?;
            Ok(json!(e.view(&v)))
        }
        Command::Unlimited { sid } => {
            if sid > TERMINAL {
                return Err("invalid_state");
            }
            e.ensure_relaxed(sid)?;
            let r = e.relaxed[sid].as_ref().unwrap();
            Ok(json!({ "value": e.view(&r.value), "bound": r.bound }))
        }
        _ => Err("invalid_command"),
    }
}

// Count actual encoded bytes, including arbitrary-length rational strings,
// without allocating a second encoded copy. This path is opt-in only.
struct CompletedDatesOutputSize {
    bytes: usize,
    deadline: f64,
}
impl std::io::Write for CompletedDatesOutputSize {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if now() >= self.deadline {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        self.bytes = self
            .bytes
            .checked_add(bytes.len())
            .ok_or(std::io::ErrorKind::OutOfMemory)?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
fn completed_dates_output(response: &Json, deadline: f64) -> Result<Vec<u8>> {
    let mut size = CompletedDatesOutputSize { bytes: 0, deadline };
    serde_json::to_writer(&mut size, response).map_err(|_| {
        if now() >= deadline {
            "request_budget_exhausted"
        } else {
            "managed_payload_ceiling"
        }
    })?;
    // LIVE already includes retained exact values, JSON/string generation,
    // the response tree and the previous ABI output buffer. Admit the full
    // new buffer in addition, not just the bounded number of date records.
    #[cfg(target_arch = "wasm32")]
    if !allocation::can_admit(size.bytes) {
        return Err("managed_payload_ceiling");
    }
    let mut bytes = Vec::new();
    bytes
        .try_reserve_exact(size.bytes)
        .map_err(|_| "managed_payload_ceiling")?;
    serde_json::to_writer(&mut bytes, response).map_err(|_| "managed_payload_ceiling")?;
    if now() >= deadline {
        return Err("request_budget_exhausted");
    }
    Ok(bytes)
}

// Single-owner Worker ABI. Input and output buffers are module-owned, never
// retain a JS view across a call (memory.grow may detach it).
static mut INPUT: Vec<u8> = Vec::new();
static mut OUTPUT: Vec<u8> = Vec::new();
static mut ENGINE: Option<Engine> = None;
static mut SUPPLY: Option<supply::Supply> = None;
#[no_mangle]
pub extern "C" fn certified_joint_version() -> u32 { joint_source::version() }
#[no_mangle]
pub unsafe extern "C" fn certified_joint_begin() -> u32 { joint_source::begin() }
#[no_mangle]
pub unsafe extern "C" fn certified_joint_next() -> u32 { joint_source::next() }
#[no_mangle]
pub unsafe extern "C" fn certified_joint_ack(day: u32) -> u32 { joint_source::ack(day) }
#[no_mangle]
pub unsafe extern "C" fn certified_joint_clear() { joint_source::clear(); }
#[no_mangle]
pub extern "C" fn certified_abi_version() -> u32 {
    1
}
#[no_mangle]
pub unsafe extern "C" fn certified_input(length: usize) -> *mut u8 {
    if length > 32 * 1024 * 1024 {
        return std::ptr::null_mut();
    }
    INPUT.resize(length, 0);
    INPUT.as_mut_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn certified_output_ptr() -> *const u8 {
    OUTPUT.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn certified_output_len() -> usize {
    OUTPUT.len()
}
#[no_mangle]
pub unsafe extern "C" fn certified_release() {
    fused::clear();
    joint_source::clear();
    policy_recourse::clear_recourse_cache();
    policy_v4::clear_v4_cache();
    ENGINE = None;
    SUPPLY = None;
    INPUT = Vec::new();
    OUTPUT = Vec::new();
}
#[no_mangle]
pub unsafe extern "C" fn certified_call() {
    OUTPUT.clear();
    let mut include_optional_summaries = false;
    let result = serde_json::from_slice::<Command>(&INPUT)
        .map_err(|_| "invalid_wasm_request")
        .and_then(|command| {
            if matches!(&command, Command::ConfigureSupply { .. } | Command::Init { .. }) {
                fused::clear();
                joint_source::clear();
                ENGINE = None;
                if matches!(&command, Command::ConfigureSupply { .. }) {
                    policy_recourse::clear_recourse_cache();
                    policy_v4::clear_v4_cache();
                    SUPPLY = None;
                }
            }
            include_optional_summaries = matches!(
                &command,
                Command::Waiting {
                    include_completed_dates: true,
                    ..
                } | Command::Waiting {
                    include_risk_summaries: true,
                    ..
                }
            );
            execute(&mut ENGINE, &mut SUPPLY, command)
        });
    let guarded_output = include_optional_summaries && result.is_ok();
    let stats = ENGINE.as_ref().map(|e| json!({ "memoEntries": e.memo.len()+e.primary.len(), "exactTransitions": e.transitions, "supportPeakPoints": e.support_peak, "kernelCalls":e.kernel_calls }));
    let mut response = match result {
        Ok(value) => json!({ "value": value, "stats": stats }),
        Err(reason) => json!({ "error": reason, "stats": stats }),
    };
    OUTPUT = if guarded_output {
        match completed_dates_output(&response, ENGINE.as_ref().unwrap().deadline) {
            Ok(bytes) => bytes,
            Err(reason) => {
                let stats = response["stats"].take();
                drop(response);
                // Refuse the whole optional response; never emit a truncated
                // envelope or silently fall back to an unversioned success.
                serde_json::to_vec(&json!({ "error": reason, "stats": stats })).unwrap()
            }
        }
    } else {
        serde_json::to_vec(&response).unwrap()
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_rationals_match_the_javascript_ascii_integer_grammar() {
        for (numerator, denominator) in [
            ("+5", "7"),
            ("1_0", "7"),
            ("5", "+7"),
            ("5", "7_0"),
            ("", "7"),
            ("-", "7"),
            ("--5", "7"),
            (" 5", "7"),
            ("5\n", "7"),
            ("٥", "7"),
            ("5", "-7"),
            ("5", "0"),
            ("5", ""),
        ] {
            assert_eq!(
                WireQ {
                    numerator: numerator.into(),
                    denominator: denominator.into(),
                }
                .rational(),
                Err("invalid_rational"),
                "{numerator}/{denominator}",
            );
        }
        for (numerator, denominator, expected) in [
            ("0005", "0007", Q::new(5.into(), 7.into())),
            ("-0005", "0007", Q::new((-5).into(), 7.into())),
            ("-0", "007", Q::zero()),
        ] {
            assert_eq!(
                WireQ {
                    numerator: numerator.into(),
                    denominator: denominator.into(),
                }
                .rational(),
                Ok(expected),
            );
        }
    }

    fn branching_relaxed_engine() -> Engine {
        let mut edges: Vec<_> = (0..=600)
            .map(|s| [[1000, 600, (s + 1).min(600)]; 3])
            .collect();
        edges[598] = [[500, 600, 599], [1000, 599, 600], [1000, 599, 600]];
        edges[597] = [[500, 600, 598], [1000, 599, 600], [1000, 599, 600]];
        Engine::new(Init {
            edges,
            caps: vec![[3; 3]; 601],
            weights: std::array::from_fn(|_| wire(&Q::one())),
            deadline_at: f64::MAX,
            max_memo_entries: 250000,
            max_support_points: 25000,
        })
        .unwrap()
    }
    #[test]
    fn cached_unlimited_preserves_terminal_and_branching_wire_values() {
        let mut engine = Some(branching_relaxed_engine());
        let mut supply = None;
        let terminal = json!({"value":{
            "p":{"numerator":"1","denominator":"1"},
            "b":{"numerator":"0","denominator":"1"},
            "c":{"numerator":"0","denominator":"1"},
            "consumed":[{"numerator":"0","denominator":"1"},{"numerator":"0","denominator":"1"},{"numerator":"0","denominator":"1"}],
            "mask":0},"bound":[0,0,0]});
        for _ in 0..2 {
            assert_eq!(
                execute(
                    &mut engine,
                    &mut supply,
                    Command::Unlimited { sid: TERMINAL }
                )
                .unwrap(),
                terminal
            );
        }
        let e = engine.as_ref().unwrap();
        let r = e.relaxed[TERMINAL].as_ref().unwrap();
        assert_eq!(r.value.exponent, 0);
        for action in &r.actions {
            assert!(action.p.is_zero() && action.c.iter().all(|c| c.is_zero()));
            assert_eq!((action.exponent, action.mask), (0, 0));
        }
        assert_eq!((e.ticks, e.transitions), (0, 0));
        // Blue costs 10 at 599, 10 + (1/2)*10 = 15 at 598, and
        // 10 + (1/2)*15 = 35/2 at 597. Other actions cost 20.
        let expected = json!({"value":{
            "p":{"numerator":"1","denominator":"1"},
            "b":{"numerator":"35","denominator":"2"},
            "c":{"numerator":"35","denominator":"2"},
            "consumed":[{"numerator":"35","denominator":"2"},{"numerator":"0","denominator":"1"},{"numerator":"0","denominator":"1"}],
            "mask":1},"bound":[3,0,0]});
        assert_eq!(
            execute(&mut engine, &mut supply, Command::Unlimited { sid: 597 }).unwrap(),
            expected
        );
        let e = engine.as_ref().unwrap();
        let work = (e.ticks, e.transitions);
        assert_eq!(
            execute(&mut engine, &mut supply, Command::Unlimited { sid: 597 }).unwrap(),
            expected
        );
        let e = engine.as_ref().unwrap();
        assert_eq!((e.ticks, e.transitions), work);
        assert!(e.memo.is_empty() && e.primary.is_empty());
    }
    #[test]
    fn cached_relaxed_preserves_finite_consumption_and_root_masks() {
        let mut engine = branching_relaxed_engine();
        // A value-only feasible relaxation keeps all unlimited ties; a root
        // response must restrict its action mask to available inventory.
        let value = engine.get(599, [1, 0, 0], false).unwrap();
        assert_eq!(value.mask, 7);
        let root = engine.get(599, [1, 0, 0], true).unwrap();
        assert_eq!(root.mask, 1);
        for v in [&value, &root] {
            let view = engine.view(v);
            assert_eq!(json!(view.p), json!({"numerator":"1","denominator":"1"}));
            assert_eq!(json!(view.b), json!({"numerator":"10","denominator":"1"}));
            assert_eq!(json!(view.c), json!({"numerator":"10","denominator":"1"}));
            assert_eq!(
                json!(view.consumed),
                json!([
                {"numerator":"10","denominator":"1"},{"numerator":"0","denominator":"1"},{"numerator":"0","denominator":"1"}])
            );
        }
        // With one of each kit at 597, every first action has P=1, B=C=20.
        // The representative blue action uses the other two kits only on its
        // half-probability normal branch; all three lexicographic ties remain.
        let expected = json!({
            "p":{"numerator":"1","denominator":"1"},
            "b":{"numerator":"20","denominator":"1"},
            "c":{"numerator":"20","denominator":"1"},
            "consumed":[{"numerator":"10","denominator":"1"},{"numerator":"5","denominator":"1"},{"numerator":"5","denominator":"1"}],
            "mask":7});
        for _ in 0..2 {
            let value = engine.get(597, [1, 1, 1], true).unwrap();
            assert_eq!(json!(engine.view(&value)), expected);
        }
    }
    #[test]
    fn relaxed_population_preserves_deadline_failure_and_retry() {
        let mut engine = branching_relaxed_engine();
        engine.ensure_relaxed(599).unwrap();
        engine.deadline = -1.0;
        engine.ticks = 31;
        engine.ensure_relaxed(599).unwrap();
        engine.ensure_relaxed(TERMINAL).unwrap();
        assert_eq!(engine.ticks, 31);
        assert_eq!(engine.ensure_relaxed(598), Err("request_budget_exhausted"));
        assert!(engine.relaxed[598].is_none());
        assert_eq!(engine.transitions, 3);
        engine.deadline = f64::MAX;
        engine.ensure_relaxed(598).unwrap();
        let r = engine.relaxed[598].as_ref().unwrap();
        assert_eq!(r.bound, [2, 0, 0]);
        assert_eq!(
            json!(engine.view(&r.value)),
            json!({
            "p":{"numerator":"1","denominator":"1"},
            "b":{"numerator":"15","denominator":"1"},
            "c":{"numerator":"15","denominator":"1"},
            "consumed":[{"numerator":"15","denominator":"1"},{"numerator":"0","denominator":"1"},{"numerator":"0","denominator":"1"}],
            "mask":1})
        );
    }
    #[test]
    fn exact_ladder_and_action_ties() {
        let edges = (0..=600)
            .map(|s| [[1000, 600, (s + 1).min(600)]; 3])
            .collect();
        let mut engine = Engine::new(Init {
            edges,
            caps: vec![[1; 3]; 601],
            weights: std::array::from_fn(|_| wire(&Q::one())),
            deadline_at: f64::MAX,
            max_memo_entries: 250000,
            max_support_points: 25000,
        })
        .unwrap();
        let value = engine.get(599, [1, 1, 1], true).unwrap();
        assert_eq!(value.mask, 7);
        assert_eq!(engine.view(&value).p.numerator, "1");
        assert_eq!(engine.view(&value).c.numerator, "10");
        assert_eq!(engine.view(&value).consumed[0].numerator, "10");
    }

    #[test]
    fn research_cache_commands_and_release_clear_both_caches() {
        let mut engine = None;
        let mut supply = None;
        let one = wire(&Q::one());
        let zero = wire(&Q::zero());
        let recourse_cfg = json!({
            "prior": [one],
            "epochs": [{"elapsed": one, "byCohort": [[{"pieces": [10, 0, 0], "mass": one}]]}]
        });
        let recourse_query = || -> Command {
            serde_json::from_value(json!({
                "op": "researchRecourse",
                "request": {
                    "sid": policy_game::encode(true, 14, 2900),
                    "stock": [0, 0, 10],
                    "useCachedEpochs": true,
                    "prices": [wire(&Q::new(1.into(), 100.into())), wire(&Q::new(1.into(), 50.into())), wire(&Q::new(1.into(), 10.into()))],
                    "controls": {"lambda": zero, "epsilon": zero},
                    "maxStates": 1000
                }
            })).unwrap()
        };
        let v4_cfg: Command = serde_json::from_value(json!({
            "op": "researchV4",
            "request": {
                "op": "configureSupply",
                "prior": [one],
                "epochs": [{"at": 1, "byCohort": [[{"pieces": [10, 0, 0], "mass": one}]]}]
            }
        })).unwrap();
        let v4_query = || -> Command {
            serde_json::from_value(json!({
                "op": "researchV4",
                "request": {
                    "op": "cemAct",
                    "problem": {
                        "sid": policy_game::encode(true, 14, 2900),
                        "stock": [0, 0, 10],
                        "asOf": 0,
                        "deadline": 1,
                        "useCachedSupply": true
                    },
                    "parameters": [0, 2, 0.1, 0, 0, 0, 0.01, 0, 0]
                }
            })).unwrap()
        };

        execute(&mut engine, &mut supply, Command::ResearchRecourseConfigure { request: recourse_cfg.clone() }).unwrap();
        assert_eq!(execute(&mut engine, &mut supply, recourse_query()).unwrap()["mathematical"], "wait");
        execute(&mut engine, &mut supply, Command::ResearchRecourseClear).unwrap();
        assert_eq!(execute(&mut engine, &mut supply, recourse_query()).unwrap_err(), "recourse_cache_not_configured");

        execute(&mut engine, &mut supply, Command::ResearchRecourseConfigure { request: recourse_cfg }).unwrap();
        execute(&mut engine, &mut supply, v4_cfg).unwrap();
        assert!(execute(&mut engine, &mut supply, v4_query()).is_ok());
        unsafe { certified_release(); }
        assert_eq!(execute(&mut engine, &mut supply, recourse_query()).unwrap_err(), "recourse_cache_not_configured");
        assert_eq!(execute(&mut engine, &mut supply, v4_query()).unwrap_err(), "v4_supply_not_configured");
    }
}
