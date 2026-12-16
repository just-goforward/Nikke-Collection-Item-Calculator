use crate::{allocation, bounds::PREVIOUS, budget, h14, response, Budget, Result};
use std::cell::RefCell;

thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const {RefCell::new(Vec::new())};
    static H14: RefCell<Option<h14::State>> = const {RefCell::new(None)};
}

#[no_mangle]
pub extern "C" fn b_guard_abi_version() -> u32 {
    2
}

#[no_mangle]
pub extern "C" fn b_guard_input(length: usize) -> *mut u8 {
    if length == 0 || length > budget::INPUT {
        return std::ptr::null_mut();
    }
    allocation::b_guard_heap_limit(budget::MANAGED);
    BUFFER.with_borrow_mut(|buf| {
        let capacity = length.max(h14::ERROR_SPACE);
        if capacity > buf.capacity() && !allocation::can_admit(capacity) {
            PREVIOUS.take();
        }
        if capacity > buf.len() && buf.try_reserve_exact(capacity - buf.len()).is_err() {
            return std::ptr::null_mut();
        }
        buf.resize(length, 0);
        buf.as_mut_ptr()
    })
}

#[no_mangle]
pub extern "C" fn b_guard_solve(deadline: f64, host_bytes: usize) -> usize {
    run(deadline, host_bytes, true, response)
}

#[cfg(feature = "grid")]
#[no_mangle]
pub extern "C" fn b_guard_grid(deadline: f64, host_bytes: usize) -> usize {
    run(deadline, host_bytes, false, crate::grid::response)
}

fn run(
    deadline: f64,
    host_bytes: usize,
    reuse_bounds: bool,
    solve: fn(&[u8], &Budget) -> Vec<u8>,
) -> usize {
    H14.take();
    if !deadline.is_finite() || host_bytes >= budget::MANAGED || allocation::b_guard_allocation_denied() {
        return 0;
    }
    let limit = budget::MANAGED - host_bytes;
    // Host reservation is first known here. Evict before admission and measure
    // from the live input, not the old instance's now-ineligible idle cache.
    if (!reuse_bounds || allocation::b_guard_heap_live().saturating_add(budget::OUTPUT) > limit)
        && PREVIOUS.take().is_some()
    {
        allocation::b_guard_reset_heap_peak();
    }
    allocation::b_guard_heap_limit(limit);
    if !allocation::can_admit(0) {
        return 0;
    }
    BUFFER.with_borrow_mut(|buf| {
        *buf = solve(buf, &Budget::until(deadline, limit).warmed());
        buf.len()
    })
}

#[no_mangle]
pub extern "C" fn b_guard_output() -> *const u8 {
    BUFFER.with_borrow(|buf| buf.as_ptr())
}

#[no_mangle]
pub extern "C" fn b_guard_reset() -> bool {
    b_guard_h14_clear();
    let expected = PREVIOUS.with_borrow(|state| state.as_ref().map_or(0, |cache| cache.bytes()));
    if allocation::b_guard_allocation_denied() || allocation::b_guard_heap_live() != expected {
        return false;
    }
    allocation::b_guard_reset_heap_peak();
    allocation::b_guard_heap_limit(budget::MANAGED);
    true
}

#[no_mangle]
pub extern "C" fn b_guard_h14_output_len() -> usize {
    BUFFER.with_borrow(Vec::len)
}

#[no_mangle]
pub extern "C" fn b_guard_h14_clear() {
    H14.take();
    BUFFER.take();
}

fn admit(host_bytes: usize) -> Result<()> {
    if host_bytes >= budget::MANAGED || allocation::b_guard_allocation_denied() {
        return Err("managed_payload_ceiling");
    }
    allocation::b_guard_heap_limit(budget::MANAGED - host_bytes);
    if !allocation::can_admit(0) {
        return Err("managed_payload_ceiling");
    }
    Ok(())
}

fn error(buf: &mut Vec<u8>, reason: &str) -> u32 {
    buf.clear();
    buf.extend_from_slice(reason.as_bytes());
    1
}

#[no_mangle]
pub extern "C" fn b_guard_h14_prepare(deadline: f64, host_bytes: usize) -> u32 {
    PREVIOUS.take();
    H14.take();
    let mut buf = BUFFER.take();
    let result = admit(host_bytes).and_then(|()| {
        if !deadline.is_finite() { return Err("managed_payload_ceiling"); }
        h14::State::prepare(&mut buf, deadline)
    });
    let status = match result {
        Ok(state) => {
            H14.set(Some(state));
            0
        }
        Err(reason) => error(&mut buf, reason),
    };
    BUFFER.set(buf);
    status
}

fn command(
    deadline: f64,
    host_bytes: usize,
    joint: bool,
    run: impl FnOnce(&mut h14::State, &mut Vec<u8>) -> Result<()>,
) -> u32 {
    H14.with_borrow_mut(|state| BUFFER.with_borrow_mut(|buf| {
        let result = admit(host_bytes).and_then(|()| {
            let s = state.as_mut().ok_or(if joint { "joint_source_lifecycle" } else { "wasm_not_initialized" })?;
            s.set_deadline(deadline)?;
            run(s, buf)
        });
        match result {
            Ok(()) => 0,
            Err(reason) if joint => h14::joint_error(state.as_mut(), buf, reason),
            Err(reason) => error(buf, reason),
        }
    }))
}

#[no_mangle]
pub extern "C" fn b_guard_h14_joint_begin(deadline: f64, host_bytes: usize) -> u32 {
    command(deadline, host_bytes, true, h14::State::begin)
}

#[no_mangle]
pub extern "C" fn b_guard_h14_joint_next(deadline: f64, host_bytes: usize) -> u32 {
    command(deadline, host_bytes, true, h14::State::next)
}

#[no_mangle]
pub extern "C" fn b_guard_h14_joint_ack(day: usize, deadline: f64, host_bytes: usize) -> u32 {
    command(deadline, host_bytes, true, |s, _| s.ack(day))
}

#[no_mangle]
pub extern "C" fn b_guard_h14_prob_batch(count: usize, evidence: usize, deadline: f64, host_bytes: usize) -> u32 {
    command(deadline, host_bytes, false, |s, buf| s.batch(buf, count, evidence))
}

#[no_mangle]
pub extern "C" fn b_guard_h14_prob_threshold(deadline: f64, host_bytes: usize) -> u32 {
    command(deadline, host_bytes, false, h14::State::threshold)
}

#[no_mangle]
pub extern "C" fn b_guard_h14_batch_regret(
    count: usize, day: usize, kit: usize, uses: usize, threshold_ticks: usize,
    deadline: f64, host_bytes: usize,
) -> u32 {
    command(deadline, host_bytes, false, |s, buf| s.regret(buf, count, day, kit, uses, threshold_ticks))
}

#[cfg(test)]
mod tests;
