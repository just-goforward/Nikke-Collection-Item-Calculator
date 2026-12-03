use super::*;
use super::horizon_boxes::{add, convolve, joint, point, Dist};
use super::horizon_endpoint::{charge, row};

const IDS: [&str; 2] = ["regular-box-v1","box-ii-v1"];

#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub(super) struct Input {
    #[serde(default)] laws: BTreeMap<String,LawInput>,
    #[serde(default)] epochs: Vec<EpochRefs>,
    prior: Option<Vec<WireQ>>,
}

#[derive(Deserialize)]
#[serde(tag="kind",rename_all="camelCase",rename_all_fields="camelCase")]
enum LawInput {
    #[serde(alias="builtinBox")] Builtin,
    Deterministic { pieces: Units },
    Finite { outcomes: Option<Vec<Net>>, outcomes_by_cohort: Option<Vec<Vec<Net>>> },
    RawDispatch { outcomes: Option<Vec<Raw>>, outcomes_by_cohort: Option<Vec<Vec<Raw>>> },
}

#[derive(Deserialize)]
struct Net { pieces: Units, mass: WireQ }
#[derive(Deserialize)]
struct Raw { raw: [usize;5], mass: WireQ }
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
struct Ref { law_id: String, count: usize }
#[derive(Deserialize)]
struct EpochRefs { at: i64, refs: Vec<Ref> }

#[derive(Clone,Copy)]
enum Atom { Net(Units), Raw([usize;5]) }
type Rows = Vec<(Atom,Q)>;
enum LawDef { Builtin, Shared(Rows), Cohorts(Vec<Rows>) }

pub(super) struct SupplyModel {
    laws: BTreeMap<String,LawDef>,
    epochs: BTreeMap<i64,Vec<Ref>>,
    prior: Vec<Q>,
}

fn mass(w: WireQ, b: &Budget) -> Result<Q> {
    let len = w.numerator.len().saturating_add(w.denominator.len());
    charge(b,len)?;
    admit(len.saturating_mul(4))?;
    let p = w.rational()?;
    if p < Q::zero() || p > Q::one() { return Err("invalid_horizon_probability"); }
    Ok(p)
}

fn laws<T>(single: Option<Vec<T>>, cohorts: Option<Vec<Vec<T>>>, count: usize, b: &Budget,
           atom: impl Fn(T)->(Atom,WireQ)) -> Result<LawDef> {
    let rows = |v:Vec<T>| -> Result<Rows> {
        let mut out = Rows::new();
        let mut sum = Q::zero();
        for item in v {
            let (a,w) = atom(item);
            let valid = match a { Atom::Net(x) => valid_stock(x), Atom::Raw(x) =>
                x.iter().all(|&v| v as u64 <= MAX_SAFE) };
            if !valid { return Err("invalid_horizon_law"); }
            let p = mass(w,b)?;
            if !p.is_zero() { row(b,256)?; sum += &p; out.push((a,p)); }
        }
        if sum != Q::one() { return Err("invalid_horizon_probability"); }
        Ok(out)
    };
    match (single,cohorts) {
        (Some(v),None) => Ok(LawDef::Shared(rows(v)?)),
        (None,Some(v)) if v.len()==count => Ok(LawDef::Cohorts(v.into_iter().map(rows).collect::<Result<_>>()?)),
        _ => Err("invalid_horizon_law"),
    }
}

impl SupplyModel {
    pub fn compile(input: Option<Input>, b: &Budget) -> Result<Rc<Self>> {
        let input = input.unwrap_or(Input { prior:None, laws:BTreeMap::new(), epochs:vec![] });
        let prior: Vec<_> = match input.prior {
            Some(v) => {
                charge(b,v.len())?;
                admit(v.len().saturating_mul(128))?;
                v.into_iter().map(|w| mass(w,b)).collect::<Result<_>>()?
            },
            None => vec![Q::one()],
        };
        if prior.iter().sum::<Q>() != Q::one() { return Err("invalid_horizon_prior"); }
        let mut dict = BTreeMap::new();
        for (id,def) in input.laws {
            row(b,256)?;
            let law = match def {
                LawInput::Builtin if IDS.contains(&id.as_str()) => LawDef::Builtin,
                LawInput::Deterministic { pieces } if valid_stock(pieces) =>
                    LawDef::Shared(vec![(Atom::Net(pieces),Q::one())]),
                LawInput::Finite { outcomes,outcomes_by_cohort } =>
                    laws(outcomes,outcomes_by_cohort,prior.len(),b,|v|(Atom::Net(v.pieces),v.mass))?,
                LawInput::RawDispatch { outcomes,outcomes_by_cohort } if !IDS.contains(&id.as_str()) =>
                    laws(outcomes,outcomes_by_cohort,prior.len(),b,|v|(Atom::Raw(v.raw),v.mass))?,
                _ => return Err("invalid_horizon_law"),
            };
            dict.insert(id,law);
        }
        let mut epochs = BTreeMap::<_,Vec<_>>::new();
        for e in input.epochs {
            if e.at.unsigned_abs() > MAX_SAFE { return Err("invalid_horizon_time"); }
            row(b,256)?;
            for r in &e.refs {
                b.tick()?;
                if !dict.contains_key(&r.law_id) && !IDS.contains(&r.law_id.as_str()) {
                    return Err("unknown_horizon_law");
                }
            }
            admit(e.refs.len().saturating_mul(128))?;
            epochs.entry(e.at).or_default().extend(e.refs);
        }
        Ok(Rc::new(Self { laws:dict, epochs, prior }))
    }

    fn builtin(&self,id:&str) -> bool {
        IDS.contains(&id) && matches!(self.laws.get(id),None|Some(LawDef::Builtin))
    }

    fn repeat(&self, id:&str, count:usize, c:usize, cap:usize, b:&Budget) -> Result<Dist> {
        let rows = match &self.laws[id] {
            LawDef::Cohorts(by) => &by[c],
            LawDef::Shared(v) => v,
            LawDef::Builtin => unreachable!(),
        };
        let mut base = Dist::new();
        for (a,p) in rows {
            match *a {
                Atom::Net(x) => add(&mut base,x,p.clone(),cap,b)?,
                Atom::Raw([x,y,z,r,n]) => {
                    for (v,q) in self.boxes(r,n,c,cap,b)? {
                        add(&mut base,add_stock([x,y,z],v)?,p*q,cap,b)?;
                    }
                }
            }
        }
        let mut out = point([0;3]);
        // Each repetition contributes probability digits even when support is capped.
        charge(b,count)?;
        for _ in 0..count { out = convolve(&out,&base,cap,b)?; }
        Ok(out)
    }

    pub fn boxes(&self, r:usize, n:usize, c:usize, cap:usize, b:&Budget) -> Result<Dist> {
        let counts = [r,n];
        let mut builtin = [0;2];
        for i in 0..2 { if self.builtin(IDS[i]) { builtin[i] = counts[i]; } }
        let mut d = joint(builtin[0],builtin[1],cap,b)?;
        for i in 0..2 {
            if counts[i] != builtin[i] {
                d = convolve(&d,&self.repeat(IDS[i],counts[i],c,cap,b)?,cap,b)?;
            }
        }
        Ok(d)
    }

    fn epoch(&self, refs:&[Ref], c:usize, cap:usize, b:&Budget) -> Result<Dist> {
        let mut box_counts = [0usize;2];
        let mut d = point([0;3]);
        for r in refs {
            b.tick()?;
            if let Some(i) = IDS.iter().position(|&id| id == r.law_id) {
                box_counts[i] = box_counts[i].checked_add(r.count).ok_or("stock_overflow")?;
            } else if r.count != 0 {
                d = convolve(&d,&self.repeat(&r.law_id,r.count,c,cap,b)?,cap,b)?;
            }
        }
        if box_counts != [0;2] {
            d = convolve(&d,&self.boxes(box_counts[0],box_counts[1],c,cap,b)?,cap,b)?;
        }
        Ok(d)
    }

    // Observations are historical net receipts already reflected in root stock.
    // Timestamps coinciding across sources constitute one observation.
    pub fn posterior(&self, as_of:i64, obs:&[Receipt], cap:usize, b:&Budget) -> Result<Vec<Q>> {
        let mut belief = self.prior.clone();
        let mut last = None;
        for o in obs {
            if o.at > as_of || last.is_some_and(|t| t >= o.at) { return Err("invalid_horizon_observation"); }
            last = Some(o.at);
            let refs = self.epochs.get(&o.at).ok_or("invalid_horizon_observation")?;
            for (c,w) in belief.iter_mut().enumerate() {
                let d = self.epoch(refs,c,cap,b)?;
                if d.values().sum::<Q>() != Q::one() { return Err("incomplete_horizon_likelihood"); }
                *w *= d.get(&o.pieces).cloned().unwrap_or_default();
            }
            let total:Q = belief.iter().sum();
            if total.is_zero() { return Err("receipt_outside_forecast_support"); }
            for w in &mut belief { *w /= &total; }
        }
        Ok(belief)
    }

    pub fn window(&self, as_of:i64, cutoff:i64, obs:&[Receipt], cap:usize, b:&Budget) -> Result<Window> {
        let belief=self.posterior(as_of,obs,cap,b)?;
        let mut epochs = Vec::new();
        for (&at,refs) in self.epochs.range((std::ops::Bound::Excluded(as_of),std::ops::Bound::Excluded(cutoff))) {
            charge(b,belief.len())?;
            admit(belief.len().saturating_mul(128))?;
            epochs.push((at,(0..belief.len()).map(|c| self.epoch(refs,c,cap,b)).collect::<Result<_>>()?));
        }
        Ok(Window { belief, epochs })
    }
}

pub(super) struct Window { pub belief: Vec<Q>, pub epochs: Vec<(i64,Vec<Dist>)> }

pub(super) struct Rng(pub u64);
impl Rng {
    pub fn next(&mut self) -> u64 {
        self.0=self.0.wrapping_add(0x9e3779b97f4a7c15);
        let mut z=self.0;
        z=(z^(z>>30)).wrapping_mul(0xbf58476d1ce4e5b9);
        z=(z^(z>>27)).wrapping_mul(0x94d049bb133111eb);
        z^(z>>31)
    }
    pub fn uniform(&mut self) -> f64 { (self.next()>>11) as f64 / (1_u64<<53) as f64 }
    pub fn below(&mut self,n:u64,b:&Budget) -> Result<u64> {
        let threshold=n.wrapping_neg()%n;
        loop {
            let v=self.next();
            if v>=threshold { return Ok(v%n); }
            b.tick()?;
        }
    }
}

enum Table { Certain(Atom), Cdf(Vec<(f64,Atom)>) }
enum Factor { Box(usize), Same(Table), By(Vec<Table>) }
pub(super) struct FastWindow {
    factors: Vec<Factor>,
    epochs: Vec<Vec<(usize,usize)>>,
    pub times: Vec<i64>,
    pub belief: Vec<Q>,
    cohort_cdf: Vec<f64>,
}

fn table(rows:&Rows,b:&Budget) -> Result<Table> {
    if rows.len()==1 { return Ok(Table::Certain(rows[0].0)); }
    charge(b,rows.len())?;
    admit(rows.len().saturating_mul(std::mem::size_of::<(f64,Atom)>()))?;
    let mut total=0.;
    let mut v:Vec<_>=rows.iter().map(|&(a,ref p)|{total+=number(p);(total,a)}).collect();
    for (p,_) in &mut v { *p/=total; }
    Ok(Table::Cdf(v))
}

impl SupplyModel {
    pub fn long_window(&self,as_of:i64,cutoff:i64) -> bool {
        self.epochs.range(as_of+1..cutoff).nth(8).is_some()
    }
    pub fn boxes_exceed(&self,as_of:i64,cutoff:i64,mut counts:[usize;2],cap:usize,b:&Budget) -> Result<bool> {
        for (_,refs) in self.epochs.range(as_of+1..cutoff) {
            for r in refs {
                b.tick()?;
                if let Some(i)=IDS.iter().position(|&id|id==r.law_id) {
                    counts[i]=counts[i].saturating_add(r.count);
                }
            }
        }
        for i in 0..2 { if !self.builtin(IDS[i]) { counts[i]=0; } }
        let [r,n]=counts;
        Ok((r.saturating_add(1) as u128)*(n.saturating_add(1) as u128)
            > (2*cap as u128)/(n.saturating_add(2) as u128))
    }

    pub fn fast_window(&self,as_of:i64,cutoff:i64,obs:&[Receipt],cap:usize,b:&Budget) -> Result<FastWindow> {
        let belief=self.posterior(as_of,obs,cap,b)?;
        charge(b,belief.len())?;
        admit(belief.len().saturating_mul(8))?;
        let mut sum=0.;
        let mut cohort_cdf:Vec<_>=belief.iter().map(|p|{sum+=number(p);sum}).collect();
        // Normalize every prefix, so trailing zero-posterior cohorts can
        // never receive a draw from a floating-point normalization residue.
        for p in &mut cohort_cdf { *p/=sum; }
        let mut ids=BTreeMap::from([(IDS[0],0),(IDS[1],1)]);
        let mut factors=vec![Factor::Box(0),Factor::Box(1)];
        for (id,l) in &self.laws {
            row(b,256)?;
            let f=match l {
                LawDef::Builtin => continue,
                LawDef::Shared(r) => Factor::Same(table(r,b)?),
                LawDef::Cohorts(rs) => {
                    admit(rs.len().saturating_mul(std::mem::size_of::<Table>()))?;
                    Factor::By(rs.iter().map(|r|table(r,b)).collect::<Result<_>>()?)
                },
            };
            if let Some(&i)=ids.get(id.as_str()) { factors[i]=f; }
            else { ids.insert(id.as_str(),factors.len()); factors.push(f); }
        }
        let mut epochs=Vec::new();
        let mut times=vec![as_of];
        for (&at,refs) in self.epochs.range(as_of+1..cutoff) {
            charge(b,1+refs.len())?;
            admit(128+refs.len().saturating_mul(2*std::mem::size_of::<usize>()))?;
            epochs.push(refs.iter().map(|r|(ids[r.law_id.as_str()],r.count)).collect());
            times.push(at);
        }
        times.push(cutoff);
        Ok(FastWindow { factors,epochs,times,belief,cohort_cdf })
    }

    pub fn mean_opened_kits(&self,x:Units,counts:[usize;2],prior:&[Q],b:&Budget) -> Result<Units> {
        let mut mean=x.map(piece_q);
        for (i,count) in counts.into_iter().enumerate().filter(|(_,n)|*n!=0) {
            let count=piece_q(count);
            if self.builtin(IDS[i]) {
                let (num,den)=if i==0 { ([12,1,0],5) } else { ([35,4,2],10) };
                for k in 0..3 { mean[k]+=&count*Q::new(num[k].into(),den.into()); }
            } else {
                for (c,pc) in prior.iter().enumerate() {
                    let rows=match &self.laws[IDS[i]] {
                        LawDef::Shared(r)=>r, LawDef::Cohorts(rs)=>&rs[c], _=>unreachable!(),
                    };
                    charge(b,rows.len())?;
                    for &(a,ref p) in rows {
                        let Atom::Net(v)=a else { unreachable!() };
                        for k in 0..3 { mean[k]+=&count*pc*p*piece_q(v[k]); }
                    }
                }
            }
        }
        let mut kits=[0;3];
        for (i,v) in mean.into_iter().enumerate() {
            kits[i]=(v/piece_q(10)).to_integer().to_usize().ok_or("stock_overflow")?;
        }
        Ok(kits)
    }
}

impl FastWindow {
    pub fn cohort(&self,rng:&mut Rng) -> usize {
        let u=rng.uniform();
        self.cohort_cdf.partition_point(|&v|v<=u)
    }
    fn atom(&self,a:Atom,count:usize,c:usize,rng:&mut Rng,b:&Budget,x:Units) -> Result<Units> {
        let (net,boxes)=match a {
            Atom::Net(v)=>(v,[0;2]),
            Atom::Raw([u,v,w,r,n])=>([u,v,w],[r,n]),
        };
        let mut gain=[0;3];
        for k in 0..3 { gain[k]=net[k].checked_mul(count).ok_or("stock_overflow")?; }
        let mut x=add_stock(x,gain)?;
        for (i,n) in boxes.into_iter().enumerate().filter(|(_,n)|*n!=0) {
            x=self.draw(i,n.checked_mul(count).ok_or("stock_overflow")?,c,rng,b,x)?;
        }
        Ok(x)
    }
    pub fn draw(&self,id:usize,count:usize,c:usize,rng:&mut Rng,b:&Budget,x:Units) -> Result<Units> {
        b.tick()?;
        let t=match &self.factors[id] {
            Factor::Box(i)=>{
                charge(b,count)?;
                let mut gain=[0;3];
                for _ in 0..count {
                    let (k,d)=if *i==0 {
                        if rng.below(5,b)?==0 {(1,1)} else {(0,3)}
                    } else { match rng.below(10,b)? { 0=>(2,2),1|2=>(1,2),_=>(0,5) } };
                    gain[k]+=d;
                }
                return add_stock(x,gain);
            },
            Factor::Same(t)=>t, Factor::By(ts)=>&ts[c],
        };
        match t {
            Table::Certain(a)=>self.atom(*a,count,c,rng,b,x),
            Table::Cdf(rows)=>{
                let mut x=x;
                for _ in 0..count {
                    charge(b,1+rows.len().ilog2() as usize)?;
                    let u=rng.uniform();
                    let i=rows.partition_point(|(p,_)|*p<=u);
                    x=self.atom(rows[i].1,1,c,rng,b,x)?;
                }
                Ok(x)
            },
        }
    }
    pub fn world(&self,mut x:Units,c:usize,rng:&mut Rng,b:&Budget,prefix:&mut Vec<Units>) -> Result<()> {
        prefix.clear();
        prefix.push(x);
        for refs in &self.epochs {
            b.tick()?;
            for &(id,count) in refs { x=self.draw(id,count,c,rng,b,x)?; }
            prefix.push(x);
        }
        prefix.push(x);
        Ok(())
    }
}

thread_local! { static CACHE: RefCell<Option<Rc<SupplyModel>>> = const { RefCell::new(None) }; }
pub(super) fn configure(input: Input, b:&Budget) -> Result<Json> {
    let supply = SupplyModel::compile(Some(input),b)?;
    CACHE.with(|c| c.replace(Some(supply)));
    Ok(json!({"configured":true}))
}
pub(super) fn clear() -> Json {
    CACHE.with(|c| c.replace(None));
    json!({"cleared":true})
}
pub(super) fn model(cached:bool, input:Option<Input>, b:&Budget) -> Result<Rc<SupplyModel>> {
    if !cached { return SupplyModel::compile(input,b); }
    if input.is_some() { return Err("ambiguous_horizon_supply"); }
    CACHE.with(|c| c.borrow().clone()).ok_or("horizon_supply_not_configured")
}
