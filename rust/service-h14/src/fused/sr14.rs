use super::*;

const DEN: u128 = 20u128.pow(15);

#[derive(Clone, Copy)]
struct Path {
    costs: [u128; 3],
    failure: u128,
    uses: [u8; 3],
    len: u8,
    lex: u32,
}

impl Path {
    const EMPTY: Self = Self { costs: [0;3], failure: DEN, uses:[0;3], len:0, lex:0 };

    fn push(mut self,k:usize)->Self {
        self.costs[k]+=10*self.failure;
        self.failure=match k {0=>self.failure/10*9, 1=>self.failure/20*11, _=>0};
        self.uses[k]+=1;
        self.lex|=(k as u32)<<(28-2*self.len);
        self.len+=1;
        self
    }
    fn first(self)->u8 {if self.len==0 {0} else {1<<(self.lex>>28)}}

    fn cell(self,mask:u8)->Cell {
        // DEN has 65 bits, so a scaled 53-bit significand plus its
        // remainder always fits u128. One seed rounding is covered by Errors.
        fn rounded(n:u128)->f64 {
            if n==0 {return 0.;}
            let mut e=DEN.leading_zeros() as i32-n.leading_zeros() as i32;
            if (n<<(-e).max(0))<(DEN<<e.max(0)) {e-=1;}
            let scaled=n<<(52-e);
            let (q,r)=(scaled/DEN,scaled%DEN);
            let sig=q+u128::from(2*r>DEN || (2*r==DEN && q&1!=0));
            f64::from_bits((((1022+e) as u64)<<52)+sig as u64)
        }
        let mut tag=READY|EXACT;
        if self.failure==0 {tag|=ONE;} else if self.failure==DEN {tag|=ZERO;}
        for k in 0..3 {if self.costs[k]%DEN==0 {tag|=8<<k;}}
        Cell{v:[rounded(DEN-self.failure),rounded(self.costs[0]),rounded(self.costs[1]),rounded(self.costs[2])],tag,mask}
    }

    fn value(self,mask:u8,exponent:usize)->Value {
        // Every positive path has <=15 rolls, each denominator dividing 20.
        // 150*DEN bounds each cost; only lifting to the public 1000 ladder
        // (or pricing below) can exceed u128.
        let divisor=20u128.pow(15-exponent as u32);
        let factor=50u128.pow(exponent as u32);
        let lift=|v:u128| {
            let n=v/divisor;
            n.checked_mul(factor).map_or_else(||BigUint::from(n)*factor,BigUint::from)
        };
        Value{p:lift(DEN-self.failure),c:self.costs.map(lift),mask,exponent}
    }
}

struct Ranked { path:Path, rank:usize }
pub(crate) struct Suffix { rows:[Vec<Ranked>;30], first:usize, prices:Option<[u128;3]> }
impl Suffix {
    pub(crate) fn new(edges:&[[Edge;3]],prices:&[BigUint;3])->Option<Self> {
        if !(570..600).all(|s|(0..3).all(|k|{
            let [p,g,n]=edges[s][k];
            p==[100,450,1000][k] && g==600 && (k==2 || n==(s+[2,5][k]).min(600))
        })) {return None;}
        // Swapping adjacent pre-final kits i,j changes expected burden by
        // survival*(w_i*q_j-w_j*q_i). Equal ratios minimize count by larger q.
        let first=usize::from(&prices[0]*450u32>=&prices[1]*100u32);
        let small=prices.iter().all(|p|p.bits()<=128).then(||prices.each_ref().map(|p|p.to_u128().unwrap()));
        Some(Self{rows:std::array::from_fn(|_|Vec::new()),first,prices:small})
    }

    fn populate(&mut self,r:usize,prices:&[BigUint;3])->Result<()> {
        let row=&mut self.rows[r-1];
        let step=[2,5,10];
        let a=self.first;
        let b=1-a;
        let mut plans=Vec::new();
        let count=(0..r).step_by(step[a]).map(|x|
            (x..r).step_by(step[b]).map(|p|1+usize::from(p+2>=r)+usize::from(p+5>=r)).sum::<usize>()
        ).sum::<usize>();
        #[cfg(target_arch="wasm32")]
        {
            let limbs=(prices.iter().map(|v|v.bits()).max().unwrap() as usize+130).div_ceil(32)*4;
            let bytes=count*(std::mem::size_of::<Ranked>()+std::mem::size_of::<(BigUint,u128,Path)>()+2*limbs);
            if !allocation::can_admit(bytes+4*limbs+(2<<20)) {return Err("managed_payload_ceiling");}
        }
        plans.try_reserve_exact(count).map_err(|_|"managed_payload_ceiling")?;
        row.try_reserve_exact(count).map_err(|_|"managed_payload_ceiling")?;
        let mut prefix=Path::EMPTY;
        for x in (0..r).step_by(step[a]) {
            let mut pre=prefix;
            for progress in (x..r).step_by(step[b]) {
                for k in 0..3 {
                    if k!=2 && progress+step[k]<r {continue;}
                    let mut path=pre.push(k); path.failure=0;
                    let small=self.prices.and_then(|w|(0..3).try_fold(0u128,|sum,j|sum.checked_add(path.costs[j].checked_mul(w[j])?)));
                    let cost=small.map_or_else(||(0..3).map(|j|&prices[j]*path.costs[j]).sum(), BigUint::from);
                    plans.push((cost,path.costs.iter().sum::<u128>(),path));
                }
                pre=pre.push(b);
            }
            prefix=prefix.push(a);
        }
        plans.sort_unstable_by(|a,b|a.0.cmp(&b.0).then(a.1.cmp(&b.1)).then(a.2.lex.cmp(&b.2.lex)));
        let mut rank=0;
        for (i,(cost,count,path)) in plans.iter().enumerate() {
            if i!=0 && (cost!=&plans[i-1].0 || count!=&plans[i-1].1) {rank=i;}
            row.push(Ranked{path:*path,rank});
        }
        Ok(())
    }

    fn select(&mut self,prices:&[BigUint;3],s:usize,u:Units)->Result<(Path,u8)> {
        let r=TERMINAL-s;
        let u=[u[0].min(r.div_ceil(2)),u[1].min(r.div_ceil(5)),u[2].min(1)];
        if u[2]==0 && u[0]*2+u[1]*5<r {
            let mut path=Path::EMPTY;
            for k in [self.first,1-self.first] {for _ in 0..u[k] {path=path.push(k);}}
            return Ok((path,path.first()));
        }
        if self.rows[r-1].is_empty() {self.populate(r,prices)?;}
        let mut best=None;
        let mut mask=0;
        for candidate in &self.rows[r-1] {
            if best.is_some_and(|(rank,_)|rank!=candidate.rank) {break;}
            if (0..3).all(|k|usize::from(candidate.path.uses[k])<=u[k]) {
                best.get_or_insert((candidate.rank,candidate.path));
                mask|=candidate.path.first();
            }
        }
        Ok((best.unwrap().1,mask))
    }

    pub(crate) fn solve(&mut self,prices:&[BigUint;3],s:usize,u:Units,exponent:usize)->Result<Value> {
        let (path,mask)=self.select(prices,s,u)?;
        Ok(path.value(mask,exponent))
    }

    pub(super) fn cell(&mut self,prices:&[BigUint;3],s:usize,u:Units)->Result<Cell> {
        let (path,mask)=self.select(prices,s,u)?;
        Ok(path.cell(mask))
    }
}
