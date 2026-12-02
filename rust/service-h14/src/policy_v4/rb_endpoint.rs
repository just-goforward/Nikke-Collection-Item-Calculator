use super::*;
use endpoint::{Endpoint,LIMIT,lengths};

pub(super) fn act(m:&ReactiveModel,o:&Observation,opts:SaaOptions,v:&mut Endpoint) -> Result<(Action,usize)> {
    let t = o.received;
    let steps = m.epochs().len()-t;
    let nw = if steps==0 {1} else {opts.scenarios};
    let entries = nw.checked_mul(steps).ok_or(LIMIT)?;
    m.budget.work.set(m.budget.work.get().checked_sub(entries).ok_or(LIMIT)?);
    admit(entries.checked_mul(std::mem::size_of::<Units>()).ok_or(LIMIT)?)?;
    let mut tape = Vec::new();
    tape.try_reserve_exact(entries).map_err(|_| LIMIT)?;
    let mut hi = o.stock;
    let mut sum = 0.;
    let cdf:Vec<_> = o.belief.weights.iter().map(|w| {sum+=w;sum}).collect();
    for i in 0..nw {
        let u = draws(opts.seed,Stream::Planning,i);
        let c = category(&cdf,u(0,0));
        let mut x = o.stock;
        for e in t..m.epochs().len() {
            x = add_stock(x,m.epochs()[e].laws[c].sample(u(1,e))).map_err(|_| LIMIT)?;
            tape.push(x);
        }
        hi = from_fn(|k| hi[k].max(x[k]));
    }
    v.ensure(m,o.sid,hi)?;
    let mut best = (f64::NEG_INFINITY, Action::Wait,t);
    for d in 0..=steps {
        let delay = (m.at(t+d)-m.at(t)) as f64/DAY/400.;
        let n = if d==0 {1} else {nw};
        let mut wait = 0.;
        let mut sums = [[0.;15];3];
        for i in 0..n {
            let x = if d==0 {o.stock} else {tape[i*steps+d-1]};
            wait += v.val(o.sid,x)-delay;
            for k in 0..3 {
                v.batch_static(m,o.sid,x,k,lengths(m,o,k),|len,q,early| sums[k][len-1]+=q-delay*(1.-early))?;
            }
        }
        if d!=0 && wait/n as f64>best.0+1e-12 {best=(wait/n as f64,Action::Wait,t+d);}
        for k in 0..3 {
            for j in 0..lengths(m,o,k) {
                let q = sums[k][j]/n as f64;
                if q>best.0+1e-12 || ((q-best.0).abs()<=1e-12 && best.1==Action::Wait) {
                    best=(q,Action::Use(k,j+1),t+d);
                }
            }
        }
    }
    Ok((best.1,best.2))
}
