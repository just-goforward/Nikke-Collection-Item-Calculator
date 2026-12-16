//! Adapted from certified-boundary-v1's accounted allocator. The dynamic
//! ceiling includes transient Rust allocations; host payload is subtracted by
//! the ABI before each command. Linear memory has a separate linker maximum.
use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed};

static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static LIMIT: AtomicUsize = AtomicUsize::new(crate::budget::MANAGED);
static DENIED: AtomicBool = AtomicBool::new(false);
struct Accounted;
unsafe impl GlobalAlloc for Accounted {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let old = LIVE.fetch_add(layout.size(), Relaxed);
        if old.saturating_add(layout.size()) > LIMIT.load(Relaxed) {
            LIVE.fetch_sub(layout.size(), Relaxed);
            DENIED.store(true, Relaxed);
            return std::ptr::null_mut();
        }
        let ptr = System.alloc(layout);
        if ptr.is_null() {
            LIVE.fetch_sub(layout.size(), Relaxed);
            DENIED.store(true, Relaxed);
        } else {
            PEAK.fetch_max(old + layout.size(), Relaxed);
        }
        ptr
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout);
        LIVE.fetch_sub(layout.size(), Relaxed);
    }
}
#[global_allocator]
static ALLOCATOR: Accounted = Accounted;
#[no_mangle]
pub extern "C" fn b_guard_heap_live() -> usize {
    LIVE.load(Relaxed)
}
#[no_mangle]
pub extern "C" fn b_guard_heap_peak() -> usize {
    PEAK.load(Relaxed)
}
#[no_mangle]
pub extern "C" fn b_guard_allocation_denied() -> bool {
    DENIED.load(Relaxed)
}
#[no_mangle]
pub extern "C" fn b_guard_heap_limit(bytes: usize) {
    LIMIT.store(bytes.min(crate::budget::MANAGED), Relaxed);
}
pub fn can_admit(bytes: usize) -> bool {
    LIVE.load(Relaxed).saturating_add(bytes) <= LIMIT.load(Relaxed)
}

pub(super) fn restore_handled_denial(prior: bool) {
    if !prior {
        DENIED.store(false, Relaxed);
    }
}

pub(super) fn finish_fallible_retry<T, E>(prior: bool, result: Result<T, E>) -> Result<T, E> {
    if result.is_ok() {
        restore_handled_denial(prior);
    }
    result
}

#[no_mangle]
pub extern "C" fn b_guard_reset_heap_peak() {
    PEAK.store(LIVE.load(Relaxed), Relaxed);
    DENIED.store(false, Relaxed);
    LIMIT.store(crate::budget::MANAGED, Relaxed);
}
