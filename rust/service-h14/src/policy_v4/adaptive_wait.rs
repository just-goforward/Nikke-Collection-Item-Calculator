use super::*;

const WINDOW: Units = [300, 90, 60];
const MASS: u64 = 1 << 48;
const VALUE: i128 = 1 << 40;

// Keep the root stock intact. Only receipt windows can shrink to fit the shared
// table's transition budget; their missing probability is charged below.
fn window(m: &ReactiveModel, epochs: &[Epoch]) -> Result<Units> {
    let mut cap = [0; 3];
    for e in epochs {
        let mut peak = [0; 3];
        for x in e.laws.iter().flat_map(|law| &law.pieces) {
            for k in 0..3 {
                peak[k] = peak[k].max(x[k].min(WINDOW[k]));
            }
        }
        cap = from_fn(|k| WINDOW[k].min(cap[k] + peak[k]));
    }
    let stock = m.initial.stock;
    let states = TERMINAL - m.initial.sid;
    loop {
        let raw = add_stock(stock, cap)?;
        let d = raw.map(|x| x / 10 + 1);
        let vol = d.into_iter().fold(1usize, usize::saturating_mul);
        if vol.saturating_mul(states) <= m.budget.work.get() && vol.saturating_mul(states + 1) <= 4_194_304 {
            return Ok(cap);
        }
        let k = (0..3).filter(|&k| raw[k]/10 > stock[k]/10)
            .max_by_key(|&k| cap[k] * 1800 / WINDOW[k]).ok_or(endpoint::LIMIT)?;
        cap[k] -= raw[k] % 10 + 1;
    }
}

struct Marginal {
    dim: [usize; 2],
    used: [usize; 2],
    counts: Vec<f64>,
}

impl Marginal {
    fn new(p: usize, y: usize) -> Self {
        let mut counts = vec![0.; p*y];
        counts[0] = MASS as f64;
        Self { dim: [p,y], used: [1,1], counts }
    }

    fn convolve(&mut self, shifts: &[u64]) {
        let [p,y] = self.dim;
        let mut next = vec![0.; p*y];
        let mut used = [1,1];
        let mut terms = 0;
        let mut exact_shift = false;
        for (i, &q) in shifts.iter().enumerate().filter(|(_, q)| **q != 0) {
            let (dp, dy) = (i/y, i%y);
            let rows = self.used[0].min(p-dp);
            let cols = self.used[1].min(y-dy);
            used = [used[0].max(dp+rows), used[1].max(dy+cols)];
            terms += 1;
            exact_shift = q == MASS;
            let prob = q as f64 / MASS as f64;
            for row in 0..rows {
                let src = row*y;
                let dst = src+i;
                for (a, b) in next[dst..dst+cols].iter_mut().zip(&self.counts[src..src+cols]) {
                    *a += prob*b;
                }
            }
        }
        // Every positive product is >= 2^-48. A positive dot product of n
        // terms overestimates by at most (1+eps)^(n+1); deflate before flooring
        // to exactly representable dyadic counts. A certain shift is exact.
        if !exact_shift {
            let deflate = 1. - (terms + 2) as f64 * 2. * f64::EPSILON;
            for q in &mut next { *q = (*q * deflate).floor(); }
        }
        self.counts = next;
        self.used = used;
    }

    fn kits(&self, rem: [usize; 2]) -> (Vec<u64>, u64) {
        let [p,y] = self.dim;
        let cols = (y-1+rem[1])/10+1;
        let mut bins = vec![0; ((p-1+rem[0])/10+1)*cols];
        for (i,&q) in self.counts.iter().enumerate() {
            bins[(i/y+rem[0])/10*cols + (i%y+rem[1])/10] += q as u64;
        }
        let missing = MASS - bins.iter().sum::<u64>();
        bins[0] += missing;
        (bins,missing)
    }
}

fn marginals(epochs: &[Epoch], c: usize, cap: Units, stock: Units) -> (Vec<u64>, Vec<u64>, u64) {
    let mut blue = Marginal::new(cap[0]+1, 1);
    let mut py = Marginal::new(cap[1]+1, cap[2]+1);
    for e in epochs {
        let law = &e.laws[c];
        let mut b = vec![0; blue.counts.len()];
        let mut pair = vec![0; py.counts.len()];
        let mut prev_hi = 0;
        for (i, (&x, &cdf)) in law.pieces.iter().zip(&law.cdf).enumerate() {
            // The cached CDF is rounded from the exact rational prefix (not
            // accumulated in float). Difference its *outer* endpoints.
            let lo = if i+1 == law.cdf.len() { MASS } else {
                (cdf.next_down() * MASS as f64).floor() as u64
            };
            let q = lo.saturating_sub(prev_hi);
            prev_hi = ((cdf.next_up() * MASS as f64).ceil() as u64).min(MASS);
            if x[0] <= cap[0] { b[x[0]] += q; }
            if x[1] <= cap[1] && x[2] <= cap[2] { pair[x[1]*py.dim[1]+x[2]] += q; }
        }
        blue.convolve(&b);
        py.convolve(&pair);
    }
    let (b, mb) = blue.kits([stock[0]%10,0]);
    let (py, mp) = py.kits([stock[1]%10,stock[2]%10]);
    // Couple the completed marginals to the real pair by erasing missing
    // outcomes. The payoff in [0,1] changes only on the union of the erasures.
    (b, py, (mb+mp).min(MASS))
}

fn allocate(ds: impl Iterator<Item=(i64,u64)>, mut left: u64) -> i128 {
    let mut sum = 0;
    for (d,q) in ds {
        let take = left.min(q);
        sum += i128::from(d)*i128::from(take);
        left -= take;
        if left == 0 { break; }
    }
    sum
}

fn extremal(b: &[u64], py: &[u64], missing: u64, f: &[i64]) -> [i128; 2] {
    let base: i128 = py.iter().zip(f).map(|(&q,&z)| i128::from(q)*i128::from(z)).sum();
    let (mut lo, mut hi, mut tail) = (base,base,MASS);
    let mut ds = Vec::with_capacity(py.len());
    for h in 1..b.len() {
        tail -= b[h-1];
        if tail == 0 { break; }
        ds.clear();
        ds.extend(py.iter().enumerate().filter(|(_,q)| **q != 0)
            .map(|(j,&q)| (f[h*py.len()+j]-f[(h-1)*py.len()+j],q)));
        ds.sort_unstable_by_key(|&(d,_)| d);
        lo += allocate(ds.iter().copied(),tail);
        hi += allocate(ds.iter().rev().copied(),tail);
    }
    let err = i128::from(missing)*VALUE;
    let unit = i128::from(MASS);
    [(lo-err).max(0)/unit, ((hi+err+unit-1)/unit).min(VALUE)]
}

fn payoff_tables(m: &ReactiveModel, endpoint: &Endpoint, cap: Units) -> [Vec<i64>; 4] {
    let s = m.initial.sid;
    let x = m.initial.stock;
    let dim: Units = from_fn(|k| (cap[k]+x[k]%10)/10+1);
    let mut tables: [Vec<i64>; 4] = Default::default();
    for b in 0..dim[0] { for p in 0..dim[1] { for y in 0..dim[2] {
        let stock: Units = from_fn(|k| (x[k]/10+[b,p,y][k])*10);
        for (k, table) in tables.iter_mut().enumerate() {
            let f = if k == 3 { endpoint.val(s,stock) } else {
                if x[k] < 10 { continue; }
                let [r,g,n] = m.edges[s][k];
                let mut left = stock;
                left[k] -= 10;
                (r as f64*endpoint.val(g,left)+(1000-r) as f64*endpoint.val(n,left))/1000.
            };
            table.push((f.clamp(0.,1.)*VALUE as f64).round() as i64);
        }
    }}}
    tables
}

fn upper_float(q: Q) -> f64 {
    let f = number(&q);
    if Q::from_float(f).unwrap() < q { f.next_up() } else { f }
}

pub(super) fn bound(m: &ReactiveModel) -> Result<Json> {
    let x = m.initial.stock;
    if m.initial.sid == TERMINAL || x.iter().all(|&n| n < 10) {
        return Ok(json!({"applicable":false,"reason":"no_legal_kit"}));
    }
    let es = m.epochs();
    let es = &es[..es.partition_point(|e| e.at < m.deadline)];
    let Some(last) = es.last() else {
        return Ok(json!({"applicable":false,"reason":"no_future_epoch"}));
    };
    let cap = window(m,es)?;
    let mut endpoint = Endpoint::default();
    endpoint.ensure(m,m.initial.sid,add_stock(x,cap)?)?;
    let tables = payoff_tables(m,&endpoint,cap);
    let mut bounds = [[0i128; 2]; 4];
    let mut omitted = 0u128;
    let mut unused = MASS;
    for (c,prior) in m.supply.prior.exact.as_ref().unwrap().iter().enumerate() {
        let weight = ((prior.numer()<<48usize)/prior.denom()).to_u64().unwrap();
        if weight == 0 { continue; }
        unused -= weight;
        let (b,py,missing) = marginals(es,c,cap,x);
        omitted += u128::from(missing)*u128::from(weight);
        for (k,table) in tables.iter().enumerate().filter(|(_,t)| !t.is_empty()) {
            let v = extremal(&b,&py,missing,table);
            for i in 0..2 { bounds[k][i] += i128::from(weight)*v[i]; }
        }
    }
    omitted += u128::from(unused)*u128::from(MASS);
    for v in &mut bounds { v[1] += i128::from(unused)*VALUE; }
    let prob = |v: i128| v as f64 / (MASS as f64 * VALUE as f64);
    let denom = 34_560_000_000i64;
    let elapsed = es[0].at-m.as_of;
    let first = elapsed as f64/denom as f64;
    let last = (last.at-m.as_of) as f64/denom as f64;
    // Endpoint errors accumulate along at most 600 DAG edges (four rounded
    // operations/edge); quantizing the entire payoff costs <= 2^-41. Both
    // are pointwise errors, independent of the number of telescope layers.
    let allowance = 1e-9 + 16.*f64::EPSILON*(1.+last);
    let lw = prob(bounds[3][0])-last-allowance;
    let uw = prob(bounds[3][1])-first+allowance;
    let mut ln = f64::NEG_INFINITY;
    let mut un = f64::NEG_INFINITY;
    for k in (0..3).filter(|&k| x[k]>=10) {
        let [r,g,n] = m.edges[m.initial.sid][k];
        let survive = (r*usize::from(g!=TERMINAL)+(1000-r)*usize::from(n!=TERMINAL)) as f64/1000.;
        ln = ln.max(prob(bounds[k][0])-survive*last-allowance);
        un = un.max(prob(bounds[k][1])+allowance);
    }
    let first_up = upper_float(Q::new(elapsed.into(),denom.into()));
    let lo = (lw-un).next_down().max(-first_up);
    let hi = (uw-ln).next_up();
    let lambda = 1./400.;
    Ok(json!({
        "applicable":true,"method":"marginalExtremalV1","lw":lw,"un":un,"uw":uw,"ln":ln,
        "delta":{"lower":lo,"upper":hi},
        "mathematical":if lo>0. {"wait"} else if hi<=0. {"use_now"} else {"unresolved"},
        "practical":if lo>lambda {"wait"} else if hi < -lambda {"use_now"}
            else if lo >= -lambda && hi <= lambda {"within_tolerance"} else {"unresolved"},
        "actionable":if lo>lambda {"wait"} else if hi<=lambda {"no_material_wait"} else {"unresolved"},
        "roundingAllowance":allowance,"omittedMass":upper_float(Q::new(omitted.into(),(u128::from(MASS).pow(2)).into())),
        "endpointCells":endpoint.cells,"epochsUsed":es.len()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    type Rows = Vec<(Units,usize)>;
    type Tree = Vec<Vec<Rows>>;
    fn q(n: usize, d: usize) -> Q { Q::new(n.into(),d.into()) }
    fn problem(sid: usize, stock: Units, tree: &Tree) -> Json {
        let count = tree[0].len();
        let epochs: Vec<_> = tree.iter().enumerate().map(|(i,laws)| {
            let laws: Vec<_> = laws.iter().map(|rows| {
                let den = rows.iter().map(|r| r.1).sum();
                rows.iter().map(|(x,n)| json!({"pieces":x,"mass":wire(&q(*n,den))})).collect::<Vec<_>>()
            }).collect();
            json!({"at":(i+1)*86_400_000,"byCohort":laws})
        }).collect();
        json!({"sid":sid,"stock":stock,"asOf":0,"deadline":(epochs.len()+1)*86_400_000,
            "epochs":epochs,"prior":vec![wire(&q(1,count));count]})
    }
    fn command(req: Json) -> Json {
        handle_v4_command(serde_json::from_value(req).unwrap()).unwrap()
    }
    fn run(p: Json) -> Json { command(json!({"op":"adaptiveWaitBound","problem":p})) }

    // Enumerate observations, not cohort labels. Each branch recurses with
    // its Bayesian posterior; kit rolls reveal nothing about the cohort.
    struct Oracle<'a> { tree: &'a Tree, edges: Vec<[Edge;3]> }
    impl Oracle<'_> {
        fn wait(&self, e: usize, s: usize, x: Units, prior: &[Q]) -> Q {
            let mut obs = BTreeMap::<Units,Vec<Q>>::new();
            for (c,rows) in self.tree[e].iter().enumerate() {
                let den = rows.iter().map(|r| r.1).sum();
                for &(pieces,n) in rows {
                    obs.entry(pieces).or_insert_with(|| vec![Q::zero();prior.len()])[c] += &prior[c]*q(n,den);
                }
            }
            let mut j = -q(1,400);
            for (pieces,mut posterior) in obs {
                let p: Q = posterior.iter().sum();
                if p.is_zero() { continue; }
                posterior.iter_mut().for_each(|v| *v /= &p);
                j += p*self.best(e+1,s,from_fn(|k| x[k]+pieces[k]),&posterior);
            }
            j
        }
        fn now(&self, e: usize, s: usize, x: Units, prior: &[Q]) -> Option<Q> {
            (0..3).filter(|&k| x[k]>=10).map(|k| {
                let [r,g,n] = self.edges[s][k];
                let mut left = x;
                left[k] -= 10;
                let mut j = Q::zero();
                if r!=0 { j += q(r,1000)*self.best(e,g,left,prior); }
                if r!=1000 { j += q(1000-r,1000)*self.best(e,n,left,prior); }
                j
            }).max()
        }
        fn best(&self, e: usize, s: usize, x: Units, prior: &[Q]) -> Q {
            if s==TERMINAL { return Q::one(); }
            let mut j = self.now(e,s,x,prior).unwrap_or_default().max(Q::zero());
            if e<self.tree.len() { j = j.max(self.wait(e,s,x,prior)); }
            j
        }
    }
    fn rational(v: &Json) -> Q { Q::from_float(v.as_f64().unwrap()).unwrap() }
    fn encloses(a: &Json, w: &Q, n: &Q) {
        assert!(rational(&a["lw"]) <= *w && *w <= rational(&a["uw"]));
        assert!(rational(&a["ln"]) <= *n && *n <= rational(&a["un"]));
        let delta = w-n;
        assert!(rational(&a["delta"]["lower"]) <= delta && delta <= rational(&a["delta"]["upper"]));
    }

    #[test]
    fn online_bounds_enclose_exact_hidden_cohort_trees() {
        let tree = vec![
            vec![vec![([1,0,4],2),([0,4,0],1)], vec![([1,0,4],1),([0,4,0],3)]],
            vec![vec![([10,0,0],1),([0,6,0],1)], vec![([0,0,6],1)]],
        ];
        let dp = Oracle { tree: &tree, edges: canonical_edges() };
        for (s,x) in [(570,[19,6,10]),(598,[10,10,10]),(450,[0,16,6])] {
            let prior = [q(1,2),q(1,2)];
            encloses(&run(problem(s,x,&tree)), &dp.wait(0,s,x,&prior), &dp.now(0,s,x,&prior).unwrap());
        }
    }

    #[test]
    fn certain_terminal_roll_never_pays_a_future_toll() {
        let a = run(problem(599,[10,0,0],&vec![vec![vec![([0;3],1)]]]));
        assert!(a["ln"].as_f64().unwrap() > 1.-1e-8);
        encloses(&a,&q(399,400),&Q::one());
        assert_eq!(a["actionable"],"no_material_wait");
    }

    #[test]
    fn excluded_tail_is_charged_not_conditioned_away() {
        let tree = vec![vec![vec![([0;3],3),([301,0,0],1)]]];
        let a = run(problem(570,[10,0,0],&tree));
        // One blue attempt wins with probability 1/10. With 31 attempts
        // normal XP alone reaches SR15, for either first action.
        let success = q(3,4)*q(1,10)+q(1,4);
        let w = &success-q(1,400);
        let n = &success-q(9,10)*q(1,400);
        encloses(&a,&w,&n);
        assert!(rational(&a["lw"]) < w && w < rational(&a["uw"]));
        assert!(rational(&a["ln"]) < n && n < rational(&a["un"]));
        assert!(a["omittedMass"].as_f64().unwrap() >= 0.25);
    }

    #[test]
    fn inapplicable_roots_do_not_get_a_zero_value() {
        let mut p = problem(570,[9;3],&vec![vec![vec![([0;3],1)]]]);
        assert_eq!(run(p.clone()),json!({"applicable":false,"reason":"no_legal_kit"}));
        p["stock"] = json!([0,10,0]);
        p["deadline"] = p["epochs"][0]["at"].clone();
        assert_eq!(run(p),json!({"applicable":false,"reason":"no_future_epoch"}));
    }

    #[test]
    fn r14_yellow_waits_for_blue_across_ten_cached_epochs() {
        let mut tree = vec![vec![vec![([0;3],1)]];10];
        tree[0][0] = vec![([10,0,0],1)];
        let mut p = problem(148,[0,0,30],&tree);
        let inline = run(p.clone());
        command(json!({"op":"configureSupply","prior":p.as_object_mut().unwrap().remove("prior"),
            "epochs":p.as_object_mut().unwrap().remove("epochs")}));
        p["useCachedSupply"] = json!(true);
        assert_eq!(inline,run(p));
        assert_eq!(inline["epochsUsed"],10);
        assert_eq!(inline["practical"],"wait");
        assert_eq!(inline["actionable"],"wait");
        assert_eq!(inline["mathematical"],"wait");
    }
}
