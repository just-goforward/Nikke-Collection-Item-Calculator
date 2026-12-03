use super::*;
use super::horizon_boxes::{add, convolve, point};
use super::horizon_endpoint::{HorizonEndpoint, FastHorizonEndpoint, charge};
use super::horizon_supply::{self as supply, FastWindow, Rng, Window};

const CLOCK: &str = "fixedFailureClockV1";
const NAMES: [&str;4] = ["WAIT","USE(0)","USE(1)","USE(2)"];

#[derive(Clone,Copy,Default,Deserialize)]
#[serde(rename_all="camelCase")]
struct Held { #[serde(default)] regular: usize, #[serde(default,rename="boxII")] ii: usize }

#[derive(Clone,Copy,Deserialize,PartialEq)]
#[serde(rename_all="camelCase")]
enum Mode { Rigorous, Statistical, Auto }

#[derive(Deserialize)]
#[serde(untagged)]
enum Decimal { Number(serde_json::Number), Wire(WireQ) }
impl Decimal {
    fn get(self) -> Result<Q> {
        let q = match self {
            Self::Wire(w) => w.rational()?,
            Self::Number(n) => {
                let s = n.to_string();
                let (mant,e) = match s.split_once(['e','E']) {
                    Some((m,e)) => (m,e.parse::<i32>().map_err(|_| "invalid_horizon_decimal")?),
                    None => (s.as_str(),0),
                };
                let digits = mant.split_once('.').map_or(0,|(_,f)| f.len() as i32);
                let v = mant.replace('.',"").parse::<num_bigint::BigInt>().map_err(|_| "invalid_horizon_decimal")?;
                Q::from_integer(v)*piece_q(10).pow(e-digits)
            }
        };
        if q < Q::zero() || !number(&q).is_finite() { return Err("invalid_horizon_decimal"); }
        Ok(q)
    }
}

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub(super) struct Request {
    method_version: Option<u32>, clock_contract: Option<String>,
    sid: usize, stock: Units, as_of: i64, cutoff: i64, lambda_per_day: Option<Decimal>,
    #[serde(default)] held_boxes: Held, evaluate_if_opened: Option<bool>,
    #[serde(default)] per_outcome: bool,
    #[serde(default)] use_cached_supply: bool, supply: Option<supply::Input>,
    #[serde(default)] observations: Vec<Receipt>,
    #[serde(alias="maxExactSupport")] exact_support_budget: Option<usize>,
    #[serde(alias="maxSamples")] sample_budget: Option<usize>,
    mode: Option<Mode>, seed: Option<i64>,
    work_budget: Option<usize>, tolerance: Option<Decimal>,
}

fn directed(q:&Q, upper:bool) -> Result<f64> {
    let x = number(q);
    let rounded = Q::from_float(x).ok_or("horizon_output_overflow")?;
    let v = if upper && rounded < *q { x.next_up() }
        else if !upper && rounded > *q { x.next_down() } else { x };
    if !v.is_finite() { return Err("horizon_output_overflow"); }
    Ok(v)
}

fn interval(lo:&Q, hi:&Q) -> Result<Json> {
    Ok(json!([directed(lo,false)?, directed(hi,true)?]))
}

struct Solver {
    sid:usize, start:i64, end:i64, toll:Q, tol:Q, cap:usize, b:SharedBudget,
    endpoint:HorizonEndpoint, w:Window,
}

#[derive(Default,Clone)]
struct Bound { lower:Q, upper:Q, cost:Q, missing:Q }

impl Solver {
    fn clock(&self, a:i64, b:i64) -> Q { &self.toll * Q::from_integer((b-a).into()) }
    fn legal(&self, x:Units) -> Vec<usize> {
        (0..4).filter(|&a| a==0 || x[a-1]>=10).collect()
    }
    fn at(&self,i:usize) -> i64 {
        if i==0 { self.start } else { self.w.epochs[i-1].0 }
    }
    fn reach(&mut self,x:Units,a:usize) -> Result<Q> {
        let kits = x.map(|v| v/10);
        if a==0 { self.endpoint.value(self.sid,kits) }
        else { self.endpoint.forced_use(self.sid,kits,a-1) }
    }

    fn envelopes(&mut self, x:Units, acts:&[usize], prior:&[Q]) -> Result<[Bound;4]> {
        let mut out:[Bound;4] = Default::default();
        for (c,w) in prior.iter().enumerate() {
            if w.is_zero() { continue; }
            let mut d = point(x);
            for i in 0..=self.w.epochs.len() {
                if i>0 { d = convolve(&d,&self.w.epochs[i-1].1[c],self.cap,&self.b)?; }
                let final_prefix = i==self.w.epochs.len();
                let missing = Q::one()-d.values().sum::<Q>();
                let dt = self.clock(self.at(i), self.w.epochs.get(i).map_or(self.end,|e|e.0));
                for &a in acts {
                    let mut h = Q::zero();
                    let mut cost = Q::zero();
                    for (&v,p) in &d {
                        let q = self.reach(v,a)?;
                        h += p*&q;
                        if final_prefix && a!=0 { cost += p*(self.reach(v,0)?-q); }
                    }
                    let hi = h + &missing;
                    let timely = if i==0 && a==0 { Q::zero() } else { hi.clone() };
                    out[a].upper -= w*&dt*(Q::one()-timely);
                    if final_prefix {
                        out[a].upper += w*hi;
                        out[a].cost += w*cost;
                        out[a].missing += w*&missing;
                    }
                }
            }
        }
        Ok(out)
    }

    fn greedy(&mut self,s:usize,x:Units,sure_only:bool) -> Result<Option<usize>> {
        let kits = x.map(|v|v/10);
        let best = self.endpoint.value(s,kits)?;
        if best.is_zero() || (sure_only && !best.is_one()) { return Ok(None); }
        for k in 0..3 {
            if kits[k]>0 && self.endpoint.forced_use(s,kits,k)? == best { return Ok(Some(k)); }
        }
        Err("horizon_endpoint_inconsistent")
    }

    fn branch(&self, s:usize, mut x:Units, k:usize, p:&Q, live:&mut BTreeMap<(usize,Units),Q>) -> Result<()> {
        x[k] -= 10;
        let [r,g,n] = self.endpoint.edges[s][k];
        add(live,(g,x),p*rate(r),usize::MAX,&self.b)?;
        if r!=1000 { add(live,(n,x),p*rate(1000-r),usize::MAX,&self.b)?; }
        Ok(())
    }

    // A policy starts draining at a fixed epoch and uses only revealed
    // state and pieces. Missing scenario mass earns the fixed-clock floor.
    fn policy(&mut self,x:Units,a:usize,start:usize,sure_only:bool,prior:&[Q]) -> Result<Q> {
        let h = self.w.epochs.len();
        let floor = -self.clock(self.start,self.end);
        let mut mixed = Q::zero();
        for (c,w) in prior.iter().enumerate() {
            if w.is_zero() { continue; }
            let mut live = BTreeMap::new();
            if a==0 { live.insert((self.sid,x),Q::one()); }
            else { self.branch(self.sid,x,a-1,&Q::one(),&mut live)?; }
            let mut score = floor.clone();
            for i in 0..=h+1 {
                let at = if i==h+1 { self.end } else { self.at(i) };
                let reward = Q::one()+self.clock(at,self.end);
                let mut next = BTreeMap::new();
                while let Some(((s,v),p)) = live.pop_first() {
                    self.b.tick()?;
                    if s==TERMINAL { score += p*&reward; continue; }
                    if i>=start && !(a==0 && i==0) {
                        if let Some(k) = self.greedy(s,v,sure_only && i<=h)? {
                            self.branch(s,v,k,&p,&mut live)?;
                            continue;
                        }
                    }
                    if i<h {
                        for (&receipt,q) in &self.w.epochs[i].1[c] {
                            add(&mut next,(s,add_stock(v,receipt)?),&p*q,usize::MAX,&self.b)?;
                        }
                    } else if i==h { add(&mut next,(s,v),p,usize::MAX,&self.b)?; }
                }
                live = next;
            }
            mixed += w*score;
        }
        Ok(mixed)
    }

    fn revealed(&mut self,x:Units,prior:&[Q]) -> Result<Json> {
        let acts = self.legal(x);
        let mut bounds = self.envelopes(x,&acts,prior)?;
        let forced_wait = x.iter().map(|v|v/10).sum::<usize>() < min_positive_uses(self.sid);
        let mut actions = serde_json::Map::new();
        for &a in &acts {
            let t = &mut bounds[a];
            t.lower = -self.clock(self.start,self.end);
            for start in usize::from(a==0)..=self.w.epochs.len()+1 {
                for sure_only in [false,true] {
                    t.lower = t.lower.clone().max(self.policy(x,a,start,sure_only,prior)?);
                    if t.lower == t.upper { break; }
                }
                if t.lower == t.upper { break; }
            }
            if t.lower > t.upper { return Err("horizon_bound_inconsistent"); }
        }
        if forced_wait {
            bounds[0].lower = acts.iter().map(|&a|bounds[a].lower.clone()).max().unwrap();
            for &a in &acts[1..] { bounds[a].upper = bounds[a].upper.clone().min(bounds[0].upper.clone()); }
        }
        for &a in &acts {
            let t = &bounds[a];
            let j = interval(&t.lower,&t.upper)?;
            let cost_hi = if a==0 { Q::zero() } else { &t.cost+&t.missing };
            actions.insert(NAMES[a].into(),json!({"interval":j,"lower":j[0],"upper":j[1],
                "reachCost":interval(&t.cost,&cost_hi)?,"evidence":"rigorous"}));
        }
        let mut best = 0;
        if !forced_wait {
            for &a in &acts { if bounds[a].lower > bounds[best].lower { best=a; } }
        }
        let competitor = acts.iter().filter(|&&a|a!=best).map(|&a|&bounds[a].upper).max();
        let status = if forced_wait || competitor.is_none_or(|v| *v<=bounds[best].lower) { "certified" }
            else if competitor.unwrap()-&bounds[best].lower <= self.tol { "within_tolerance" } else { "unresolved" };
        let gap = if acts.len()>1 {
            let lo = &bounds[0].lower - acts[1..].iter().map(|&a|&bounds[a].upper).max().unwrap();
            let hi = &bounds[0].upper - acts[1..].iter().map(|&a|&bounds[a].lower).max().unwrap();
            interval(&if forced_wait { lo.max(Q::zero()) } else { lo },&hi)?
        } else { Json::Null };
        Ok(json!({"actions":actions,"gap":gap,"bestAction":NAMES[best],"status":status,
            "forcedWaitDominance":forced_wait,"omittedMass":directed(&bounds[0].missing,true)?}))
    }

    fn opened(&mut self, x:Units, held:Held, model:&supply::SupplyModel, evaluate:bool, breakdown:bool) -> Result<Json> {
        let mut out = json!({"bestAction":"OPEN_BOXES_FIRST","status":"open_boxes_first","omittedMass":0});
        if !evaluate { return Ok(out); }
        let mut obs = BTreeMap::<Units,Vec<Q>>::new();
        let mut mean = x.map(piece_q);
        for (c,w) in self.w.belief.iter().enumerate() {
            if w.is_zero() { continue; }
            let d = model.boxes(held.regular,held.ii,c,self.cap,&self.b)?;
            if d.values().sum::<Q>()!=Q::one() { return Err("incomplete_horizon_opening"); }
            for (v,q) in d {
                let joint = w*q;
                if !obs.contains_key(&v) {
                    if obs.len()==self.cap { return Err("incomplete_horizon_opening"); }
                    super::horizon_endpoint::row(&self.b,256+self.w.belief.len()*128)?;
                }
                obs.entry(v).or_insert_with(||vec![Q::zero();self.w.belief.len()])[c] += &joint;
                for k in 0..3 { mean[k] += piece_q(v[k])*&joint; }
            }
        }
        let mut reach = Q::zero();
        let mut dist = BTreeMap::<_,Q>::new();
        let mut recommendations = BTreeMap::<String,Q>::new();
        let mut certified_mass = Q::zero();
        let mut missing = Q::zero();
        let mut outcomes = Vec::new();
        for (v,weights) in obs {
            let p:Q = weights.iter().sum();
            let stock = add_stock(x,v)?;
            let q = self.reach(stock,0)?;
            reach += &p*&q;
            let (endpoint_action,plan) = if self.sid==TERMINAL {
                ("DONE",complete())
            } else {
                let a = self.greedy(self.sid,stock,false)?.map_or(0,|k|k+1);
                let prior:Vec<_> = weights.into_iter().map(|w|w/&p).collect();
                (NAMES[a],self.revealed(stock,&prior)?)
            };
            *dist.entry(endpoint_action).or_default() += &p;
            *recommendations.entry(plan["bestAction"].as_str().unwrap().to_owned()).or_default() += &p;
            if plan["status"]=="certified" { certified_mass += &p; }
            missing += &p*Q::from_float(plan["omittedMass"].as_f64().unwrap()).unwrap();
            if breakdown {
                outcomes.push(json!({"pieces":v,"probability":wire(&p),"reach":wire(&q),"plan":plan}));
            }
        }
        let kits = mean.map(|v|(v / piece_q(10)).to_integer().to_usize().unwrap());
        out["expectedOptimalReach"] = json!(wire(&reach));
        out["meanPlugInReach"] = json!(wire(&self.endpoint.value(self.sid,kits)?));
        out["endpointActionDistribution"] = json!(dist.iter().map(|(k,v)|(k,wire(v))).collect::<BTreeMap<_,_>>());
        out["actionDistribution"] = json!(recommendations.iter().map(|(k,v)|(k,wire(v))).collect::<BTreeMap<_,_>>());
        out["certifiedActionMass"] = json!(wire(&certified_mass));
        out["omittedMass"] = json!(directed(&missing,true)?);
        if breakdown { out["outcomes"] = json!(outcomes); }
        Ok(out)
    }
}

fn complete() -> Json {
    json!({"status":"certified","bestAction":"DONE","interval":[1,1],"omittedMass":0})
}

fn rigorous(req:&Request, model:&supply::SupplyModel, cap:usize, lambda:&Q, tol:&Q, b:SharedBudget) -> Result<Json> {
    let w = model.window(req.as_of,req.cutoff,&req.observations,cap,&b)?;
    let mut solver = Solver { sid:req.sid, start:req.as_of, end:req.cutoff, toll:lambda / piece_q(DAY as usize),
        tol:tol.clone(), cap, endpoint:HorizonEndpoint::new(b.clone())?,
        b:b.clone(), w };
    let prior = solver.w.belief.clone();
    let mut j = if req.held_boxes.regular!=0 || req.held_boxes.ii!=0 {
        match solver.opened(req.stock,req.held_boxes,model,req.evaluate_if_opened.unwrap_or(true),req.per_outcome) {
            Err(e @ ("incomplete_horizon_opening"|"v4_transition_limit"|"v4_memo_limit"|"managed_payload_ceiling")) =>
                json!({"bestAction":"OPEN_BOXES_FIRST","status":"open_boxes_first","evaluationStatus":"unresolved",
                    "reason":e,"omittedMass":1}),
            result => result?,
        }
    } else if req.sid==TERMINAL { complete()
    } else { solver.revealed(req.stock,&prior)? };
    j["posterior"] = json!(prior.iter().map(wire).collect::<Vec<_>>());
    j["samples"] = json!(0);
    j["modeUsed"] = json!("rigorous");
    Ok(j)
}

#[derive(Clone,Copy,Default)]
struct Moments { n:usize, mean:f64, m2:f64 }
impl Moments {
    fn push(&mut self,x:f64) {
        self.n+=1;
        let d=x-self.mean;
        self.mean+=d/self.n as f64;
        self.m2+=d*(x-self.mean);
    }
    fn se(self) -> f64 { (self.m2.max(0.)/((self.n-1)*self.n) as f64).sqrt() }
    fn ci(self) -> [f64;2] { let e=1.96*self.se(); [self.mean-e,self.mean+e] }
}

#[derive(Clone,Copy,Default)]
struct Statistics {
    lower:Moments, upper:Moments, cost:Moments,
    wait_lower:Moments, wait_upper:Moments, paired_upper:Moments,
}

struct Simulation {
    s:usize, clock:Vec<f64>, w:FastWindow, ep:FastHorizonEndpoint, b:SharedBudget,
}
impl Simulation {
    fn envelope(&mut self, prefix:&[Units],acts:&[usize]) -> Result<([f64;4],[f64;4])> {
        let mut u=[0.;4];
        let mut h=[0.;4];
        let mut previous=None;
        for (i,&raw) in prefix[..prefix.len()-1].iter().enumerate() {
            self.b.tick()?;
            let x=raw.map(|v|v/10);
            if previous!=Some(x) {
                if self.ep.sure_for_actions(self.s,x,acts)? {
                    // Every later receipt is nonnegative. WAIT still pays its first interval.
                    if i==0 {u[0]-=self.clock[1]-self.clock[0];}
                    for &a in acts {u[a]+=1.;}
                    return Ok((u,[0.;4]));
                }
                h[0]=self.ep.value(self.s,x)?;
                for &a in &acts[1..] { h[a]=self.ep.forced_use(self.s,x,a-1)?; }
                previous=Some(x);
            }
            let dt=self.clock[i+1]-self.clock[i];
            for &a in acts {
                u[a]-=dt*(1.-if i==0 && a==0 {0.} else {h[a]});
            }
        }
        for &a in acts { u[a]+=h[a]; }
        Ok((u,from_fn(|a|(h[0]-h[a]).max(0.))))
    }

    // Integrate terminal roll mass instead of simulating a Bernoulli win.
    // The one sampled continuation is conditional on surviving this roll.
    fn roll(&self,s:&mut usize,k:usize,rng:&mut Rng,survival:&mut f64) -> Result<()> {
        self.b.tick()?;
        let [p,g,n]=self.ep.edges[*s][k];
        if g==TERMINAL {
            *survival*=if n==TERMINAL {0.} else {(1000-p) as f64/1000.};
            *s=n;
        } else if n==TERMINAL {
            *survival*=p as f64/1000.;
            *s=g;
        } else {
            *s=if rng.below(1000,&self.b)?<p as u64 {g} else {n};
        }
        Ok(())
    }

    fn policy(&mut self,prefix:&[Units],a:usize,checkpoint:usize,seed:u64) -> Result<f64> {
        let last=prefix.len()-1;
        let mut score=-self.clock[last];
        let mut rng=Rng(seed);
        let mut s=self.s;
        let mut spent=[0;3];
        let mut survival=1.;
        if a>0 {
            self.roll(&mut s,a-1,&mut rng,&mut survival)?;
            score+=(1.-survival)*(1.+self.clock[last]);
            spent[a-1]=10;
        }
        let start=checkpoint.max(usize::from(a==0));
        for i in start..=last {
            self.b.tick()?;
            if survival==0. { break; }
            let reward=1.+(self.clock[last]-self.clock[i]);
            let mut x=from_fn(|k|(prefix[i][k]-spent[k])/10);
            // No more receipts: the remaining greedy roll tree integrates
            // to the static endpoint, including when WAIT reaches cutoff.
            if i>=last-1 { return Ok(score+survival*reward*self.ep.value(s,x)?); }
            loop {
                if self.ep.value(s,x)?==1. { return Ok(score+survival*reward); }
                let Some(k)=self.ep.greedy(s,x)? else { break };
                x[k]-=1;
                spent[k]+=10;
                let prev=survival;
                self.roll(&mut s,k,&mut rng,&mut survival)?;
                score+=(prev-survival)*reward;
                if survival==0. { return Ok(score); }
            }
        }
        Ok(score)
    }

    fn revealed(&mut self,stock:Units,n:usize,seed:i64,tol:f64) -> Result<Json> {
        let acts:Vec<_>=(0..4).filter(|&a|a==0 || stock[a-1]>=10).collect();
        let h=self.w.times.len()-2;
        let mut checkpoints=vec![0,1.min(h),h/2,h];
        checkpoints.sort_unstable();
        checkpoints.dedup();
        let mut train=[[Moments::default();4];4];
        let mut selected=[0;4];
        let mut stats=[Statistics::default();4];
        let mut seeds=Rng(seed as u64);
        let mut prefix=Vec::with_capacity(self.w.times.len());
        let fixed=if self.ep.sure_for_actions(self.s,stock.map(|v|v/10),&acts)? {
            // Every surviving first-roll branch can finish at the chosen checkpoint.
            // Reuse policy arithmetic (including any immediate terminal mass).
            prefix.resize(self.w.times.len(),stock);
            let mut values=[[0.;4];4];
            for &a in &acts {
                for (j,&start) in checkpoints.iter().enumerate() {
                    values[a][j]=self.policy(&prefix,a,start,0)?;
                }
            }
            Some((self.envelope(&prefix,&acts)?,values))
        } else {None};
        let split=n/2;
        for world in 0..n {
            self.b.tick()?;
            let mut rng=Rng(seeds.next());
            let roll_seed=seeds.next();
            let c=self.w.cohort(&mut rng);
            self.w.world(stock,c,&mut rng,&self.b,&mut prefix)?;
            let (u,cost)=match &fixed {Some((bounds,_))=>*bounds,None=>self.envelope(&prefix,&acts)?};
            let mut policy=|a:usize,j:usize| match &fixed {
                Some((_,v))=>Ok(v[a][j]),
                None=>self.policy(&prefix,a,checkpoints[j],roll_seed),
            };
            let mut lower=[0.;4];
            for &a in &acts {
                let t=&mut stats[a];
                t.upper.push(u[a]);
                t.cost.push(cost[a]);
                t.paired_upper.push(u[0]-u[a]);
                if world<split {
                    for j in 0..checkpoints.len() {
                        train[a][j].push(policy(a,j)?);
                    }
                } else {
                    if world==split {
                        for j in 1..checkpoints.len() {
                            if train[a][j].mean>train[a][selected[a]].mean { selected[a]=j; }
                        }
                    }
                    lower[a]=policy(a,selected[a])?;
                    t.lower.push(lower[a]);
                }
            }
            if world>=split {
                for &a in &acts[1..] {
                    stats[a].wait_lower.push(lower[0]-u[a]);
                    stats[a].wait_upper.push(u[0]-lower[a]);
                }
            }
        }
        let mut actions=serde_json::Map::new();
        let dominated=stock.iter().map(|v|v/10).sum::<usize>()<min_positive_uses(self.s);
        let mut best=0;
        let mut gap=[f64::INFINITY;2];
        let mut contrast_se=BTreeMap::new();
        let mut contrast_ci=BTreeMap::new();
        for &a in &acts {
            let t=stats[a];
            // The marginal estimates can cross (even from roundoff on a
            // zero-variance contrast). Enclose both marginal intervals.
            let lo=t.lower.ci()[0].min(t.upper.ci()[0]);
            let hi=t.upper.ci()[1].max(t.lower.ci()[1]);
            let marginal=json!({"lower":t.lower.ci(),"upper":t.upper.ci(),"reachCost":t.cost.ci()});
            let mut j=json!({"lower":lo,"upper":hi,"interval":[lo,hi],"reachCost":t.cost.ci(),"evidence":"statistical",
                "mean":{"lower":t.lower.mean,"upper":t.upper.mean,"reachCost":t.cost.mean},
                "se":{"lower":t.lower.se(),"upper":t.upper.se(),"reachCost":t.cost.se()},"ci95":marginal,
                "startEpoch":checkpoints[selected[a]].max(usize::from(a==0))});
            if a>0 {
                let l=t.wait_lower; let v=t.wait_upper; let d=t.paired_upper;
                j["waitMinusUse"]=json!({"mean":[l.mean,v.mean],"se":[l.se(),v.se()],"ci95":[l.ci(),v.ci()]});
                contrast_se.insert(NAMES[a],[l.se(),v.se()]);
                contrast_ci.insert(NAMES[a],[l.ci(),v.ci()]);
                j["pairedEnvelopeDifference"]=json!({"mean":d.mean,"se":d.se(),"ci95":d.ci()});
                gap[0]=gap[0].min(l.ci()[0].min(v.ci()[0]));
                gap[1]=gap[1].min(l.ci()[1].max(v.ci()[1]));
            }
            if !dominated && t.lower.mean>stats[best].lower.mean { best=a; }
            actions.insert(NAMES[a].into(),j);
        }
        let competitor=acts.iter().filter(|&&a|a!=best).map(|&a|actions[NAMES[a]]["upper"].as_f64().unwrap()).fold(f64::NEG_INFINITY,f64::max);
        let status=if dominated {"certified"} else if tol>0. && competitor-actions[NAMES[best]]["lower"].as_f64().unwrap()<=tol {
            "statistical_within_tolerance"
        } else {"statistical"};
        let gap=if acts.len()==1 {Json::Null} else {json!(gap)};
        Ok(json!({"actions":actions,"gap":gap,"bestAction":NAMES[best],"status":status,
            "se":{"waitMinusUse":contrast_se},"ci95":{"waitMinusUse":contrast_ci},
            "forcedWaitDominance":dominated,"samples":n,"trainingSamples":split,"evaluationSamples":n-split}))
    }

    fn opened(&mut self,req:&Request,model:&supply::SupplyModel,n:usize,seed:i64) -> Result<Json> {
        let mut j=json!({"bestAction":"OPEN_BOXES_FIRST","status":"open_boxes_first","samples":0});
        if !req.evaluate_if_opened.unwrap_or(true) { return Ok(j); }
        let counts=[req.held_boxes.regular,req.held_boxes.ii];
        let mut reach=Moments::default();
        let mut actions=BTreeMap::<&str,usize>::new();
        let mut seeds=Rng(seed as u64);
        for _ in 0..n {
            self.b.tick()?;
            let mut rng=Rng(seeds.next());
            let c=self.w.cohort(&mut rng);
            let mut x=req.stock;
            for (i,count) in counts.into_iter().enumerate() {
                x=self.w.draw(i,count,c,&mut rng,&self.b,x)?;
            }
            let kits=x.map(|v|v/10);
            reach.push(self.ep.value(self.s,kits)?);
            let action=if self.s==TERMINAL {"DONE"} else {NAMES[self.ep.greedy(self.s,kits)?.map_or(0,|k|k+1)]};
            *actions.entry(action).or_default()+=1;
        }
        let kits=model.mean_opened_kits(req.stock,counts,&self.w.belief,&self.b)?;
        j["samples"]=json!(n);
        j["expectedOptimalReach"]=json!(reach.mean);
        j["se"]=json!(reach.se());
        j["ci95"]=json!(reach.ci());
        j["meanPlugInReach"]=json!(self.ep.value(self.s,kits)?);
        j["endpointActionDistribution"]=json!(actions.into_iter().map(|(k,i)|(k,i as f64/n as f64)).collect::<BTreeMap<_,_>>());
        Ok(j)
    }
}

fn statistical(req:&Request,model:&supply::SupplyModel,n:usize,cap:usize,lambda:&Q,tol:&Q,b:SharedBudget) -> Result<Json> {
    let w=model.fast_window(req.as_of,req.cutoff,&req.observations,cap,&b)?;
    charge(&b,w.times.len())?;
    admit(w.times.len().saturating_mul(std::mem::size_of::<Units>()+8))?;
    let clock:Vec<_>=w.times.iter().map(|&t|number(lambda)*((t-req.as_of) as f64/DAY)).collect();
    if 1.+clock.last().unwrap()>(f64::MAX/(n as f64*16.)).sqrt() { return Err("horizon_output_overflow"); }
    let seed=req.seed.unwrap_or(20261203);
    let mut sim=Simulation { s:req.sid,clock,w,ep:FastHorizonEndpoint::new(b.clone())?,b };
    let mut j=if req.held_boxes.regular!=0 || req.held_boxes.ii!=0 {
        match sim.opened(req,model,n,seed) {
            Err(e @ ("v4_transition_limit"|"v4_memo_limit"|"horizon_fast_memo_limit"|"managed_payload_ceiling"))=>
                json!({"bestAction":"OPEN_BOXES_FIRST","status":"open_boxes_first","evaluationStatus":"unresolved","reason":e,"samples":0}),
            other=>other?,
        }
    } else if req.sid==TERMINAL {
        json!({"bestAction":"DONE","status":"statistical","interval":[1,1],"samples":0})
    } else { sim.revealed(req.stock,n,seed,number(tol))? };
    j["posterior"]=json!(sim.w.belief.iter().map(wire).collect::<Vec<_>>());
    j["omittedMass"]=json!(0);
    j["modeUsed"]=json!("statistical");
    j["fastMemoEntries"]=json!(sim.ep.memo_entries());
    j["seed"]=json!(seed);
    Ok(j)
}

pub(super) fn solve(mut req:Request, b:SharedBudget) -> Result<Json> {
    if req.method_version.is_some_and(|v|v!=1) || req.clock_contract.as_deref().is_some_and(|v|v!=CLOCK)
        || req.sid>TERMINAL || !valid_stock(req.stock) || req.cutoff<=req.as_of ||
        [req.as_of,req.cutoff].iter().any(|v|v.unsigned_abs()>MAX_SAFE) { return Err("invalid_horizon_root"); }
    let cap=req.exact_support_budget.unwrap_or(MAX_ROWS);
    let n=req.sample_budget.unwrap_or(if req.mode==Some(Mode::Statistical) {512} else {0});
    let mode=req.mode.unwrap_or(if n==0 {Mode::Rigorous} else {Mode::Auto});
    if !(1..=MAX_ROWS).contains(&cap) || (n!=0 && !(64..=16384).contains(&n)) || (mode==Mode::Statistical && n==0)
        || req.work_budget.unwrap_or(0)>MAX_WORK { return Err("invalid_horizon_budget"); }
    if let Some(work)=req.work_budget { b.work.set(work.min(b.work.get())); }
    let (work,rows)=(b.work.get(),b.rows.get());
    let model=supply::model(req.use_cached_supply,req.supply.take(),&b)?;
    let lambda=req.lambda_per_day.take().map(Decimal::get).transpose()?.unwrap_or_else(||Q::new(1.into(),400.into()));
    let tol=req.tolerance.take().map(Decimal::get).transpose()?.unwrap_or_default();
    let sample=||statistical(&req,&model,n,cap,&lambda,&tol,b.clone());
    let exact=|budget|rigorous(&req,&model,cap,&lambda,&tol,budget);
    let mut j=match mode {
        Mode::Statistical=>sample()?,
        Mode::Rigorous=>exact(b.clone())?,
        Mode::Auto if n==0=>exact(b.clone())?,
        Mode::Auto=>{
            let mut reason="exact_support_budget";
            let result=if model.boxes_exceed(req.as_of,req.cutoff,[req.held_boxes.regular,req.held_boxes.ii],cap,&b)? {None}
            else if model.long_window(req.as_of,req.cutoff) { reason="long_horizon_schedule"; None }
            else {
                // Work is cumulative. Probe rows are gone when its exact
                // tables drop, so a fallback need not reserve them twice.
                let (wk,rs)=(b.work.get()/2,b.rows.get()/2);
                let probe=Rc::new(Budget { work:Cell::new(wk),rows:Cell::new(rs) });
                let attempt=exact(probe.clone());
                charge(&b,wk-probe.work.get())?;
                match attempt {
                    Ok(j) if j["omittedMass"].as_f64()==Some(0.)=>{
                        b.rows.set(b.rows.get()-(rs-probe.rows.get()));
                        Some(j)
                    },
                    Ok(_)=>None,
                    Err(e @ ("v4_transition_limit"|"v4_memo_limit"|"managed_payload_ceiling"))=>{
                        reason=e; None
                    },
                    Err(e)=>return Err(e),
                }
            };
            match result {Some(j)=>j,None=>{let mut j=sample()?; j["autoFallback"]=json!(reason); j}}
        }
    };
    j["methodVersion"] = json!(1);
    j["clockContract"] = json!(CLOCK);
    j["certifiedFullTree"] = json!(false);
    j["work"] = json!(work-b.work.get());
    j["memoRows"] = json!(rows-b.rows.get());
    Ok(j)
}
