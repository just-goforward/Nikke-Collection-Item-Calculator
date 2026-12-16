use super::{spectral::{Category::Roots, Complex, Ledger}, Result};

#[derive(Clone, Copy)]
struct Interval { lo: f64, hi: f64 }

impl Interval {
    fn point(x: f64) -> Self { Self { lo: x, hi: x } }
    fn add(self, b: Self, ledger: &mut Ledger) -> Result<Self> {
        ledger.charge(Roots, 2)?;
        Ok(Self { lo: (self.lo + b.lo).next_down(), hi: (self.hi + b.hi).next_up() })
    }
    fn neg(self) -> Self { Self { lo: -self.hi, hi: -self.lo } }
    fn multiply(self, b: Self, ledger: &mut Ledger) -> Result<Self> {
        ledger.charge(Roots, 4)?;
        let p = [self.lo * b.lo, self.lo * b.hi, self.hi * b.lo, self.hi * b.hi];
        Ok(Self {
            lo: p.into_iter().fold(f64::INFINITY, f64::min).next_down(),
            hi: p.into_iter().fold(f64::NEG_INFINITY, f64::max).next_up(),
        })
    }
    fn divide_positive(self, n: f64, ledger: &mut Ledger) -> Result<Self> {
        ledger.charge(Roots, 2)?;
        Ok(Self { lo: (self.lo / n).next_down(), hi: (self.hi / n).next_up() })
    }
}

// Machin's identity, with alternating-series enclosures in units of 2^-120.
fn pi(ledger: &mut Ledger) -> Result<Interval> {
    fn atan_reciprocal(d: u128, count: u32, ledger: &mut Ledger) -> Result<(i128, i128)> {
        const SCALE: u128 = 1u128 << 120;
        ledger.charge(Roots, 6)?;
        let square = d * d;
        let mut power_lo = SCALE / d;
        let mut power_hi = SCALE.div_ceil(d);
        let (mut lo, mut hi) = (0i128, 0i128);
        for j in 0..count {
            ledger.charge(Roots, 14)?;
            let divisor = u128::from(2 * j + 1);
            let a = (power_lo / divisor) as i128;
            let b = power_hi.div_ceil(divisor) as i128;
            if j % 2 == 0 { lo += a; hi += b; } else { lo -= b; hi -= a; }
            power_lo /= square;
            power_hi = power_hi.div_ceil(square);
        }
        ledger.charge(Roots, 6)?;
        let remainder = power_hi.div_ceil(u128::from(2 * count + 1)) as i128;
        if count % 2 == 0 { hi += remainder; } else { lo -= remainder; }
        Ok((lo, hi))
    }
    let (a, b) = atan_reciprocal(5, 40, ledger)?;
    let (c, d) = atan_reciprocal(239, 12, ledger)?;
    ledger.charge(Roots, 8)?;
    if !(0x1921fb54442d18i128 << 69 < 16 * a - 4 * d
        && 16 * b - 4 * c < 0x1921fb54442d19i128 << 69) {
        return Err("joint_source_contract");
    }
    let lo = std::f64::consts::PI;
    Ok(Interval { lo, hi: lo.next_up() })
}

fn polynomial(square: Interval, odd: bool, ledger: &mut Ledger) -> Result<Interval> {
    let mut result = Interval::point(1.0);
    let top = if odd { 11usize } else { 12usize };
    for j in (1..=top).rev() {
        ledger.charge(Roots, if odd { 4 } else { 5 })?;
        let a = if odd { 2 * j } else { 2 * j - 1 };
        result = result.multiply(square, ledger)?.divide_positive((a * (a + 1)) as f64, ledger)?
            .neg().add(Interval::point(1.0), ledger)?;
    }
    Ok(result)
}

pub(super) fn fill(roots: &mut [Complex], ledger: &mut Ledger) -> Result<()> {
    let n = roots.len();
    if n == 0 || n > 300 { return Err("joint_source_contract"); }
    let pi = pi(ledger)?;
    for (k, root) in roots.iter_mut().enumerate() {
        ledger.charge(Roots, 10)?;
        let quarter = (4 * k + n / 2) / n;
        let residual = 4 * k as i64 - quarter as i64 * n as i64;
        if residual == 0 {
            let (re, im) = [(1., 0.), (0., -1.), (-1., 0.), (0., 1.)][quarter % 4];
            *root = Complex { re, im };
            continue;
        }
        ledger.charge(Roots, 3)?;
        let x = pi.multiply(Interval::point(residual as f64), ledger)?.divide_positive(2.0 * n as f64, ledger)?;
        let square = x.multiply(x, ledger)?;
        let sine = polynomial(square, true, ledger)?.multiply(x, ledger)?;
        let cosine = polynomial(square, false, ledger)?;
        // |x|<1: both first omitted terms (1/25!, 1/26!) are below 2^-83.
        let r = f64::from_bits((1023 - 83) << 52);
        let sine = sine.add(Interval { lo: -r, hi: r }, ledger)?;
        let cosine = cosine.add(Interval { lo: -r, hi: r }, ledger)?;
        let (re, im) = match quarter % 4 {
            0 => (cosine, sine.neg()),
            1 => (sine.neg(), cosine.neg()),
            2 => (cosine.neg(), sine),
            _ => (sine, cosine),
        };
        ledger.charge(Roots, 16)?;
        let real = re.lo + (re.hi - re.lo) * 0.5;
        let imag = im.lo + (im.hi - im.lo) * 0.5;
        let dr = (real - re.lo).max(re.hi - real).next_up();
        let di = (imag - im.lo).max(im.hi - imag).next_up();
        let radius = ((dr * dr).next_up() + (di * di).next_up()).next_up();
        if !radius.is_finite() || radius > f64::from_bits((1023 - 94) << 52) {
            return Err("joint_source_integer_limit");
        }
        *root = Complex { re: real, im: imag };
    }
    Ok(())
}
