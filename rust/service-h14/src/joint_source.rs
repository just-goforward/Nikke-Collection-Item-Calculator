//! Request-owned, persistent-cohort spectral prior mixture (JQS2).
//! Exact physical atoms -> integer Q63 grid -> certified FFT -> floor fold.
use super::*;
use super::spectral::{self, Category, Complex, Ledger, HALF, RAW, SMALL, UNIT};
use num_traits::ToPrimitive;

const ALGORITHM: &str = "joint-spectral-mixture-v3";
const M: u64 = 1u64 << 63;
const MASS_SCALE: f64 = 1.0 / 9_223_372_036_854_775_808.0;
// Ordering hint only, NOT certificate authority or a native pruning budget.
// Every atom is still emitted; the host independently enforces its own bound.
// Changing this hint can change locality, never the emitted distribution.
const ADVISORY_ORDERING_HINT: f64 = 1e-6;
const SAFE: u64 = 9_007_199_254_740_991;
const ROWS: usize = 1_000_000;
const BYTES: usize = 160 * 1024 * 1024;
const CHUNK: usize = 32;
const NONE: u32 = u32::MAX;
// Stack FFT recursion, root/filter arrays, packet and JSON metadata coexist.
const SCRATCH: usize = 384 * 1024;
const PHYSICAL_SCRATCH: usize = 48 * 1024 * 1024;
type Pieces = [u64; 3];
type Atom = (Pieces, u64);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Begin {
    algorithm: String, source_identity: String, source_key: String, projection_key: String,
    sid: usize, stock: Pieces, windows: [[i64; 3]; 14],
    source_error_bounds: [f64; 14], host_performed_work: u64,
}
#[derive(Clone, Copy, Debug)]
struct Projected { units: [u32; 3], weight: u64 }
fn unwrap_units(index: usize, base: [i128;3], lo: Pieces, hi: Pieces, caps: Units) -> [u32;3] {
    let periodic = [index / 96, (index / 8) % 12, index % 8];
    std::array::from_fn(|k| {
        let unit = base[k] + (periodic[k] as i128 - base[k]).rem_euclid(UNIT[k] as i128);
        unit.max(lo[k] as i128).min(hi[k] as i128).min(caps[k] as i128) as u32
    })
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase { Date, Mixture, Rows, MixtureEnd, DateEnd, Ack, Done }
#[derive(Default)]
struct Work {
    ledger: Ledger, host: u64, live: usize, rows: usize,
    peak_rows: usize, peak_bytes: usize, transform_coeffs: usize, max_exact_rows: usize,
    coefficients_live: usize,
    #[cfg(test)] byte_limit: Option<usize>,
}
fn check(deadline: f64) -> Result<()> {
    if !deadline.is_finite() || now() >= deadline { Err("request_budget_exhausted") } else { Ok(()) }
}
fn add(a: usize, b: usize) -> Result<usize> { a.checked_add(b).ok_or("joint_source_memory_limit") }
fn bytes<T>(n: usize) -> Result<usize> { n.checked_mul(std::mem::size_of::<T>()).ok_or("joint_source_memory_limit") }
impl Work {
    fn host_debit(raw: u64) -> Self {
        let mut work = Self::default();
        work.host = raw;
        work.ledger.total = raw;
        work.ledger.scalar[Category::Physical as usize] = raw;
        work
    }
    fn admit(&mut self, extra: usize, rows: usize, deadline: f64) -> Result<()> {
        check(deadline)?;
        let live = add(add(self.live, extra)?, SCRATCH)?;
        let atoms = add(self.rows, rows)?;
        self.peak_bytes = self.peak_bytes.max(live);
        self.peak_rows = self.peak_rows.max(atoms);
        let limit = BYTES;
        #[cfg(test)] let limit = self.byte_limit.unwrap_or(limit);
        if live > limit || atoms > ROWS { return Err("joint_source_memory_limit"); }
        #[cfg(target_arch = "wasm32")]
        if !allocation::can_admit(add(extra, SCRATCH)?) { return Err("managed_payload_ceiling"); }
        Ok(())
    }
    fn vector<T>(&mut self, n: usize, atoms: bool, deadline: f64) -> Result<Vec<T>> {
        self.admit(bytes::<T>(n)?, if atoms { n } else { 0 }, deadline)?;
        let mut out = Vec::new();
        out.try_reserve_exact(n).map_err(|_| "joint_source_memory_limit")?;
        let backing = bytes::<T>(out.capacity())?;
        self.live = add(self.live, backing)?;
        if atoms { self.rows = add(self.rows, out.capacity())?; }
        self.admit(0, 0, deadline)?;
        Ok(out)
    }
    fn release<T>(&mut self, out: Vec<T>, atoms: usize) {
        self.live -= out.capacity() * std::mem::size_of::<T>();
        self.rows -= atoms;
        drop(out);
    }
    fn complex(&mut self, n: usize, deadline: f64) -> Result<Vec<Complex>> {
        let mut out = self.vector(n, false, deadline)?;
        out.resize(n, Complex::ZERO);
        self.coefficients_live = add(self.coefficients_live, out.capacity())?;
        // Includes fixed roots, dated filters and maximum FFT stack scratch.
        self.transform_coeffs = self.transform_coeffs.max(add(self.coefficients_live, 16_000)?);
        Ok(out)
    }
    fn release_complex(&mut self, out: Vec<Complex>) {
        self.coefficients_live -= out.capacity();
        self.release(out, 0);
    }
    fn power_steps(&mut self, builder: &spectral::PowerBuilder, deadline: f64) -> Result<Vec<spectral::PowerStep>> {
        if builder.steps().len() == 1 { return Ok(Vec::new()); }
        let mut steps = self.vector(builder.steps().len(), false, deadline)?;
        steps.extend_from_slice(builder.steps());
        Ok(steps)
    }
}
struct Law {
    counts: [usize; 14], atoms: Vec<Atom>, masses: [f64; 5], spectrum: Vec<Complex>,
    z_prefix: usize,
    powers: Vec<spectral::PowerStep>, power_result: usize, group: usize, first: bool,
}
struct Product {
    schedule: [usize; 14], powers: Vec<spectral::PowerStep>,
    outputs: [usize; 14], offset: usize,
}
struct BoxShape {
    ii: bool, counts: [usize;14], masses: [f64;3],
    table: Vec<Complex>, buckets: Vec<u8>, slots: [usize;14], stride: usize,
}
// A folded bin has <=1000 raw aliases per cohort. Four cohorts, both
// conjugates included, cost <=2*sqrt(2880)*4000*2^-46 after excess trimming.
const MODE_BITS: u8 = 46;
const MODE_BOUND: f64 = 1.0 / (1u64 << MODE_BITS) as f64;
const STOP_RESERVE: f64 = 1.0 / (1u64 << 27) as f64;
const BUCKET_BASE: u64 = (1023-36)*4;
const BUCKETS: usize = 145;

fn magnitude_bucket(value: Complex) -> usize {
    // The forward certificate has <=15 stages, each below 2^-45 in
    // absolute error on disjoint subprobability inputs. For |phi|<=1,
    // 2^-35 also encloses squared-norm rounding and the short filter/box
    // circuits. The final bucket conservatively uses the exact bound one.
    let square = value.re*value.re + value.im*value.im + 1.0/(1u64<<35) as f64;
    ((square.to_bits() >> 50).saturating_sub(BUCKET_BASE) as usize).min(BUCKETS-1)
}
const ONES: u64 = 0x0101_0101_0101_0101;
struct Decay([[u64;2];BUCKETS]);
impl Decay {
    fn new(counts: [usize;14], ledger: &mut Ledger) -> Result<Self> {
        let mut out = Self([[0;2];BUCKETS]);
        ledger.charge(Category::Powers, BUCKETS as u64 * (12 + 14*8))?;
        for (i, row) in out.0[..BUCKETS-1].iter_mut().enumerate() {
            let mut p = f64::from_bits((BUCKET_BASE + i as u64 + 1)<<50);
            for _ in 0..4 { p = (p*p).next_up(); }
            // p >= |phi|^32; round attenuation DOWN to whole 1/32 bits.
            let bits = (1022usize).saturating_sub((p.to_bits()>>52) as usize);
            for (d,n) in counts.into_iter().enumerate() {
                row[d/8] |= ((bits.saturating_mul(n)/32).min(MODE_BITS as usize) as u64) << (8*(d%8));
            }
        }
        Ok(out)
    }
}
fn stop_day(anchor: [u64;2], bias: [u64;2], until: usize) -> usize {
    // Three attenuation lanes <=46 each plus bias <=82+32; no byte carries.
    for i in 0..2 {
        let mask = (anchor[i]+bias[i]) & (128*ONES);
        if mask != 0 { return until.min(i*8 + mask.trailing_zeros() as usize/8); }
    }
    until
}
fn omitted_l1(square_sum: u64) -> f64 {
    // <=2880*4000^2 < 2^53: integer alias sums and their squares are exact.
    if square_sum == 0 { 0.0 } else { (square_sum as f64).sqrt().next_up()*MODE_BOUND }
}
fn accumulate_omissions(starts: &[[u16;14]], omitted: &mut [f64;14], ledger: &mut Ledger) -> Result<()> {
    ledger.charge(Category::Fold,(starts.len()*14*3+14*6) as u64)?;
    // Raw aliases in a folded bin can add coherently. Parseval for the
    // 1/SMALL inverse and Cauchy-Schwarz cancel the two sqrt(SMALL)
    // factors. Independently unwrapped grids need the triangle inequality.
    let mut squares = [0u64;14];
    for counts in starts {
        let mut aliases = 0u64;
        for (d,&new) in counts.iter().enumerate() {
            aliases += u64::from(new);
            squares[d] += aliases*aliases;
        }
    }
    for (bound,n) in omitted.iter_mut().zip(squares) {
        if n!=0 {
            *bound = (*bound+omitted_l1(n)).next_up();
            if !(2.0 * *bound <= STOP_RESERVE) { return Err("joint_source_contract"); }
        }
    }
    Ok(())
}
struct BoardSpectrum {
    plan: spectral::PlanePlan, offsets: Vec<usize>, lines: Vec<Complex>, width: usize, plane: Vec<Complex>, prior: f64,
}
impl BoxShape {
    fn compile(&mut self, roots: &[Complex], residues: &[[u64;3];14], work: &mut Work, deadline: f64) -> Result<()> {
        let deltas: [usize;14] = std::array::from_fn(|d| self.counts[d] -
            (0..d).rev().find(|&p| residues[p] == residues[d]).map_or(0, |p| self.counts[p]));
        let mut builder = spectral::PowerBuilder::new();
        builder.compile(&deltas,&mut work.ledger,|| check(deadline))?;
        let mut values = work.complex(builder.steps().len(),deadline)?;
        let mut unique = [0;14];
        for (d,&n) in deltas.iter().enumerate() {
            if n == 0 { continue; }
            let slot = unique[..self.stride].iter().position(|&j| deltas[j] == n).unwrap_or(self.stride);
            self.slots[d] = slot;
            if slot == self.stride { unique[slot] = d; self.stride += 1; }
        }
        let keys = if self.ii {7200} else {600};
        self.table = work.complex(keys*self.stride,deadline)?;
        self.buckets = work.vector(keys,false,deadline)?;
        let [a,b,c] = self.masses;
        for key in 0..keys {
            if key%64 == 0 { check(deadline)?; }
            work.ledger.charge(Category::Forward, if self.ii { 14 } else { 4 })?;
            let r = roots[if self.ii { (key/120)*10 } else {key}];
            let mut phi = Complex { re:a+b*r.re, im:b*r.im };
            if self.ii {
                let s = roots[(key%120)*5];
                phi.re += c*s.re; phi.im += c*s.im;
            }
            work.ledger.charge(Category::Powers, 9+(6*(builder.steps().len()-1)) as u64)?;
            self.buckets.push(magnitude_bucket(phi) as u8);
            spectral::evaluate_prepaid(builder.steps(),phi,&mut values);
            for (slot,&d) in unique[..self.stride].iter().enumerate() { self.table[key*self.stride+slot] = values[builder.outputs[d]]; }
        }
        work.release_complex(values);
        Ok(())
    }
}
struct CohortGrid { cells: Vec<Complex>, low: [Pieces;14], high: [Pieces;14] }
struct Request {
    supply: supply::Supply, stock: Pieces, caps: Units, windows: [[i64; 3]; 14],
    minima: [Pieces; 14], maxima: [Pieces; 14],
    spectra: Vec<Complex>, points: Vec<Projected>, exact: [Vec<Projected>;14], projected: Vec<Projected>,
    deadline: f64, row_limit: usize, day: usize, offset: usize, last_acked: usize,
    phase: Phase, prepared: bool, point_only: bool, work: Work,
    small_roots: [[Complex;30];3], grids: Vec<CohortGrid>, stop_enabled: bool, omitted: [f64;14],
}
impl Request {
    fn new(mut supply: supply::Supply, input: Begin, caps: Units, deadline: f64, row_limit: usize, work: &mut Work) -> Result<Self> {
        check(deadline)?;
        let expected = match supply.model.snapshot_version.as_str() {
            "certified-daily-v1" | "certified-daily-v5" => 3,
            "certified-daily-v2" | "certified-daily-v3" | "certified-daily-v4" => 4,
            _ => return Err("joint_source_contract"),
        };
        if supply.priors.len() != expected || input.stock.iter().any(|&n| n > SAFE) ||
            supply.model.events.iter().any(|e| !(1..=14).contains(&e.day)) ||
            supply.model.events.windows(2).any(|w| w[0].day > w[1].day) ||
            input.source_error_bounds.iter().any(|e| !e.is_finite() || *e < 0.0 || *e > 2.0) {
            return Err("joint_source_contract");
        }
        for window in input.windows {
            for k in 0..3 {
                if window[k].unsigned_abs() > SAFE || (i128::from(window[k]) + i128::from(input.stock[k])) % 10 != 0 {
                    return Err("joint_source_contract");
                }
            }
        }
        // The caller owns the ledger until construction succeeds. Admission
        // errors must retain native debits and refused peaks in that owner.
        if work.host != input.host_performed_work { return Err("joint_source_contract"); }
        work.ledger.charge(Category::Physical, 0)?;
        supply.clear_source_memos();
        let (model_bytes, model_rows) = supply.source_model_footprint()?;
        work.ledger.charge(Category::Physical, (model_bytes / 4 + 256) as u64)?;
        work.live = add(model_bytes, std::mem::size_of::<Self>())?;
        work.rows = model_rows;
        work.admit(0, 0, deadline)?;
        Ok(Self { supply, stock: input.stock, caps, windows: input.windows,
            minima: [[SAFE; 3]; 14], maxima: [[0; 3]; 14], spectra: Vec::new(), points: Vec::new(), exact: Default::default(), projected: Vec::new(),
            deadline, row_limit, day: 1, offset: 0, last_acked: 0, phase: Phase::Date, prepared: false,
            small_roots: [[Complex::ZERO;30];3], grids: Vec::new(), omitted: [0.0;14],
            stop_enabled: input.source_error_bounds.iter().all(|&b| b >= STOP_RESERVE),
            point_only: true, work: std::mem::take(work) })
    }
    fn admit_prior(&mut self, cohort: usize) -> Result<()> {
        let prior = &self.supply.priors[cohort];
        self.work.ledger.charge(Category::Conversion, 6)?;
        let bits = prior.numer().bits().checked_add(prior.denom().bits()).ok_or("joint_source_integer_limit")?;
        let bytes = usize::try_from(bits.div_ceil(8)).map_err(|_| "joint_source_integer_limit")?;
        let scratch = bytes.checked_mul(8).and_then(|n| n.checked_add(8192)).ok_or("joint_source_integer_limit")?;
        if scratch > 64 * 1024 * 1024 { return Err("joint_source_integer_limit"); }
        self.work.admit(scratch, 0, self.deadline)
    }
    fn physical(&mut self, id: &str, cohort: usize) -> Result<(Vec<Atom>, Pieces, Pieces)> {
        self.supply.clear_source_memos();
        let physical_rows = self.supply.source_physical_rows(id)?;
        self.work.ledger.charge(Category::Physical, (physical_rows / 4 + id.len() + 64) as u64)?;
        self.work.admit(PHYSICAL_SCRATCH, physical_rows, self.deadline)?;
        // Source mode charges physical enumeration into the SAME ledger, even
        // on error, and admits its exact-integer/cache scratch before allocation.
        self.supply.source_start(std::mem::take(&mut self.work.ledger));
        let result = self.supply.law(&supply::LawRef { law_id: id.to_owned(), count: 1 }, cohort);
        self.work.ledger = self.supply.source_finish();
        #[cfg(target_arch = "wasm32")]
        { self.work.peak_bytes = self.work.peak_bytes.max(allocation::certified_heap_peak()); }
        let law = result?;
        if law.len() > self.row_limit { return Err("certified_supply_support_limit"); }
        self.work.max_exact_rows = self.work.max_exact_rows.max(law.len());
        let cache = self.supply.source_cache_bytes()?;
        let cache_rows = self.supply.source_cache_rows()?;
        self.work.live = add(self.work.live, cache)?;
        self.work.rows = add(self.work.rows, cache_rows)?;
        self.work.admit(0, 0, self.deadline)?;
        let mut atoms = self.work.vector::<Atom>(law.len(), true, self.deadline)?;
        let mut lo = [SAFE; 3];
        let mut hi = [0; 3];
        let mut total = 0u64;
        let mut integers = 0usize;
        for row in law.iter() {
            check(self.deadline)?;
            self.work.ledger.charge(Category::Physical, 16)?;
            if row.mass.numer().bits() > 2048 || row.mass.denom().bits() > 2048 {
                return Err("joint_source_integer_limit");
            }
            integers = add(integers, 128 + ((row.mass.numer().bits() + row.mass.denom().bits()).div_ceil(8) as usize))?;
            if integers > 64 * 1024 * 1024 { return Err("joint_source_integer_limit"); }
            if row.mass.numer().sign() != num_bigint::Sign::Plus || row.mass.numer() > row.mass.denom() { return Err("joint_source_contract"); }
            for k in 0..3 {
                if row.pieces[k] > SAFE { return Err("certified_law_raw_pieces_invalid"); }
                lo[k] = lo[k].min(row.pieces[k]); hi[k] = hi[k].max(row.pieces[k]);
            }
            let weight = ((row.mass.numer() << 63usize) / row.mass.denom()).to_u64().ok_or("joint_source_contract")?;
            total = total.checked_add(weight).filter(|&n| n <= M).ok_or("joint_source_contract")?;
            atoms.push((row.pieces, weight));
        }
        drop(law);
        self.supply.clear_source_memos();
        self.work.live -= cache;
        self.work.rows -= cache_rows;
        if atoms.is_empty() { return Err("joint_source_contract"); }
        Ok((atoms, lo, hi))
    }
    /// Universally saturated axes may be marginalized exactly. Use only
    /// guaranteed nonnegative gain: deterministic references are resolved
    /// through the REAL law path in every positive-prior cohort, so finite
    /// overrides (including stochastic ones) cannot forge a lower bound.
    fn marginal_stops(&mut self, ids: &[(usize, usize)]) -> Result<[usize; 3]> {
        let mut lower = [[0u64; 3]; 14];
        for &(event, reference) in ids {
            check(self.deadline)?;
            self.work.ledger.charge(Category::Physical, 1)?;
            let id = &self.supply.model.events[event].refs[reference].law_id;
            if !id.starts_with("deterministic:") { continue; }
            self.work.admit(id.len().checked_mul(3).ok_or("joint_source_memory_limit")?, 0, self.deadline)?;
            let id = id.clone();
            let mut minimum = [SAFE; 3];
            for cohort in 0..self.supply.priors.len() {
                if self.supply.priors[cohort].is_zero() { continue; }
                let (atoms, lo, _) = self.physical(&id, cohort)?;
                self.work.ledger.charge(Category::Physical, 3)?;
                for k in 0..3 { minimum[k] = minimum[k].min(lo[k]); }
                let capacity = atoms.capacity();
                self.work.release(atoms, capacity);
            }
            for event in &self.supply.model.events {
                check(self.deadline)?;
                for reference in &event.refs {
                    self.work.ledger.charge(Category::Physical, 1)?;
                    if reference.law_id != id { continue; }
                    for total in &mut lower[event.day-1..] {
                        self.work.ledger.charge(Category::Physical, 6)?;
                        *total = checked_scaled(*total, minimum, reference.count)?;
                    }
                }
            }
        }
        let mut stops = [14usize; 3];
        for (day, gain) in lower.into_iter().enumerate() {
            self.work.ledger.charge(Category::Physical, 12)?;
            let absolute = checked_scaled(self.stock, gain, 1)?;
            for k in 0..3 {
                if stops[k] == 14 && absolute[k] / 10 >= self.caps[k] as u64 { stops[k] = day; }
            }
        }
        Ok(stops)
    }

    fn small_bound(&mut self, cohort: usize, caps: Pieces) -> Result<usize> {
        let volume = (0..3).fold(1usize, |v,k| v.saturating_mul(
            usize::try_from(caps[k].saturating_sub(self.stock[k])).unwrap_or(usize::MAX).saturating_add(1)));
        let (mut states,mut bits,mut pairs) = (1usize,0usize,0usize);
        let mut stochastic = false;
        for e in &self.supply.model.events {
            for r in &e.refs {
                self.work.ledger.charge(Category::Physical, 12)?;
                if r.count == 0 { continue; }
                let Some((arity,width)) = self.supply.small_shape(&r.law_id,cohort) else { return Ok(0) };
                if r.count > 128 { return Ok(0); }
                bits = bits.saturating_add(width.saturating_mul(r.count));
                if bits > 128 { return Ok(0); }
                stochastic |= arity > 1;
                for _ in 0..r.count {
                    self.work.ledger.charge(Category::Physical, 5)?;
                    pairs = pairs.saturating_add(states*arity);
                    states = (states*arity).min(volume);
                    if states > SMALL || pairs > SMALL*14 { return Ok(0); }
                }
            }
        }
        Ok(if stochastic {states} else {0})
    }
    fn small(&mut self, cohort: usize, caps: Pieces, states: usize) -> Result<()> {
        self.admit_prior(cohort)?;
        // Three exact tables (old, new, collision index), <=2880 rows,
        // <=128 denominator bits. No successive event caches coexist.
        let scratch = 512 * (3*states + 32);
        self.work.admit(scratch, 3*states+32, self.deadline)?;
        self.work.live += scratch;
        self.work.rows += 3*states+32;
        let mut dist = supply::Supply::singleton(std::array::from_fn(|k| self.stock[k].min(caps[k])));
        let (mut low,mut high) = ([0;3],[0;3]);
        for d in 0..14 {
            for e in 0..self.supply.model.events.len() {
                if self.supply.model.events[e].day != d+1 { continue; }
                for j in 0..self.supply.model.events[e].refs.len() {
                    let r = &self.supply.model.events[e].refs[j];
                    if r.count == 0 { continue; }
                    self.work.admit(r.law_id.len().checked_mul(3).ok_or("joint_source_memory_limit")?,0,self.deadline)?;
                    let count = r.count;
                    let single = supply::LawRef { law_id:r.law_id.clone(), count:1 };
                    self.supply.source_start(std::mem::take(&mut self.work.ledger));
                    let result = self.supply.law(&single,cohort);
                    self.work.ledger = self.supply.source_finish();
                    let single = result?;
                    if single.len() > self.row_limit { return Err("certified_supply_support_limit"); }
                    let mut min = [SAFE;3]; let mut max = [0;3];
                    for row in single.iter() { for k in 0..3 {
                        self.work.ledger.charge(Category::Physical, 2)?;
                        min[k] = min[k].min(row.pieces[k]); max[k] = max[k].max(row.pieces[k]);
                    }}
                    low = checked_scaled(low,min,count)?;
                    high = checked_scaled(high,max,count)?;
                    checked_scaled(self.stock,high,1)?;
                    self.supply.source_start(std::mem::take(&mut self.work.ledger));
                    let result: Result<()> = (|| {
                        for _ in 0..count { dist = self.supply.convolve(&dist,&single,caps,states)?; }
                        Ok(())
                    })();
                    self.work.ledger = self.supply.source_finish();
                    result?;
                    self.supply.clear_source_memos();
                }
            }
            for k in 0..3 {
                self.minima[d][k] = self.minima[d][k].min(low[k]);
                self.maxima[d][k] = self.maxima[d][k].max(high[k]);
            }
            self.work.max_exact_rows = self.work.max_exact_rows.max(dist.len());
            self.admit_prior(cohort)?;
            let prior = &self.supply.priors[cohort];
            for row in &dist {
                let an = row.mass.numer().bits().div_ceil(32);
                let ad = row.mass.denom().bits().div_ceil(32);
                let bn = prior.numer().bits().div_ceil(32);
                let bd = prior.denom().bits().div_ceil(32);
                let shifted = an + bn + 2;
                self.work.ledger.charge(Category::Conversion,
                    9 + an*bn + ad*bd + shifted + shifted*(ad+bd))?;
                let weight = (((row.mass.numer()*prior.numer())<<63usize)/(row.mass.denom()*prior.denom())).to_u64().ok_or("joint_source_contract")?;
                self.exact[d].push(Projected { units:row.pieces.map(|n| (n/10) as u32), weight });
            }
        }
        self.work.live -= scratch; self.work.rows -= 3*states+32;
        Ok(())
    }
    fn prepare(&mut self) -> Result<()> {
        if self.prepared { return Ok(()); }
        let deadline = self.deadline;
        self.work.ledger.charge(Category::Physical, 3)?;
        // Gains are nonnegative. If stock already saturates every axis, every
        // physical outcome projects to exactly the same capped unit point.
        // Still enumerate ALL laws and check their unwrapped positive extrema.
        let capped_point = (0..3).all(|k| self.stock[k] / 10 >= self.caps[k] as u64);
        if !capped_point {
            let caps = self.caps.map(|n| (n as u64).saturating_mul(10));
            let mut bounds = [0;4];
            let mut capacity = 0;
            for (c,bound) in bounds.iter_mut().enumerate().take(self.supply.priors.len()) {
                if self.supply.priors[c].is_zero() { continue; }
                *bound = self.small_bound(c,caps)?;
                if *bound == 0 { capacity = 0; break; }
                capacity += *bound;
            }
            if capacity != 0 {
                for rows in &mut self.exact { *rows = self.work.vector(capacity,true,deadline)?; }
                for (c,n) in bounds.into_iter().enumerate() { if n != 0 { self.small(c,caps,n)?; } }
                self.prepared = true;
                return Ok(());
            }
        }
        // Borrowed calendar IDs need no duplicate strings. Index pairs remain
        // valid because Supply never mutates its model during law enumeration.
        let count = self.supply.model.events.iter().map(|e| e.refs.len()).sum::<usize>();
        let mut ids = self.work.vector::<(usize, usize)>(count, false, deadline)?;
        for (e, event) in self.supply.model.events.iter().enumerate() {
            for (r, reference) in event.refs.iter().enumerate() {
                self.work.ledger.charge(Category::Physical, (ids.len() + 1) as u64)?;
                if reference.count > 0 && !ids.iter().any(|&(a,b)| self.supply.model.events[a].refs[b].law_id == reference.law_id) {
                    ids.push((e,r));
                }
            }
        }
        let marginal_stops = if capped_point { [0; 3] } else { self.marginal_stops(&ids)? };
        let mut raw_roots = [[Complex::ZERO; 300]; 3];
        let mut small_roots = [[Complex::ZERO; 30]; 3];
        let mut roots_ready = false;
        let mut power_builder = spectral::PowerBuilder::new();
        let first = self.supply.priors.iter().position(|p| !p.is_zero()).ok_or("joint_source_contract")?;
        let mut boards = false;
        let mut conditional_windows = false;
        let mut factorable = !capped_point && self.supply.priors.iter().skip(first+1).any(|p| !p.is_zero());
        for &(e,r) in &ids {
            let id = &self.supply.model.events[e].refs[r].law_id;
            self.work.ledger.charge(Category::Physical, (self.supply.model.events.len() + id.len()) as u64)?;
            conditional_windows |= !self.supply.builtin(id) && self.supply.cohort_dependent(id);
            if id == "dispatch-board-v1" && self.supply.builtin(id) {
                boards = true;
            } else if self.supply.cohort_dependent(id) || !matches!(id.as_str(), "regular-box-v1" | "box-ii-v1") && !id.starts_with("deterministic:") {
                factorable = false;
            }
        }
        let factored = factorable && boards;
        if conditional_windows { self.grids = self.work.vector(self.supply.priors.len(),false,deadline)?; }
        for cohort in 0..self.supply.priors.len() {
            if self.supply.priors[cohort].is_zero() || factored && cohort != first { continue; }
            check(deadline)?;
            let mut mixture = self.work.vector::<BoardSpectrum>(if factored { self.supply.priors.len() } else { 0 }, false, deadline)?;
            let mut board_delta = [0; 14];
            let mut shapes = self.work.vector::<BoxShape>(2, false, deadline)?;
            let mut laws = self.work.vector::<Law>(ids.len(), false, deadline)?;
            let mut shifts = [[0u64; 3]; 14];
            let mut low = [[0u64; 3]; 14];
            let mut high = [[0u64; 3]; 14];
            for &(e, r) in &ids {
                self.work.admit(self.supply.model.events[e].refs[r].law_id.len().checked_mul(3).ok_or("joint_source_memory_limit")?, 0, deadline)?;
                let id = self.supply.model.events[e].refs[r].law_id.clone();
                let mut counts = [0usize; 14];
                for event in &self.supply.model.events {
                    for reference in &event.refs {
                        self.work.ledger.charge(Category::Physical, 1)?;
                        if reference.law_id == id {
                            counts[event.day - 1] = counts[event.day - 1].checked_add(reference.count).ok_or("joint_source_work_limit")?;
                        }
                    }
                }
                for d in 1..14 { counts[d] = counts[d].checked_add(counts[d-1]).ok_or("joint_source_work_limit")?; }
                if factored && id == "dispatch-board-v1" {
                    board_delta = std::array::from_fn(|d| counts[d] - if d == 0 { 0 } else { counts[d-1] });
                    if !roots_ready {
                        for k in 0..3 {
                            super::spectral_roots::fill(&mut raw_roots[k][..RAW[k]], &mut self.work.ledger)?;
                            super::spectral_roots::fill(&mut small_roots[k][..UNIT[k]], &mut self.work.ledger)?;
                        }
                        roots_ready = true;
                    }
                    let mut min = [SAFE;3];
                    let mut max = [0;3];
                    for c in first..self.supply.priors.len() {
                        if self.supply.priors[c].is_zero() { continue; }
                        let (mut atoms, lo, hi) = self.physical(&id, c)?;
                        for k in 0..3 { min[k] = min[k].min(lo[k]); max[k] = max[k].max(hi[k]); }
                        sort_rows(&mut atoms, |a| [a.0[2]%80, a.0[1]%120], &mut self.work.ledger, chunk_clock(deadline))?;
                        self.work.ledger.charge(Category::Forward,6*atoms.len() as u64)?;
                        let line_count = 1+atoms.windows(2).filter(|p| (p[0].0[2]%80,p[0].0[1]%120) != (p[1].0[2]%80,p[1].0[1]%120)).count();
                        let width = if marginal_stops[0] == 0 {1} else {151};
                        let mut offsets = self.work.vector::<usize>(line_count,false,deadline)?;
                        let mut lines = self.work.complex(line_count*width,deadline)?;
                        let plan = spectral::forward_lines(&atoms,[&raw_roots[0][..300],&raw_roots[1][..120],&raw_roots[2][..80]],
                            true,marginal_stops,&mut self.work.ledger,|| check(deadline),|y,z,row| {
                                let start = offsets.len()*width;
                                lines[start..start+width].copy_from_slice(row);
                                offsets.push(y*80+z);
                            })?;
                        let capacity = atoms.capacity(); self.work.release(atoms, capacity);
                        self.admit_prior(c)?;
                        self.work.ledger.charge(Category::Conversion, 3)?;
                        mixture.push(BoardSpectrum { plan, offsets, lines, width, plane:self.work.complex(120*80,deadline)?,
                            prior:self.supply.priors[c].to_f64().ok_or("joint_source_contract")? });
                    }
                    for d in 0..14 {
                        self.work.ledger.charge(Category::Physical, 24)?;
                        low[d] = checked_scaled(low[d], min, counts[d])?;
                        high[d] = checked_scaled(high[d], max, counts[d])?;
                        checked_scaled(self.stock, high[d], 1)?;
                    }
                    self.point_only = false;
                    if self.spectra.is_empty() { self.spectra = self.work.complex(14*SMALL, deadline)?; }
                    continue;
                }
                let (mut atoms, min, max) = self.physical(&id, cohort)?;
                for d in 0..14 {
                    self.work.ledger.charge(Category::Physical, 24)?;
                    low[d] = checked_scaled(low[d], min, counts[d])?;
                    high[d] = checked_scaled(high[d], max, counts[d])?;
                    checked_scaled(self.stock, high[d], 1)?;
                }
                if min == max || capped_point {
                    self.work.ledger.charge(Category::Physical, 14 * 6)?;
                    for d in 0..14 { shifts[d] = checked_scaled(shifts[d], min, counts[d])?; }
                    let n = atoms.capacity(); // reservation used original exact row count
                    self.work.release(atoms, n);
                    continue;
                }
                if !roots_ready {
                    for k in 0..3 {
                        super::spectral_roots::fill(&mut raw_roots[k][..RAW[k]], &mut self.work.ledger)?;
                        super::spectral_roots::fill(&mut small_roots[k][..UNIT[k]], &mut self.work.ledger)?;
                    }
                    roots_ready = true;
                }
                self.point_only = false;
                if self.spectra.is_empty() { self.spectra = self.work.complex(14 * SMALL, deadline)?; }
                if matches!(id.as_str(),"regular-box-v1"|"box-ii-v1") && self.supply.builtin(&id) {
                    let ii = id == "box-ii-v1";
                    let anchor = [if ii {5} else {3},0,0];
                    let mut masses = [0.0;3];
                    for &(p,w) in &atoms {
                        self.work.ledger.charge(Category::Conversion, 4)?;
                        masses[if p == anchor {0} else if p[1] != 0 {1} else {2}] = (w as f64)*MASS_SCALE;
                    }
                    for d in 0..14 {
                        self.work.ledger.charge(Category::Physical,6)?;
                        shifts[d] = checked_scaled(shifts[d],anchor,counts[d])?;
                    }
                    let n = atoms.capacity(); self.work.release(atoms,n);
                    shapes.push(BoxShape { ii, counts, masses, table:Vec::new(), buckets:Vec::new(), slots:[spectral::NO_POWER;14], stride:0 });
                    continue;
                }
                // Coalesce every raw periodic grid cell in integers BEFORE any
                // floating conversion, including finite-law duplicate residues.
                self.work.ledger.charge(Category::Conversion, (atoms.len() as u64) * 8)?;
                for atom in &mut atoms { for k in 0..3 { atom.0[k] %= RAW[k] as u64; } }
                sort_rows(&mut atoms, |a| [a.0[2], a.0[1], a.0[0]], &mut self.work.ledger, chunk_clock(deadline))?;
                let mut end = 0;
                for i in 0..atoms.len() {
                    if atoms[i].1 == 0 { continue; }
                    if end > 0 && atoms[end-1].0 == atoms[i].0 {
                        atoms[end-1].1 = atoms[end-1].1.checked_add(atoms[i].1).filter(|&n| n <= M).ok_or("joint_source_contract")?;
                    } else { atoms[end] = atoms[i]; end += 1; }
                }
                atoms.truncate(end);
                let spectrum = if atoms.len() > 5 {
                    let mut spectrum = self.work.complex(spectral::half_size(marginal_stops), deadline)?;
                    spectral::forward_half(&atoms, &mut spectrum, [&raw_roots[0][..300], &raw_roots[1][..120], &raw_roots[2][..80]],
                        true, marginal_stops, &mut self.work.ledger, || check(deadline))?;
                    spectrum
                } else { Vec::new() };
                let mut masses = [0.0; 5];
                if spectrum.is_empty() {
                    for (j, atom) in atoms.iter().enumerate() {
                        self.work.ledger.charge(Category::Conversion, 2)?;
                        masses[j] = (atom.1 as f64) * MASS_SCALE;
                    }
                } else {
                    let n = atoms.capacity();
                    self.work.release(atoms, n);
                    atoms = Vec::new();
                }
                let z_prefix = atoms.iter().take_while(|(p,_)| p[2] == 0).count();
                laws.push(Law { counts, atoms, masses, spectrum, z_prefix, powers: Vec::new(), power_result: 0, group: 0, first: false });
            }
            for d in 0..14 { for k in 0..3 { self.minima[d][k] = self.minima[d][k].min(low[d][k]); self.maxima[d][k] = self.maxima[d][k].max(high[d][k]); } }
            if laws.is_empty() && mixture.is_empty() && shapes.is_empty() {
                if self.points.capacity() == 0 {
                    self.points = self.work.vector::<Projected>(14 * self.supply.priors.len(), true, deadline)?;
                }
                self.admit_prior(cohort)?;
                let prior = &self.supply.priors[cohort];
                self.work.ledger.charge(Category::Conversion, 4)?;
                let weight = ((prior.numer() << 63usize) / prior.denom()).to_u64().ok_or("joint_source_contract")?;
                for shift in shifts {
                    self.work.ledger.charge(Category::Conversion, 12)?;
                    let raw = checked_scaled(self.stock, shift, 1)?;
                    self.points.push(Projected { units: std::array::from_fn(|k| (raw[k] / 10).min(self.caps[k] as u64) as u32), weight });
                }
            } else {
                let mut local = self.work.complex(14 * SMALL, deadline)?;
                // Proportional schedules share one conditional daily factor:
                // product_j(phi_j^g_j), then its dated cumulative exponent.
                // This is algebraic reuse WITHIN a cohort, never a daily prior
                // mixture. It removes redundant per-law fourteen-date CMULs.
                let mut products = self.work.vector::<Product>(laws.len(), false, deadline)?;
                for law in &mut laws {
                    let mut divisor = 0usize;
                    for &count in &law.counts {
                        let mut b = count;
                        while b != 0 {
                            self.work.ledger.charge(Category::Powers, 1)?;
                            let remainder = divisor % b; divisor = b; b = remainder;
                        }
                    }
                    if divisor == 0 { return Err("joint_source_contract"); }
                    self.work.ledger.charge(Category::Powers, 14)?;
                    let schedule = law.counts.map(|n| n / divisor);
                    power_builder.compile(&[divisor], &mut self.work.ledger, || check(deadline))?;
                    law.powers = self.work.power_steps(&power_builder, deadline)?;
                    law.power_result = power_builder.outputs[0];
                    law.group = match products.iter().position(|p| p.schedule == schedule) {
                        Some(group) => group,
                        None => {
                            law.first = true;
                            products.push(Product { schedule, powers: Vec::new(), outputs: [spectral::NO_POWER; 14], offset: 0 });
                            products.len()-1
                        }
                    };
                }
                // Dates with equal piece residues share a weighted recurrence.
                // Whole-unit shifts are applied only on the SMALL spectra.
                let residues: [[u64; 3]; 14] = std::array::from_fn(|d| std::array::from_fn(|k| (self.stock[k] + shifts[d][k]) % 10));
                if !shapes.is_empty() {
                    let mut roots = self.work.complex(600,deadline)?;
                    super::spectral_roots::fill(&mut roots,&mut self.work.ledger)?;
                    for shape in &mut shapes { shape.compile(&roots,&residues,&mut self.work,deadline)?; }
                    self.work.release_complex(roots);
                }
                let shape_cost: [u64;15] = std::array::from_fn(|n| shapes.iter()
                    .map(|s| 8*s.slots[..n].iter().filter(|&&i| i != spectral::NO_POWER).count() as u64).sum());
                let mut groups = [0usize; 14];
                let mut group_count = 0;
                for d in 0..14 {
                    if !(0..d).any(|p| residues[p] == residues[d]) { groups[group_count] = d; group_count += 1; }
                }
                // Ascending dates of each residue: enumerate only the active
                // members in the hot loop, without re-comparing three residues.
                let mut date_bits = [0u16; 14];
                for &g in &groups[..group_count] {
                    for d in g..14 {
                        if residues[d] == residues[g] { date_bits[g] |= 1 << d; }
                    }
                }
                // Compile each date's delta from the previous date with this
                // residue. The same exponent nodes are shared across all
                // dates, and their integer arithmetic is performed only here.
                let mut product_slots = 0usize;
                for product in &mut products {
                    let mut targets = [0usize; 14];
                    for d in 0..14 {
                        let previous = (0..d).rev().find(|&p| residues[p] == residues[d]);
                        self.work.ledger.charge(Category::Powers, 1)?;
                        targets[d] = product.schedule[d] - previous.map_or(0, |p| product.schedule[p]);
                    }
                    power_builder.compile(&targets, &mut self.work.ledger, || check(deadline))?;
                    product.powers = self.work.power_steps(&power_builder, deadline)?;
                    product.outputs = power_builder.outputs;
                    product.offset = product_slots;
                    product_slots = add(product_slots, product.powers.len().max(1))?;
                }
                let law_slots = laws.iter().map(|law| law.powers.len()).max().unwrap_or(0).max(1);
                let mut power_values = self.work.complex(add(product_slots, law_slots)?, deadline)?;
                power_builder.compile(&board_delta, &mut self.work.ledger, || check(deadline))?;
                let board_slots = power_builder.outputs;
                let board_steps = power_builder.steps();
                let mut board_powers = self.work.complex(board_steps.len(), deadline)?;
                let board_only = factored && laws.is_empty() && shapes.is_empty() && group_count == 1;
                let daily_board = board_delta == [1;14];
                let board_day: [usize;14] = std::array::from_fn(|d| (0..=d).rev().find(|&p| board_delta[p]!=0).unwrap_or(0));
                let board_cost: [u64;15] = std::array::from_fn(|n| {
                    (6*(board_steps.len()-1 + board_delta[..n].iter().filter(|&&v| v!=0).count())
                        + 2*usize::from(board_only)) as u64
                });
                let anchor = laws.iter().enumerate().max_by_key(|(_,l)| l.counts[13]).map(|(i,_)| i);
                let mut count = 0;
                let anchor_counts = if factored { board_delta.map(|delta| {count+=delta;count}) }
                    else { anchor.map_or([0;14],|i| laws[i].counts) };
                let decay = Decay::new(anchor_counts,&mut self.work.ledger)?;
                let mut shape_decay = self.work.vector(shapes.len(),false,deadline)?;
                for s in &shapes { shape_decay.push(Decay::new(s.counts,&mut self.work.ledger)?); }
                let mut skipped = self.work.vector::<[u16;14]>(SMALL,false,deadline)?;
                skipped.resize(SMALL,[0;14]);
                let mut filters = [[[Complex::ZERO; 300]; 3]; 14];
                for &g in &groups[..group_count] {
                    for k in 0..3 { spectral::axis_filter(&raw_roots[k][..RAW[k]], residues[g][k], &mut filters[g][k][..RAW[k]], &mut self.work.ledger)?; }
                }
                let mut filter_bits = [[0u8;300];3];
                for k in 0..3 {
                    self.work.ledger.charge(Category::Filters,9*RAW[k] as u64)?;
                    for j in 0..RAW[k] {
                        let b = magnitude_bucket(filters[0][k][j]);
                        filter_bits[k][j] = ((1022-((BUCKET_BASE+b as u64+1)>>2).min(1022))/2) as u8;
                    }
                }
                let mut coefficients = self.work.vector::<Complex>(products.len(), false, deadline)?;
                coefficients.resize(products.len(), Complex::ZERO);
                let mut xy = self.work.vector::<[Complex; 5]>(laws.len(), false, deadline)?;
                xy.resize(laws.len(), [Complex::ZERO; 5]);
                self.work.transform_coeffs = self.work.transform_coeffs.max(add(add(self.work.coefficients_live, 16_000)?, laws.len().checked_mul(6).ok_or("joint_source_memory_limit")?)?);
                // Flatten active factors in unchanged date and product order.
                let mut ends = [0usize; 15];
                for d in 0..14 {
                    ends[d+1] = add(ends[d], products.iter().filter(|p| p.outputs[d] != spectral::NO_POWER).count())?;
                }
                let mut slots = self.work.vector::<usize>(ends[14], false, deadline)?;
                for d in 0..14 {
                    for p in &products {
                        if p.outputs[d] != spectral::NO_POWER { slots.push(p.offset + p.outputs[d]); }
                    }
                }
                // The bounded z sweep has one zero mode and 70 nonzero
                // modes. Operation counts depend on schedules and sparse atom
                // exponents, not on the complex coefficients.
                let static_powers = 6 * (laws.iter().map(|l| l.powers.len().saturating_sub(1) + usize::from(!l.first)).sum::<usize>()
                    + products.iter().map(|p| p.powers.len().saturating_sub(1)).sum::<usize>()) as u64;
                let mut fwd = [0u64; 80];
                let sparse_atoms = laws.iter().map(|l| l.atoms.len() as u64).sum::<u64>();
                self.work.ledger.charge(Category::Forward, 2 * sparse_atoms * if marginal_stops[2] == 0 { 1 } else { 71 })?;
                let mut zkeys = self.work.vector::<[[u8; 5]; 80]>(laws.len(), false, deadline)?;
                for law in &laws {
                    let mut keys = [[0u8; 5]; 80];
                    for z in 0..80 {
                        if z != 0 && (z % 8 == 0 || marginal_stops[2] == 0) { continue; }
                        for (j, &(p, _)) in law.atoms.iter().enumerate() {
                            let index = (z * p[2] as usize) % 80;
                            keys[z][j] = index as u8;
                            if j >= law.z_prefix { fwd[z] += 2*u64::from(j != 0) + 6*u64::from(index != 0); }
                        }
                    }
                    zkeys.push(keys);
                }
                for x in 0..151 {
                    if x != 0 && x % 30 == 0 { continue; }
                    let x_until = if x == 0 { 14 } else { marginal_stops[0] };
                    if x_until == 0 { continue; }
                    let mut zphase = [0;80];
                    self.work.ledger.charge(Category::Powers,3+3*80)?;
                    let mut phase = (360-2*x)%120;
                    for p in &mut zphase { *p = phase; phase += 3; if phase >= 120 {phase -= 120;} }
                    for board in &mut mixture {
                        self.work.ledger.charge(Category::Forward,2*board.plane.len() as u64)?;
                        board.plane.fill(Complex::ZERO);
                        self.work.ledger.charge(Category::Forward,2*board.offsets.len() as u64)?;
                        for (i,&pos) in board.offsets.iter().enumerate() { board.plane[pos] = board.lines[i*board.width+x]; }
                        board.plan.transform(&mut board.plane,[&raw_roots[0][..300],&raw_roots[1][..120],&raw_roots[2][..80]],
                            &mut self.work.ledger,|| check(deadline))?;
                    }
                    for y in 0..if x==0 {60} else {120} {
                        if y != 0 && y % 12 == 0 { continue; }
                        self.work.ledger.charge(Category::Fold, 1)?;
                        let xy_until = x_until.min(if y == 0 { 14 } else { marginal_stops[1] });
                        if xy_until == 0 { continue; }
                        check(deadline)?;
                        for (i, law) in laws.iter().enumerate() {
                            if !law.spectrum.is_empty() { continue; }
                            for (j, &(p, _)) in law.atoms.iter().enumerate() {
                                self.work.ledger.charge(Category::Forward, 4)?;
                                let a = raw_roots[0][(x * p[0] as usize) % 300];
                                let b = raw_roots[1][(y * p[1] as usize) % 120];
                                let value = self.work.ledger.multiply(a, b, Category::Forward)?;
                                self.work.ledger.charge(Category::Conversion, 2)?;
                                let mass = law.masses[j];
                                xy[i][j] = Complex { re: value.re * mass, im: value.im * mass };
                            }
                        }
                        let mut filter_xy = [Complex::ZERO; 14];
                        for &g in &groups[..group_count] {
                            if g < xy_until { filter_xy[g] = self.work.ledger.multiply(filters[g][0][x], filters[g][1][y], Category::Filters)?; }
                        }
                        let other = xy_until.min(marginal_stops[2]);
                        let nz = if x==0 && y==0 {35} else {70};
                        let modes = 1 + if other==0 {0} else {nz};
                        let z_end = if nz==35 {40} else {80};
                        self.work.ledger.charge(Category::Fold, modes)?;
                        self.work.ledger.charge(Category::Powers, static_powers * modes)?;
                        let mut key_base = [0;2];
                        for (i,s) in shapes.iter().enumerate() {
                            self.work.ledger.charge(Category::Powers,5)?;
                            key_base[i] = if s.ii { ((y+180-x)%60)*120 } else { (5*y+1200-6*x)%600 };
                        }
                        // Raw-period atoms are ordered by z. The leading
                        // zero-plane sum is bitwise identical at every z;
                        // its first term is assigned, never added to +0.
                        let mut anchor_xy = BUCKETS-1;
                        for (i, law) in laws.iter().enumerate() {
                            if law.z_prefix == 0 { continue; }
                            self.work.ledger.charge(Category::Forward,2*(law.z_prefix-1) as u64)?;
                            let mut sum = xy[i][0];
                            for &term in &xy[i][1..law.z_prefix] {
                                sum.re += term.re; sum.im += term.im;
                            }
                            if Some(i)==anchor && law.z_prefix == law.atoms.len() {
                                self.work.ledger.charge(Category::Powers,9)?;
                                anchor_xy = magnitude_bucket(sum);
                            }
                            if law.z_prefix == law.atoms.len() && !law.powers.is_empty() {
                                spectral::evaluate_prepaid(&law.powers, sum, &mut power_values[product_slots..]);
                                sum = power_values[product_slots + law.power_result];
                            }
                            xy[i][0] = sum;
                        }
                        for z in 0..z_end {
                            if z != 0 && z % 8 == 0 { continue; }
                            let until = xy_until.min(if z == 0 { 14 } else { marginal_stops[2] });
                            if until == 0 { continue; }
                            self.work.ledger.charge(Category::Forward,fwd[z])?;
                            let mut mixed = [Complex::ZERO; 14];
                            let board_filter = if board_only {
                                self.work.ledger.multiply(filter_xy[0],filters[0][2][z],Category::Filters)?
                            } else { Complex::ZERO };
                            let mut shape_offset = [0;2];
                            let pos = ((x % 30) * 12 + y % 12) * 8 + z % 8;
                            let neg = (((30-x%30)%30)*12+(12-y%12)%12)*8+(8-z%8)%8;
                            self.work.ledger.charge(Category::Fold,15)?;
                            let filter = (filter_bits[0][x]+filter_bits[1][y]+filter_bits[2][z]).min(32);
                            let mut bias = [(128-MODE_BITS+filter) as u64*ONES;2];
                            self.work.ledger.charge(Category::Powers,5 + 4*shapes.len() as u64)?;
                            for (i,s) in shapes.iter().enumerate() {
                                let key = key_base[i] + if s.ii {zphase[z]} else {0};
                                shape_offset[i] = key*s.stride;
                                let bits = shape_decay[i].0[s.buckets[key] as usize];
                                bias[0] += bits[0]; bias[1] += bits[1];
                            }
                            let mut stop = if factored {0} else {until};
                            let mut bucket = anchor_xy;
                            let mut record = |d:usize| {
                                if d < until {
                                    skipped[pos][d] += 1;
                                    if x!=0 || y!=0 || z!=0 { skipped[neg][d] += 1; }
                                }
                            };
                            for (c,board) in mixture.iter().enumerate() {
                                let phi = board.plane[y*80+z];
                                self.work.ledger.charge(Category::Powers, 21)?;
                                let cut = if self.stop_enabled { stop_day(decay.0[magnitude_bucket(phi)],bias,until) } else {until};
                                record(cut);
                                stop = stop.max(cut);
                                if cut==0 { continue; }
                                let prior = board.prior;
                                self.work.ledger.charge(Category::Powers,board_cost[cut])?;
                                let mut conditional = if board_only { Complex { re: prior*board_filter.re, im: prior*board_filter.im } }
                                    else { Complex { re: prior, im: 0.0 } };
                                // An all-ones schedule has one base node and no
                                // missing dates. Preserve cohort and multiply order.
                                if daily_board && (c==0 || self.work.ledger.charge(Category::Powers,2*cut as u64).is_ok()) {
                                    for m in &mut mixed[..cut] {
                                        conditional=conditional.times(phi);
                                        if c==0 { *m=conditional; } else { m.re+=conditional.re; m.im+=conditional.im; }
                                    }
                                    continue;
                                }
                                // Near the work ceiling, debit the original successful prefix.
                                spectral::evaluate_prepaid(board_steps, phi, &mut board_powers);
                                for d in 0..cut {
                                    if board_day[d]!=d {continue;}
                                    if board_slots[d] != spectral::NO_POWER {
                                        conditional = conditional.times(board_powers[board_slots[d]]);
                                    }
                                    if c == 0 { mixed[d] = conditional; }
                                    else { self.work.ledger.charge(Category::Powers,2)?; mixed[d].re += conditional.re; mixed[d].im += conditional.im; }
                                }
                            }
                            for (i, law) in laws.iter().enumerate() {
                                let value = if !law.spectrum.is_empty() {
                                    law.spectrum[(x * 120 + y) * 80 + z]
                                } else {
                                    let mut sum = xy[i][0];
                                    for j in law.z_prefix..law.atoms.len() {
                                        let index = zkeys[i][z][j] as usize;
                                        let term = if index == 0 { xy[i][j] } else { xy[i][j].times(raw_roots[2][index]) };
                                        if j == 0 { sum = term; } else { sum.re += term.re; sum.im += term.im; }
                                    }
                                    sum
                                };
                                let prepaid_value = law.z_prefix != 0 && law.z_prefix == law.atoms.len();
                                if Some(i)==anchor && !prepaid_value {
                                    self.work.ledger.charge(Category::Powers,9)?;
                                    bucket = magnitude_bucket(value);
                                }
                                let value = if prepaid_value || law.powers.is_empty() { value } else {
                                    spectral::evaluate_prepaid(&law.powers, value, &mut power_values[product_slots..]);
                                    power_values[product_slots + law.power_result]
                                };
                                if law.first { coefficients[law.group] = value; }
                                else { coefficients[law.group] = coefficients[law.group].times(value); }
                            }
                            for (i, product) in products.iter().enumerate() {
                                let end = product.offset + product.powers.len().max(1);
                                spectral::evaluate_prepaid(&product.powers, coefficients[i], &mut power_values[product.offset..end]);
                            }
                            if !factored && self.stop_enabled {
                                self.work.ledger.charge(Category::Powers,12)?;
                                stop = stop_day(decay.0[bucket],bias,until);
                                record(stop);
                            }
                            self.work.ledger.charge(Category::Fold,2*stop as u64)?;
                            self.work.ledger.charge(Category::Powers,6*ends[stop] as u64 + shape_cost[stop] +
                                if factored && !board_only {6*stop as u64} else {0})?;
                            for &g in &groups[..group_count] {
                                if g >= stop { continue; }
                                let mut weighted = if board_only { board_filter } else {
                                    self.work.ledger.multiply(filter_xy[g], filters[g][2][z], Category::Filters)?
                                };
                                // Nonzero modes stop when an axis universally
                                // caps. Its zero mode is the true marginal;
                                // inverse uniform spreading on that axis is
                                // collapsed by the existing full-support clamp.
                                // This is a positive L1-contractive channel,
                                // not probability truncation or colour splitting.
                                let mut dates = date_bits[g] & ((1 << stop) - 1);
                                while dates != 0 {
                                    let d = dates.trailing_zeros() as usize;
                                    dates &= dates - 1;
                                    for &slot in &slots[ends[d]..ends[d+1]] {
                                        weighted = weighted.times(power_values[slot]);
                                    }
                                    for (i,s) in shapes.iter().enumerate() {
                                        if s.slots[d] != spectral::NO_POWER { weighted = weighted.times(s.table[shape_offset[i]+s.slots[d]]); }
                                    }
                                    // The frequency sweep updates all dates for
                                    // a given bin; store them in adjacent slots.
                                    let cell = &mut local[pos*14 + d];
                                    let value = if board_only {mixed[board_day[d]]} else if factored { weighted.times(mixed[board_day[d]]) } else { weighted };
                                    cell.re += value.re;
                                    cell.im += value.im;
                                }
                            }
                        }
                    }
                }
                self.work.release(zkeys, 0);
                accumulate_omissions(&skipped,&mut self.omitted,&mut self.work.ledger)?;
                self.work.release(skipped,0);
                self.work.release(shape_decay,0);
                self.work.release(slots, 0);
                self.work.release(coefficients, 0); self.work.release(xy, 0);
                self.work.release_complex(power_values);
                self.work.release_complex(board_powers);
                for product in products.drain(..) { self.work.release(product.powers, 0); }
                self.work.release(products, 0);
                self.admit_prior(cohort)?;
                let prior = if factored { 1.0 } else { self.supply.priors[cohort].to_f64().ok_or("joint_source_contract")? };
                self.work.ledger.charge(Category::Conversion, 3)?;
                for d in 0..14 {
                    self.work.ledger.charge(Category::Filters, 9)?;
                    let shift: [usize; 3] = std::array::from_fn(|k| (((self.stock[k] + shifts[d][k]) / 10) % UNIT[k] as u64) as usize);
                    for x in 0..30 { for y in 0..12 {
                        check(deadline)?;
                        self.work.ledger.charge(Category::Filters, 4)?;
                        let phase_xy = self.work.ledger.multiply(small_roots[0][(x*shift[0])%30], small_roots[1][(y*shift[1])%12], Category::Filters)?;
                        for z in 0..8 {
                            self.work.ledger.charge(Category::Filters, 2)?;
                            let phase = self.work.ledger.multiply(phase_xy, small_roots[2][(z*shift[2])%8], Category::Filters)?;
                            let bin = (x*12+y)*8+z;
                            let index = d*SMALL + bin;
                            let mut folded = local[bin*14+d];
                            // On each zero plane all nonzero raw aliases of
                            // its zero bin have exact zero filter. Only DC
                            // lacks a distinct raw conjugate.
                            if bin != 0 {
                                let neg = (((30-x)%30)*12+(12-y)%12)*8+(8-z)%8;
                                self.work.ledger.charge(Category::Fold,10)?;
                                self.work.ledger.accumulate(&mut folded,local[neg*14+d].conjugate(),Category::Fold)?;
                            }
                            let value = self.work.ledger.multiply(folded, phase, Category::Filters)?;
                            self.work.ledger.charge(Category::Fold, 2)?;
                            self.work.ledger.accumulate(&mut self.spectra[index], Complex { re: value.re*prior, im: value.im*prior }, Category::Fold)?;
                        }
                    }}
                }
                self.work.release_complex(local);
                if conditional_windows {
                    self.grids.push(CohortGrid { cells:std::mem::take(&mut self.spectra),low,high });
                }
            }
            for law in laws.drain(..) {
                let n = law.atoms.capacity();
                self.work.release(law.atoms, n); self.work.release_complex(law.spectrum);
                self.work.release(law.powers, 0);
            }
            self.work.release(laws, 0);
            for shape in shapes.drain(..) { self.work.release_complex(shape.table); self.work.release(shape.buckets,0); }
            self.work.release(shapes,0);
            for board in mixture.drain(..) {
                self.work.release_complex(board.lines); self.work.release_complex(board.plane); self.work.release(board.offsets,0);
            }
            self.work.release(mixture, 0);
        }
        self.work.release(ids, 0);
        self.small_roots = small_roots;
        self.prepared = true;
        Ok(())
    }
    fn project(&mut self) -> Result<()> {
        self.prepare()?;
        let d = self.day - 1;
        let capacity = self.supply.priors.len() + self.exact[d].len() + SMALL*(self.grids.len()+usize::from(!self.spectra.is_empty()));
        self.projected = self.work.vector::<Projected>(capacity, true, self.deadline)?;
        let mut remaining = M;
        // Point cohorts retain exact Q63 priors, not Fourier noise. Each block
        // contains all fourteen dates in their original order.
        for block in self.points.chunks_exact(14) {
            self.work.ledger.charge(Category::Conversion, 1)?;
            let mut row = block[d]; row.weight = row.weight.min(remaining); remaining -= row.weight;
            if row.weight != 0 { self.projected.push(row); }
        }
        for mut row in self.exact[d].iter().copied() {
            self.work.ledger.charge(Category::Conversion, 2)?;
            row.weight = row.weight.min(remaining); remaining -= row.weight;
            if row.weight != 0 { self.projected.push(row); }
        }
        let shared = std::array::from_fn(|k| (i128::from(self.stock[k])+i128::from(self.windows[d][k]))/10);
        for (cells,low,high,conditional) in self.grids.iter_mut().map(|g| (&mut g.cells,g.low[d],g.high[d],true))
            .chain((!self.spectra.is_empty()).then_some((&mut self.spectra,self.minima[d],self.maxima[d],false))) {
            let slice = &mut cells[d*SMALL..(d+1)*SMALL];
            spectral::inverse_small(slice,[&self.small_roots[0][..30],&self.small_roots[1][..12],&self.small_roots[2][..8]],
                &mut self.work.ledger,|| check(self.deadline))?;
            let lo = std::array::from_fn(|k| (self.stock[k]+low[k])/10);
            let hi = std::array::from_fn(|k| (self.stock[k]+high[k])/10);
            let base = if conditional {supply::cohort_window_v1::base(lo,hi,shared,UNIT)} else {shared};
            for (index,cell) in slice.iter().enumerate() {
                if index % 64 == 0 { check(self.deadline)?; }
                self.work.ledger.charge(Category::Conversion, 48)?;
                let q = cell.re;
                if !q.is_finite() || q.abs() > 2.0 { return Err("joint_source_contract"); }
                if q <= 0.0 { continue; }
                // Positive clipping is nonexpansive. Integer global excess
                // trimming (never normalization) costs <= the numeric envelope.
                let weight = ((q * M as f64) as u64).min(remaining);
                remaining -= weight;
                if weight == 0 { continue; }
                let units = unwrap_units(index,base,lo,hi,self.caps);
                self.projected.push(Projected { units, weight });
            }
        }
        let deadline = self.deadline;
        sort_rows(&mut self.projected, |row| row.units.map(u64::from), &mut self.work.ledger, chunk_clock(deadline))?;
        let mut end = 0;
        for i in 0..self.projected.len() {
            if end > 0 && self.projected[end-1].units == self.projected[i].units {
                self.projected[end-1].weight = self.projected[end-1].weight.checked_add(self.projected[i].weight).filter(|&n| n <= M).ok_or("joint_source_contract")?;
            } else { self.projected[end] = self.projected[i]; end += 1; }
        }
        self.projected.truncate(end);
        if end > self.row_limit { return Err("certified_supply_support_limit"); }
        // Reorder only after Q63 excess trimming and exact duplicate merging.
        // Tiny atoms lead; retained endpoints then have canonical locality.
        order_rows(&mut self.projected, &mut self.work.ledger, chunk_clock(deadline))?;
        check(deadline)?;
        self.offset = 0;
        Ok(())
    }
    fn next(&mut self) -> Result<Vec<u8>> {
        self.work.admit(0, 0, self.deadline)?;
        let day = self.day as u32;
        match self.phase {
            Phase::Date => { self.phase = Phase::Mixture; packet(1, day, &[], Json::Null) }
            Phase::Mixture => { self.project()?; self.phase = Phase::Rows; packet(2, day, &[], json!({"rowCount": self.projected.len()})) }
            Phase::Rows => {
                if self.offset == self.projected.len() { self.phase = Phase::MixtureEnd; return self.next(); }
                let end = (self.offset + CHUNK).min(self.projected.len());
                self.work.ledger.charge(Category::Conversion, (2*(end-self.offset)) as u64)?;
                let result = packet(3, day, &self.projected[self.offset..end], Json::Null)?;
                self.offset = end; Ok(result)
            }
            Phase::MixtureEnd => {
                let rows = std::mem::take(&mut self.projected);
                let n = rows.capacity();
                self.work.release(rows, n);
                self.phase = Phase::DateEnd; packet(4, day, &[], Json::Null)
            }
            Phase::DateEnd => { self.phase = Phase::Ack; packet(5, day, &[], Json::Null) }
            Phase::Ack => Err("joint_source_lifecycle"),
            Phase::Done => packet(6, 14, &[], Json::Null),
        }
    }
    fn ack(&mut self, day: usize) -> Result<()> {
        check(self.deadline)?;
        if self.phase != Phase::Ack || day != self.day || day != self.last_acked + 1 { return Err("joint_source_lifecycle"); }
        self.last_acked = day; self.day += 1;
        self.phase = if day == 14 { Phase::Done } else { Phase::Date };
        Ok(())
    }
}
fn mass_key(row: &Projected) -> [u64; 4] {
    [row.weight, u64::from(row.units[0]), u64::from(row.units[1]), u64::from(row.units[2])]
}
fn order_rows(rows: &mut [Projected], ledger: &mut Ledger,
    mut poll: impl FnMut() -> Result<()>) -> Result<usize> {
    sort_rows(rows, mass_key, ledger, &mut poll)?;
    let mut prelude = 0;
    let mut sum = 0.0;
    loop {
        poll()?;
        ledger.charge(Category::Conversion, 1)?;
        if prelude == rows.len() { break; }
        // Access/bounds, u64->f64, scaling, addition, nextUp bit conversion
        // and increment, and comparison. Match packet's binary64 mass exactly.
        ledger.charge(Category::Conversion, 9)?;
        let mass = (rows[prelude].weight as f64) * MASS_SCALE;
        // Projected weights are positive and <= M; this probe is finite and
        // positive, so incrementing its binary64 encoding is exactly nextUp.
        let next = f64::from_bits((sum + mass).to_bits() + 1);
        if next > ADVISORY_ORDERING_HINT { break; }
        ledger.charge(Category::Conversion, 1)?;
        sum = next;
        prelude += 1;
    }
    // All suffix masses are >= the first nonfitting mass. With an aligned
    // host hint none can fit its remaining allowance, regardless of this
    // canonical reordering. With a different host budget soundness is still
    // entirely the host's responsibility: we drop or normalize nothing.
    ledger.charge(Category::Conversion, 2)?;
    sort_rows(&mut rows[prelude..], |row| row.units.map(u64::from), ledger, &mut poll)?;
    Ok(prelude)
}
// Fallible, allocation-free heapsort: O(n log n) work, O(1) scratch.
// Keys have a fixed scalar width (three coordinates, or mass + coordinates).
// Sorting/ordering calls this at each bounded heap step or scan checkpoint.
// Always sample at entry and at least once per 32 checkpoints.
fn chunk_clock(deadline: f64) -> impl FnMut() -> Result<()> {
    let mut step = 0u8;
    move || {
        let sample = step == 0;
        step = (step + 1) & 31;
        if sample { check(deadline) } else { Ok(()) }
    }
}
// Charge before each performed comparison/index/heap step, including bounds
// checks; never hide tuple/array Ord work or change ordering after a refusal.
// Poll at each heap step, with only a bounded fixed-width comparison between
// polls. A refusal may leave a permutation, but no current-date rows escape.
fn sort_rows<T: Copy, const N: usize>(rows: &mut [T], key: impl Fn(&T) -> [u64; N],
    ledger: &mut Ledger, mut poll: impl FnMut() -> Result<()>) -> Result<()> {
    fn less<T, const N: usize>(rows: &[T], a: usize, b: usize, key: &impl Fn(&T) -> [u64; N],
        ledger: &mut Ledger) -> Result<bool> {
        // Two row accesses/bounds checks and the fixed-width key reads/casts.
        ledger.charge(Category::Conversion, 4 + 6 * N as u64)?;
        let a = key(&rows[a]);
        let b = key(&rows[b]);
        let mut k = 0;
        loop {
            ledger.charge(Category::Conversion, 1)?;
            if k == N { return Ok(false); }
            // Two key accesses/bounds checks and one scalar comparison.
            ledger.charge(Category::Conversion, 5)?;
            match a[k].cmp(&b[k]) {
                std::cmp::Ordering::Less => return Ok(true),
                std::cmp::Ordering::Greater => return Ok(false),
                std::cmp::Ordering::Equal => {}
            }
            ledger.charge(Category::Conversion, 1)?;
            k += 1;
        }
    }
    fn sift<T: Copy, const N: usize>(rows: &mut [T], mut root: usize, end: usize,
        key: &impl Fn(&T) -> [u64; N], ledger: &mut Ledger,
        poll: &mut impl FnMut() -> Result<()>) -> Result<()> {
        loop {
            poll()?;
            ledger.charge(Category::Conversion, 2)?;
            // This guard also proves 2*root+1 < end, so child arithmetic
            // cannot overflow even at the largest representable slice length.
            if root >= end / 2 { return Ok(()); }
            ledger.charge(Category::Conversion, 4)?;
            let mut child = 2 * root + 1;
            let right = child + 1;
            if right < end && less(rows, child, right, key, ledger)? {
                child = right;
            }
            if !less(rows, root, child, key, ledger)? { return Ok(()); }
            ledger.charge(Category::Conversion, 8)?;
            rows.swap(root, child);
            root = child;
        }
    }
    poll()?;
    ledger.charge(Category::Conversion, 1)?;
    let len = rows.len();
    let mut root = len / 2;
    loop {
        poll()?;
        ledger.charge(Category::Conversion, 1)?;
        if root == 0 { break; }
        ledger.charge(Category::Conversion, 1)?;
        root -= 1;
        sift(rows, root, len, &key, ledger, &mut poll)?;
    }
    let mut end = len;
    loop {
        poll()?;
        ledger.charge(Category::Conversion, 1)?;
        if end <= 1 { break; }
        ledger.charge(Category::Conversion, 9)?;
        end -= 1;
        rows.swap(0, end);
        sift(rows, 0, end, &key, ledger, &mut poll)?;
    }
    Ok(())
}
fn checked_scaled(a: Pieces, b: Pieces, count: usize) -> Result<Pieces> {
    let mut out = [0;3];
    for k in 0..3 {
        let n = (b[k] as u128).checked_mul(count as u128).and_then(|v| v.checked_add(a[k] as u128)).filter(|&v| v <= SAFE as u128).ok_or("certified_law_raw_pieces_invalid")?;
        out[k] = n as u64;
    }
    Ok(out)
}
fn packet(kind: u32, day: u32, rows: &[Projected], meta: Json) -> Result<Vec<u8>> {
    if rows.len() > CHUNK || (kind != 3 && !rows.is_empty()) { return Err("joint_source_contract"); }
    let metadata = if meta.is_null() { Vec::new() } else { serde_json::to_vec(&meta).map_err(|_| "joint_source_contract")? };
    if metadata.len() > 4096 { return Err("joint_source_contract"); }
    let mut out = Vec::new();
    out.try_reserve_exact(24 + 20*rows.len() + metadata.len()).map_err(|_| "joint_source_memory_limit")?;
    out.extend_from_slice(b"JQS2");
    for word in [kind, day, NONE, rows.len() as u32, metadata.len() as u32] { out.extend_from_slice(&word.to_le_bytes()); }
    for row in rows {
        for n in row.units { out.extend_from_slice(&n.to_le_bytes()); }
        out.extend_from_slice(&((row.weight as f64) * MASS_SCALE).to_le_bytes());
    }
    out.extend_from_slice(&metadata); Ok(out)
}
fn normal(reason: &str) -> bool {
    matches!(reason, "request_budget_exhausted" | "joint_source_work_limit" | "joint_source_memory_limit" |
        "joint_source_integer_limit" | "managed_payload_ceiling" | "certified_supply_support_limit" | "exact_support_limit")
}
enum Session { Live(Request), Failed { last_acked: usize, work: Work } }
impl Session {
    fn failed(self) -> Self { match self { Self::Live(r) => Self::Failed { last_acked: r.last_acked, work: r.work }, failed => failed } }
}
static mut SESSION: Option<Session> = None;
/// Allocation-free telemetry: 0 combined raw, 1 probability row peak,
/// 2 source byte peak, 3 exact-law row peak, 4 transform complex-slot peak,
/// 5 host raw, 6 ceil(combined raw/8), 7 last acknowledged day.
/// 8..15 native raw Roots/Forward/Powers/Filters/Fold/Inverse/Conversion/Physical.
#[no_mangle]
pub unsafe extern "C" fn certified_joint_diagnostic(index: u32) -> usize {
    let (w, acked) = match SESSION.as_ref() { Some(Session::Live(r)) => (&r.work, r.last_acked), Some(Session::Failed { work, last_acked }) => (work, *last_acked), None => return 0 };
    match index {
        0 => w.ledger.total as usize, 1 => w.peak_rows, 2 => w.peak_bytes, 3 => w.max_exact_rows,
        4 => w.transform_coeffs, 5 => w.host as usize, 6 => w.ledger.mac_equivalent() as usize, 7 => acked,
        8..=14 => w.ledger.scalar[(index-8) as usize] as usize,
        15 => w.ledger.scalar[Category::Physical as usize].saturating_sub(w.host) as usize,
        _ => 0,
    }
}
pub(crate) fn version() -> u32 { 2 }
pub(crate) unsafe fn clear() { SESSION = None; }
unsafe fn failure(reason: &'static str) -> u32 {
    let failed = SESSION.take().unwrap_or_else(|| Session::Failed { last_acked: 0, work: Work::default() }).failed();
    let last = match &failed { Session::Failed { last_acked, .. } => *last_acked, _ => unreachable!() };
    SESSION = Some(failed);
    let reason = if normal(reason) || matches!(reason, "joint_source_contract" | "joint_source_lifecycle" | "certified_law_raw_pieces_invalid") { reason } else { "joint_source_contract" };
    OUTPUT = packet(7, last as u32, &[], json!({"reason": reason, "lastAckedDay": last})).expect("bounded joint source error packet");
    if normal(reason) { 1 } else { 2 }
}
pub(crate) unsafe fn begin() -> u32 {
    let run = || -> Result<Request> {
        if SESSION.is_some() { return Err("joint_source_lifecycle"); }
        if INPUT.len() > 4096 { return Err("joint_source_contract"); }
        let input: Begin = serde_json::from_slice(&INPUT).map_err(|_| "joint_source_contract")?;
        let hash = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if input.algorithm != ALGORITHM || !hash(&input.source_identity) || !hash(&input.source_key) || !hash(&input.projection_key) { return Err("joint_source_contract"); }
        SESSION = Some(Session::Failed { last_acked: 0, work: Work::host_debit(input.host_performed_work) });
        let engine = ENGINE.as_mut().ok_or("joint_source_lifecycle")?;
        let stock: Units = [usize::try_from(input.stock[0]).map_err(|_| "joint_source_contract")?, usize::try_from(input.stock[1]).map_err(|_| "joint_source_contract")?, usize::try_from(input.stock[2]).map_err(|_| "joint_source_contract")?];
        if engine.configured_source_root != Some((input.sid, stock)) || !engine.current_request.is_some_and(|(sid, actual, _)| sid == input.sid && actual == stock) { return Err("joint_source_contract"); }
        let caps = *engine.caps.get(input.sid).ok_or("joint_source_contract")?;
        let deadline = engine.deadline;
        let row_limit = if engine.max_support < 25_000 { engine.max_support } else { ROWS };
        // Reusable exact memo is not authority. Preserve Current, primary
        // witnesses and every cumulative counter while releasing its backing.
        engine.memo = HashMap::new();
        let supply = SUPPLY.take().ok_or("joint_source_lifecycle")?;
        let work = match SESSION.as_mut() {
            Some(Session::Failed { work, .. }) => work,
            _ => return Err("joint_source_lifecycle"),
        };
        Request::new(supply, input, caps, deadline, row_limit, work)
    };
    match run() {
        Ok(r) => { SESSION = Some(Session::Live(r)); match packet(0,0,&[],Json::Null) { Ok(b) => { OUTPUT=b; 0 }, Err(e) => failure(e) } }
        Err(e) => failure(e),
    }
}
pub(crate) unsafe fn next() -> u32 {
    let result = match SESSION.as_mut() { Some(Session::Live(r)) => r.next(), _ => Err("joint_source_lifecycle") };
    match result { Ok(b) => { OUTPUT=b; 0 }, Err(e) => failure(e) }
}
pub(crate) unsafe fn ack(day: u32) -> u32 {
    let result = match SESSION.as_mut() { Some(Session::Live(r)) => r.ack(day as usize), _ => Err("joint_source_lifecycle") };
    match result { Ok(()) => 0, Err(e) => failure(e) }
}
#[cfg(test)]
#[path = "joint_source_tests.rs"]
mod tests;
