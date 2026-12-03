//! Regenerate with `rustc --edition=2021 -O horizon_boundary_build.rs -o gen && ./gen > horizon_boundary.bin`.
#[cfg(not(test))]
#[path="../policy_game.rs"]
mod policy_game;
#[cfg(not(test))]
type Units=[usize;3];
#[cfg(not(test))]
type Edge=[usize;3];
#[cfg(not(test))]
const TERMINAL:usize=600;
#[cfg(test)]
use crate::{policy_game,Units,TERMINAL};
#[path="horizon_closed_form.rs"]
mod closed;
use policy_game::{canonical_edges,canonical_caps,encode,min_positive_uses};

#[derive(Default)]
struct Layer { p:usize, y:usize, offsets:Vec<u32>, values:Vec<f64> }
impl Layer {
    fn get(&self,[b,p,y]:Units)->Option<f64> {
        if p>=self.p || y>=self.y {return None;}
        let row=p*self.y+y;
        let start=self.offsets[row] as usize;
        (b<(self.offsets[row+1] as usize-start)).then(||self.values[start+b])
    }
}

pub fn generate()->Vec<u8> {
    let edges=canonical_edges();
    let caps=canonical_caps(&edges);
    let cuts=[encode(false,5,0),encode(false,10,0),encode(true,5,0)];
    let mut first=vec![TERMINAL;TERMINAL+1];
    for s in 0..TERMINAL {
        if first[s]==TERMINAL && !cuts.contains(&s) {continue;}
        for &[p,g,n] in &edges[s] {
            first[g]=first[g].min(s);
            if p!=1000 {first[n]=first[n].min(s);}
        }
    }
    let mut out=vec![0;4*(TERMINAL+1)];
    let mut layers:Vec<Layer>=(0..=TERMINAL).map(|_|Layer::default()).collect();
    for s in (0..TERMINAL).rev() {
        let save=cuts.contains(&s);
        if !save && first[s]==TERMINAL {continue;}
        let [nb,np,ny]=caps[s];
        let mut layer=Layer {p:np,y:ny,offsets:vec![0],values:Vec::new()};
        let mut picks=Vec::<u8>::new();
        for p in 0..np {for y in 0..ny {
            for b in 0..nb {
                let x=[b,p,y];
                let (mut best,mut pick)=(0_f64,0);
                let mut certain=false;
                for k in 0..3 {
                    if x[k]==0 {continue;}
                    let mut left=x;
                    left[k]-=1;
                    let [r,g,n]=edges[s][k];
                    let a=layers[g].get(left);
                    let z=if r==1000 {None} else {layers[n].get(left)};
                    // None denotes a proved win, never a rounded probability.
                    if a.is_none() && z.is_none() {certain=true;break;}
                    let v=if r==1000 {a.unwrap()} else {
                        (r as f64*a.unwrap_or(1.)+(1000-r) as f64*z.unwrap_or(1.))/1000.
                    };
                    if v>best {best=v;pick=k as u8+1;}
                }
                if certain {break;}
                if b+p+y>=min_positive_uses(s) {best=closed::sr_tail(s,x,&edges[s]).unwrap_or(best);}
                if save {
                    let slot=layer.values.len()%4;
                    if slot==0 {picks.push(0);}
                    *picks.last_mut().unwrap()|=pick<<(2*slot);
                }
                layer.values.push(best);
            }
            layer.offsets.push(layer.values.len().try_into().unwrap());
        }}
        if save {
            let pos=u32::try_from(out.len()).unwrap().to_le_bytes();
            out[4*s..4*s+4].copy_from_slice(&pos);
            for n in [np,ny,layer.values.len()] {out.extend(u32::try_from(n).unwrap().to_le_bytes());}
            for i in &layer.offsets {out.extend(i.to_le_bytes());}
            for v in &layer.values {out.extend(v.to_le_bytes());}
            out.extend(picks);
        }
        layers[s]=layer;
        for &[_,g,n] in &edges[s] {for t in [g,n] {
            if first[t]==s {layers[t]=Layer::default();}
        }}
    }
    out
}

#[cfg(not(test))]
fn main() {
    use std::io::Write;
    std::io::stdout().lock().write_all(&generate()).unwrap();
}
