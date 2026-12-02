use super::*;

const fn least_primes()->([(u16,u8);1001],usize) {
    let mut factors=[(0,0);1001];let mut count=0;
    let mut p=2;
    while p<=1000 {
        if factors[p].0==0 {
            let mut j=p;
            while j<=1000 {if factors[j].0==0 {factors[j]=(p as u16,count as u8);}j+=p;}
            count+=1;
        }
        p+=1;
    }
    (factors,count)
}
const FACTORS:([(u16,u8);1001],usize)=least_primes();
type Powers=[i16;FACTORS.1];

#[derive(PartialEq)]
enum Tail { Zero, One, Optimal(usize,Units), Action(usize,Units,usize) }

impl Solver {
    fn failure_tail(&self,e:&Engine,mut s:usize,mut u:Units,mut k:usize,sign:i16,powers:&mut Powers)->Tail {
        loop {
            let [m,g,n]=e.edges[s][k];
            u[k]-=1;
            let (t,mut factor)=if m==1000 || g==n {(g,1000)}
                else if e.certain(g,u) {(n,1000-m)}
                else if e.certain(n,u) {(g,m)}
                else {u[k]+=1;return Tail::Action(s,u,k)};
            if factor!=1000 {
                powers[FACTORS.0[2].1 as usize]-=3*sign;powers[FACTORS.0[5].1 as usize]-=3*sign;
                while factor>1 {
                    let (prime,index)=FACTORS.0[factor];
                    powers[index as usize]+=sign;factor/=prime as usize;
                }
            }
            s=t;
            u=std::array::from_fn(|j|u[j].min(e.caps[t][j]));
            if s==TERMINAL || e.certain(s,u) {return Tail::Zero;}
            if e.insufficient(s,u) {return Tail::One;}
            let key=self.key(s,u);
            let Some(cell)=self.pages.get(&(key>>PAGE_SHIFT)).and_then(|p|p.get(key&(PAGE_SLOTS-1))) else {
                return Tail::Optimal(s,u)
            };
            if cell.tag&ZERO!=0 {return Tail::One;}
            if cell.tag&ONE!=0 {return Tail::Zero;}
            k=cell.mask.trailing_zeros() as usize;
        }
    }

    pub(super) fn same_failure(&self,e:&Engine,s:usize,u:Units,k:usize,j:usize)->bool {
        // F = product of rational edge weights times an identical unresolved
        // continuation. A missing page ends the proof, never guesses a policy.
        let mut powers=[0;FACTORS.1];
        let a=self.failure_tail(e,s,u,k,1,&mut powers);
        let b=self.failure_tail(e,s,u,j,-1,&mut powers);
        a==b && (a==Tail::Zero || powers.iter().all(|&v|v==0))
    }
}
