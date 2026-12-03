//! Directed enclosures select candidates only. Overlap is resolved with exact
//! integers, never epsilon ties. Ports the current primary/cost guidance.
use super::*;
use num_traits::ToPrimitive;

#[derive(Clone, Copy)]
pub struct Interval {
    lo: f64,
    hi: f64,
}
impl Interval {
    pub(super) fn from_bounds((lo,hi):(f64,f64))->Self { Self {lo,hi} }
    /// A proved strict order, or no decision when the enclosures overlap.
    pub(super) fn greater_than(self, other: Self) -> Option<bool> {
        if self.lo > other.hi {
            Some(true)
        } else if self.hi <= other.lo {
            Some(false)
        } else {
            None
        }
    }
}
const ZERO: Interval = Interval { lo: 0.0, hi: 0.0 };
const ONE: Interval = Interval { lo: 1.0, hi: 1.0 };
const PROVED: u8 = 8;
const NEEDED: u8 = 16;

pub(super) struct Sweep {
    sid: usize,
    max: Units,
    volume: usize,
    masks: Vec<u8>,
}
impl Sweep {
    fn index(&self,[b,p,y]:Units)->usize {
        (b*(self.max[1]+1)+p)*(self.max[2]+1)+y
    }
    fn mask(&self,s:usize,u:Units)->Option<u8> {
        if s<self.sid || s==TERMINAL || (0..3).any(|k|u[k]>self.max[k]) {return None;}
        let mask=self.masks[(s-self.sid)*self.volume+self.index(u)];
        (mask!=0).then_some(mask)
    }
    fn build(e:&Engine,sid:usize,max:Units)->Result<Option<Self>> {
        if sid==TERMINAL || e.insufficient(sid,max) || e.certain(sid,max) ||
            max.iter().filter(|&&n|n!=0).count()<2 {return Ok(None);}
        let mut rows=[0;TERMINAL+1];
        let mut slots=11;
        for s in sid..TERMINAL {
            for [p,g,n] in e.edges[s] {
                for t in [g,if p==1000 {g} else {n}] {
                    if t!=TERMINAL && t>s+10 && rows[t]==0 {rows[t]=slots;slots+=1;}
                }
            }
        }
        // Ordinary EXP moves at most ten slots. Keep only the distant gate
        // rows and a rolling window for all other successors.
        for s in sid..TERMINAL {if rows[s]==0 {rows[s]=s%11;}}
        let volume=max.iter().try_fold(1usize,|n,&v|n.checked_mul(v.checked_add(1)?));
        let Some(volume)=volume else {return Ok(None)};
        let Some(bytes)=volume.checked_mul(TERMINAL-sid+8*slots) else {return Ok(None)};
        if !failure_screen::Screen::fits(0,bytes) {return Ok(None);}
        // Both exact tables can grow while the sweep's masks are retained.
        #[cfg(target_arch="wasm32")]
        if !allocation::can_admit(bytes.saturating_add(32<<20)) {return Ok(None);}
        let count=(TERMINAL-sid)*volume;
        let mut masks=Vec::new(); let mut values=Vec::new();
        if !optional_reserve_exact(&mut masks,count) || !optional_reserve_exact(&mut values,slots*volume) {return Ok(None);}
        masks.resize(count,0); values.resize(slots*volume,0f64);
        let mut sweep=Self{sid,max,volume,masks};
        sweep.masks[volume-1]=NEEDED;
        let stock=|i:usize| [i/((max[1]+1)*(max[2]+1)),i/(max[2]+1)%(max[1]+1),i%(max[2]+1)];
        for s in sid..TERMINAL {
            let base=(s-sid)*volume;
            for i in 0..volume {
                if i%1024==0 && now()>=e.deadline {return Err("request_budget_exhausted");}
                if sweep.masks[base+i]!=NEEDED {continue;}
                let u=stock(i);
                if e.insufficient(s,u) {sweep.masks[base+i]=PROVED;continue;}
                if e.certain(s,u) {sweep.masks[base+i]=PROVED|e.certain_mask(s,u);continue;}
                for k in 0..3 {
                    if u[k]==0 {continue;}
                    let mut rem=u; rem[k]-=1;
                    let [p,g,n]=e.edges[s][k];
                    let mut mark=|t| {if t!=TERMINAL {
                        let index=(t-sid)*volume+sweep.index(e.canonical(t,rem));
                        sweep.masks[index]=NEEDED;
                    }};
                    mark(g); if p!=1000 && n!=g {mark(n);}
                }
            }
        }
        for s in (sid..TERMINAL).rev() {
            let base=(s-sid)*volume;
            for i in 0..volume {
                if i%1024==0 && now()>=e.deadline {return Err("request_budget_exhausted");}
                let mask=sweep.masks[base+i];
                if mask==0 {continue;}
                let dest=rows[s]*volume+i;
                if mask!=NEEDED {values[dest]=f64::from(mask==PROVED);continue;}
                let u=stock(i);
                let exponent=e.depth[s].min(u.iter().sum());
                let radius=(exponent+1) as f64*(8.*f64::EPSILON);
                let mut bounds=[None;3];
                let mut best=1f64;
                for k in 0..3 {
                    if u[k]==0 {continue;}
                    let mut rem=u; rem[k]-=1;
                    let [p,g,n]=e.edges[s][k];
                    let failure=|t| if t==TERMINAL {0.} else {values[rows[t]*volume+sweep.index(e.canonical(t,rem))]};
                    let v=if p==1000 || g==n {failure(g)} else {(p as f64*failure(g)+(1000-p) as f64*failure(n))/1000.};
                    // Positive recurrence: at most four roundings per edge;
                    // the minimum is nonexpansive, including at a tie.
                    let err=radius*(v+f64::MIN_POSITIVE);
                    bounds[k]=Some(Interval{lo:down(v-err),hi:up(v+err)});
                    best=best.min(v);
                }
                values[dest]=best;
                let mask=possible(&bounds);
                let mut lo=1f64; let mut hi=0f64;
                for k in 0..3 {if mask&(1<<k)!=0 {let b=bounds[k].unwrap();lo=lo.min(b.lo);hi=hi.max(b.hi);}}
                let proved=mask.count_ones()==1 || up(hi-lo)<e.quantum[exponent];
                sweep.masks[base+i]=mask|if proved {PROVED} else {0};
            }
        }
        Ok(Some(sweep))
    }
}
fn up(x: f64) -> f64 {
    if !x.is_finite() {
        f64::INFINITY
    } else {
        f64::from_bits(x.to_bits() + 1)
    }
}
fn down(x: f64) -> f64 {
    if x <= 0.0 || !x.is_finite() {
        0.0
    } else {
        f64::from_bits(x.to_bits() - 1)
    }
}
pub(super) fn weighted(p: usize, g: Interval, n: Interval) -> Interval {
    if p == 1000 {
        return g;
    }
    let term = |v, p, upper| {
        if v == 0.0 || p == 0 {
            0.0
        } else if upper {
            up(up(v * p as f64) / 1000.0)
        } else {
            down(down(v * p as f64) / 1000.0)
        }
    };
    Interval {
        lo: down(term(g.lo, p, false) + term(n.lo, 1000 - p, false)),
        hi: up(term(g.hi, p, true) + term(n.hi, 1000 - p, true)),
    }
}
fn consume(child: Interval, price: Interval) -> Interval {
    Interval {
        lo: down(child.lo + down(10.0 * price.lo)),
        hi: up(child.hi + up(10.0 * price.hi)),
    }
}
fn possible(actions: &[Option<Interval>; 3]) -> u8 {
    let upper = actions
        .iter()
        .flatten()
        .map(|v| v.hi)
        .fold(f64::INFINITY, f64::min);
    actions.iter().enumerate().fold(0, |mask, (k, a)| {
        if a.is_some_and(|a| a.lo <= upper) {
            mask | 1 << k
        } else {
            mask
        }
    })
}
fn minimum(actions: &[Option<Interval>; 3]) -> Interval {
    Interval {
        lo: actions
            .iter()
            .flatten()
            .map(|a| a.lo)
            .fold(f64::INFINITY, f64::min),
        hi: actions
            .iter()
            .flatten()
            .map(|a| a.hi)
            .fold(f64::INFINITY, f64::min),
    }
}
/// Floor the exact rational to a binary64 dyadic; nextUp encloses the remainder.
pub fn ratio(n: &BigUint, d: &BigUint) -> Interval {
    if n.is_zero() {
        return ZERO;
    }
    let mut e = n.bits() as i64 - d.bits() as i64;
    if if e >= 0 {
        n < &(d << e as usize)
    } else {
        &(n << -e as usize) < d
    } {
        e -= 1;
    }
    if e > 1023 {
        return Interval {
            lo: 0.0,
            hi: f64::INFINITY,
        };
    }
    let shift = if e < -1022 { 1074 } else { 52 - e };
    let (numerator, denominator) = if shift >= 0 {
        (n << shift as usize, d.clone())
    } else {
        (n.clone(), d << -shift as usize)
    };
    let quotient = &numerator / &denominator;
    let remainder = numerator % denominator;
    let bits = quotient.to_u64().unwrap_or(0);
    let lo = if e < -1022 {
        f64::from_bits(bits)
    } else {
        f64::from_bits(((e + 1023) as u64) << 52 | (bits - (1u64 << 52)))
    };
    Interval {
        lo,
        hi: if remainder.is_zero() { lo } else { up(lo) },
    }
}
const PAGE: usize = 4096;
struct BoundPage {
    lower: Box<[f64; PAGE]>,
    width: Box<[f32; PAGE]>,
    status: Box<[u8; PAGE]>,
}
pub struct Arena {
    sid: usize,
    root: Units,
    offsets: Vec<usize>,
    purple: Vec<usize>,
    yellow: Vec<usize>,
    failure: HashMap<usize, BoundPage>,
    cost: HashMap<usize, BoundPage>,
    excess_edges: Vec<Option<[Interval; 3]>>,
}
impl Arena {
    pub fn new(sid: usize, root: Units, caps: &[Units]) -> Self {
        let mut offsets = vec![0; 601];
        let mut purple = offsets.clone();
        let mut yellow = offsets.clone();
        let mut cells = 0;
        for s in sid..TERMINAL {
            offsets[s] = cells;
            purple[s] = root[1].min(caps[s][1]) + 1;
            yellow[s] = root[2].min(caps[s][2]) + 1;
            cells += (root[0].min(caps[s][0]) + 1) * purple[s] * yellow[s];
        }
        Self {
            sid,
            root,
            offsets,
            purple,
            yellow,
            failure: HashMap::new(),
            cost: HashMap::new(),
            excess_edges: Vec::new(),
        }
    }
    pub fn supports(&self, sid: usize, u: Units) -> bool {
        sid >= self.sid && (0..3).all(|k| u[k] <= self.root[k])
    }
    fn index(&self, s: usize, u: Units) -> usize {
        self.offsets[s] + (u[0] * self.purple[s] + u[1]) * self.yellow[s] + u[2]
    }
    fn get(&self, cost: bool, s: usize, u: Units) -> Option<Interval> {
        let i = self.index(s, u);
        let pages = if cost { &self.cost } else { &self.failure };
        let page = pages.get(&(i / PAGE))?;
        let row = i % PAGE;
        if page.status[row] == 0 {
            None
        } else {
            Some(Interval {
                lo: page.lower[row],
                hi: up(page.lower[row] + page.width[row] as f64),
            })
        }
    }
    fn put(&mut self, cost: bool, s: usize, u: Units, value: Interval) -> bool {
        if !value.hi.is_finite() || value.lo < 0.0 || value.hi < value.lo {
            return false;
        }
        let i = self.index(s, u);
        let pages = if cost {
            &mut self.cost
        } else {
            &mut self.failure
        };
        if !pages.contains_key(&(i / PAGE)) {
            #[cfg(target_arch = "wasm32")]
            if !crate::allocation::can_admit(PAGE * 13 + 16 * 1024 * 1024) {
                return false;
            }
            pages.insert(
                i / PAGE,
                BoundPage {
                    lower: Box::new([0.0; PAGE]),
                    width: Box::new([0.0; PAGE]),
                    status: Box::new([0; PAGE]),
                },
            );
        }
        let page = pages.get_mut(&(i / PAGE)).unwrap();
        let row = i % PAGE;
        let width = up(value.hi - value.lo);
        let mut packed = width as f32;
        if (packed as f64) < width {
            packed = f32::from_bits(packed.to_bits() + 1);
        }
        if !packed.is_finite() {
            return false;
        }
        page.lower[row] = value.lo;
        page.width[row] = packed;
        page.status[row] = 1;
        true
    }
}
#[derive(Clone)]
pub struct Primary {
    p: BigUint,
    exponent: usize,
    mask: u8,
}
impl Engine {
    pub(super) fn start_sweep(&mut self,s:usize,u:Units)->Result<()> {
        let u=self.canonical(s,u);
        self.sweep=Sweep::build(self,s,u)?;
        if self.sweep.is_some() { self.ensure_arena(s,u); }
        Ok(())
    }
    pub(super) fn swept_mask(&mut self,s:usize,u:Units)->Result<Option<u8>> {
        let Some(mask)=self.sweep.as_ref().and_then(|a|a.mask(s,u)) else {return Ok(None)};
        if mask&PROVED!=0 {Ok(Some(mask&7))} else {Ok(Some(self.primary_get(s,u)?.mask))}
    }
    /// Exact primary objective only; never populates the P/B/C value memo.
    pub(super) fn primary_probability(&mut self, s: usize, raw: Units) -> Result<Q> {
        self.kernel_calls += 1;
        self.ensure_guidance(s, raw);
        let (p, exponent) = self.primary_components(s, raw)?;
        Ok(rational(&p, &self.powers[exponent]))
    }

    fn primary_components(&mut self, s: usize, raw: Units) -> Result<(BigUint, usize)> {
        self.check()?;
        let u = self.canonical(s, raw);
        // A completed P/B/C memo entry already contains exact P*. Reuse only
        // its probability, not its narrower P/B/C action mask as a P-only mask.
        if let Some(value) = self.memo.get(&(s, u)) {
            return Ok((value.p.clone(), value.exponent));
        }
        let value = self.primary_get(s, u)?;
        Ok((value.p, value.exponent))
    }

    pub fn ensure_guidance(&mut self, s: usize, raw: Units) {
        if s == TERMINAL {
            return;
        }
        let u = self.canonical(s, raw);
        self.start_screen(s,u);
        self.ensure_arena(s,u);
    }
    fn ensure_arena(&mut self,s:usize,u:Units) {
        if self.arena.as_ref().is_none_or(|a| !a.supports(s, u)) {
            self.arena = Some(Arena::new(s, u, &self.caps));
        }
    }
    pub(super) fn primary_enclosure(&mut self,s:usize,u:Units)->Result<[f64;2]> {
        let u = self.canonical(s, u);
        let swapped = if self.arena.as_ref().is_none_or(|a| !a.supports(s, u)) {
            Some(self.arena.replace(Arena::new(s, u, &self.caps)))
        } else {
            None
        };
        self.kernel_calls+=1;
        let res = self.primary_components(s,u);
        if let Some(saved) = swapped {
            self.arena = saved;
        }
        let (p,exp)=res?;
        let v=ratio(&p,&self.powers[exp]);
        Ok([v.lo,v.hi])
    }
    fn canonical(&self, s: usize, u: Units) -> Units {
        std::array::from_fn(|k| u[k].min(self.caps[s][k]))
    }
    pub(super) fn insufficient(&self, s: usize, u: Units) -> bool {
        let level = if s < 150 { s / 10 } else { (s - 150) / 30 };
        u.iter().sum::<usize>() < (15 - level + 4) / 5 + if s < 150 { 2 } else { 0 }
    }
    fn certain_mask(&self, s: usize, u: Units) -> u8 {
        let mut mask = 0;
        for k in 0..3 {
            if u[k] == 0 {
                continue;
            }
            let [p, g, n] = self.edges[s][k];
            let mut rem = u;
            rem[k] -= 1;
            if self.certain(if p == 1000 { g } else { n }, rem) {
                mask |= 1 << k;
            }
        }
        mask
    }
    fn failure_action(&mut self, s: usize, u: Units, k: usize) -> Result<Interval> {
        let [p, g, n] = self.edges[s][k];
        let mut rem = u;
        rem[k] -= 1;
        let gv = self.failure_bound(g, rem)?;
        let nv = if p < 1000 {
            self.failure_bound(n, rem)?
        } else {
            ZERO
        };
        Ok(weighted(p, gv, nv))
    }
    fn failure_actions(&mut self, s: usize, u: Units) -> Result<[Option<Interval>; 3]> {
        let mut actions = [None; 3];
        for k in 0..3 {
            if u[k] > 0 {
                actions[k] = Some(self.failure_action(s, u, k)?);
            }
        }
        Ok(actions)
    }
    pub(super) fn failure_bound(&mut self, s: usize, raw: Units) -> Result<Interval> {
        self.check()?;
        if s == TERMINAL {
            return Ok(ZERO);
        }
        let u = self.canonical(s, raw);
        if self.insufficient(s, u) {
            return Ok(ONE);
        }
        if self.certain(s, u) {
            return Ok(ZERO);
        }
        if let Some(v) = self.arena.as_ref().unwrap().get(false, s, u) {
            return Ok(v);
        }
        let v = minimum(&self.failure_actions(s, u)?);
        let cached = self.arena.as_mut().unwrap().put(false, s, u, v);
        // The label is an optional bounded stage. If its bound-cache admission
        // fails, return UNKNOWN instead of spending the remaining H56 budget
        // repeatedly expanding uncached bounds. The existing page/headroom
        // guard is unchanged; ordinary P/B/C solving keeps its prior fallback.
        if !cached && self.minimum_stage {
            return Err("minimum_wait_bound_cache_unavailable");
        }
        Ok(v)
    }
    fn primary_get(&mut self, s: usize, raw: Units) -> Result<Primary> {
        self.check()?;
        if s == TERMINAL {
            return Ok(Primary {
                p: BigUint::one(),
                exponent: 0,
                mask: 0,
            });
        }
        let u = self.canonical(s, raw);
        if self.insufficient(s, u) {
            return Ok(Primary {
                p: BigUint::zero(),
                exponent: 0,
                mask: 0,
            });
        }
        if self.certain(s, u) {
            return Ok(Primary {
                p: BigUint::one(),
                exponent: 0,
                mask: self.certain_mask(s, u),
            });
        }
        if let Some(v) = self.primary.get(&(s, u)) {
            return Ok(v.clone());
        }
        let swept=self.sweep.as_ref().and_then(|a|a.mask(s,u));
        let candidates=match swept {
            Some(m) if m&PROVED!=0 => (m&7)&(m&7).wrapping_neg(),
            Some(m)=>m,
            None=>possible(&self.failure_actions(s,u)?),
        };
        let exponent = u.iter().sum::<usize>().min(self.depth[s]);
        let mut best = BigUint::zero();
        let mut mask = 0;
        for k in 0..3 {
            if candidates & (1 << k) == 0 {
                continue;
            }
            self.transitions += 1;
            let [p, g, n] = self.edges[s][k];
            let mut rem = u;
            rem[k] -= 1;
            let (gp, ge) = self.primary_components(g, rem)?;
            let mut value = gp * &self.powers[exponent - 1 - ge] * p;
            if p < 1000 {
                let (np, ne) = self.primary_components(n, rem)?;
                value += np * &self.powers[exponent - 1 - ne] * (1000 - p);
            }
            if value > best {
                best = value;
                mask = 1 << k;
            } else if value == best && !best.is_zero() {
                mask |= 1 << k;
            }
        }
        if !best.is_zero() {if let Some(m)=swept.filter(|m|m&PROVED!=0) {mask=m&7;}}
        let result = Primary {
            p: best,
            exponent,
            mask,
        };
        // Primary is only a cache. Leave at least half the entry budget for
        // exact P/B/C proofs, including a slot for Current when max_memo=1.
        if self.primary.len()<self.max_memo/2 && self.memo.len()+self.primary.len()<self.max_memo {
            if self.primary.len()==self.primary.capacity() {
                self.primary.try_reserve(1).map_err(|_|"managed_payload_ceiling")?;
            }
            #[cfg(target_arch="wasm32")]
            if !allocation::can_admit((result.p.bits() as usize).div_ceil(8)+(2<<20)) {
                return Err("managed_payload_ceiling");
            }
            self.primary.insert((s, u), result.clone());
        }
        Ok(result)
    }
    fn primary_mask(&mut self, s: usize, u: Units) -> Result<u8> {
        if self.insufficient(s, u) {
            return Ok(0);
        }
        if self.certain(s, u) {
            return Ok(self.certain_mask(s, u));
        }
        let screened = self.screen_mask(s,u)?;
        if screened.count_ones()==1 {return Ok(screened);}
        let candidates = possible(&self.failure_actions(s, u)?);
        if candidates.count_ones() == 1 {
            Ok(candidates)
        } else {
            Ok(self.primary_get(s, u)?.mask)
        }
    }
    fn price_bound(&self, k: usize) -> Interval {
        self.price_bounds[k]
    }
    fn relaxed_cost_bound(&mut self, s: usize) -> Interval {
        if let Some(v) = self.relaxed_cost[s] { return v; }
        let r = self.relaxed[s].as_ref().unwrap();
        let cost = ratio(&self.burden(&r.value), &(&self.powers[r.value.exponent] * &self.guidance_scale));
        self.relaxed_cost[s] = Some(cost);
        cost
    }
    fn excess_edges(&mut self, s: usize) -> [Interval; 3] {
        let arena = self.arena.as_ref().unwrap();
        if let Some(Some(v)) = arena.excess_edges.get(s) { return *v; }
        let r = self.relaxed[s].as_ref().unwrap();
        let best = self.burden(&r.value);
        let d = &self.powers[r.value.exponent] * &self.guidance_scale;
        let edges = r.actions.each_ref().map(|a| ratio(&(self.burden(a) - &best), &d));
        let cache = &mut self.arena.as_mut().unwrap().excess_edges;
        if cache.is_empty() { cache.resize(TERMINAL, None); }
        cache[s] = Some(edges);
        edges
    }
    fn excess_bound(&mut self, s: usize, raw: Units) -> Result<Interval> {
        self.check()?;
        if s == TERMINAL { return Ok(ZERO); }
        let u = self.canonical(s, raw);
        let r = self.relaxed[s].as_ref().unwrap();
        if (0..3).all(|k| u[k] >= r.bound[k]) { return Ok(ZERO); }
        if let Some(v) = self.arena.as_ref().unwrap().get(true,s,u) { return Ok(v); }
        let v = minimum(&self.excess_actions(s,u)?);
        self.arena.as_mut().unwrap().put(true,s,u,v);
        Ok(v)
    }
    fn excess_actions(&mut self, s: usize, u: Units) -> Result<[Option<Interval>; 3]> {
        let edges = self.excess_edges(s);
        let mask = self.certain_mask(s,u);
        let order = self.relaxed[s].as_ref().unwrap().cost_order;
        let mut actions = [None;3];
        let mut upper = f64::INFINITY;
        for k in order {
            // At P=1 finite excess over unrestricted burden is nonnegative.
            // The exact immediate excess alone can strictly exclude a branch.
            if mask & (1<<k) == 0 || edges[k].lo > upper { continue; }
            let mut rem = u; rem[k] -= 1;
            let [p,g,n] = self.edges[s][k];
            let gv = self.excess_bound(g,rem)?;
            let nv = if p == 1000 || g == n { gv } else { self.excess_bound(n,rem)? };
            let child = weighted(p,gv,nv);
            let value = Interval { lo:down(edges[k].lo+child.lo), hi:up(edges[k].hi+child.hi) };
            actions[k] = Some(value);
            upper = upper.min(value.hi);
        }
        Ok(actions)
    }
    fn cost_action(&mut self, s: usize, u: Units, k: usize) -> Result<Interval> {
        let [p, g, n] = self.edges[s][k];
        let mut rem = u;
        rem[k] -= 1;
        let gv = self.cost_bound(g, rem)?;
        let nv = if p < 1000 {
            self.cost_bound(n, rem)?
        } else {
            ZERO
        };
        Ok(consume(weighted(p, gv, nv), self.price_bound(k)))
    }
    fn cost_actions(&mut self, s: usize, u: Units, mask: u8) -> Result<[Option<Interval>; 3]> {
        let mut actions = [None; 3];
        for k in 0..3 {
            if mask & (1 << k) != 0 {
                actions[k] = Some(self.cost_action(s, u, k)?);
            }
        }
        Ok(actions)
    }
    fn cost_bound(&mut self, s: usize, raw: Units) -> Result<Interval> {
        self.check()?;
        if s == TERMINAL {
            return Ok(ZERO);
        }
        let u = self.canonical(s, raw);
        if self.insufficient(s, u) {
            return Ok(ZERO);
        }
        // A certain slot stores excess; a noncertain slot stores total burden.
        if self.certain(s,u) {
            self.ensure_relaxed(s)?;
            let excess = self.excess_bound(s,u)?;
            let base = self.relaxed_cost_bound(s);
            return Ok(Interval { lo:down(base.lo+excess.lo), hi:up(base.hi+excess.hi) });
        }
        if let Some(v) = self.arena.as_ref().unwrap().get(true, s, u) {
            return Ok(v);
        }
        self.ensure_relaxed(s)?;
        let relaxed = self.relaxed[s].as_ref().unwrap();
        if (0..3).all(|k| u[k] >= relaxed.bound[k]) {
            return Ok(self.relaxed_cost_bound(s));
        }
        let mask = self.primary_mask(s, u)?;
        if mask == 0 {
            return Ok(ZERO);
        }
        let value = minimum(&self.cost_actions(s, u, mask)?);
        self.arena.as_mut().unwrap().put(true, s, u, value);
        Ok(value)
    }
    pub fn guided_candidates(&mut self, s: usize, u: Units) -> Result<u8> {
        if self.certain(s,u) { return Ok(possible(&self.excess_actions(s,u)?)); }
        let mask = self.primary_mask(s, u)?;
        // Cost cannot eliminate the only primary-optimal action.
        if mask.count_ones()<=1 {return Ok(mask);}
        Ok(possible(&self.cost_actions(s, u, mask)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dyadic_enclosures_contain_exact_rationals_including_subnormals() {
        for (n, d) in [
            (BigUint::from(1u32), BigUint::from(3u32)),
            (BigUint::from(1u32), BigUint::one() << 1100),
            (
                (BigUint::one() << 2100) + BigUint::from(17u32),
                BigUint::one() << 2096,
            ),
            (BigUint::one() << 1074, BigUint::one() << 1074),
        ] {
            let bounds = ratio(&n, &d);
            let exact = rational(&n, &d);
            assert!(Q::from_float(bounds.lo).unwrap() <= exact);
            assert!(Q::from_float(bounds.hi).unwrap() >= exact);
        }
    }
}
