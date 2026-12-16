use crate::{allocation, budget, BigInt, Object, Result, Units, Q, TERMINAL};
use num_traits::Zero;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

mod joint_source;
mod prob_solver;
mod spectral;
mod spectral_roots;
mod supply;

use joint_source::Session;
use prob_solver::{ProbSolver, BATCH};

// Enough for a JQS2 error packet even when the host lowers the heap limit.
pub(crate) const ERROR_SPACE: usize = 128;
const MEMORY: &str = "managed_payload_ceiling";

fn check(deadline: f64) -> Result<()> {
    let t = budget::now();
    if !deadline.is_finite() || !t.is_finite() || t >= deadline {
        Err("request_budget_exhausted")
    } else {
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
struct WireQ { numerator: String, denominator: String }

impl WireQ {
    fn rational(&self) -> Result<Q> {
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if !digits(self.numerator.strip_prefix('-').unwrap_or(&self.numerator)) || !digits(&self.denominator) {
            return Err("invalid_rational");
        }
        let n: BigInt = self.numerator.parse().map_err(|_| "invalid_rational")?;
        let d: BigInt = self.denominator.parse().map_err(|_| "invalid_rational")?;
        if d.is_zero() { return Err("invalid_rational"); }
        Ok(Q::new(n, d))
    }
}
impl From<&Q> for WireQ {
    fn from(q: &Q) -> Self {
        Self { numerator: q.numer().to_string(), denominator: q.denom().to_string() }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Prepare {
    model: supply::Model,
    sid: usize,
    stock: supply::Pieces,
    max_units: Units,
    batch_limit: usize,
    max_support_points: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Rates { recurring_rate: [WireQ; 3] }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Threshold { units: Units, threshold: Object<WireQ> }

pub(crate) struct State {
    source: Session,
    solver: ProbSolver,
    max_support: usize,
}

fn decode(buf: &[u8], count: usize, reason: &'static str) -> Result<[Units; BATCH]> {
    if !(1..=BATCH).contains(&count) || buf.len() != count * 12 {
        return Err(reason);
    }
    let mut units = [[0; 3]; BATCH];
    for (u, chunk) in units.iter_mut().zip(buf.chunks_exact(12)) {
        for (v, bytes) in u.iter_mut().zip(chunk.chunks_exact(4)) {
            *v = u32::from_le_bytes(bytes.try_into().unwrap()) as usize;
        }
    }
    Ok(units)
}

impl State {
    pub fn prepare(buf: &mut Vec<u8>, deadline: f64) -> Result<Self> {
        check(deadline)?;
        if !allocation::can_admit(2 * buf.len() + 64 * 1024) { return Err(MEMORY); }
        let Object(input): Object<Prepare> = serde_json::from_slice(buf).map_err(|_| "invalid_wasm_request")?;
        *buf = Vec::with_capacity(ERROR_SPACE);
        if input.sid > TERMINAL || !(1..=1000).contains(&input.batch_limit) || input.stock.iter().any(|&v| v > supply::SAFE) {
            return Err("invalid_wasm_request");
        }
        let mut supply = supply::Supply::new(input.model, deadline)?;
        let rates = supply.recurring_rates()?;
        supply.clear_source_memos();
        let mut solver = ProbSolver::new(input.sid, input.max_units)?;
        solver.current_request = (input.sid, input.stock, input.batch_limit);
        solver.deadline = deadline;
        let rates = Rates { recurring_rate: rates.each_ref().map(WireQ::from) };
        serde_json::to_writer(buf, &rates).map_err(|_| "invalid_wasm_response")?;
        check(deadline)?;
        Ok(Self { source: Session::Prepared(supply), solver, max_support: input.max_support_points })
    }
    pub fn set_deadline(&mut self, deadline: f64) -> Result<()> {
        self.solver.deadline = deadline;
        check(deadline)
    }
    pub fn begin(&mut self, buf: &mut Vec<u8>) -> Result<()> {
        self.solver.discard_exact();
        *buf = self.source.begin(buf, self.solver.current_request, self.max_support, self.solver.deadline)?;
        Ok(())
    }
    pub fn next(&mut self, buf: &mut Vec<u8>) -> Result<()> {
        *buf = self.source.next(self.solver.deadline)?;
        Ok(())
    }
    pub fn ack(&mut self, day: usize) -> Result<()> {
        self.source.ack(day, self.solver.deadline)
    }
    pub fn batch(&mut self, buf: &mut Vec<u8>, count: usize, evidence: usize) -> Result<()> {
        let units = decode(buf, count, "fused_batch_input")?;
        *buf = self.solver.batch(&units[..count], evidence)?;
        Ok(())
    }
    pub fn threshold(&mut self, buf: &mut Vec<u8>) -> Result<()> {
        if !allocation::can_admit(buf.len() * 2 + 8192) { return Err(MEMORY); }
        let Object(row): Object<Threshold> = serde_json::from_slice(buf).map_err(|_| "fused_threshold_input")?;
        let order = self.solver.threshold(row.units, row.threshold.0.rational()?)?;
        let word: i32 = match order { Ordering::Less => -1, Ordering::Equal => 0, Ordering::Greater => 1 };
        buf.clear();
        buf.extend_from_slice(&word.to_le_bytes());
        check(self.solver.deadline)
    }
    pub fn regret(&mut self, buf: &mut Vec<u8>, count: usize, day: usize, kit: usize, uses: usize, ticks: usize) -> Result<()> {
        let units = decode(buf, count, "batch_regret_input")?;
        *buf = self.solver.batch_regret_rows(&units[..count], day, kit, uses, ticks)?;
        Ok(())
    }
}

pub(crate) fn joint_error(state: Option<&mut State>, buf: &mut Vec<u8>, reason: &'static str) -> u32 {
    let last = state.map_or(0, |s| s.source.fail());
    joint_source::failure(buf, last, reason)
}
