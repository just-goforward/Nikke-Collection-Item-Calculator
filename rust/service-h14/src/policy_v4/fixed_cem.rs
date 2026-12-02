use super::*;
use endpoint::{Endpoint,LIMIT,lengths};

pub(super) const BASE:[f64;15]=[0.,2.,0.1,0.,0.,0.,0.01,0.,0.,0.,0.,0.,8.,0.,0.];

pub(super) fn act(m:&ReactiveModel,o:&Observation,w:&[f64;15],v:&mut Endpoint)->Result<Action>{
    let f = m.remaining_supply(o);
    let raw:Triple = from_fn(|k| o.stock[k] as f64+f[k]);
    if raw.iter().any(|x| !x.is_finite() || *x>MAX_SAFE as f64 || *x>=usize::MAX as f64) {return Err(LIMIT);}
    let x = raw.map(|x| x as usize);
    v.ensure(m,o.sid,x)?;
    let state=decode(o.sid);
    let days=(m.deadline-m.at(o.received)) as f64/DAY;
    let mut high=w[7]*days/(1.+days)+w[8]*reference_log::ln_1p(f.iter().sum::<f64>()/10.);
    let mut best=Action::Wait;
    let base=v.val(o.sid,x);
    let progress=state.exp as f64/required_exp(state.grade) as f64;
    for k in 0..3 {
        let max=lengths(m,o,k);
        if max==0 {continue;}
        let p=m.edges[o.sid][k][0] as f64/1000.;
        let denom=10.+o.stock[k] as f64+f[k];
        let scarcity=10./denom;
        let z=w[0]+w[1]*p+w[2]*(o.stock[k] as f64/denom)+w[3]*p*state.grade as f64
            +w[4]*p*(state.level as f64/15.)+w[5]*p*progress;
        let target=1.+(max-1) as f64*(w[6]+w[9]*p+w[10]*scarcity+w[11]*progress).clamp(0.,1.);
        v.batch_static(m,o.sid,x,k,max,|n,q,_|{
            let score=z+w[12]*(q-base)*100.+w[13]*scarcity+w[14]*p*((5-state.level%5) as f64-progress)/5.
                -(n as f64-target).powi(2)/15.;
            if score>high {high=score;best=Action::Use(k,n);}
        })?;
    }
    Ok(best)
}
