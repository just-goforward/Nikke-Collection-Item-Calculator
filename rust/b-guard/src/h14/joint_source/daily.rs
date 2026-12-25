//! A daily dense factor followed by up to two sparse factors. Select this
//! loop from the verified exponent graphs, independent of law ID or date.
use super::*;
use spectral::NO_POWER;

pub(super) struct Daily<'a> {
    dense: &'a [Complex],
    variable: &'a Law,
    product: &'a Product,
    fixed: Option<(usize, &'a Product)>,
    extra_slots: [[usize; 2]; 14],
    simple: bool,
    fifth: bool,
}

impl<'a> Daily<'a> {
    pub(super) fn compile(
        laws: &'a [Law],
        products: &'a [Product],
        groups: &[usize],
        stops: Units,
    ) -> Option<Self> {
        if groups != [0]
            || stops != [14; 3]
            || !(2..=3).contains(&laws.len())
            || products.len() != laws.len()
            || laws
                .iter()
                .enumerate()
                .any(|(i, law)| !law.first || law.group != i)
            || laws[0].spectrum.len() != HALF
            || !laws[0].powers.is_empty()
            || !products[0].powers.is_empty()
            || products[0].outputs != [0; 14]
        {
            return None;
        }
        let mut variable = None;
        let mut fixed = None;
        for i in 1..laws.len() {
            let law = &laws[i];
            if !law.spectrum.is_empty() || law.atoms.is_empty() {
                return None;
            }
            if law.atoms.len() == 3 && law.z_prefix == 2 && variable.is_none() {
                variable = Some(law);
            } else if law.z_prefix == law.atoms.len() && fixed.is_none() {
                fixed = Some((i, &products[i]));
            } else {
                return None;
            }
        }
        let variable = variable?;
        let product = &products[variable.group];
        let simple = fixed.is_none() && product.powers.is_empty();
        let fifth = spectral::is_fifth(&variable.powers, variable.power_result);
        let mut extra_slots = [[NO_POWER; 2]; 14];
        for (d, slots) in extra_slots.iter_mut().enumerate() {
            let mut j = 0;
            for p in &products[1..] {
                if p.outputs[d] != NO_POWER {
                    slots[j] = p.offset + p.outputs[d];
                    j += 1;
                }
            }
        }
        Some(Self {
            dense: &laws[0].spectrum,
            variable,
            product,
            fixed,
            extra_slots,
            simple,
            fifth,
        })
    }

    // A distinct mirrored pair receives identical real additions and
    // opposite imaginary additions, in the same order. Accumulate only the
    // smaller index, then restore the conjugate once. The unpaired x=0
    // plane and self-conjugate bins retain every original addition.
    #[inline(always)]
    fn fold<const SIMPLE: bool>(
        &self,
        local: &mut [[Complex; 14]],
        pos: usize,
        neg: usize,
        mirror: bool,
        mut weighted: Complex,
        daily: Complex,
        extra: Complex,
        powers: &[Complex],
    ) {
        let reversed = mirror && pos > neg;
        let self_pair = mirror && pos == neg;
        let target = &mut local[if reversed { neg } else { pos }];
        for d in 0..14 {
            weighted = weighted.times(daily);
            let [first, second] = self.extra_slots[d];
            if first != NO_POWER {
                weighted = weighted.times(if SIMPLE { extra } else { powers[first] });
                if !SIMPLE && second != NO_POWER {
                    weighted = weighted.times(powers[second]);
                }
            }
            target[d].re += weighted.re;
            target[d].im += if reversed { -weighted.im } else { weighted.im };
            if self_pair {
                target[d].re += weighted.re;
                target[d].im += -weighted.im;
            }
        }
    }

    pub(super) fn sweep(
        &self,
        x: usize,
        y: usize,
        mirror: bool,
        xy: &[[Complex; 5]],
        keys: &[[[u8; 5]; 80]],
        roots: &[Complex; 300],
        filter: Complex,
        z_filter: &[Complex; 300],
        power_values: &mut [Complex],
        product_slots: usize,
        local: &mut [Complex],
        ledger: &mut Ledger,
    ) -> Result<()> {
        let bins = local.as_chunks_mut::<14>().0;
        let front = (x % 30 * 12 + y % 12) * 8;
        let back = ((300 - x) % 30 * 12 + (120 - y) % 12) * 8;
        let first = (x * 120 + y) * 80;
        let dense = &self.dense[first..first + 80];
        let (products, scratch) = power_values.split_at_mut(product_slots);
        if let Some((i, p)) = self.fixed {
            spectral::evaluate_prepaid(&p.powers, xy[i][0], &mut products[p.offset..]);
        }
        let terms = &xy[self.variable.group];
        let indices = &keys[self.variable.group];
        for z in 0..80 {
            if z != 0 && z % 8 == 0 {
                continue;
            }
            let index = indices[z][2] as usize;
            let term = if index == 0 {
                terms[2]
            } else {
                terms[2].times(roots[index])
            };
            let mut extra = terms[0].add(term);
            if self.fifth {
                let square = extra.times(extra);
                extra = square.times(square.times(extra));
            } else if !self.variable.powers.is_empty() {
                spectral::evaluate_prepaid(&self.variable.powers, extra, scratch);
                extra = scratch[self.variable.power_result];
            }
            let weight = ledger.multiply(filter, z_filter[z], Filters)?;
            let pos = front + z % 8;
            let neg = back + (80 - z) % 8;
            if self.simple {
                self.fold::<true>(bins, pos, neg, mirror, weight, dense[z], extra, products);
            } else {
                let p = self.product;
                spectral::evaluate_prepaid(&p.powers, extra, &mut products[p.offset..]);
                self.fold::<false>(bins, pos, neg, mirror, weight, dense[z], extra, products);
            }
        }
        Ok(())
    }
}

pub(super) fn restore(local: &mut [Complex], ledger: &mut Ledger, deadline: f64) -> Result<()> {
    let bins = local.as_chunks_mut::<14>().0;
    ledger.charge(Fold, (SMALL * (16 + 14 * 5)) as u64)?;
    for x in 1..30 {
        check(deadline)?;
        for y in 0..12 {
            for z in 0..8 {
                let pos = (x * 12 + y) * 8 + z;
                let neg = ((30 - x) * 12 + (12 - y) % 12) * 8 + (8 - z) % 8;
                if pos >= neg {
                    continue;
                }
                for d in 0..14 {
                    let v = bins[pos][d];
                    bins[neg][d] = Complex {
                        re: v.re,
                        im: if v.im == 0.0 { 0.0 } else { -v.im },
                    };
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
