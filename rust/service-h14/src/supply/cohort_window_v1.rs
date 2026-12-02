pub(crate) fn base(lo: [u64;3], hi: [u64;3], shared: [i128;3], period: [usize;3]) -> [i128;3] {
    std::array::from_fn(|k| if hi[k]-lo[k] < period[k] as u64 { i128::from(lo[k]) } else { shared[k] })
}
