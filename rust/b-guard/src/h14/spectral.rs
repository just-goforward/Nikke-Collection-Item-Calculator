use super::Result;
use Category::*;

pub(super) const RAW: [usize; 3] = [300, 120, 80];
pub(super) const HALF: usize = 151 * 120 * 80;
pub(super) const UNIT: [usize; 3] = [30, 12, 8];
pub(super) const SMALL: usize = 30 * 12 * 8;

#[derive(Clone, Copy, Default)]
pub(super) struct Complex { pub re: f64, pub im: f64 }
impl Complex {
    pub const ZERO: Self = Self { re: 0.0, im: 0.0 };
    pub fn times(self, b: Self) -> Self {
        Self { re: self.re*b.re-self.im*b.im, im: self.re*b.im+self.im*b.re }
    }
    pub fn scale(self, r: f64) -> Self { Self { re: self.re*r, im: self.im*r } }
    fn conjugate(self) -> Self { Self { re: self.re, im: -self.im } }
    pub fn add(self, b: Self) -> Self { Self { re: self.re+b.re, im: self.im+b.im } }
    fn sub(self, b: Self) -> Self { Self { re: self.re-b.re, im: self.im-b.im } }
    fn rotate(self) -> Self { Self { re: -self.im, im: self.re } }
}

#[derive(Clone, Copy)]
#[repr(usize)]
pub(super) enum Category { Roots, Forward, Powers, Filters, Fold, Inverse, Conversion, Physical }

#[derive(Default)]
pub(super) struct Ledger {
    pub scalar: [u64; 8],
    pub total: u64,
}
impl Ledger {
    pub fn charge(&mut self, kind: Category, amount: u64) -> Result<()> {
        let total = self.total.checked_add(amount).ok_or("joint_source_work_limit")?;
        if total > 1_600_000_000 { return Err("joint_source_work_limit"); }
        self.total = total;
        self.scalar[kind as usize] += amount;
        Ok(())
    }
    pub fn multiply(&mut self, a: Complex, b: Complex, kind: Category) -> Result<Complex> {
        self.charge(kind, 6)?;
        Ok(a.times(b))
    }
    pub fn accumulate(&mut self, a: &mut Complex, b: Complex, kind: Category) -> Result<()> {
        self.charge(kind, 2)?;
        *a = a.add(b);
        Ok(())
    }
}

// Children finish before the parent needs scratch. Each butterfly uses the
// same certified root pairs for its cosine and sine components.
fn transform(input: &[Complex], output: &mut [Complex], roots: &[Complex],
    inverse: bool, ledger: &mut Ledger, kind: Category) -> Result<()> {
    let n = input.len();
    if n == 0 || n > 300 || output.len() != n || roots.len() != n {
        return Err("joint_source_contract");
    }
    fn recurse(input: &[Complex], offset: usize, stride: usize, out: &mut [Complex],
        roots: &[Complex], inverse: bool, ledger: &mut Ledger, kind: Category, values: &mut [Complex; 300]) -> Result<()> {
        let n = out.len();
        if n == 1 { out[0] = input[offset]; return Ok(()); }
        let radix = [2, 3, 5].into_iter().find(|r| n % r == 0).ok_or("joint_source_contract")?;
        let m = n / radix;
        for j in 0..radix {
            recurse(input, offset + j * stride, stride * radix,
                &mut out[j * m..(j + 1) * m], roots, inverse, ledger, kind, values)?;
        }
        values[..n].copy_from_slice(out);
        let cost = match radix {
            2 => 1 + 5*m + 6*(m-1),
            3 => 2 + 19*m + 12*(m-1),
            5 => 3 + 53*m + 24*(m-1),
            _ => unreachable!(),
        };
        ledger.charge(kind, cost as u64)?;
        let root = |i: usize| if inverse { roots[i].conjugate() } else { roots[i] };
        let root_stride = roots.len() / n;
        if radix == 2 {
            for k in 0..m {
                let index = k * root_stride;
                let b = if index == 0 { values[m+k] } else { values[m+k].times(root(index)) };
                out[k] = values[k].add(b);
                out[m+k] = values[k].sub(b);
            }
            return Ok(());
        }
        let radix_stride = roots.len() / radix;
        let c1 = root(radix_stride);
        let c2 = if radix == 5 { root(2 * radix_stride) } else { Complex::ZERO };
        for k in 0..m {
            let mut b = [Complex::ZERO; 5];
            b[0] = values[k];
            let exponent = k * root_stride;
            for j in 1..radix {
                let index = j * exponent;
                let v = values[j*m+k];
                b[j] = if index == 0 { v } else { v.times(root(index)) };
            }
            let s1 = b[1].add(b[radix-1]);
            let d1 = b[1].sub(b[radix-1]);
            if radix == 3 {
                out[k] = b[0].add(s1);
                let h = b[0].sub(s1.scale(0.5));
                let t = d1.scale(c1.im).rotate();
                out[m+k] = h.add(t);
                out[2*m+k] = h.sub(t);
            } else {
                let s2 = b[2].add(b[3]);
                let d2 = b[2].sub(b[3]);
                out[k] = b[0].add(s1).add(s2);
                let h1 = b[0].add(s1.scale(c1.re)).add(s2.scale(c2.re));
                let h2 = b[0].add(s1.scale(c2.re)).add(s2.scale(c1.re));
                let t1 = d1.scale(c1.im).add(d2.scale(c2.im)).rotate();
                let t2 = d1.scale(c2.im).sub(d2.scale(c1.im)).rotate();
                out[m+k] = h1.add(t1);
                out[4*m+k] = h1.sub(t1);
                out[2*m+k] = h2.add(t2);
                out[3*m+k] = h2.sub(t2);
            }
        }
        Ok(())
    }
    recurse(input, 0, 1, output, roots, inverse, ledger, kind, &mut [Complex::ZERO; 300])
}

pub(super) const NO_POWER: usize = usize::MAX;
const POWER_NODES: usize = 1 + 28 * usize::BITS as usize;
#[derive(Clone, Copy, Default)]
pub(super) struct PowerStep { left: u16, right: u16 }
pub(super) struct PowerBuilder {
    exponents: [usize; POWER_NODES], steps: [PowerStep; POWER_NODES], len: usize,
    pub outputs: [usize; 14],
}
impl PowerBuilder {
    pub fn new() -> Self {
        Self { exponents: [0; POWER_NODES], steps: [PowerStep::default(); POWER_NODES],
            len: 1, outputs: [NO_POWER; 14] }
    }
    pub fn steps(&self) -> &[PowerStep] { &self.steps[..self.len] }
    pub fn compile(&mut self, targets: &[usize], ledger: &mut Ledger, check: impl Fn() -> Result<()>) -> Result<()> {
        if targets.len() > 14 { return Err("joint_source_contract"); }
        check()?;
        self.len = 1;
        self.exponents[0] = 1;
        self.outputs.fill(NO_POWER);
        let mut sorted = [0usize; 14];
        sorted[..targets.len()].copy_from_slice(targets);
        for i in 1..targets.len() {
            let mut j = i;
            while j > 0 {
                ledger.charge(Powers, 1)?;
                if sorted[j-1] <= sorted[j] { break; }
                sorted.swap(j-1, j);
                j -= 1;
            }
        }
        for &n in &sorted[..targets.len()] { self.node(n, ledger, &check)?; }
        for (i, &n) in targets.iter().enumerate() { self.outputs[i] = self.node(n, ledger, &check)?; }
        Ok(())
    }
    fn node(&mut self, n: usize, ledger: &mut Ledger, check: &impl Fn() -> Result<()>) -> Result<usize> {
        check()?;
        if n == 0 { return Ok(NO_POWER); }
        for i in 0..self.len {
            ledger.charge(Powers, 1)?;
            if self.exponents[i] == n { return Ok(i); }
        }
        let mut pair = None;
        'sum: for a in (0..self.len).rev() {
            ledger.charge(Powers, 2)?;
            if a % 64 == 0 { check()?; }
            if self.exponents[a] >= n { continue; }
            ledger.charge(Powers, 1)?;
            let remainder = n - self.exponents[a];
            for b in (0..=a).rev() {
                ledger.charge(Powers, 1)?;
                if self.exponents[b] == remainder { pair = Some((a,b)); break 'sum; }
            }
        }
        let (left, right) = match pair {
            Some(pair) => pair,
            None => {
                ledger.charge(Powers, 2)?;
                let half = n / 2;
                (self.node(half, ledger, check)?, self.node(n-half, ledger, check)?)
            }
        };
        if self.len == POWER_NODES { return Err("joint_source_work_limit"); }
        ledger.charge(Powers, 3)?;
        let index = self.len;
        self.steps[index] = PowerStep { left: left as u16, right: right as u16 };
        self.exponents[index] = n;
        self.len += 1;
        Ok(index)
    }
}

// Inline a common graph only after checking its exact multiplication order.
pub(super) fn is_fifth(steps: &[PowerStep], output: usize) -> bool {
    output == 3 && matches!(steps, [_, PowerStep { left: 0, right: 0 },
        PowerStep { left: 1, right: 0 }, PowerStep { left: 1, right: 2 }])
}

pub(super) fn evaluate_prepaid(steps: &[PowerStep], base: Complex, values: &mut [Complex]) {
    values[0] = base;
    for (i, step) in steps.iter().enumerate().skip(1) {
        values[i] = values[step.left as usize].times(values[step.right as usize]);
    }
}

// An 80-point forward transform has four radix-two levels over 16
// radix-five leaves. With support in [0,16], only the first leaf can have
// a second nonzero input. Preserve the original stage order and roots.
fn short_z80(input: &[Complex], output: &mut [Complex], roots: &[Complex],
    ledger: &mut Ledger) -> Result<()> {
    const fn cost(m: u64) -> u64 { 1 + 5*m + 6*(m-1) }
    // The other 15 leaves each need one bit reversal and shift, two
    // additions, and ten scalar writes. Prepay 20 units per leaf.
    ledger.charge(Forward, 3+53 + 15*20 + 8*cost(5) + 4*cost(10) + 2*cost(20) + cost(40))?;
    let values: &mut [Complex; 80] = output.try_into().map_err(|_| "joint_source_contract")?;
    let roots: &[Complex; 80] = roots.try_into().map_err(|_| "joint_source_contract")?;
    let a = input[0];
    let b = input[16];
    let (c1,c2) = (roots[16],roots[32]);
    let s = b.add(Complex::ZERO);
    let d = b.sub(Complex::ZERO);
    let h1 = a.add(s.scale(c1.re)).add(Complex::ZERO.scale(c2.re));
    let h2 = a.add(s.scale(c2.re)).add(Complex::ZERO.scale(c1.re));
    let t1 = d.scale(c1.im).add(Complex::ZERO.scale(c2.im)).rotate();
    let t2 = d.scale(c2.im).sub(Complex::ZERO.scale(c1.im)).rotate();
    values[..5].copy_from_slice(&[a.add(s).add(Complex::ZERO),h1.add(t1),h2.add(t2),h2.sub(t2),h1.sub(t1)]);
    for (i, chunk) in values.chunks_exact_mut(5).enumerate().skip(1) {
        // Original recursive order is four reversed low bits. Adding
        // zero also gives the original sign for a zero component.
        let k = i.reverse_bits() >> (usize::BITS-4);
        chunk.fill(input[k].add(Complex::ZERO));
    }
    #[inline(always)]
    fn pass<const M: usize>(values: &mut [Complex; 80], roots: &[Complex; 80]) {
        for chunk in values.chunks_exact_mut(2*M) {
            let (a,b) = chunk.split_at_mut(M);
            for k in 0..M {
                let value = if k == 0 { b[k] } else { b[k].times(roots[k * (40/M)]) };
                b[k] = a[k].sub(value);
                a[k] = a[k].add(value);
            }
        }
    }
    pass::<5>(values, roots);
    pass::<10>(values, roots);
    pass::<20>(values, roots);
    pass::<40>(values, roots);
    Ok(())
}

// A sparse axis uses at most five terms, hence no more error than a radix-five stage.
fn sparse_axis<const SHORT_Z: bool>(input: &[Complex], output: &mut [Complex], roots: &[Complex], ledger: &mut Ledger) -> Result<()> {
    let mut indices = [0usize; 5];
    let mut count = 0;
    for (i, value) in input.iter().enumerate() {
        if value.re == 0.0 && value.im == 0.0 { continue; }
        if count == 5 {
            if SHORT_Z { return short_z80(input, output, roots, ledger); }
            return transform(input, output, roots, false, ledger, Forward);
        }
        indices[count] = i;
        count += 1;
    }
    for (k, out) in output.iter_mut().enumerate() {
        let mut sum = Complex::ZERO;
        for (j, &i) in indices[..count].iter().enumerate() {
            ledger.charge(Forward, 2)?;
            let index = (i * k) % roots.len();
            let value = if index == 0 { input[i] } else { ledger.multiply(input[i], roots[index], Forward)? };
            if j == 0 { sum = value; } else { ledger.accumulate(&mut sum, value, Forward)?; }
        }
        *out = sum;
    }
    Ok(())
}

pub(super) fn forward_half(atoms: &[([u64; 3], u64)], output: &mut [Complex],
    roots: [&[Complex]; 3], ledger: &mut Ledger, check: impl Fn() -> Result<()>) -> Result<()> {
    if output.len() != HALF || roots.iter().zip(RAW).any(|(a, n)| a.len() != n) {
        return Err("joint_source_contract");
    }
    output.fill(Complex::ZERO);
    let mut input = [Complex::ZERO; 300];
    let mut transformed = [Complex::ZERO; 300];
    let mut integers = [0u64; 300];
    let mut occupied = [false; 80];
    let mut start = 0;
    let mut previous = None;
    while start < atoms.len() {
        check()?;
        let key = |i: usize| ((atoms[i].0[2] % 80) as usize, (atoms[i].0[1] % 120) as usize);
        let (z, y) = key(start);
        if previous.is_some_and(|p| p >= (z, y)) { return Err("joint_source_contract"); }
        previous = Some((z, y));
        integers.fill(0);
        let mut end = start;
        while end < atoms.len() && key(end) == (z, y) {
            ledger.charge(Conversion, 1)?;
            let x = (atoms[end].0[0] % 300) as usize;
            integers[x] = integers[x].checked_add(atoms[end].1)
                .filter(|&v| v <= 1u64 << 63).ok_or("joint_source_contract")?;
            end += 1;
        }
        ledger.charge(Conversion, 600)?;
        for x in 0..300 { input[x] = Complex { re: (integers[x] as f64) * (1.0 / 9_223_372_036_854_775_808.0), im: 0.0 }; }
        sparse_axis::<false>(&input, &mut transformed, roots[0], ledger)?;
        for x in 0..151 { output[(x * 120 + y) * 80 + z] = transformed[x]; }
        occupied[z] = true;
        start = end;
    }
    ledger.charge(Forward, 3 * 151 * (80+120))?;
    for z in 0..80 {
        if !occupied[z] { continue; }
        for x in 0..151 {
            // axis_filter sets the nonzero multiples of UNIT to zero.
            if x != 0 && x % UNIT[0] == 0 { continue; }
            check()?;
            for y in 0..120 { input[y] = output[(x * 120 + y) * 80 + z]; }
            sparse_axis::<false>(&input[..120], &mut transformed[..120], roots[1], ledger)?;
            for y in 0..120 { output[(x * 120 + y) * 80 + z] = transformed[y]; }
        }
    }
    ledger.charge(Forward, 80)?;
    let short_z = !occupied[17..].contains(&true);
    for x in 0..151 {
        if x != 0 && x % UNIT[0] == 0 { continue; }
        for y in 0..120 {
            if y != 0 && y % UNIT[1] == 0 { continue; }
            check()?;
            let offset = (x * 120 + y) * 80;
            input[..80].copy_from_slice(&output[offset..offset + 80]);
            if short_z {
                sparse_axis::<true>(&input[..80], &mut transformed[..80], roots[2], ledger)?;
            } else {
                sparse_axis::<false>(&input[..80], &mut transformed[..80], roots[2], ledger)?;
            }
            output[offset..offset + 80].copy_from_slice(&transformed[..80]);
        }
    }
    Ok(())
}

pub(super) fn inverse_small(values: &mut [Complex], roots: [&[Complex]; 3],
    ledger: &mut Ledger, check: impl Fn() -> Result<()>) -> Result<()> {
    if values.len() != SMALL || roots.iter().zip(UNIT).any(|(a, n)| a.len() != n) {
        return Err("joint_source_contract");
    }
    let mut input = [Complex::ZERO; 30];
    let mut output = [Complex::ZERO; 30];
    for axis in 0..3 {
        let n = UNIT[axis];
        let stride = UNIT[axis + 1..].iter().product::<usize>();
        for block in 0..SMALL / (n * stride) {
            for tail in 0..stride {
                check()?;
                let base = block * n * stride + tail;
                for k in 0..n { input[k] = values[base + k * stride]; }
                transform(&input[..n], &mut output[..n], roots[axis], true, ledger, Inverse)?;
                for k in 0..n { values[base + k * stride] = output[k]; }
            }
        }
    }
    ledger.charge(Inverse, (2 * SMALL) as u64)?;
    for value in values { value.re /= SMALL as f64; value.im /= SMALL as f64; }
    Ok(())
}

pub(super) fn axis_filter(roots: &[Complex], stock: u64, output: &mut [Complex], ledger: &mut Ledger) -> Result<()> {
    let n = roots.len();
    if !RAW.contains(&n) || output.len() != n { return Err("joint_source_contract"); }
    ledger.charge(Filters, 1)?;
    let residue = (stock % n as u64) as usize;
    for k in 0..n {
        if k == 0 { output[k] = Complex { re: 1.0, im: 0.0 }; continue; }
        if k % (n / 10) == 0 { output[k] = Complex::ZERO; continue; }
        let mut sum = Complex { re: 1.0, im: 0.0 };
        ledger.charge(Filters, 20)?;
        for r in 1..10 { ledger.accumulate(&mut sum, roots[(k * r) % n].conjugate(), Filters)?; }
        ledger.charge(Filters, 2)?;
        sum.re /= 10.0;
        sum.im /= 10.0;
        output[k] = ledger.multiply(sum, roots[(k * residue) % n], Filters)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_forward_transform_matches_all_bits_with_fewer_operations() -> Result<()> {
        let mut roots = [Complex::ZERO;80];
        super::super::spectral_roots::fill(&mut roots, &mut Ledger::default())?;
        let mut seed = 557_317u64;
        let mut sample = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed as i64) as f64 / 9_223_372_036_854_775_808.0
        };
        for n in 0..192 {
            let mut input=[Complex::ZERO;80];
            for k in 0..17 {
                if n < 17 && k != n { continue; }
                input[k] = Complex { re:sample(), im:sample() };
                if n % 3 == 0 { input[k].im = 0.; }
                if n % 5 == 0 { input[k].re = -0.; }
            }
            let mut generic=[Complex::ZERO;80];
            let mut short=[Complex::ZERO;80];
            let (mut a,mut b)=(Ledger::default(),Ledger::default());
            transform(&input,&mut generic,&roots,false,&mut a,Forward)?;
            short_z80(&input,&mut short,&roots,&mut b)?;
            assert!(a.total > b.total);
            for (l,r) in generic.iter().zip(&short) {
                assert_eq!([l.re.to_bits(),l.im.to_bits()],[r.re.to_bits(),r.im.to_bits()]);
            }
        }
        Ok(())
    }
}
