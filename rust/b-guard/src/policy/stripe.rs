use super::*;
use crate::budget::filled;

const WINDOW: usize = 11;
const SLOTS: usize = WINDOW + 2;

#[derive(Clone, Copy)]
struct Span {
    lo: u16,
    hi: u16,
    index: u32,
}

pub(super) struct Stripe {
    rows: Vec<Span>,
    masks: Vec<u8>,
    pitch: usize,
    plane: usize,
}

impl Stripe {
    fn id(&self, s: usize, p: usize, y: usize) -> usize {
        self.plane * s + p * self.pitch + y
    }

    // Ordinary gains reach at most ten states ahead. Alternate the two pinned
    // block entries along either route, including the R100 -> SR300 jump.
    fn slot(s: usize) -> usize {
        if s < 150 && s.is_multiple_of(50) {
            WINDOW + (s / 50) % 2
        } else if s >= 150 && s.is_multiple_of(150) {
            WINDOW + (s / 150 + 1) % 2
        } else {
            s % WINDOW
        }
    }

    pub(super) fn mask(&self, s: usize, [b, p, y]: Units, model: Model) -> Result<u8> {
        let row = self.rows[self.id(s, p, y)];
        if b < row.lo as usize || b > row.hi as usize {
            return Err("missing_policy_row");
        }
        let bits = self.masks[row.index as usize + b - row.lo as usize];
        let mask = if model == Model::Guard { bits >> 3 } else { bits & 7 };
        (mask != 0).then_some(mask).ok_or("missing_policy_row")
    }

    // A hull can add unreachable states. Certainty trims only an infeasible prefix.
    fn reach(&mut self, start: usize, [b, p, y]: Units, budget: &Budget) -> Result<usize> {
        let root = self.id(start, p, y);
        self.rows[root] = Span {
            lo: b as u16,
            hi: b as u16,
            index: 0,
        };
        let mut len = 0;
        for s in start..TERMINAL {
            for i in 0..=p {
                for j in 0..=y {
                    let idx = self.id(s, i, j);
                    let row = &mut self.rows[idx];
                    if row.lo > row.hi {
                        continue;
                    }
                    budget.tick()?;
                    while row.lo <= row.hi && !certain(s, [row.lo as usize, i, j]) {
                        row.lo += 1;
                    }
                    if row.lo > row.hi {
                        continue;
                    }
                    row.index = len as u32;
                    let (lo, hi) = (row.lo, row.hi);
                    len += (hi + 1 - lo) as usize;
                    for k in 0..3 {
                        let mut rest = [hi as usize, i, j];
                        if rest[k] == 0 {
                            continue;
                        }
                        rest[k] -= 1;
                        let [per, g, n] = edge(s, k);
                        for (child, mass) in [(g, per), (n, 1000 - per)] {
                            if child == TERMINAL || mass == 0 {
                                continue;
                            }
                            let id = self.id(child, rest[1], rest[2]);
                            let next = &mut self.rows[id];
                            next.lo = next.lo.min(lo.saturating_sub(u16::from(k == 0)));
                            next.hi = next.hi.max(rest[0] as u16);
                        }
                    }
                }
            }
        }
        Ok(len)
    }

    // Collapse canonical normal runs to one frontier per block. Batch replay
    // checks T, D and P independently, including forced tied continuations.
    fn root(&self, s: usize, u: Units, model: Model, budget: &Budget) -> Result<Row> {
        let mask = self.mask(s, u, model)?;
        let e = exponent(s, u);
        let unit = budget.power(e);
        let mut scratch = budget.workspace();
        let slot = 96 + unit.bits().div_ceil(8) as usize;
        scratch.add(8 * slot)?;
        let mut layer = HashMap::new();
        layer.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
        layer.insert(u, unit.clone());
        let mut attempts = BigUint::zero();
        let mut risk = BigUint::zero();
        let mut block = s;
        while block != TERMINAL {
            let mut next = HashMap::<Units, BigUint>::new();
            let saved = layer.len();
            for (mut left, mut mass) in layer {
                let mut id = block;
                loop {
                    budget.tick()?;
                    let kit = self.mask(id, left, model)?.trailing_zeros() as usize;
                    attempts += &mass;
                    if left[kit] == 1 && !left.contains(&0) {
                        risk += &mass;
                    }
                    left[kit] -= 1;
                    let [per, g, n] = edge(id, kit);
                    let finished = per == 1000 || n == g;
                    if g != TERMINAL {
                        if !next.contains_key(&left) {
                            scratch.add(slot)?;
                            next.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                        }
                        let total = next.entry(left).or_default();
                        if finished {
                            *total += mass;
                            break;
                        }
                        let great = (&mass / 1000u32) * per;
                        mass -= &great;
                        *total += great;
                    } else if finished {
                        break;
                    } else {
                        mass = (&mass / 1000u32) * (1000 - per);
                    }
                    id = n;
                }
            }
            scratch.remove(saved * slot);
            layer = next;
            block = edge(block, 0)[1];
        }
        Ok(Row {
            kit: Some(mask.trailing_zeros() as usize),
            mask,
            e,
            attempts,
            risk,
            lower: BigUint::zero(),
        })
    }
}

#[derive(Clone, Copy)]
struct Branch {
    first: usize,
    g: usize,
    n: usize,
    per: usize,
    price: u64,
    fixed: u64,
    last: bool,
}

#[inline(always)]
fn numerator<const LAST: bool>(
    branch: Branch,
    x: Plan,
    y: Plan,
    price: u64,
    k: usize,
    last: bool,
) -> Plan {
    let per = branch.per;
    Plan {
        cost: price * 1000
            + if LAST {
                (1000 - per) as u64 * y.cost
            } else {
                weighted(per, x.cost, y.cost)
            },
        attempts: 1000 * ATTEMPT
            + if LAST {
                (1000 - per) as u64 * y.attempts
            } else {
                weighted(per, x.attempts, y.attempts)
            },
        risk: if last {
            1000 * RISK
        } else {
            risk_sum(per, x.risk, y.risk)
        },
        mask: 1 << k,
        floor: 0,
        upper: 0,
    }
}

#[inline(always)]
fn rounded(z: Plan) -> Plan {
    Plan {
        cost: z.cost / 1000,
        attempts: z.attempts.div_ceil(1000),
        risk: z.risk.div_ceil(1000),
        ..z
    }
}

impl Policy {
    pub(crate) fn root(&mut self, s: usize, u: Units, model: Model, budget: &Budget) -> Result<Row> {
        match &self.stripe {
            Some(stripe) => stripe.root(s, u, model, budget),
            None => self.value(s, u, model, budget),
        }
    }

    pub(crate) fn sweep(&mut self, start: usize, budget: &Budget) -> Result<()> {
        let [b, p, y] = self.initial;
        if self.initial.contains(&0) || (0..3).any(|k| self.initial[k] > CAPS[start][k]) {
            return Ok(());
        }
        let pitch = y + 1;
        let plane = (p + 1) * pitch;
        let size = plane * (b + 1);
        let rows_bytes = TERMINAL * plane * size_of::<Span>();
        let slot_bytes = size * SLOTS * size_of::<Plan>() * 2 + (b + p + y + 3) * size_of::<u64>();
        // Leave at least as much space for exact comparisons and replay.
        if !budget.fits_without_previous(2 * (rows_bytes + slot_bytes + size * TERMINAL)) {
            return Ok(());
        }
        budget.discard_previous();
        budget.reserve(rows_bytes)?;
        let empty = Span { lo: u16::MAX, hi: 0, index: 0 };
        let mut table = Stripe {
            rows: filled(TERMINAL * plane, empty)?,
            pitch,
            plane,
            masks: Vec::new(),
        };
        let len = table.reach(start, self.initial, budget)?;
        budget.reserve(len)?;
        table.masks = filled(len, 0)?;
        self.stripe = Some(table);
        let mut scratch = budget.workspace();
        scratch.add(slot_bytes)?;
        let mut a = filled(size * SLOTS, Plan::default())?;
        let mut v = filled(size * SLOTS, Plan::default())?;
        let mut prices = [Vec::new(), Vec::new(), Vec::new()];
        for (k, vector) in prices.iter_mut().enumerate() {
            *vector = filled(self.initial[k] + 1, 0)?;
            for (i, price) in vector.iter_mut().enumerate().skip(1) {
                let mut u = self.initial;
                u[k] = i;
                *price = self.prices.floor(Model::Guard, u, k) >> 32;
            }
        }
        let fixed = [0, 1, 2].map(|k| self.prices.floor(Model::A0, self.initial, k) >> 32);
        for s in (start..TERMINAL).rev() {
            let dest = Stripe::slot(s) * size;
            let edges = [0, 1, 2].map(|k| edge(s, k));
            for i in 0..=p {
                for j in 0..=y {
                    let table = self.stripe.as_ref().unwrap();
                    let pos = i * pitch + j;
                    let row = table.rows[s * plane + pos];
                    if row.lo > row.hi {
                        continue;
                    }
                    budget.tick()?;
                    let idx = dest + pos * (b + 1);
                    let branches = [0, 1, 2].map(|k| {
                        let [per, g, n] = edges[k];
                        let n = if per == 1000 { g } else { n };
                        let ii = i.saturating_sub(usize::from(k == 1));
                        let jj = j.saturating_sub(usize::from(k == 2));
                        let off = ii * pitch + jj;
                        let lo = |child: usize| {
                            if child == TERMINAL {
                                0
                            } else {
                                table.rows[child * plane + off].lo as usize
                            }
                        };
                        let q = [row.hi as usize, i, j][k];
                        let first = if q == 0 {
                            usize::MAX
                        } else {
                            lo(n).max(lo(g)) + usize::from(k == 0)
                        };
                        let base = off * (b + 1);
                        Branch {
                            first,
                            g: Stripe::slot(g) * size + base,
                            n: Stripe::slot(n) * size + base,
                            per,
                            price: prices[k][q],
                            fixed: fixed[k],
                            last: q == 1,
                        }
                    });
                    if s >= 450 {
                        self.solve_row::<true>(
                            s, i, j, row, idx, branches, &prices[0], &mut a, &mut v, budget,
                        )?;
                    } else {
                        self.solve_row::<false>(
                            s, i, j, row, idx, branches, &prices[0], &mut a, &mut v, budget,
                        )?;
                    }
                }
            }
        }
        Ok(())
    }

    fn solve_row<const LAST: bool>(
        &mut self,
        s: usize,
        i: usize,
        j: usize,
        row: Span,
        idx: usize,
        branches: [Branch; 3],
        blue: &[u64],
        a: &mut [Plan],
        v: &mut [Plan],
        budget: &Budget,
    ) -> Result<()> {
        let depth = CAPS[s][0] as u64;
        let gap = 2 * depth;
        let len = row.hi as usize + 1;
        let mut r = len;
        let mut top = r;
        while r > row.lo as usize {
            let b = r - 1;
            let u = [b, i, j];
            let mut base = Plan { cost: u64::MAX / 2, ..Plan::default() };
            for (k, &br) in branches.iter().enumerate() {
                if b < br.first {
                    continue;
                }
                let used = usize::from(k == 0);
                let r = b - used;
                let at = |p: usize| a[p + r.min(a[p].upper as usize)];
                let x = if LAST { Plan::default() } else { at(br.g) };
                let y = if LAST && br.g == br.n {
                    Plan::default()
                } else {
                    at(br.n)
                };
                let mut z = rounded(numerator::<LAST>(
                    br, x, y, br.fixed, k, if k == 0 { b == 1 } else { br.last },
                ));
                if z.cost > base.cost + gap {
                    continue;
                }
                z.floor = ((x.floor.max(y.floor) + used as u16).max(2 * used as u16)).min(b as u16);
                if z.cost + gap >= base.cost {
                    match self.compare(s, u, Model::A0, k, base.kit(), budget)? {
                        Ordering::Greater => continue,
                        Ordering::Equal => {
                            base.mask |= 1 << k;
                            base.floor = b as u16;
                            continue;
                        }
                        Ordering::Less => {}
                    }
                }
                base = z;
            }
            let l = (base.floor as usize).max(row.lo as usize);
            if top == len {
                top = l;
                a[idx + top] = base;
            } else {
                a[idx + l..idx + r].fill(base);
            }
            r = l;
        }
        // A0's highest interval needs only one value; lookups clamp to its floor.
        a[idx].upper = top as u16;
        // With constant A0 and child triples, reducing blue only raises its own
        // price and possibly its risk. Ambiguous comparisons disable sharing.
        let mut prefix = 0;
        if LAST && row.lo == 0 && a[idx + top].floor == 0 {
            prefix = len;
            for (k, br) in branches.iter().enumerate() {
                let used = usize::from(k == 0);
                if br.first > used {
                    prefix = prefix.min(br.first);
                } else if br.g != br.n {
                    prefix = prefix.min(v[br.n].upper as usize + used);
                }
            }
        }
        let mut end = len;
        while end > row.lo as usize {
            let b = end - 1;
            let mut share = LAST && end == prefix;
            let base = a[idx + b.min(top)];
            let u = [b, i, j];
            let mut best = Plan { cost: u64::MAX / 2, ..Plan::default() };
            let base_k = base.kit();
            let t_ok = 1000 * base.attempts.saturating_sub(depth).max(ATTEMPT);
            let d_ok = 1000 * base.risk.saturating_sub(depth) as u128;
            // One extra tick covers the difference of the two division remainders.
            let price_gap = 1000 * (gap + 1);
            macro_rules! inspect {
                ($k:literal) => {{
                    let k = $k;
                    let br = branches[k];
                    'next: {
                        if b < br.first {
                            break 'next;
                        }
                        let r = b - usize::from(k == 0);
                        let x = if LAST { Plan::default() } else { v[br.g + r] };
                        let y = if LAST && br.g == br.n {
                            Plan::default()
                        } else {
                            v[br.n + r]
                        };
                        let price = if k == 0 { blue[b] } else { br.price };
                        let last = if k == 0 { b == 1 } else { br.last };
                        let z = numerator::<LAST>(br, x, y, price, k, last);
                        if z.cost >= best.cost + price_gap {
                            break 'next;
                        }
                        if k != base_k {
                            if z.attempts > 1000 * (base.attempts + depth)
                                || z.risk as u128 > 1000 * (base.risk + depth) as u128
                            {
                                break 'next;
                            }
                            if z.attempts > t_ok || (z.risk as u128 > d_ok && u[base_k] != 1) {
                                share = false;
                                if !self.admissible(s, u, rounded(z), base, budget)? {
                                    break 'next;
                                }
                            }
                        }
                        if z.cost + price_gap > best.cost {
                            share = false;
                            match self.compare(s, u, Model::Guard, k, best.kit(), budget)? {
                                Ordering::Greater => break 'next,
                                Ordering::Equal => {
                                    let ties = best.mask | z.mask;
                                    if k < best.kit() {
                                        best = z;
                                    }
                                    best.mask = ties;
                                    break 'next;
                                }
                                Ordering::Less => {}
                            }
                        }
                        best = z;
                    }
                }};
            }
            if LAST {
                inspect!(1);
                inspect!(2);
                inspect!(0);
            } else {
                inspect!(0);
                inspect!(1);
                inspect!(2);
            }
            best = rounded(best);
            let masks = &mut self.stripe.as_mut().unwrap().masks;
            let bits = base.mask | (best.mask << 3);
            if LAST && share && best.mask & 1 == 0 {
                masks[row.index as usize..row.index as usize + end].fill(bits);
                v[idx..idx + end].fill(best);
                break;
            }
            masks[row.index as usize + b - row.lo as usize] = bits;
            v[idx + b] = best;
            end = b;
        }
        if LAST && row.lo == 0 {
            let z = v[idx];
            let mut e = 1;
            while e < len
                && v[idx + e].cost == z.cost
                && v[idx + e].attempts == z.attempts
                && v[idx + e].risk == z.risk
            {
                e += 1;
            }
            v[idx].upper = e as u16;
        }
        Ok(())
    }
}
