use crate::policy_game::decode;
use crate::{Edge, Units};

pub(super) fn sr_tail(s:usize, x:Units, edges:&[Edge;3]) -> Option<f64> {
    if s<450 { return None; }
    let st=decode(s);
    let [b,p,y]=x;
    if s>=570 {
        return Some(if y>0 || 200*b+500*p>=3000-st.exp {1.}
            else {1.-0.9_f64.powi(b as i32)*0.55_f64.powi(p as i32)});
    }
    let xp=200*b+500*p+1000*y;
    // A reserved yellow clears SR14 once the other normal rolls reach it.
    if xp+st.exp+2000*usize::from(y>0)>=(15-st.level)*3000 {return Some(1.);}
    if xp+st.exp<3000 {
        let miss=(0..3).map(|k|((1000-edges[k][0]) as f64/1000.).powi(x[k] as i32)).product::<f64>();
        return Some(1.-miss);
    }
    None
}
