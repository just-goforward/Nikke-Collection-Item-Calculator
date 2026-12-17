use crate::Result;
use num_bigint::BigUint;
use num_traits::One;
use std::cell::{Cell, RefCell};

pub(crate) const MANAGED: usize = 160 * 1024 * 1024;
pub(crate) const INPUT: usize = 32 * 1024 * 1024;
pub(crate) const OUTPUT: usize = 2 * 1024 * 1024;
pub(crate) const MEMO_LIMIT: usize = 250_000;
const COMPUTE_MS: f64 = 15_000.0 - 300.0;
const MAX_COMPUTE_MS: f64 = 20_000.0 - 300.0;

pub(crate) fn filled<T: Clone>(len: usize, value: T) -> Result<Vec<T>> {
    let mut v = Vec::new();
    v.try_reserve_exact(len)
        .map_err(|_| "managed_payload_ceiling")?;
    v.resize(len, value);
    Ok(v)
}

#[cfg(target_arch = "wasm32")]
#[link(wasm_import_module = "b_guard")]
extern "C" {
    fn now_ms() -> f64;
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn now() -> f64 {
    unsafe { now_ms() }
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn now() -> f64 {
    use std::{sync::OnceLock, time::Instant};
    static START: OnceLock<Instant> = OnceLock::new();
    START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}

pub(crate) struct Budget {
    deadline: f64,
    pub(crate) previous: RefCell<Option<crate::bounds::Cache>>,
    limit: usize,
    ticks: Cell<usize>,
    pub(crate) entries: Cell<usize>,
    bytes: Cell<usize>,
    pub(crate) peak: Cell<usize>,
    powers: Vec<BigUint>,
}

impl Budget {
    pub(crate) fn new() -> Self {
        Self::until(now() + COMPUTE_MS, MANAGED)
    }

    pub(crate) fn until(deadline: f64, limit: usize) -> Self {
        // The longest possible path is the all-blue path, including the free promotion.
        let depth = crate::game::CAPS.iter().map(|u| u[0]).max().unwrap();
        let mut powers = Vec::with_capacity(depth + 1);
        powers.push(BigUint::one());
        for i in 0..depth {
            powers.push(&powers[i] * 1000u32);
        }
        let bytes = powers.capacity() * size_of::<BigUint>()
            + powers
                .iter()
                .map(|n| n.bits().div_ceil(8) as usize)
                .sum::<usize>();
        Self {
            deadline: deadline.min(now() + MAX_COMPUTE_MS),
            previous: RefCell::new(None),
            limit: limit.min(MANAGED),
            ticks: Cell::new(0),
            entries: Cell::new(0),
            bytes: Cell::new(bytes),
            peak: Cell::new(bytes),
            powers,
        }
    }

    pub(crate) fn warmed(self) -> Self {
        if let Some(previous) = crate::bounds::PREVIOUS.take() {
            // The allocator already counts these pages as live.
            if self.charge(previous.bytes()).is_ok() {
                self.previous.replace(Some(previous));
            }
        }
        self
    }

    pub(crate) fn discard_previous(&self) {
        if let Some(cache) = self.previous.take() {
            self.release(cache.bytes());
        }
    }

    pub(crate) fn power(&self, e: usize) -> &BigUint {
        &self.powers[e]
    }

    pub(crate) fn check(&self) -> Result<()> {
        let t = now();
        if !t.is_finite() || t >= self.deadline {
            Err("request_budget_exhausted")
        } else {
            Ok(())
        }
    }

    pub(crate) fn tick(&self) -> Result<()> {
        let tick = self.ticks.get().wrapping_add(1);
        self.ticks.set(tick);
        if tick % 32 == 0 {
            self.check()
        } else {
            Ok(())
        }
    }

    fn fits(&self, bytes: usize) -> bool {
        #[cfg(target_arch = "wasm32")]
        if !crate::allocation::can_admit(bytes) {
            return false;
        }
        self.bytes.get().saturating_add(bytes) <= self.limit
    }

    pub(crate) fn fits_without_previous(&self, bytes: usize) -> bool {
        let reclaimable = self.previous.borrow().as_ref().map_or(0, |c| c.bytes());
        self.fits(bytes.saturating_sub(reclaimable))
    }

    // An optional workspace that cannot fit even cold must not evict useful bounds.
    pub(crate) fn make_room(&self, bytes: usize) -> bool {
        if self.fits(bytes) {
            return true;
        }
        if !self.fits_without_previous(bytes) {
            return false;
        }
        self.discard_previous();
        true
    }

    pub(crate) fn reserve(&self, bytes: usize) -> Result<()> {
        if !self.fits(bytes) {
            self.discard_previous();
        }
        self.charge(bytes)
    }

    fn charge(&self, bytes: usize) -> Result<()> {
        if self.bytes.get().saturating_add(bytes) > self.limit {
            return Err("managed_payload_ceiling");
        }
        let live = self.bytes.get() + bytes;
        self.bytes.set(live);
        self.peak.set(self.peak.get().max(live));
        Ok(())
    }

    pub(crate) fn release(&self, bytes: usize) {
        self.bytes.set(self.bytes.get() - bytes);
    }

    pub(crate) fn memo(&self, bytes: usize) -> Result<()> {
        if self.entries.get() >= MEMO_LIMIT {
            return Err("exact_memo_limit");
        }
        self.reserve(bytes)?;
        self.entries.set(self.entries.get() + 1);
        Ok(())
    }

    pub(crate) fn workspace(&self) -> Workspace<'_> {
        Workspace {
            budget: self,
            bytes: 0,
        }
    }
}

pub(crate) struct Workspace<'a> {
    budget: &'a Budget,
    bytes: usize,
}

impl Workspace<'_> {
    pub(crate) fn add(&mut self, bytes: usize) -> Result<()> {
        self.budget.reserve(bytes)?;
        self.bytes += bytes;
        Ok(())
    }

    pub(crate) fn remove(&mut self, bytes: usize) {
        self.budget.release(bytes);
        self.bytes -= bytes;
    }
}

impl Drop for Workspace<'_> {
    fn drop(&mut self) {
        self.budget.release(self.bytes);
    }
}
