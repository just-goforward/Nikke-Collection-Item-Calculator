mod daily;

use super::{
    check, spectral::{self, Category::*, Complex, Ledger, HALF, RAW, SMALL, UNIT},
    spectral_roots, supply::{Pieces, Supply, SAFE}, Result, Units,
};
use crate::{allocation, budget, game};
use num_traits::{ToPrimitive, Zero};
use serde::Deserialize;
use std::io::Write;

const M: u64 = 1u64 << 63;
const MASS_SCALE: f64 = 1.0 / M as f64;
const ROWS: usize = 1_000_000;
const CHUNK: usize = 32;
const SCRATCH: usize = 384 * 1024;
const PHYSICAL_SCRATCH: usize = 48 * 1024 * 1024;
const MEMORY: &str = "joint_source_memory_limit";
const CONTRACT: &str = "joint_source_contract";
const LIFECYCLE: &str = "joint_source_lifecycle";
const INTEGER: &str = "joint_source_integer_limit";
const WORK: &str = "joint_source_work_limit";
const SUPPORT: &str = "certified_supply_support_limit";
type Atom = (Pieces, u64);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Begin {
    algorithm: String, source_identity: String, source_key: String, projection_key: String,
    sid: usize, stock: Pieces, windows: [[i64; 3]; 14],
    source_error_bounds: [f64; 14], host_performed_work: u64,
}

#[derive(Clone, Copy)]
struct Projected { units: [u32; 3], weight: u64 }
#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase { Date, Mixture, Rows, MixtureEnd, DateEnd, Ack, Done }

#[derive(Default)]
struct Work { ledger: Ledger, live: usize, rows: usize }
fn add(a: usize, b: usize) -> Result<usize> { a.checked_add(b).ok_or(MEMORY) }
fn bytes<T>(n: usize) -> Result<usize> { n.checked_mul(size_of::<T>()).ok_or(MEMORY) }
impl Work {
    fn admit(&self, extra: usize, rows: usize, deadline: f64) -> Result<()> {
        check(deadline)?;
        let need = add(extra, SCRATCH)?;
        if add(self.live, need)? > budget::MANAGED || add(self.rows, rows)? > ROWS { return Err(MEMORY); }
        if !allocation::can_admit(need) { return Err("managed_payload_ceiling"); }
        Ok(())
    }
    fn vector<T>(&mut self, n: usize, atoms: bool, deadline: f64) -> Result<Vec<T>> {
        self.admit(bytes::<T>(n)?, if atoms { n } else { 0 }, deadline)?;
        let mut out = Vec::new();
        out.try_reserve_exact(n).map_err(|_| MEMORY)?;
        self.live = add(self.live, bytes::<T>(out.capacity())?)?;
        if atoms { self.rows = add(self.rows, out.capacity())?; }
        self.admit(0, 0, deadline)?;
        Ok(out)
    }
    fn release<T>(&mut self, out: Vec<T>, atoms: bool) {
        self.live -= out.capacity() * size_of::<T>();
        if atoms { self.rows -= out.capacity(); }
    }
    fn complex(&mut self, n: usize, deadline: f64) -> Result<Vec<Complex>> {
        let mut out = self.vector(n, false, deadline)?;
        out.resize(n, Complex::ZERO);
        Ok(out)
    }
    fn powers(&mut self, builder: &spectral::PowerBuilder, deadline: f64) -> Result<Vec<spectral::PowerStep>> {
        if builder.steps().len() == 1 { return Ok(Vec::new()); }
        let mut steps = self.vector(builder.steps().len(), false, deadline)?;
        steps.extend_from_slice(builder.steps());
        Ok(steps)
    }
}

struct Law {
    counts: [usize; 14], atoms: Vec<Atom>, masses: [f64; 5], spectrum: Vec<Complex>,
    z_prefix: usize, powers: Vec<spectral::PowerStep>, power_result: usize, group: usize, first: bool,
}
struct Product {
    schedule: [usize; 14], powers: Vec<spectral::PowerStep>,
    outputs: [usize; 14], offset: usize,
}
pub(super) struct Request {
    supply: Supply, stock: Pieces, caps: Units, windows: [[i64; 3]; 14],
    minima: [Pieces; 14], maxima: [Pieces; 14],
    spectra: Vec<Complex>, points: Vec<Projected>, projected: Vec<Projected>,
    deadline: f64, row_limit: usize, day: usize, offset: usize, last_acked: usize,
    phase: Phase, prepared: bool, work: Work,
}

pub(super) enum Session {
    Prepared(Supply),
    Live(Request),
    Failed(usize),
}
impl Session {
    pub fn begin(&mut self, buf: &[u8], root: (usize, Pieces, usize), max_support: usize, deadline: f64) -> Result<Vec<u8>> {
        if !matches!(self, Self::Prepared(_)) { return Err(LIFECYCLE); }
        if buf.len() > 4096 { return Err(CONTRACT); }
        if !allocation::can_admit(SCRATCH) { return Err("managed_payload_ceiling"); }
        let input: Begin = serde_json::from_slice(buf).map_err(|_| CONTRACT)?;
        let hash = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if input.algorithm != "joint-spectral-mixture-v3" || !hash(&input.source_identity)
            || !hash(&input.source_key) || !hash(&input.projection_key)
            || input.sid != root.0 || input.stock != root.1 {
            return Err(CONTRACT);
        }
        let Self::Prepared(supply) = std::mem::replace(self, Self::Failed(0)) else { unreachable!() };
        let limit = if max_support < 25_000 { max_support } else { ROWS };
        *self = Self::Live(Request::new(supply, input, deadline, limit)?);
        packet(0, 0, &[], None)
    }
    fn live(&mut self, deadline: f64) -> Result<&mut Request> {
        let Self::Live(r) = self else { return Err(LIFECYCLE) };
        r.deadline = deadline;
        r.supply.deadline = deadline;
        Ok(r)
    }
    pub fn next(&mut self, deadline: f64) -> Result<Vec<u8>> {
        self.live(deadline)?.next()
    }
    pub fn ack(&mut self, day: usize, deadline: f64) -> Result<()> {
        let r = self.live(deadline)?;
        check(deadline)?;
        if r.phase != Phase::Ack || day != r.day || day != r.last_acked + 1 { return Err(LIFECYCLE); }
        r.last_acked = day;
        r.day += 1;
        r.phase = if day == 14 { Phase::Done } else { Phase::Date };
        Ok(())
    }
    pub fn fail(&mut self) -> usize {
        let last = match self {
            Self::Prepared(_) => 0,
            Self::Live(r) => r.last_acked,
            Self::Failed(day) => *day,
        };
        *self = Self::Failed(last);
        last
    }
}

impl Request {
    fn new(mut supply: Supply, input: Begin, deadline: f64, row_limit: usize) -> Result<Self> {
        check(deadline)?;
        let expected = match supply.model.snapshot_version.as_str() {
            "certified-daily-v1" | "certified-daily-v5" => 3,
            "certified-daily-v2" | "certified-daily-v3" | "certified-daily-v4" => 4,
            _ => return Err(CONTRACT),
        };
        if supply.priors.len() != expected || input.stock.iter().any(|&n| n > SAFE)
            || supply.model.events.iter().any(|e| !(1..=14).contains(&e.day))
            || supply.model.events.windows(2).any(|w| w[0].day > w[1].day)
            || input.source_error_bounds.iter().any(|e| !e.is_finite() || *e < 0.0 || *e > 2.0) {
            return Err(CONTRACT);
        }
        for window in input.windows {
            for k in 0..3 {
                if window[k].unsigned_abs() > SAFE || (i128::from(window[k]) + i128::from(input.stock[k])) % 10 != 0 {
                    return Err(CONTRACT);
                }
            }
        }
        let mut work = Work::default();
        work.ledger.charge(Physical, input.host_performed_work)?;
        supply.clear_source_memos();
        supply.deadline = deadline;
        let (model_bytes, model_rows) = supply.source_model_footprint()?;
        work.ledger.charge(Physical, (model_bytes / 4 + 256) as u64)?;
        work.live = add(model_bytes, size_of::<Self>())?;
        work.rows = model_rows;
        work.admit(0, 0, deadline)?;
        Ok(Self { supply, stock: input.stock, caps: game::CAPS[input.sid], windows: input.windows,
            minima: [[SAFE; 3]; 14], maxima: [[0; 3]; 14], spectra: Vec::new(), points: Vec::new(), projected: Vec::new(),
            deadline, row_limit, day: 1, offset: 0, last_acked: 0, phase: Phase::Date, prepared: false, work })
    }
    fn admit_prior(&mut self, cohort: usize) -> Result<()> {
        let prior = &self.supply.priors[cohort];
        self.work.ledger.charge(Conversion, 6)?;
        let bits = prior.numer().bits().checked_add(prior.denom().bits()).ok_or(INTEGER)?;
        let bytes = usize::try_from(bits.div_ceil(8)).map_err(|_| INTEGER)?;
        let scratch = bytes.checked_mul(8).and_then(|n| n.checked_add(8192)).ok_or(INTEGER)?;
        if scratch > 64 * 1024 * 1024 { return Err(INTEGER); }
        self.work.admit(scratch, 0, self.deadline)
    }
    fn physical(&mut self, id: &str, cohort: usize) -> Result<(Vec<Atom>, Pieces, Pieces)> {
        self.supply.clear_source_memos();
        let physical_rows = self.supply.source_physical_rows(id)?;
        self.work.ledger.charge(Physical, (physical_rows / 4 + id.len() + 64) as u64)?;
        self.work.admit(PHYSICAL_SCRATCH, physical_rows, self.deadline)?;
        self.supply.meter = Some(std::mem::take(&mut self.work.ledger));
        let result = self.supply.law(id, cohort);
        self.work.ledger = self.supply.meter.take().unwrap();
        let law = result?;
        if law.len() > self.row_limit { return Err(SUPPORT); }
        let (cache, cache_rows) = self.supply.source_cache_footprint()?;
        self.work.live = add(self.work.live, cache)?;
        self.work.rows = add(self.work.rows, cache_rows)?;
        self.work.admit(0, 0, self.deadline)?;
        let mut atoms = self.work.vector::<Atom>(law.len(), true, self.deadline)?;
        let mut lo = [SAFE; 3];
        let mut hi = [0; 3];
        let mut total = 0;
        let mut integers = 0;
        for row in law.iter() {
            check(self.deadline)?;
            self.work.ledger.charge(Physical, 16)?;
            if row.mass.numer().bits() > 2048 || row.mass.denom().bits() > 2048 { return Err(INTEGER); }
            integers = add(integers, 128 + (row.mass.numer().bits() + row.mass.denom().bits()).div_ceil(8) as usize)?;
            if integers > 64 * 1024 * 1024 { return Err(INTEGER); }
            if row.mass.numer().sign() != num_bigint::Sign::Plus || row.mass.numer() > row.mass.denom() { return Err(CONTRACT); }
            for k in 0..3 {
                if row.pieces[k] > SAFE { return Err("certified_law_raw_pieces_invalid"); }
                lo[k] = lo[k].min(row.pieces[k]);
                hi[k] = hi[k].max(row.pieces[k]);
            }
            let weight = ((row.mass.numer() << 63usize) / row.mass.denom()).to_u64().ok_or(CONTRACT)?;
            total = sum_weight(total, weight)?;
            atoms.push((row.pieces, weight));
        }
        drop(law);
        self.supply.clear_source_memos();
        self.work.live -= cache;
        self.work.rows -= cache_rows;
        if atoms.is_empty() { return Err(CONTRACT); }
        Ok((atoms, lo, hi))
    }
    fn law_id(&self, e: usize, r: usize) -> Result<String> {
        let id = &self.supply.model.events[e].refs[r].law_id;
        self.work.admit(id.len().checked_mul(3).ok_or(MEMORY)?, 0, self.deadline)?;
        Ok(id.clone())
    }
    // Even deterministic-looking IDs may have a finite override. Only
    // guaranteed gains across every positive cohort may saturate an axis.
    fn marginal_stops(&mut self, ids: &[(usize, usize)]) -> Result<Units> {
        let mut lower = [[0u64; 3]; 14];
        for &(e, r) in ids {
            check(self.deadline)?;
            self.work.ledger.charge(Physical, 1)?;
            if !self.supply.model.events[e].refs[r].law_id.starts_with("deterministic:") { continue; }
            let id = self.law_id(e, r)?;
            let mut minimum = [SAFE; 3];
            for cohort in 0..self.supply.priors.len() {
                if self.supply.priors[cohort].is_zero() { continue; }
                let (atoms, lo, _) = self.physical(&id, cohort)?;
                self.work.ledger.charge(Physical, 3)?;
                for k in 0..3 { minimum[k] = minimum[k].min(lo[k]); }
                self.work.release(atoms, true);
            }
            for event in &self.supply.model.events {
                check(self.deadline)?;
                for reference in &event.refs {
                    self.work.ledger.charge(Physical, 1)?;
                    if reference.law_id != id { continue; }
                    for total in &mut lower[event.day-1..] {
                        self.work.ledger.charge(Physical, 6)?;
                        *total = checked_scaled(*total, minimum, reference.count)?;
                    }
                }
            }
        }
        let mut stops = [14; 3];
        for (day, gain) in lower.into_iter().enumerate() {
            self.work.ledger.charge(Physical, 12)?;
            let absolute = checked_scaled(self.stock, gain, 1)?;
            for k in 0..3 {
                if stops[k] == 14 && absolute[k] / 10 >= self.caps[k] as u64 { stops[k] = day; }
            }
        }
        Ok(stops)
    }
    fn prepare(&mut self) -> Result<()> {
        if self.prepared { return Ok(()); }
        let deadline = self.deadline;
        self.work.ledger.charge(Physical, 3)?;
        let capped_point = (0..3).all(|k| self.stock[k] / 10 >= self.caps[k] as u64);
        let count = self.supply.model.events.iter().map(|e| e.refs.len()).sum::<usize>();
        let mut ids = self.work.vector::<(usize, usize)>(count, false, deadline)?;
        for (e, event) in self.supply.model.events.iter().enumerate() {
            for (r, reference) in event.refs.iter().enumerate() {
                self.work.ledger.charge(Physical, (ids.len() + 1) as u64)?;
                if reference.count > 0 && !ids.iter().any(|&(a,b)| self.supply.model.events[a].refs[b].law_id == reference.law_id) {
                    ids.push((e,r));
                }
            }
        }
        let stops = if capped_point { [0; 3] } else { self.marginal_stops(&ids)? };
        let mut raw_roots = [[Complex::ZERO; 300]; 3];
        let mut small_roots = [[Complex::ZERO; 30]; 3];
        for cohort in 0..self.supply.priors.len() {
            if self.supply.priors[cohort].is_zero() { continue; }
            check(deadline)?;
            let mut laws = self.work.vector::<Law>(ids.len(), false, deadline)?;
            let mut shifts = [[0u64; 3]; 14];
            let mut low = [[0u64; 3]; 14];
            let mut high = [[0u64; 3]; 14];
            for &(e, r) in &ids {
                let id = self.law_id(e, r)?;
                let mut counts = [0usize; 14];
                for event in &self.supply.model.events {
                    for reference in &event.refs {
                        self.work.ledger.charge(Physical, 1)?;
                        if reference.law_id == id {
                            counts[event.day-1] = counts[event.day-1].checked_add(reference.count).ok_or(WORK)?;
                        }
                    }
                }
                for d in 1..14 { counts[d] = counts[d].checked_add(counts[d-1]).ok_or(WORK)?; }
                let (mut atoms, min, max) = self.physical(&id, cohort)?;
                for d in 0..14 {
                    self.work.ledger.charge(Physical, 24)?;
                    low[d] = checked_scaled(low[d], min, counts[d])?;
                    high[d] = checked_scaled(high[d], max, counts[d])?;
                    checked_scaled(self.stock, high[d], 1)?;
                }
                if min == max || capped_point {
                    self.work.ledger.charge(Physical, 14 * 6)?;
                    for d in 0..14 { shifts[d] = checked_scaled(shifts[d], min, counts[d])?; }
                    self.work.release(atoms, true);
                    continue;
                }
                if self.spectra.is_empty() {
                    for k in 0..3 {
                        spectral_roots::fill(&mut raw_roots[k][..RAW[k]], &mut self.work.ledger)?;
                        spectral_roots::fill(&mut small_roots[k][..UNIT[k]], &mut self.work.ledger)?;
                    }
                    self.spectra = self.work.complex(14 * SMALL, deadline)?;
                }
                // Merge raw periodic residues in Q63 before conversion to f64.
                self.work.ledger.charge(Conversion, atoms.len() as u64 * 8)?;
                for atom in &mut atoms { for k in 0..3 { atom.0[k] %= RAW[k] as u64; } }
                sort_rows(&mut atoms, |a| [a.0[2], a.0[1], a.0[0]], &mut self.work.ledger, chunk_clock(deadline))?;
                let mut end = 0;
                for i in 0..atoms.len() {
                    if atoms[i].1 == 0 { continue; }
                    if end > 0 && atoms[end-1].0 == atoms[i].0 {
                        atoms[end-1].1 = sum_weight(atoms[end-1].1, atoms[i].1)?;
                    } else { atoms[end] = atoms[i]; end += 1; }
                }
                atoms.truncate(end);
                let mut masses = [0.0; 5];
                let mut spectrum = Vec::new();
                if atoms.len() > 5 {
                    spectrum = self.work.complex(HALF, deadline)?;
                    spectral::forward_half(&atoms, &mut spectrum, [&raw_roots[0][..300], &raw_roots[1][..120], &raw_roots[2][..80]],
                        &mut self.work.ledger, || check(deadline))?;
                    self.work.release(atoms, true);
                    atoms = Vec::new();
                } else {
                    for (j, atom) in atoms.iter().enumerate() {
                        self.work.ledger.charge(Conversion, 2)?;
                        masses[j] = atom.1 as f64 * MASS_SCALE;
                    }
                }
                let z_prefix = atoms.iter().take_while(|(p,_)| p[2] == 0).count();
                laws.push(Law { counts, atoms, masses, spectrum, z_prefix, powers: Vec::new(), power_result: 0, group: 0, first: false });
            }
            for d in 0..14 {
                for k in 0..3 {
                    self.minima[d][k] = self.minima[d][k].min(low[d][k]);
                    self.maxima[d][k] = self.maxima[d][k].max(high[d][k]);
                }
            }
            if laws.is_empty() {
                if self.points.capacity() == 0 {
                    self.points = self.work.vector::<Projected>(14 * self.supply.priors.len(), true, deadline)?;
                }
                self.admit_prior(cohort)?;
                let prior = &self.supply.priors[cohort];
                self.work.ledger.charge(Conversion, 4)?;
                let weight = ((prior.numer() << 63usize) / prior.denom()).to_u64().ok_or(CONTRACT)?;
                for shift in shifts {
                    self.work.ledger.charge(Conversion, 12)?;
                    let raw = checked_scaled(self.stock, shift, 1)?;
                    self.points.push(Projected { units: std::array::from_fn(|k| (raw[k] / 10).min(self.caps[k] as u64) as u32), weight });
                }
            } else {
                self.mix(cohort, &mut laws, shifts, stops, &raw_roots, &small_roots)?;
            }
            for law in laws.drain(..) {
                self.work.release(law.atoms, true);
                self.work.release(law.spectrum, false);
                self.work.release(law.powers, false);
            }
            self.work.release(laws, false);
        }
        self.work.release(ids, false);
        for day in self.spectra.chunks_exact_mut(SMALL) {
            spectral::inverse_small(day, [&small_roots[0][..30], &small_roots[1][..12], &small_roots[2][..8]],
                &mut self.work.ledger, || check(deadline))?;
        }
        self.prepared = true;
        Ok(())
    }

    fn mix(&mut self, cohort: usize, laws: &mut [Law], shifts: [Pieces; 14], stops: Units,
        raw_roots: &[[Complex; 300]; 3], small_roots: &[[Complex; 30]; 3]) -> Result<()> {
        let deadline = self.deadline;
        let mut local = self.work.complex(14 * SMALL, deadline)?;
        let mut builder = spectral::PowerBuilder::new();
        let mut products = self.work.vector::<Product>(laws.len(), false, deadline)?;
        // Proportional schedules share one factor within this cohort only.
        for law in laws.iter_mut() {
            let mut divisor = 0usize;
            for &count in &law.counts {
                let mut b = count;
                while b != 0 {
                    self.work.ledger.charge(Powers, 1)?;
                    (divisor, b) = (b, divisor % b);
                }
            }
            if divisor == 0 { return Err(CONTRACT); }
            self.work.ledger.charge(Powers, 14)?;
            let schedule = law.counts.map(|n| n / divisor);
            builder.compile(&[divisor], &mut self.work.ledger, || check(deadline))?;
            law.powers = self.work.powers(&builder, deadline)?;
            law.power_result = builder.outputs[0];
            law.group = match products.iter().position(|p| p.schedule == schedule) {
                Some(group) => group,
                None => {
                    law.first = true;
                    products.push(Product { schedule, powers: Vec::new(), outputs: [spectral::NO_POWER; 14], offset: 0 });
                    products.len()-1
                }
            };
        }
        let residues: [Pieces; 14] = std::array::from_fn(|d| std::array::from_fn(|k| (self.stock[k] + shifts[d][k]) % 10));
        let mut groups = [0usize; 14];
        let mut group_count = 0;
        let mut date_bits = [0u16; 14];
        for d in 0..14 {
            let g = (0..d).find(|&p| residues[p] == residues[d]).unwrap_or(d);
            if g == d { groups[group_count] = d; group_count += 1; }
            date_bits[g] |= 1 << d;
        }
        let groups = &groups[..group_count];
        let mut product_slots = 0usize;
        for product in &mut products {
            let mut targets = [0usize; 14];
            for d in 0..14 {
                let previous = (0..d).rev().find(|&p| residues[p] == residues[d]);
                self.work.ledger.charge(Powers, 1)?;
                targets[d] = product.schedule[d] - previous.map_or(0, |p| product.schedule[p]);
            }
            builder.compile(&targets, &mut self.work.ledger, || check(deadline))?;
            product.powers = self.work.powers(&builder, deadline)?;
            product.outputs = builder.outputs;
            product.offset = product_slots;
            product_slots = add(product_slots, product.powers.len().max(1))?;
        }
        let law_slots = laws.iter().map(|law| law.powers.len()).max().unwrap_or(0).max(1);
        let mut power_values = self.work.complex(add(product_slots, law_slots)?, deadline)?;
        let mut filters = [[[Complex::ZERO; 300]; 3]; 14];
        for &g in groups {
            for k in 0..3 {
                spectral::axis_filter(&raw_roots[k][..RAW[k]], residues[g][k], &mut filters[g][k][..RAW[k]], &mut self.work.ledger)?;
            }
        }
        let mut coefficients = self.work.complex(products.len(), deadline)?;
        let mut xy = self.work.vector::<[Complex; 5]>(laws.len(), false, deadline)?;
        xy.resize(laws.len(), [Complex::ZERO; 5]);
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
        // A z sweep has one zero mode and 70 nonzero modes. Prepay the
        // exponent graph and sparse terms independently of coefficient values.
        let static_powers = 6 * (laws.iter().map(|l| l.powers.len().saturating_sub(1) + usize::from(!l.first)).sum::<usize>()
            + products.iter().map(|p| p.powers.len().saturating_sub(1)).sum::<usize>()) as u64;
        let mut fwd = [0u64; 2];
        let sparse_atoms = laws.iter().map(|l| l.atoms.len() as u64).sum::<u64>();
        let mut prepaid_indices = 2 * sparse_atoms * if stops[2] == 0 { 1 } else { 71 };
        self.work.ledger.charge(Forward, prepaid_indices)?;
        let mut zkeys = self.work.vector::<[[u8; 5]; 80]>(laws.len(), false, deadline)?;
        for law in laws.iter() {
            let mut keys = [[0u8; 5]; 80];
            for z in 0..80 {
                if z != 0 && (z % 8 == 0 || stops[2] == 0) { continue; }
                for (j, &(p, _)) in law.atoms.iter().enumerate() {
                    let index = (z * p[2] as usize) % 80;
                    keys[z][j] = index as u8;
                    fwd[usize::from(z != 0)] += 2 + 2*u64::from(j != 0) + 6*u64::from(index != 0);
                }
            }
            zkeys.push(keys);
        }
        self.work.ledger.charge(Powers, (128 + laws.len()*8) as u64)?;
        let daily = daily::Daily::compile(laws, &products, groups, stops);
        let ledger = &mut self.work.ledger;
        for x in 0..151 {
            if x != 0 && x % 30 == 0 { continue; }
            let x_until = if x == 0 { 14 } else { stops[0] };
            if x_until == 0 { continue; }
            for y in 0..120 {
                if y != 0 && y % 12 == 0 { continue; }
                ledger.charge(Fold, 1)?;
                let xy_until = x_until.min(if y == 0 { 14 } else { stops[1] });
                if xy_until == 0 { continue; }
                check(deadline)?;
                for (i, law) in laws.iter().enumerate() {
                    for (j, &(p, _)) in law.atoms.iter().enumerate() {
                        ledger.charge(Forward, 4)?;
                        let a = raw_roots[0][(x * p[0] as usize) % 300];
                        let b = raw_roots[1][(y * p[1] as usize) % 120];
                        let value = ledger.multiply(a, b, Forward)?;
                        ledger.charge(Conversion, 2)?;
                        xy[i][j] = value.scale(law.masses[j]);
                    }
                }
                let mut filter_xy = [Complex::ZERO; 14];
                for &g in groups {
                    if g < xy_until { filter_xy[g] = ledger.multiply(filters[g][0][x], filters[g][1][y], Filters)?; }
                }
                let mirror = x != 0 && x != 150;
                let other = xy_until.min(stops[2]);
                let modes = if other == 0 { 1 } else { 71 };
                if daily.is_some() {
                    // 71 active modes. Exactly 11 z modes can map to their
                    // own mirror when both x and y are also self-conjugate.
                    let self_pairs = if mirror && x%30 == 15 && y%6 == 0 {11} else {0};
                    ledger.charge(Fold, 12 + 5*71 + 2*14*(71+self_pairs))?;
                } else {
                    ledger.charge(Fold, 71 + (xy_until + 70*other) as u64 * if mirror {4} else {2})?;
                }
                ledger.charge(Powers, static_powers * modes + 6*(ends[xy_until] + 70*ends[other]) as u64)?;
                ledger.charge(Forward, fwd[0] + if other == 0 { 0 } else { fwd[1] } - prepaid_indices)?;
                prepaid_indices = 0;
                for (i, law) in laws.iter().enumerate() {
                    if law.z_prefix == 0 { continue; }
                    let mut sum = xy[i][0];
                    for &term in &xy[i][1..law.z_prefix] { sum = sum.add(term); }
                    if law.z_prefix == law.atoms.len() && !law.powers.is_empty() {
                        spectral::evaluate_prepaid(&law.powers, sum, &mut power_values[product_slots..]);
                        sum = power_values[product_slots + law.power_result];
                    }
                    xy[i][0] = sum;
                }
                if let Some(plan) = &daily {
                    plan.sweep(x, y, mirror, &xy, &zkeys, &raw_roots[2], filter_xy[0],
                        &filters[0][2], &mut power_values, product_slots, &mut local, ledger)?;
                    continue;
                }
                for z in 0..80 {
                    if z != 0 && z % 8 == 0 { continue; }
                    let until = xy_until.min(if z == 0 { 14 } else { stops[2] });
                    if until == 0 { continue; }
                    for (i, law) in laws.iter().enumerate() {
                        let mut value = if !law.spectrum.is_empty() {
                            law.spectrum[(x * 120 + y) * 80 + z]
                        } else {
                            let mut sum = xy[i][0];
                            for j in law.z_prefix..law.atoms.len() {
                                let index = zkeys[i][z][j] as usize;
                                let term = if index == 0 { xy[i][j] } else { xy[i][j].times(raw_roots[2][index]) };
                                if j == 0 { sum = term; } else { sum = sum.add(term); }
                            }
                            sum
                        };
                        let prepaid = law.z_prefix != 0 && law.z_prefix == law.atoms.len();
                        if !prepaid && !law.powers.is_empty() {
                            spectral::evaluate_prepaid(&law.powers, value, &mut power_values[product_slots..]);
                            value = power_values[product_slots + law.power_result];
                        }
                        if law.first { coefficients[law.group] = value; }
                        else { coefficients[law.group] = coefficients[law.group].times(value); }
                    }
                    for (i, product) in products.iter().enumerate() {
                        let end = product.offset + product.powers.len().max(1);
                        spectral::evaluate_prepaid(&product.powers, coefficients[i], &mut power_values[product.offset..end]);
                    }
                    let pos = ((x % 30) * 12 + y % 12) * 8 + z % 8;
                    let neg = (((300-x) % 30) * 12 + (120-y) % 12) * 8 + (80-z) % 8;
                    for &g in groups {
                        if g >= until { continue; }
                        let mut weighted = ledger.multiply(filter_xy[g], filters[g][2][z], Filters)?;
                        let mut dates = date_bits[g] & ((1 << until) - 1);
                        while dates != 0 {
                            let d = dates.trailing_zeros() as usize;
                            dates &= dates - 1;
                            for &slot in &slots[ends[d]..ends[d+1]] { weighted = weighted.times(power_values[slot]); }
                            let cell = &mut local[pos*14 + d];
                            *cell = cell.add(weighted);
                            if mirror {
                                let cell = &mut local[neg*14 + d];
                                cell.re += weighted.re;
                                cell.im += -weighted.im;
                            }
                        }
                    }
                }
            }
        }
        if daily.is_some() { daily::restore(&mut local, ledger, deadline)?; }
        self.work.release(zkeys, false);
        self.work.release(slots, false);
        self.work.release(coefficients, false);
        self.work.release(xy, false);
        self.work.release(power_values, false);
        for product in products.drain(..) { self.work.release(product.powers, false); }
        self.work.release(products, false);
        self.admit_prior(cohort)?;
        let prior = self.supply.priors[cohort].to_f64().ok_or(CONTRACT)?;
        let ledger = &mut self.work.ledger;
        ledger.charge(Conversion, 3)?;
        for d in 0..14 {
            ledger.charge(Filters, 9)?;
            let shift: Units = std::array::from_fn(|k| (((self.stock[k] + shifts[d][k]) / 10) % UNIT[k] as u64) as usize);
            for x in 0..30 {
                for y in 0..12 {
                    check(deadline)?;
                    ledger.charge(Filters, 4)?;
                    let phase_xy = ledger.multiply(small_roots[0][(x*shift[0])%30], small_roots[1][(y*shift[1])%12], Filters)?;
                    for z in 0..8 {
                        ledger.charge(Filters, 2)?;
                        let phase = ledger.multiply(phase_xy, small_roots[2][(z*shift[2])%8], Filters)?;
                        let bin = (x*12+y)*8+z;
                        let value = ledger.multiply(local[bin*14+d], phase, Filters)?;
                        ledger.charge(Fold, 2)?;
                        ledger.accumulate(&mut self.spectra[d*SMALL + bin], value.scale(prior), Fold)?;
                    }
                }
            }
        }
        self.work.release(local, false);
        Ok(())
    }

    fn project(&mut self) -> Result<()> {
        self.prepare()?;
        let d = self.day - 1;
        let capacity = self.supply.priors.len() + if self.spectra.is_empty() { 0 } else { SMALL };
        self.projected = self.work.vector::<Projected>(capacity, true, self.deadline)?;
        let mut remaining = M;
        for block in self.points.chunks_exact(14) {
            self.work.ledger.charge(Conversion, 1)?;
            let mut row = block[d];
            row.weight = row.weight.min(remaining);
            remaining -= row.weight;
            if row.weight != 0 { self.projected.push(row); }
        }
        if !self.spectra.is_empty() {
            for index in 0..SMALL {
                if index % 64 == 0 { check(self.deadline)?; }
                self.work.ledger.charge(Conversion, 48)?;
                let q = self.spectra[d*SMALL+index].re;
                if !q.is_finite() || q.abs() > 2.0 { return Err(CONTRACT); }
                if q <= 0.0 { continue; }
                let weight = ((q * M as f64) as u64).min(remaining);
                remaining -= weight;
                if weight == 0 { continue; }
                let periodic = [index / 96, (index / 8) % 12, index % 8];
                let units = std::array::from_fn(|k| {
                    let base = (i128::from(self.stock[k]) + i128::from(self.windows[d][k])) / 10;
                    let unit = base + (periodic[k] as i128 - base).rem_euclid(UNIT[k] as i128);
                    let lo = ((self.stock[k] + self.minima[d][k]) / 10) as i128;
                    let hi = ((self.stock[k] + self.maxima[d][k]) / 10) as i128;
                    unit.max(lo).min(hi).min(self.caps[k] as i128) as u32
                });
                self.projected.push(Projected { units, weight });
            }
        }
        sort_projected::<false>(&mut self.projected, &mut self.work.ledger, self.deadline)?;
        let mut end = 0;
        for i in 0..self.projected.len() {
            if end > 0 && self.projected[end-1].units == self.projected[i].units {
                self.projected[end-1].weight = sum_weight(self.projected[end-1].weight, self.projected[i].weight)?;
            } else { self.projected[end] = self.projected[i]; end += 1; }
        }
        self.projected.truncate(end);
        if end > self.row_limit { return Err(SUPPORT); }
        order_rows(&mut self.projected, &mut self.work.ledger, self.deadline)?;
        check(self.deadline)?;
        self.offset = 0;
        Ok(())
    }
    fn next(&mut self) -> Result<Vec<u8>> {
        self.work.admit(0, 0, self.deadline)?;
        let day = self.day;
        if self.phase == Phase::Rows && self.offset == self.projected.len() { self.phase = Phase::MixtureEnd; }
        match self.phase {
            Phase::Date => { self.phase = Phase::Mixture; packet(1, day, &[], None) }
            Phase::Mixture => {
                self.project()?;
                self.phase = Phase::Rows;
                packet(2, day, &[], Some(self.projected.len()))
            }
            Phase::Rows => {
                let end = (self.offset + CHUNK).min(self.projected.len());
                self.work.ledger.charge(Conversion, (2*(end-self.offset)) as u64)?;
                let result = packet(3, day, &self.projected[self.offset..end], None)?;
                self.offset = end;
                Ok(result)
            }
            Phase::MixtureEnd => {
                self.work.release(std::mem::take(&mut self.projected), true);
                self.phase = Phase::DateEnd;
                packet(4, day, &[], None)
            }
            Phase::DateEnd => { self.phase = Phase::Ack; packet(5, day, &[], None) }
            Phase::Ack => Err(LIFECYCLE),
            Phase::Done => packet(6, 14, &[], None),
        }
    }
}

fn sum_weight(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).filter(|&n| n <= M).ok_or(CONTRACT)
}
fn checked_scaled(a: Pieces, b: Pieces, count: usize) -> Result<Pieces> {
    let mut out = [0; 3];
    for k in 0..3 {
        let n = (b[k] as u128).checked_mul(count as u128).and_then(|v| v.checked_add(a[k] as u128))
            .filter(|&v| v <= SAFE as u128).ok_or("certified_law_raw_pieces_invalid")?;
        out[k] = n as u64;
    }
    Ok(out)
}
// At most 2880 periodic bins plus four cohort point masses enter a date.
// Sort indices only. Two bounded index buffers and the counts fit inside
// SCRATCH. Stable weight order preserves the prior lexicographic unit order.
fn sort_projected<const WEIGHT: bool>(rows: &mut [Projected], ledger: &mut Ledger, deadline: f64) -> Result<()> {
    const MAX: usize = SMALL + 4;
    let n = rows.len();
    if n < 64 {
        return if WEIGHT {
            sort_rows(rows, |r| [r.weight, r.units[0] as u64, r.units[1] as u64, r.units[2] as u64],
                ledger, chunk_clock(deadline))
        } else {
            sort_rows(rows, |r| r.units.map(u64::from), ledger, chunk_clock(deadline))
        };
    }
    if n > MAX { return Err(CONTRACT); }
    // Each unit is capped by game::CAPS (at most 225 for any colour).
    let passes = if WEIGHT { 8 } else { 3 };
    let digit = |i: usize, pass: usize| -> usize {
        if WEIGHT { ((rows[i].weight >> (8*pass)) & 255) as usize }
        else { rows[i].units[2-pass] as usize }
    };
    check(deadline)?;
    ledger.charge(Conversion, (2*MAX + 2*n) as u64)?;
    let mut a = [0usize; MAX];
    let mut b = [0usize; MAX];
    for (i, index) in a[..n].iter_mut().enumerate() { *index = i; }
    let (mut input,mut output) = (&mut a[..n],&mut b[..n]);
    for pass in 0..passes {
        // Two scans including reads, indexing, shifts, counts and moves.
        ledger.charge(Conversion, (24*n + 5*256 + 8) as u64)?;
        let mut counts = [0usize; 256];
        for (j,&i) in input.iter().enumerate() {
            if j % 64 == 0 { check(deadline)?; }
            *counts.get_mut(digit(i,pass)).ok_or(CONTRACT)? += 1;
        }
        let mut total = 0;
        for count in &mut counts {
            let next = total + *count;
            *count = total;
            total = next;
        }
        for (j,&i) in input.iter().enumerate() {
            if j % 64 == 0 { check(deadline)?; }
            let at = &mut counts[digit(i,pass)];
            output[*at] = i;
            *at += 1;
        }
        std::mem::swap(&mut input,&mut output);
    }
    // input[d] is the original index of the row destined for d. Restore
    // each cycle to the identity as it is consumed.
    ledger.charge(Conversion, (24*n) as u64)?;
    let mut poll = chunk_clock(deadline);
    for i in 0..n {
        poll()?;
        if input[i] == i { continue; }
        let first = rows[i];
        let mut at = i;
        loop {
            poll()?;
            let src = input[at];
            input[at] = at;
            if src == i { rows[at] = first; break; }
            rows[at] = rows[src];
            at = src;
        }
    }
    Ok(())
}

fn order_rows(rows: &mut [Projected], ledger: &mut Ledger, deadline: f64) -> Result<()> {
    sort_projected::<true>(rows, ledger, deadline)?;
    let mut poll = chunk_clock(deadline);
    let mut prelude = 0;
    let mut sum = 0.0;
    loop {
        poll()?;
        ledger.charge(Conversion, 1)?;
        if prelude == rows.len() { break; }
        ledger.charge(Conversion, 9)?;
        let next = (sum + rows[prelude].weight as f64 * MASS_SCALE).next_up();
        // This affects locality only: no projected row is discarded.
        if next > 1e-6 { break; }
        ledger.charge(Conversion, 1)?;
        sum = next;
        prelude += 1;
    }
    ledger.charge(Conversion, 2)?;
    sort_projected::<false>(&mut rows[prelude..], ledger, deadline)
}
fn chunk_clock(deadline: f64) -> impl FnMut() -> Result<()> {
    let mut step = 0u8;
    move || {
        let sample = step == 0;
        step = (step + 1) & 31;
        if sample { check(deadline) } else { Ok(()) }
    }
}

// Fallible heapsort charges even the comparison prefix of refused work.
fn sort_rows<T: Copy, const N: usize>(rows: &mut [T], key: impl Fn(&T) -> [u64; N],
    ledger: &mut Ledger, mut poll: impl FnMut() -> Result<()>) -> Result<()> {
    fn less<T, const N: usize>(rows: &[T], a: usize, b: usize, key: &impl Fn(&T) -> [u64; N],
        ledger: &mut Ledger) -> Result<bool> {
        ledger.charge(Conversion, 4 + 6 * N as u64)?;
        let a = key(&rows[a]);
        let b = key(&rows[b]);
        let mut k = 0;
        loop {
            ledger.charge(Conversion, 1)?;
            if k == N { return Ok(false); }
            ledger.charge(Conversion, 5)?;
            match a[k].cmp(&b[k]) {
                std::cmp::Ordering::Less => return Ok(true),
                std::cmp::Ordering::Greater => return Ok(false),
                std::cmp::Ordering::Equal => {}
            }
            ledger.charge(Conversion, 1)?;
            k += 1;
        }
    }
    fn sift<T: Copy, const N: usize>(rows: &mut [T], mut root: usize, end: usize,
        key: &impl Fn(&T) -> [u64; N], ledger: &mut Ledger, poll: &mut impl FnMut() -> Result<()>) -> Result<()> {
        loop {
            poll()?;
            ledger.charge(Conversion, 2)?;
            if root >= end / 2 { return Ok(()); }
            ledger.charge(Conversion, 4)?;
            let mut child = 2 * root + 1;
            let right = child + 1;
            if right < end && less(rows, child, right, key, ledger)? { child = right; }
            if !less(rows, root, child, key, ledger)? { return Ok(()); }
            ledger.charge(Conversion, 8)?;
            rows.swap(root, child);
            root = child;
        }
    }
    poll()?;
    ledger.charge(Conversion, 1)?;
    let len = rows.len();
    let mut root = len / 2;
    loop {
        poll()?;
        ledger.charge(Conversion, 1)?;
        if root == 0 { break; }
        ledger.charge(Conversion, 1)?;
        root -= 1;
        sift(rows, root, len, &key, ledger, &mut poll)?;
    }
    let mut end = len;
    loop {
        poll()?;
        ledger.charge(Conversion, 1)?;
        if end <= 1 { break; }
        ledger.charge(Conversion, 9)?;
        end -= 1;
        rows.swap(0, end);
        sift(rows, 0, end, &key, ledger, &mut poll)?;
    }
    Ok(())
}

fn header(buf: &mut Vec<u8>, kind: u32, day: usize, count: usize) {
    buf.clear();
    buf.extend_from_slice(b"JQS2");
    for word in [kind, day as u32, u32::MAX, count as u32, 0] { buf.extend_from_slice(&word.to_le_bytes()); }
}
fn finish_metadata(buf: &mut [u8]) {
    let len = (buf.len() - 24) as u32;
    buf[20..24].copy_from_slice(&len.to_le_bytes());
}
fn packet(kind: u32, day: usize, rows: &[Projected], count: Option<usize>) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    out.try_reserve_exact(super::ERROR_SPACE.max(24 + 20*rows.len())).map_err(|_| MEMORY)?;
    header(&mut out, kind, day, rows.len());
    for row in rows {
        for n in row.units { out.extend_from_slice(&n.to_le_bytes()); }
        out.extend_from_slice(&(row.weight as f64 * MASS_SCALE).to_le_bytes());
    }
    if let Some(n) = count {
        write!(out, "{{\"rowCount\":{n}}}").unwrap();
        finish_metadata(&mut out);
    }
    Ok(out)
}
pub(super) fn failure(buf: &mut Vec<u8>, last: usize, reason: &'static str) -> u32 {
    let limit = matches!(reason, "request_budget_exhausted" | WORK | MEMORY | INTEGER
        | "managed_payload_ceiling" | SUPPORT | "exact_support_limit");
    let reason = if limit || matches!(reason, CONTRACT | LIFECYCLE | "certified_law_raw_pieces_invalid") { reason } else { CONTRACT };
    header(buf, 7, last, 0);
    write!(buf, "{{\"lastAckedDay\":{last},\"reason\":\"{reason}\"}}").unwrap();
    finish_metadata(buf);
    if limit { 1 } else { 2 }
}

#[cfg(test)]
mod tests;
