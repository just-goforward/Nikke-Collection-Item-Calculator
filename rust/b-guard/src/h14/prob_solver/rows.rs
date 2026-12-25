//! Sparse rows indexed by physical state, purple and yellow stock. Holding
//! those fixed makes each Bellman edge either aligned in blue or shifted by
//! exactly one. Compute intervals of blue stock in a single graph traversal.
use super::*;

#[derive(Default)]
pub(super) struct Page {
    // Only [first, first + values.len()) is stored. An empty page starts
    // at zero, and a completed interval never contains a certified one.
    first: usize,
    values: Vec<f64>,
}

#[derive(Clone, Copy)]
struct Row {
    state: usize,
    index: usize,
}
const CERTAIN: Row = Row {
    state: TERMINAL,
    index: 0,
};

impl ProbSolver {
    fn tick(&mut self, visits: usize) -> Result<()> {
        let prior = self.visits;
        self.visits += visits;
        if prior >> 7 != self.visits >> 7 {
            check(self.deadline)?;
        }
        Ok(())
    }

    // Called at the requested lower bound of a successful ensure(). The
    // caller treats an absent suffix as certified ones.
    fn values(&self, row: Row, start: usize) -> &[f64] {
        if row.state == TERMINAL {
            &[]
        } else {
            let page = &self.pages[row.state][row.index];
            &page.values[start - page.first..]
        }
    }

    // Returns a row covering [start,end). The missing suffix consists only
    // of certified ones. No floating comparison establishes an exact value.
    fn ensure(
        &mut self,
        s: usize,
        p: usize,
        y: usize,
        start: usize,
        mut end: usize,
    ) -> Result<Row> {
        self.tick(1)?;
        if s == TERMINAL {
            return Ok(CERTAIN);
        }
        let [_, p, y] = game::cap(s, [start, p, y]);
        // A normal step within a level block preserves s + 2*b + 5*p + 10*y.
        // Align short runs on that quantity so neighboring calls can reuse
        // a row. Each call still calculates every requested blue count.
        const MASK: usize = 15;
        let offset = (s + 5 * p + 10 * y) / 2;
        let requested = start;
        let start = start.saturating_sub((start + offset) & MASK);
        end = (end + ((end + offset).wrapping_neg() & MASK)).min(self.max[0] + 1);
        let [_, count, stride] = self.layout[s];
        let index = p * stride + y;
        let key = Row { state: s, index };
        let layer = &mut self.pages[s];
        // Stored intervals contain only non-certain cells. An aligned cache
        // hit can skip the completion checks and binary search. A longer
        // request is also covered if the first missing cell is certain.
        if let Some(page) = layer.get(index) {
            let stop = page.first + page.values.len();
            if page.first <= start
                && requested < stop
                && (end <= stop || game::certain(s, [stop, p, y]))
            {
                self.stats.endpoint_cache_hits += end.min(stop) - start;
                return Ok(key);
            }
        }
        if game::certain(s, [requested, p, y]) {
            return Ok(CERTAIN);
        }
        // Extra blue can never invalidate a completion certificate. Locate
        // the first certain cell only when this requested span straddles it.
        if end > start + 1 && game::certain(s, [end - 1, p, y]) {
            let mut lo = start;
            end -= 1;
            while end > lo + 1 {
                let mid = (lo + end) / 2;
                if game::certain(s, [mid, p, y]) {
                    end = mid;
                } else {
                    lo = mid;
                }
            }
        }
        if layer.is_empty() {
            reserve(&mut self.memo, || layer.try_reserve_exact(count))?;
            layer.resize_with(count, Page::default);
            self.cell_bytes += layer.capacity() * size_of::<Page>();
        }
        let old = layer[index].values.len();
        let first = layer[index].first;
        let stop = first + old;
        debug_assert!(stop < end || start < first);
        // All great and normal successors are at a strictly later state, so no
        // recursive call can observe or resize the page being extended.
        let mut page = std::mem::take(&mut layer[index]);
        // Grow to the union of the two intervals, solving any gap as before.
        // Reserve once, then shift a retained prefix only for left growth.
        let base = if old == 0 { start } else { first.min(start) };
        let len = end.max(stop) - base;
        let prefix = if old == 0 { 0 } else { first - base };
        let result = (|| {
            let before = page.values.capacity();
            if len > before {
                reserve(&mut self.memo, || page.values.try_reserve_exact(len - old))?;
                self.cell_bytes += (page.values.capacity() - before) * size_of::<f64>();
            }
            page.values.resize(len, 0.0);
            if prefix != 0 {
                page.values.copy_within(..old, prefix);
                page.values[..prefix].fill(0.0);
                self.solve_range(s, p, y, base, &mut page.values[..prefix])?;
            }
            if end > stop {
                let from = prefix + old;
                self.solve_range(s, p, y, base + from, &mut page.values[from..])?;
            }
            Ok(())
        })();
        if result.is_ok() {
            if old == 0 {
                self.stats.endpoint_pages += 1;
            }
            page.first = base;
        } else if page.values.len() > old {
            // A recursive deadline or allocation failure can occur after
            // the move. Restore the original interval before publishing it.
            if prefix != 0 {
                page.values.copy_within(prefix..prefix + old, 0);
            }
            page.values.truncate(old);
        }
        self.pages[s][index] = page;
        result.map(|()| key)
    }

    fn solve_range(
        &mut self,
        s: usize,
        p: usize,
        y: usize,
        start: usize,
        dst: &mut [f64],
    ) -> Result<()> {
        let end = start + dst.len();
        let low = start.max(game::min_positive(s).saturating_sub(p + y));
        if low >= end {
            return Ok(());
        }
        self.stats.endpoint_states += end - low;
        for k in 0..3 {
            if (k == 1 && p == 0) || (k == 2 && y == 0) {
                continue;
            }
            let shift = usize::from(k == 0);
            let lo = low.max(shift);
            if lo >= end {
                continue;
            }
            self.tick(end - lo)?;
            let purple = p - usize::from(k == 1);
            let yellow = y - usize::from(k == 2);
            let [rate, g, n] = game::edge(s, k);
            let great = self.ensure(g, purple, yellow, lo - shift, end - shift)?;
            let normal = if rate == 1000 || g == n {
                great
            } else {
                self.ensure(n, purple, yellow, lo - shift, end - shift)?
            };
            self.stats.endpoint_transitions += end - lo;
            let a = self.values(great, lo - shift);
            let b = self.values(normal, lo - shift);
            for (i, v) in dst[lo - start..].iter_mut().enumerate() {
                let good = a.get(i).copied().unwrap_or(1.);
                let plain = b.get(i).copied().unwrap_or(1.);
                let weighted = rate as f64 * good + (1000 - rate) as f64 * plain;
                *v = v.max((weighted / 1000.).min(1.));
            }
        }
        Ok(())
    }

    pub(super) fn visit(&mut self, s: usize, raw: Units) -> Result<Cell> {
        self.tick(1)?;
        let [blue, p, y] = match Self::base(s, raw) {
            Ok(u) => u,
            Err(one) => return Ok((u8::from(one) as f64, true)),
        };
        // Keep the top-level descriptor array out of the source's first
        // physical-mixture workspace. No page can be used before this point.
        if self.pages.is_empty() {
            reserve(&mut self.memo, || self.pages.try_reserve_exact(TERMINAL))?;
            self.pages.resize_with(TERMINAL, Vec::new);
            self.cell_bytes = self.pages.capacity() * size_of::<Vec<Page>>();
        }
        let key = self.ensure(s, p, y, blue, blue + 1)?;
        Ok((self.values(key, blue)[0], false))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Independent scalar traversal, no range extension or cropped pages.
    fn scalar(s: usize, raw: Units, memo: &mut HashMap<(usize, Units), f64>) -> Cell {
        let u = match ProbSolver::base(s, raw) {
            Ok(u) => u,
            Err(one) => return (u8::from(one) as f64, true),
        };
        if let Some(value) = memo.get(&(s, u)) {
            return (*value, false);
        }
        let mut best = 0.0f64;
        for k in 0..3 {
            if u[k] == 0 {
                continue;
            }
            let mut left = u;
            left[k] -= 1;
            let [rate, g, n] = game::edge(s, k);
            let a = scalar(g, left, memo);
            let b = if rate == 1000 || g == n {
                a
            } else {
                scalar(n, left, memo)
            };
            let candidate = if a.1 && b.1 && a.0 == b.0 {
                a.0
            } else {
                ((rate as f64 * a.0 + (1000 - rate) as f64 * b.0) / 1000.).min(1.)
            };
            best = best.max(candidate);
        }
        memo.insert((s, u), best);
        (best, false)
    }

    #[test]
    fn growth_in_both_directions_preserves_scalar_bits_and_exact_flags() -> Result<()> {
        for s in [
            0, 47, 49, 95, 149, 150, 278, 299, 300, 449, 450, 558, 569, 570, 598, 599, TERMINAL,
        ] {
            let max = [42, 5, 3];
            let mut solver = ProbSolver::new(s, max)?;
            let mut memo = HashMap::new();
            for stock in [
                [41, 2, 1],
                [0, 0, 0],
                [13, 4, 1],
                [3, 5, 0],
                [42, 2, 1],
                [0, 5, 3],
                [32, 1, 1],
                [1, 2, 1],
                [31, 1, 1],
                [20, 2, 1],
            ] {
                let expected = scalar(s, stock, &mut memo);
                let actual = solver.visit(s, stock)?;
                assert_eq!(
                    (actual.0.to_bits(), actual.1),
                    (expected.0.to_bits(), expected.1),
                    "state {s}, stock {stock:?}"
                );
            }
        }
        Ok(())
    }

    #[test]
    fn descriptors_and_blue_prefixes_are_allocated_only_when_needed() -> Result<()> {
        let mut solver = ProbSolver::new(450, [75, 0, 0])?;
        assert_eq!(solver.visit(450, [75, 0, 0])?, (1., true));
        assert_eq!(solver.visit(450, [0, 0, 0])?, (0., true));
        assert!(solver.pages.is_empty());
        assert_eq!(solver.cell_bytes, 0);

        let mut memo = HashMap::new();
        let expected = scalar(450, [74, 0, 0], &mut memo);
        assert_eq!(solver.visit(450, [74, 0, 0])?, expected);
        // The 16-wide interval at this state starts at 63, and 75 is certain.
        let page = &solver.pages[450][0];
        assert_eq!((page.first, page.values.len()), (63, 12));
        let hits = solver.stats.endpoint_cache_hits;
        let transitions = solver.stats.endpoint_transitions;
        assert_eq!(solver.visit(450, [70, 0, 0])?, scalar(450, [70, 0, 0], &mut memo));
        assert_eq!(solver.stats.endpoint_cache_hits, hits + 12);
        assert_eq!(solver.stats.endpoint_transitions, transitions);
        assert_eq!(solver.ensure(450, 0, 0, 75, 76)?.state, TERMINAL);
        Ok(())
    }

    #[test]
    fn interrupted_growth_restores_the_previous_interval_before_retry() -> Result<()> {
        let mut solver = ProbSolver::new(450, [75, 0, 0])?;
        solver.visit(450, [40, 0, 0])?;
        let page = &solver.pages[450][0];
        assert_eq!((page.first, page.values.len()), (31, 16));
        let old = page.values.clone();

        // ensure() enters below the 128-visit boundary. Solving the new
        // left interval crosses it after the retained values have moved.
        solver.visits = 126;
        solver.deadline = -1.;
        let failure = solver.ensure(450, 0, 0, 1, 71).err();
        assert_eq!(failure, Some("request_budget_exhausted"));
        assert!(solver.visits >= 128);
        let page = &solver.pages[450][0];
        assert_eq!(page.first, 31);
        assert_eq!(page.values, old);

        solver.deadline = f64::MAX;
        solver.ensure(450, 0, 0, 1, 71)?;
        let page = &solver.pages[450][0];
        assert_eq!((page.first, page.values.len()), (0, 75));
        let mut memo = HashMap::new();
        for blue in 0..=75 {
            let stock = [blue, 0, 0];
            assert_eq!(solver.visit(450, stock)?, scalar(450, stock, &mut memo));
        }
        Ok(())
    }
}
