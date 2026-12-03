use super::*;
use super::horizon_endpoint::{charge, row};

pub(super) type Dist = BTreeMap<Units,Q>;
pub(super) fn point(x: Units) -> Dist { BTreeMap::from([(x,Q::one())]) }

// Never renormalize a subdistribution. Its deficit is an upper bound on
// the probability of all discarded branches, including earlier factors.
pub(super) fn add<K: Ord>(map: &mut BTreeMap<K,Q>, k: K, mass: Q, cap: usize, b: &Budget) -> Result<()> {
    b.tick()?;
    if mass.is_zero() { return Ok(()); }
    if let Some(old) = map.get_mut(&k) {
        admit(128 + (old.denom().bits() + mass.denom().bits()) as usize)?;
        *old += mass;
    } else if map.len() < cap {
        row(b, 256 + (mass.denom().bits() as usize)/4)?;
        map.insert(k,mass);
    }
    Ok(())
}

pub(super) fn convolve(a: &Dist, d: &Dist, cap: usize, b: &Budget) -> Result<Dist> {
    let mut out = Dist::new();
    for (&x,p) in a {
        for (&y,q) in d {
            add(&mut out,add_stock(x,y)?,p*q,cap,b)?;
        }
    }
    Ok(out)
}

fn binomial(n: usize, yes: usize, total: usize) -> impl Iterator<Item=Q> {
    let no = total-yes;
    let mut p = Q::new(no.into(), total.into()).pow(n as i32);
    (0..=n).map(move |k| {
        let result = p.clone();
        if k != n {
            p *= Q::new((num_bigint::BigInt::from(n-k))*yes, (num_bigint::BigInt::from(k+1))*no);
        }
        result
    })
}

pub(super) fn joint(r: usize, n: usize, cap: usize, b: &Budget) -> Result<Dist> {
    let count = r.checked_add(n).ok_or("v4_transition_limit")?;
    charge(b,count)?;
    admit(count.saturating_mul(16))?;
    let mut out = Dist::new();
    'outer: for (j,pj) in binomial(r,1,5).enumerate() {
        for (m,pm) in binomial(n,3,10).enumerate() {
            for (l,pl) in binomial(m,1,3).enumerate() {
                if out.len() == cap {
                    // Round retained masses down onto a dyadic grid; both
                    // the unvisited tail and rounding go into the deficit.
                    let grid = piece_q(1 << 24);
                    charge(b,out.len())?;
                    for v in out.values_mut() {
                        *v = Q::from_integer((&*v*&grid).to_integer()) / &grid;
                    }
                    break 'outer;
                }
                let pieces = [3*(r-j)+5*(n-m), j+2*(m-l), 2*l];
                add(&mut out,pieces,&pj*&pm*pl,cap,b)?;
            }
        }
    }
    Ok(out)
}
