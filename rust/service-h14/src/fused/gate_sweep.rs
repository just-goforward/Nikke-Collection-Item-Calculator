use super::*;

const SIDE:usize=4;
const FACE:usize=SIDE*SIDE;
const CUBE:usize=FACE*SIDE;
const PAD:usize=SIDE+1;
const ROW:usize=PAD*PAD*PAD;
const STRIDE:[usize;3]=[PAD*PAD,PAD,1];
pub(super) const EQUAL:u8=8;

struct Tile { masks:Vec<u8>, centers:Vec<f64>, faces:[Vec<f64>;3] }
struct Row { sid:usize, edges:[Edge;3] }

// Stock decreases by exactly one coordinate on every edge. A tile needs
// only the three high faces of its predecessor tiles. Each face has one
// consumer, so its failure centers die as soon as that neighbor is built.
pub(super) struct Guide {
    rows:Vec<Row>, indices:[usize;601], tiles:Vec<Option<Tile>>, dims:Units,
    work:Vec<f64>, bytes:usize, saved:[Option<usize>;601], count_saved:usize,
}

impl Guide {
    pub(super) fn new(e:&Engine,sid:usize,max:Units,batch:&minimum_wait::Batch)->Option<Self> {
        if max.iter().any(|&n|n>e.depth[sid]) {return None;}
        let mut live=[false;601];live[sid]=true;
        for s in sid..TERMINAL {if live[s] {
            for (k,&[p,g,n]) in e.edges[s].iter().enumerate() {
                for t in [g,if p==1000 {g} else {n}] {
                    if (0..3).any(|j|e.caps[s][j]<e.caps[t][j]+usize::from(k==j)) {return None;}
                    live[t]=true;
                }
            }
        }}
        let mut indices=[0;601];
        let mut saved=[None;601];let mut count_saved=0;
        for s in std::iter::once(sid).chain(batch.path.iter().flat_map(|&(_,[_,g,n])|[g,n])) {
            if saved[s].is_none() && s!=TERMINAL {saved[s]=Some(count_saved);count_saved+=1;}
        }
        let mut rows=Vec::new();
        if !optional_reserve_exact(&mut rows,live.iter().filter(|&&b|b).count()) {return None;}
        rows.push(Row{sid:TERMINAL,edges:[[0;3];3]});
        for s in (sid..TERMINAL).rev() {if live[s] {
            indices[s]=rows.len();
            rows.push(Row{sid:s,edges:e.edges[s].map(|[p,g,n]|[p,indices[g],indices[n]])});
        }}
        // The volume sweep omits Engine's early insufficient-stock stop.
        // Use it only if that stop is implied by the positive graph paths.
        let mut shortest=[0;601];
        for row in &rows[1..] {
            shortest[row.sid]=e.edges[row.sid].iter().map(|&[m,g,n]|
                1+if m==1000 {shortest[g]} else {shortest[g].min(shortest[n])}
            ).min().unwrap();
            if e.insufficient(row.sid,[shortest[row.sid],0,0]) {return None;}
        }
        let dims=max.map(|n|n/SIDE+1);
        let count=dims.iter().try_fold(1usize,|a,&b|a.checked_mul(b))?;
        let bytes=count.checked_mul(std::mem::size_of::<Option<Tile>>())?.checked_add(rows.len()*ROW*8+rows.capacity()*std::mem::size_of::<Row>())?;
        if !Self::fits(bytes) {return None;}
        #[cfg(target_arch="wasm32")]
        if !allocation::can_admit(bytes+(16<<20)) {return None;}
        let mut tiles=Vec::new();let mut work=Vec::new();
        if !optional_reserve_exact(&mut tiles,count) || !optional_reserve_exact(&mut work,rows.len()*ROW) {return None;}
        tiles.resize_with(count,||None);work.resize(rows.len()*ROW,0.);
        Some(Self{rows,indices,tiles,dims,work,bytes,saved,count_saved})
    }
    fn fits(bytes:usize)->bool {bytes<=48<<20}
    fn index(&self,t:Units)->usize {(t[0]*self.dims[1]+t[1])*self.dims[2]+t[2]}
    pub(super) fn mask(&self,s:usize,u:Units)->Option<u8> {
        let t=u.map(|n|n/SIDE);
        let tile=self.tiles[self.index(t)].as_ref()?;
        Some(tile.masks[self.indices[s]*CUBE+(u[0]%SIDE*SIDE+u[1]%SIDE)*SIDE+u[2]%SIDE])
    }
    pub(super) fn center(&self,s:usize,u:Units)->Option<f64> {
        let row=self.saved[s]?;
        let tile=self.tiles[self.index(u.map(|n|n/SIDE))].as_ref()?;
        Some(tile.centers[row*CUBE+(u[0]%SIDE*SIDE+u[1]%SIDE)*SIDE+u[2]%SIDE])
    }
    pub(super) fn prepare(&mut self,e:&Engine,t:Units)->Result<bool> {
        let idx=self.index(t);
        if self.tiles[idx].is_some() {return Ok(true);}
        let mut prev=[None;3];
        for k in 0..3 {if t[k]>0 {
            let mut from=t;from[k]-=1;
            if !self.prepare(e,from)? {return Ok(false);}
            prev[k]=Some(self.index(from));
        }}
        if now()>=e.deadline {return Err("request_budget_exhausted");}
        let count=self.rows.len();
        let added=count*(CUBE+3*FACE*8)+self.count_saved*CUBE*8;
        if !Self::fits(self.bytes+added) {return Ok(false);}
        #[cfg(target_arch="wasm32")]
        if !allocation::can_admit(added+(16<<20)) {return Ok(false);}
        let mut masks=Vec::new();let mut centers=Vec::new();let mut faces:[Vec<f64>;3]=Default::default();
        if !optional_reserve_exact(&mut masks,count*CUBE) || !optional_reserve_exact(&mut centers,self.count_saved*CUBE) {return Ok(false);}
        centers.resize(self.count_saved*CUBE,0.);
        masks.resize(count*CUBE,0);
        for face in &mut faces {
            if !optional_reserve_exact(face,count*FACE) {return Ok(false);}
            face.resize(count*FACE,0.);
        }
        let incoming=std::array::from_fn::<_,3,_>(|k|prev[k].map(|i|&self.tiles[i].as_ref().unwrap().faces[k]));
        for (r,row) in self.rows.iter().enumerate() {
            if r%32==0 && now()>=e.deadline {return Err("request_budget_exhausted");}
            let (children,current)=self.work.split_at_mut(r*ROW);
            let current=&mut current[..ROW];
            for a in 0..SIDE {for b in 0..SIDE {
                let f=a*SIDE+b;
                let loc=[(a+1)*PAD+b+1,(a+1)*PAD*PAD+b+1,(a+1)*PAD*PAD+(b+1)*PAD];
                for k in 0..3 {current[loc[k]]=incoming[k].as_ref().map_or(f64::INFINITY,|v|v[r*FACE+f]);}
            }}
            if r==0 {continue;}
            let radius=(e.depth[row.sid]+1) as f64*(16.*f64::EPSILON);
            for b in 0..SIDE {for p in 0..SIDE {for y in 0..SIDE {
                let i=((b+1)*PAD+p+1)*PAD+y+1;
                let mut v=[0.;3];
                for k in 0..3 {
                    let [m,g,n]=row.edges[k];
                    let a=children[g*ROW+i-STRIDE[k]];
                    v[k]=if m==1000 || g==n {a} else {
                        (m as f64*a+(1000-m) as f64*children[n*ROW+i-STRIDE[k]])/1000.
                    };
                }
                let best=v[0].min(v[1]).min(v[2]);
                current[i]=if best.is_finite(){best}else{1.};
                let mut mask=0;
                if best.is_finite() {
                    // All arithmetic is positive; min is nonexpansive. This
                    // covers both actions' 4 roundings/edge and underflow.
                    let margin=radius*(best+f64::MIN_POSITIVE);
                    let end=up(best+margin);
                    let mut high=best;
                    for k in 0..3 {if v[k]<=end {mask|=1<<k;high=high.max(v[k]);}}
                    let exp=e.depth[row.sid].min((t[0]+t[1]+t[2])*SIDE+b+p+y);
                    if up(high-best+2.*margin)<e.quantum[exp] {mask|=EQUAL;}
                }
                masks[r*CUBE+(b*SIDE+p)*SIDE+y]=mask;
                if let Some(out)=self.saved[row.sid] {centers[out*CUBE+(b*SIDE+p)*SIDE+y]=current[i];}
                if b+1==SIDE {faces[0][r*FACE+p*SIDE+y]=current[i];}
                if p+1==SIDE {faces[1][r*FACE+b*SIDE+y]=current[i];}
                if y+1==SIDE {faces[2][r*FACE+b*SIDE+p]=current[i];}
            }}}
        }
        self.bytes+=added;
        for (k,i) in prev.into_iter().enumerate() {if let Some(i)=i {
            self.bytes-=std::mem::take(&mut self.tiles[i].as_mut().unwrap().faces[k]).capacity()*8;
        }}
        self.tiles[idx]=Some(Tile{masks,centers,faces});
        Ok(true)
    }
    pub(super) fn prepare_root(&mut self,e:&Engine,u:Units)->Result<bool> {
        self.prepare(e,u.map(|n|n/SIDE))
    }
}
