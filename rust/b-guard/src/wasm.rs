use crate::{allocation, bounds::PREVIOUS, budget, response, Budget};
use std::cell::RefCell;

thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const {RefCell::new(Vec::new())};
}

#[no_mangle]
pub extern "C" fn b_guard_abi_version() -> u32 {
    1
}

#[no_mangle]
pub extern "C" fn b_guard_input(length: usize) -> *mut u8 {
    if length == 0 || length > budget::INPUT {
        return std::ptr::null_mut();
    }
    allocation::b_guard_heap_limit(budget::MANAGED);
    BUFFER.with_borrow_mut(|buf| {
        if length > buf.capacity() && !allocation::can_admit(length) {
            PREVIOUS.take();
        }
        if length > buf.len() && buf.try_reserve_exact(length - buf.len()).is_err() {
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
    BUFFER.with_borrow_mut(|buf| *buf = Vec::new());
    let expected = PREVIOUS.with_borrow(|state| state.as_ref().map_or(0, |cache| cache.bytes()));
    if allocation::b_guard_allocation_denied() || allocation::b_guard_heap_live() != expected {
        return false;
    }
    allocation::b_guard_reset_heap_peak();
    allocation::b_guard_heap_limit(budget::MANAGED);
    true
}
