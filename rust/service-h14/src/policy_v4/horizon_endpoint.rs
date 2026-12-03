use super::*;
#[path="horizon_boundary.rs"]
mod boundary;
#[path="horizon_closed_form.rs"]
mod closed;

pub(super) fn charge(b: &Budget, n: usize) -> Result<()> {
    b.work.set(b.work.get().checked_sub(n).ok_or("v4_transition_limit")?);
    admit(0)
}

pub(super) fn row(b: &Budget, bytes: usize) -> Result<()> {
    b.memo()?;
    admit(bytes)
}

type Key = (usize, Units);
// At 7/8 load: 36.5 MiB of buckets; growth admits the new allocation
// while the old one is still live. Retain f64 precision in the cache.
const FAST_MEMO_BLOCKS:usize = 524_288/8*7;

pub(super) struct FastHorizonEndpoint {
    pub edges: Vec<[Edge;3]>,
    caps: Vec<Units>,
    memo: HashMap<u64,[f64;8]>,
    cells:usize,
    b: SharedBudget,
}

impl FastHorizonEndpoint {
    pub fn new(b:SharedBudget) -> Result<Self> {
        charge(&b,6*TERMINAL)?;
        admit((TERMINAL+1)*(std::mem::size_of::<[Edge;3]>()+std::mem::size_of::<Units>()))?;
        let edges = canonical_edges();
        Ok(Self { caps:canonical_caps(&edges), edges, memo:HashMap::new(), cells:0, b })
    }
    pub fn memo_entries(&self) -> usize { self.cells }

    // On each reachable grade chain the worst edge is monotone in state:
    // normal XP advances up to the next boundary; a certain great replaces
    // it by that boundary throughout the final level (or throughout R for
    // yellow). R15 enters SR5, never SR0. Thus every realization of this
    // fixed kit sequence stays at least as advanced as its worst-edge path.
    pub fn is_deterministic_sure_win(&self,mut s:usize,x:Units) -> Result<bool> {
        let mut x:Units=from_fn(|k|x[k].min(self.caps[s][k]));
        let st=decode(s);
        let (level,exp)=if st.grade==0 {(5,0)} else {(st.level,st.exp)};
        // Even granting free R completion, each SR boundary yellow can
        // add at most 2000 XP beyond its normal 1000.
        let boundaries=(15-level).div_ceil(5);
        if 200*x[0]+500*x[1]+1000*x[2]+2000*x[2].min(boundaries)+exp < (15-level)*3000 {
            return Ok(false);
        }
        while s<TERMINAL {
            self.b.tick()?;
            if let Some(k)=(0..3).find(|&k|x[k]>0 && self.edges[s][k][0]==1000) {
                x[k]-=1;
                s=self.edges[s][k][1];
                continue;
            }
            let st=decode(s);
            let end=next_boundary(st.level);
            let reserve=if st.grade==0 {2} else {(15-st.level).div_ceil(5)};
            let free=[x[0],x[1],x[2].saturating_sub(reserve)];
            let Some(k)=free.iter().position(|&n|n!=0) else { return Ok(false); };
            // Repeated normal edges add linear XP until the last level
            // (recheck certain clears there) or until the boundary clips XP.
            let clearing=st.level==end-1;
            let target=if clearing {end} else {end-1};
            let needed=(target-st.level)*required_exp(st.grade)-st.exp;
            let n=free[k].min(needed.div_ceil(KIT_EXP[k]));
            let gain=n*KIT_EXP[k];
            x[k]-=n;
            s=if clearing && gain>=needed {self.edges[s][k][1]} else {s+gain/100};
        }
        Ok(true)
    }
    pub fn value(&mut self,s:usize,x:Units) -> Result<f64> {
        self.b.tick()?;
        self.residual(s,x)
    }
    fn residual(&mut self,s:usize,x:Units) -> Result<f64> {
        if s==TERMINAL { return Ok(1.); }
        if let Some(entry)=boundary::get(s,x) {
            self.b.tick()?;
            return Ok(match entry {boundary::Entry::Sure=>1.,boundary::Entry::Cell(v,_)=>v});
        }
        let x:Units = from_fn(|k|x[k].min(self.caps[s][k]));
        if x.iter().sum::<usize>()<min_positive_uses(s) { return Ok(0.); }
        if (0..3).any(|k|x[k]==self.caps[s][k]) { return Ok(1.); }
        if let Some(v)=closed::sr_tail(s,x,&self.edges[s]) {return Ok(v);}
        if s<450 && self.is_deterministic_sure_win(s,x)? { return Ok(1.); }
        let key=(s as u64)<<48 | (x[0] as u64/8)<<32 | (x[1] as u64)<<16 | x[2] as u64;
        let slot=x[0]%8;
        if let Some(v)=self.memo.get(&key) {
            if !v[slot].is_nan() { return Ok(v[slot]); }
        }
        let mut best=0_f64;
        for k in 0..3 {
            if x[k]>0 { best=best.max(self.transition(s,x,k)?); }
            if best==1. { break; }
        }
        if let Some(block)=self.memo.get_mut(&key) { block[slot]=best; }
        else {
            if self.memo.len()==FAST_MEMO_BLOCKS { return Err("horizon_fast_memo_limit"); }
            admit(64)?;
            if self.memo.len()==self.memo.capacity() {
                admit(64+2*(self.memo.len()+1).next_power_of_two()*73)?;
                self.memo.try_reserve(1).map_err(|_|"managed_payload_ceiling")?;
            }
            let mut block=[f64::NAN;8];
            block[slot]=best;
            self.memo.insert(key,block);
        }
        self.cells+=1;
        Ok(best)
    }
    pub fn forced_use(&mut self,s:usize,x:Units,k:usize) -> Result<f64> {
        if s==TERMINAL || k>=3 || x[k]==0 { return Err("illegal_horizon_use"); }
        self.transition(s,x,k)
    }
    fn transition(&mut self,s:usize,mut x:Units,k:usize) -> Result<f64> {
        self.b.tick()?;
        // At SR14 every legal order has the same success event: any great
        // roll, or sufficient total normal XP.
        if s>=570 { return self.residual(s,x); }
        x[k]-=1;
        let [p,g,n]=self.edges[s][k];
        let yes=self.residual(g,x)?;
        if p==1000 { return Ok(yes); }
        let no=self.residual(n,x)?;
        Ok((p as f64*yes+(1000-p) as f64*no)/1000.)
    }
    pub fn greedy(&mut self,s:usize,x:Units) -> Result<Option<usize>> {
        if let Some(boundary::Entry::Cell(_,pick))=boundary::get(s,x) {
            self.b.tick()?;
            return Ok(pick);
        }
        let mut best=0.;
        let mut pick=None;
        for k in 0..3 {
            if x[k]==0 { continue; }
            let v=self.forced_use(s,x,k)?;
            if v>best { best=v; pick=Some(k); }
            if s>=570 || best==1. { break; }
        }
        Ok(pick)
    }

    pub fn sure_for_actions(&self,s:usize,x:Units,acts:&[usize])->Result<bool> {
        let sure=|s,x| match boundary::get(s,x) {
            Some(entry)=>{self.b.tick()?;Ok(matches!(entry,boundary::Entry::Sure))}
            None=>self.is_deterministic_sure_win(s,x),
        };
        if !sure(s,x)? {return Ok(false);}
        for &a in &acts[1..] {
            let k=a-1;
            let [p,g,n]=self.edges[s][k];
            let mut left=x;
            left[k]-=1;
            // A winning sequence from the worst reachable edge also wins from the great edge.
            if !sure(if p==1000 {g} else {n},left)? {return Ok(false);}
        }
        Ok(true)
    }
}

pub(super) struct HorizonEndpoint {
    pub edges: Vec<[Edge; 3]>,
    caps: Vec<Units>,
    values: HashMap<Key, Q>,
    fronts: HashMap<Key, Rc<Vec<Units>>>,
    budget: SharedBudget,
}

fn le(x: Units, y: Units) -> bool {
    (0..3).all(|k| x[k] <= y[k])
}

impl HorizonEndpoint {
    pub fn new(budget: SharedBudget) -> Result<Self> {
        charge(&budget, 6 * TERMINAL)?;
        admit((TERMINAL + 1) * (std::mem::size_of::<[Edge; 3]>() + std::mem::size_of::<Units>()))?;
        let edges = canonical_edges();
        Ok(Self { caps: canonical_caps(&edges), edges, values: HashMap::new(),
            fronts: HashMap::new(), budget })
    }

    fn cap(&self, s: usize, x: Units) -> Units {
        from_fn(|k| x[k].min(self.caps[s][k]))
    }

    // The Pareto set restricted to the queried down-set is sufficient:
    // a minimal winner outside it cannot dominate the query.
    pub fn frontier(&mut self, s: usize, x: Units) -> Result<Rc<Vec<Units>>> {
        self.budget.tick()?;
        let x = self.cap(s, x);
        if let Some(f) = self.fronts.get(&(s,x)) { return Ok(f.clone()); }
        let mut f = Vec::new();
        if s == TERMINAL {
            f.push([0; 3]);
        } else if s >= 570 {
            let d = 3000 - decode(s).exp;
            if x[2] > 0 { f.push([0,0,1]); }
            for p in 0..=x[1].min(d.div_ceil(500)) {
                self.budget.tick()?;
                let b = d.saturating_sub(500*p).div_ceil(200);
                if b <= x[0] { f.push([b,p,0]); }
            }
        } else if x.iter().sum::<usize>() >= min_positive_uses(s) {
            for k in 0..3 {
                if x[k] == 0 { continue; }
                let mut left = x;
                left[k] -= 1;
                let [p,g,n] = self.edges[s][k];
                let a = self.frontier(g,left)?;
                if a.is_empty() { continue; }
                let b = if p == 1000 { Rc::new(vec![[0;3]]) } else { self.frontier(n,left)? };
                for u in a.iter() {
                    for v in b.iter() {
                        charge(&self.budget, 1+2*f.len())?;
                        let mut w = from_fn(|i| u[i].max(v[i]));
                        w[k] += 1;
                        if !f.iter().any(|&z| le(z,w)) {
                            f.retain(|&z| !le(w,z));
                            row(&self.budget, 2*std::mem::size_of::<Units>())?;
                            f.push(w);
                        }
                    }
                }
            }
        }
        row(&self.budget, 256)?;
        let f = Rc::new(f);
        self.fronts.insert((s,x), f.clone());
        Ok(f)
    }

    pub fn value(&mut self, s: usize, x: Units) -> Result<Q> {
        self.budget.tick()?;
        if s == TERMINAL { return Ok(Q::one()); }
        let x = self.cap(s,x);
        if x.iter().sum::<usize>() < min_positive_uses(s) { return Ok(Q::zero()); }
        if s >= 570 {
            let [b,p,y] = x;
            return Ok(if y > 0 || 200*b + 500*p >= 3000-decode(s).exp { Q::one() }
                else { Q::one()-rate(900).pow(b as i32)*rate(550).pow(p as i32) });
        }
        if let Some(v) = self.values.get(&(s,x)) { return Ok(v.clone()); }
        if !self.frontier(s,x)?.is_empty() { return Ok(Q::one()); }
        let mut best = Q::zero();
        for k in 0..3 {
            if x[k] != 0 { best = best.max(self.forced_use(s,x,k)?); }
        }
        row(&self.budget, 256 + (best.denom().bits() as usize)/4)?;
        self.values.insert((s,x), best.clone());
        Ok(best)
    }

    pub fn forced_use(&mut self, s: usize, mut x: Units, k: usize) -> Result<Q> {
        self.budget.tick()?;
        if s == TERMINAL || k >= 3 || x[k] == 0 { return Err("illegal_horizon_use"); }
        x[k] -= 1;
        let [p,g,n] = self.edges[s][k];
        let great = self.value(g,x)?;
        if p == 1000 { return Ok(great); }
        Ok(rate(p)*great + rate(1000-p)*self.value(n,x)?)
    }
}
