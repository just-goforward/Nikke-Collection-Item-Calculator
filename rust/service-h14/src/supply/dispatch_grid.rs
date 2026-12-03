use super::*;

type Meter = Option<super::super::spectral::Ledger>;

pub(super) fn denominator(classes: &[Class], tickets: &[usize], cohort: usize, ledger: &mut Meter, deadline: f64) -> Result<Option<BigInt>> {
    if ledger.is_none() || classes.is_empty() { return Ok(None); }
    source_charge(ledger,24+12*classes.len() as u64)?;
    let Some(total) = classes.iter().zip(tickets).try_fold(0u32, |n,(c,&t)| n.checked_add(c.weight.checked_mul(u32::try_from(t).ok()?)?)) else { return Ok(None); };
    let min = classes.iter().map(|c|c.weight).min().unwrap();
    let max = classes.iter().map(|c|c.weight).max().unwrap();
    if min == 0 { return Ok(None); }
    let boxes = classes.iter().try_fold(0usize, |n,c| Some(n.max(c.raw[3].checked_add(c.raw[4])?)));
    let Some(boxes) = boxes.and_then(|v|v.checked_mul(4)).filter(|&n|n<=2048/3) else { return Ok(None); };
    let mut round = BigInt::one();
    for j in 0..4 {
        source_charge(ledger,8)?;
        // A draw at fill size j divides by the initial ticket weight less
        // j removed tickets. The interval LCM includes every possible total.
        let mut lcm = BigInt::one();
        for t in total-j*max..=total-j*min {
            if now() >= deadline { return Err("request_budget_exhausted"); }
            let g = small_cross_gcd(&lcm,t,ledger)?;
            source_charge(ledger,2+3*lcm.bits().div_ceil(32))?;
            lcm *= t/g;
            if (lcm.bits()-1)*(cohort as u64+1) >= 2048 { return Ok(None); }
        }
        source_charge(ledger,3*round.bits().div_ceil(32)*lcm.bits().div_ceil(32)+1)?;
        round *= lcm;
        if (round.bits()-1)*(cohort as u64+1) >= 2048 { return Ok(None); }
    }
    // Every reroll visits each fill size at most once. Built-in box
    // probabilities have denominators dividing 10 per box.
    let mut grid = round.clone();
    for _ in 0..cohort {
        source_charge(ledger,3*grid.bits().div_ceil(32)*round.bits().div_ceil(32)+1)?;
        grid *= &round;
    }
    for _ in 0..boxes {
        source_charge(ledger,3*grid.bits().div_ceil(32)+1)?;
        grid *= 10u32;
        if grid.bits()>2048 { return Ok(None); }
    }
    Ok((grid.bits()<=2048).then_some(grid))
}

pub(super) fn add(a: &Q, b: &Q, fixed: bool, ledger: &mut Meter) -> Result<Q> {
    if !fixed { return source_add(a,b,ledger); }
    source_charge(ledger,1+a.numer().bits().max(b.numer().bits()).div_ceil(32))?;
    Ok(Q::from_integer(a.numer()+b.numer()))
}

pub(super) fn draw(mass: &Q, tickets: usize, total: usize, fixed: bool, ledger: &mut Meter) -> Result<Q> {
    if !fixed {
        let p = source_ratio(tickets.into(),total.into(),ledger)?;
        return source_multiply(mass,&p,ledger);
    }
    source_charge(ledger,4+6*mass.numer().bits().div_ceil(32))?;
    Ok(Q::from_integer(mass.numer()/total*tickets))
}

pub(super) fn boxes(mass: &Q, p: &Q, fixed: bool, ledger: &mut Meter) -> Result<Q> {
    if !fixed { return source_multiply(mass,p,ledger); }
    let limbs = mass.numer().bits().div_ceil(32);
    source_charge(ledger,4+6*limbs*(p.denom().bits()+p.numer().bits()).div_ceil(32))?;
    Ok(Q::from_integer((mass.numer()/p.denom())*p.numer()))
}
