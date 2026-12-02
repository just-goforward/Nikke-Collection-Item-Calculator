use super::*;

pub(super) const LIMIT: &str = "endpoint_budget_exceeded";

#[derive(Default)]
pub(super) struct Endpoint {
    base_sid: usize,
    dims: Units,
    values: Vec<f64>,
    pub cells: u64,
    pub prefixes: u64,
}

impl Endpoint {
    pub fn ensure(&mut self, m: &ReactiveModel, min_sid: usize, raw: Units) -> Result<()> {
        let min_sid = min_sid.min(TERMINAL);
        let reset = self.dims != [0; 3] && min_sid < self.base_sid;
        let base = if self.dims == [0; 3] || reset { min_sid } else { self.base_sid };
        let old = if reset { [0; 3] } else { self.dims };
        let dims: Units = from_fn(|k| old[k].max(raw[k]/10+1));
        if !reset && dims == self.dims { return Ok(()); }
        let states = TERMINAL - base;
        let old_vol = old.into_iter().product::<usize>();
        let volume = dims.into_iter().try_fold(1usize, usize::checked_mul).ok_or(LIMIT)?;
        let cells = volume.checked_mul(states+1).filter(|&x| x <= 4_194_304).ok_or(LIMIT)?;
        let added = (volume - old_vol).checked_mul(states).ok_or(LIMIT)?;
        m.budget.work.set(m.budget.work.get().checked_sub(added).ok_or(LIMIT)?);
        admit(cells*8)?;
        let mut v = Vec::<f64>::new();
        v.try_reserve_exact(cells).map_err(|_| LIMIT)?;
        v.resize(cells, 0.);
        v[states*volume..].fill(1.);
        let (s0, s1) = (dims[1]*dims[2], dims[2]);
        if old_vol != 0 {
            let (os0, os1) = (old[1]*old[2], old[2]);
            for r in 0..states {
                let src_row = r*old_vol;
                let dst_row = r*volume;
                for b in 0..old[0] {
                    for p in 0..old[1] {
                        let src = src_row + b*os0 + p*os1;
                        let dst = dst_row + b*s0 + p*s1;
                        v[dst..dst+old[2]].copy_from_slice(&self.values[src..src+old[2]]);
                    }
                }
            }
        }
        for r in (0..states).rev() {
            let s = base + r;
            let [r0, g0, n0] = m.edges[s][0];
            let [r1, g1, n1] = m.edges[s][1];
            let [r2, g2, n2] = m.edges[s][2];
            let (g0, n0) = ((g0 - base)*volume, (n0 - base)*volume);
            let (g1, n1) = ((g1 - base)*volume, (n1 - base)*volume);
            let (g2, n2) = ((g2 - base)*volume, (n2 - base)*volume);
            let row = r*volume;
            for b in 0..dims[0] {
                let bo = b*s0;
                for p in 0..dims[1] {
                    let bpo = bo + p*s1;
                    let y0 = if b < old[0] && p < old[1] { old[2] } else { 0 };
                    for y in y0..dims[2] {
                        let i = bpo + y;
                        let mut best = 0.0f64;
                        if b > 0 {
                            let j = i - s0;
                            best = best.max((r0 as f64*v[g0+j]+(1000-r0) as f64*v[n0+j])*0.001);
                        }
                        if p > 0 {
                            let j = i - s1;
                            best = best.max((r1 as f64*v[g1+j]+(1000-r1) as f64*v[n1+j])*0.001);
                        }
                        if y > 0 {
                            let j = i - 1;
                            best = best.max((r2 as f64*v[g2+j]+(1000-r2) as f64*v[n2+j])*0.001);
                        }
                        v[row+i] = best;
                    }
                }
            }
        }
        self.base_sid = base;
        self.values = v;
        self.dims = dims;
        self.cells += ((volume - old_vol)*(states+1)) as u64;
        Ok(())
    }

    pub fn val(&self,s:usize,x:Units) -> f64 {
        self.values[(((s-self.base_sid)*self.dims[0]+x[0]/10)*self.dims[1]+x[1]/10)*self.dims[2]+x[2]/10]
    }

    pub fn batch_static(&mut self,m:&ReactiveModel,mut s:usize,mut x:Units,k:usize,max:usize,
        mut emit:impl FnMut(usize,f64,f64)) -> Result<()> {
        m.budget.work.set(m.budget.work.get().checked_sub(max).ok_or(LIMIT)?);
        let (mut z,mut mass,mut early) = (0.,1.,0.);
        for len in 1..=max {
            let [r,g,n] = m.edges[s][k];
            let p = r as f64*0.001;
            x[k] -= 10;
            z += mass*p*self.val(g,x);
            if g == TERMINAL { early += mass*p; }
            mass *= 1.-p;
            s = n;
            self.prefixes += 1;
            emit(len,z+mass*self.val(s,x),early+if s==TERMINAL {mass} else {0.});
            if mass==0. || s==TERMINAL { break; }
        }
        Ok(())
    }
}

pub(super) fn lengths(m:&ReactiveModel,o:&Observation,k:usize) -> usize {
    legal_batch_max(o.sid,o.stock,k).min(m.batch_limit).min(if m.edges[o.sid][k][0]==1000 {1} else {15})
}
