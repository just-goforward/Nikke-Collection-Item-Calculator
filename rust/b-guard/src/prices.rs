use crate::{bounds::Bounds, game, Budget, Model, Result, Units, Q, TERMINAL};
use num_bigint::{BigInt, BigUint};
use num_traits::{ToPrimitive, Zero};
use std::{cmp::Ordering, collections::HashMap};

struct Price {
    numerator: BigInt,
    denominator: BigInt,
    floor: u64,
    local_floor: u64,
}

impl Price {
    fn max_shift(n: &BigInt, d: &BigInt) -> usize {
        let mut s = d.bits().saturating_sub(n.bits()) as usize;
        if (n << s) > *d {
            s = s.saturating_sub(1);
        }
        s
    }

    fn scaled_q64(n: &BigInt, d: &BigInt, shift: usize) -> Result<u64> {
        let shifted = n << shift;
        if shifted == *d {
            return Ok(u64::MAX);
        }
        ((shifted << 64usize) / d).to_u64().ok_or("invalid_price")
    }

    fn new(
        pieces: usize,
        rate: &Q,
        shift: usize,
        color_shift: usize,
        budget: &Budget,
    ) -> Result<Self> {
        // 10*d needs at most four extra bits. The raw-stock factor is at most 100,000.
        let bits =
            rate.denom().bits() + 4 + (rate.denom().bits() + 17).max(rate.numer().bits()) + 1;
        let bytes = bits.div_ceil(8) as usize;
        budget.reserve(bytes)?;
        let mut scratch = budget.workspace();
        scratch.add(4 * (size_of::<Q>() + bytes + 16))?;
        let n = rate.denom() * 10u32;
        let d = rate.denom() * pieces + rate.numer();
        let floor = Self::scaled_q64(&n, &d, shift)?;
        let local_floor = if color_shift == shift {
            floor
        } else {
            Self::scaled_q64(&n, &d, color_shift)?
        };
        Ok(Self {
            numerator: n,
            denominator: d,
            floor,
            local_floor,
        })
    }

    fn to_f64_scaled(&self, shift: usize, budget: &Budget) -> Result<f64> {
        let num_bits = self.numerator.bits() + shift as u64;
        let den_bits = self.denominator.bits();
        let exp = den_bits as i64 - num_bits as i64;
        if exp > 1026 {
            return Ok(0.0);
        }
        let extra = (exp + 55).max(0) as usize;
        let bytes = ((num_bits + extra as u64) as usize).div_ceil(8) + 16;
        let mut scratch = budget.workspace();
        scratch.add(2 * bytes)?;
        let q = ((&self.numerator << (shift + extra)) / &self.denominator)
            .to_u64()
            .ok_or("invalid_price")?;
        let mut v = q as f64;
        let mut rem = extra;
        while rem > 0 {
            let step = rem.min(1022);
            v *= f64::from_bits(((1023 - step) as u64) << 52);
            rem -= step;
        }
        Ok(v)
    }
}

pub(crate) struct Prices {
    initial: Units,
    color_shift: [usize; 3],
    fixed: [Option<Price>; 3],
    dynamic: [Vec<Price>; 3],
}

impl Prices {
    pub(crate) fn new(stock: Units, basis: Units, rates: &[Q; 3], budget: &Budget) -> Result<Self> {
        let initial = stock.map(|x| x / 10);
        budget.reserve(size_of::<Self>())?;
        let max_cap: Units = std::array::from_fn(|k| game::CAPS.iter().map(|u| u[k]).max().unwrap());
        let mut color_shift = [0usize; 3];
        let mut shift = usize::MAX;
        for k in 0..3 {
            if initial[k] == 0 {
                continue;
            }
            let len = initial[k].min(max_cap[k]);
            let min_pieces = stock[k] - 10 * (len - 1);
            let n = rates[k].denom() * 10u32;
            let d = rates[k].denom() * min_pieces + rates[k].numer();
            let s = Price::max_shift(&n, &d);
            color_shift[k] = s;
            shift = shift.min(s);
        }
        let shift = if shift == usize::MAX { 0 } else { shift };
        let mut fixed = [None, None, None];
        let mut dynamic = std::array::from_fn(|_| Vec::new());
        for k in 0..3 {
            if initial[k] == 0 {
                continue;
            }
            fixed[k] = Some(Price::new(basis[k], &rates[k], shift, color_shift[k], budget)?);
            let len = initial[k].min(max_cap[k]);
            budget.reserve(len * size_of::<Price>())?;
            dynamic[k]
                .try_reserve_exact(len)
                .map_err(|_| "managed_payload_ceiling")?;
            for spent in 0..len {
                budget.tick()?;
                dynamic[k].push(Price::new(
                    stock[k] - 10 * spent,
                    &rates[k],
                    shift,
                    color_shift[k],
                    budget,
                )?);
            }
        }
        Ok(Self {
            initial,
            color_shift,
            fixed,
            dynamic,
        })
    }

    pub(crate) fn bounds(&self, budget: &Budget) -> Result<Bounds> {
        let fixed = self
            .fixed
            .each_ref()
            .map(|p| p.as_ref().map_or(1 << 32, |x| x.floor >> 32));
        let mut dynamic = std::array::from_fn(|_| Vec::new());
        for (dst, src) in dynamic.iter_mut().zip(&self.dynamic) {
            dst.try_reserve_exact(src.len())
                .map_err(|_| "managed_payload_ceiling")?;
            dst.extend(src.iter().map(|x| x.floor >> 32));
        }
        Bounds::new(self.initial, fixed, dynamic, budget)
    }

    fn at(&self, model: Model, k: usize, spent: usize) -> &Price {
        match model {
            Model::A0 => self.fixed[k].as_ref().unwrap(),
            Model::Guard => &self.dynamic[k][spent],
        }
    }

    pub(crate) fn floor(&self, model: Model, u: Units, k: usize) -> u64 {
        self.at(model, k, self.initial[k] - u[k]).floor
    }

    pub(crate) fn shifts_for(&self, cap: Units, model: Model) -> [usize; 3] {
        std::array::from_fn(|k| {
            if self.initial[k] == 0 {
                return 0;
            }
            let p = match model {
                Model::A0 => self.fixed[k].as_ref().unwrap(),
                Model::Guard => {
                    &self.dynamic[k][cap[k].min(self.dynamic[k].len()).saturating_sub(1)]
                }
            };
            Price::max_shift(&p.numerator, &p.denominator)
        })
    }

    pub(crate) fn f64_scaled(
        &self,
        model: Model,
        k: usize,
        spent: usize,
        shift: usize,
        budget: &Budget,
    ) -> Result<f64> {
        self.at(model, k, spent).to_f64_scaled(shift, budget)
    }

    pub(crate) fn single(&self, model: Model, u: Units, a: usize, b: usize) -> Ordering {
        let price = |k| self.at(model, k, self.initial[k] - u[k]);
        let (x, y) = (price(a), price(b));
        x.floor.cmp(&y.floor).then_with(|| {
            if x.numerator == y.numerator {
                y.denominator.cmp(&x.denominator)
            } else {
                (&x.numerator * &y.denominator).cmp(&(&y.numerator * &x.denominator))
            }
        })
    }

    // Compare two forced openings on the same probability lattice. Only
    // non-cancelling price coefficients ever need rational arithmetic.
    pub(crate) fn compare(
        &self,
        s: usize,
        u: Units,
        model: Model,
        first: usize,
        second: usize,
        budget: &Budget,
        mut lookup: impl FnMut(usize, Units) -> Result<Option<usize>>,
    ) -> Result<[Ordering; 3]> {
        let mut temp = budget.workspace();
        let unit = BigInt::from(budget.power(game::exponent(s, u)).clone());
        let slot = 96 + unit.bits().div_ceil(8) as usize;
        temp.add(8 * slot)?;
        let mut terms = HashMap::<(usize, usize), BigInt>::new();
        let mut layer = HashMap::<(usize, Units), BigInt>::new();
        let mut attempts = BigInt::zero();
        let mut risk = BigInt::zero();
        let mut root = true;
        while root || !layer.is_empty() {
            budget.check()?;
            let mut next = HashMap::new();
            let mut take = |id: usize, mut left: Units, k: usize, mass: BigInt| -> Result<()> {
                budget.tick()?;
                let spent = if model == Model::A0 {
                    0
                } else {
                    self.initial[k] - left[k]
                };
                if !terms.contains_key(&(k, spent)) {
                    temp.add(slot)?;
                    terms
                        .try_reserve(1)
                        .map_err(|_| "managed_payload_ceiling")?;
                }
                *terms.entry((k, spent)).or_default() += &mass;
                attempts += &mass;
                if game::first_depletion(u, left, k) {
                    risk += &mass;
                }
                let [p, g, n] = game::edge(id, k);
                left[k] -= 1;
                for (child, per) in [(g, p), (n, 1000 - p)] {
                    if child == TERMINAL || per == 0 {
                        continue;
                    }
                    if !next.contains_key(&(child, left)) {
                        temp.add(slot)?;
                        next.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                    }
                    *next.entry((child, left)).or_insert_with(BigInt::zero) +=
                        (&mass / 1000u32) * per;
                }
                Ok(())
            };
            if root {
                take(s, u, first, unit.clone())?;
                take(s, u, second, -&unit)?;
                root = false;
            } else {
                for (&(id, left), mass) in &layer {
                    if !mass.is_zero() {
                        if let Some(k) = lookup(id, left)? {
                            take(id, left, k, mass.clone())?;
                        }
                    }
                }
            }
            temp.remove(slot * layer.len());
            layer = next;
        }
        self.compare_terms(model, terms, attempts, risk, slot, budget)
    }

    pub(crate) fn compare_terms(
        &self,
        model: Model,
        terms: HashMap<(usize, usize), BigInt>,
        attempts: BigInt,
        risk: BigInt,
        slot: usize,
        budget: &Budget,
    ) -> Result<[Ordering; 3]> {
        let mut temp = budget.workspace();
        let order = |cost| {
            [
                cost,
                attempts.cmp(&BigInt::zero()),
                risk.cmp(&BigInt::zero()),
            ]
        };
        let mut min_shift = usize::MAX;
        let mut nonzero = 0usize;
        for (&(k, _), mass) in &terms {
            if !mass.is_zero() {
                min_shift = min_shift.min(self.color_shift[k]);
                nonzero += 1;
            }
        }
        if nonzero == 0 {
            return Ok(order(Ordering::Equal));
        }
        let mut floor = BigInt::zero();
        let mut error = BigUint::zero();
        for (&(k, spent), mass) in &terms {
            if mass.is_zero() {
                continue;
            }
            let delta = self.color_shift[k] - min_shift;
            if delta < 64 {
                floor += mass * (self.at(model, k, spent).local_floor >> delta);
                error += mass.magnitude();
            } else {
                error += (mass.magnitude() >> (delta - 64)) + 1u32;
            }
        }
        if floor.magnitude() > &error || error.is_zero() {
            return Ok(order(floor.cmp(&BigInt::zero())));
        }
        if nonzero <= 2 {
            let mut active = terms.into_iter().filter(|(_, m)| !m.is_zero());
            let ((k0, sp0), m0) = active.next().unwrap();
            let p0 = self.at(model, k0, sp0);
            if let Some(((k1, sp1), m1)) = active.next() {
                let p1 = self.at(model, k1, sp1);
                let prod_bytes = (m0.bits().max(m1.bits())
                    + p0.numerator.bits().max(p1.numerator.bits())
                    + p0.denominator.bits().max(p1.denominator.bits()))
                .div_ceil(8) as usize;
                temp.add(4 * (prod_bytes + 16))?;
                let lhs = &p0.numerator * &m0 * &p1.denominator;
                let rhs = &p1.numerator * &m1 * &p0.denominator;
                return Ok(order((lhs + rhs).cmp(&BigInt::zero())));
            }
            return Ok(order(m0.cmp(&BigInt::zero())));
        }
        // High-precision fixed-point pass resolves O(1/rate^2) dynamic repricing gaps
        // without multiplying denominators across many terms.
        {
            let prec = min_shift.saturating_add(64).clamp(256, 4096);
            let shift_bits = min_shift.saturating_add(prec);
            let mut hi_floor = BigInt::zero();
            let mut hi_error = BigUint::zero();
            let mut hi_ws = 0usize;
            for (&(k, spent), mass) in &terms {
                if mass.is_zero() {
                    continue;
                }
                budget.tick()?;
                let delta = self.color_shift[k] - min_shift;
                if delta < prec {
                    let p = self.at(model, k, spent);
                    let need = ((p.numerator.bits() as usize)
                        .saturating_add(shift_bits)
                        .max(p.denominator.bits() as usize)
                        + (mass.bits() as usize))
                        .div_ceil(8)
                        + 32;
                    if need > hi_ws {
                        temp.add(4 * (need - hi_ws))?;
                        hi_ws = need;
                    }
                    let q = (&p.numerator << shift_bits) / &p.denominator;
                    hi_floor += mass * q;
                    hi_error += mass.magnitude();
                } else {
                    hi_error += (mass.magnitude() >> (delta - prec)) + 1u32;
                }
            }
            if hi_floor.magnitude() > &hi_error || hi_error.is_zero() {
                return Ok(order(hi_floor.cmp(&BigInt::zero())));
            }
            drop(hi_floor);
            drop(hi_error);
            temp.remove(4 * hi_ws);
        }
        let mut parts = Vec::new();
        temp.add(2 * terms.len() * size_of::<Q>())?;
        parts
            .try_reserve_exact(terms.len())
            .map_err(|_| "managed_payload_ceiling")?;
        let mut limb_bytes = 0;
        for ((k, spent), mass) in terms {
            if mass.is_zero() {
                continue;
            }
            budget.tick()?;
            let price = self.at(model, k, spent);
            temp.add(
                2 * (slot
                    + size_of::<Q>()
                    + (price.numerator.bits() + price.denominator.bits()).div_ceil(8) as usize),
            )?;
            // Only prices surviving signed mass cancellation need a reduced fraction.
            let q = Q::new(&price.numerator * mass, price.denominator.clone());
            limb_bytes += 8 * (q.numer().bits().max(q.denom().bits()) + 1).div_ceil(64) as usize;
            parts.push(q);
        }
        // One extra bit per merge bounds the sum of cross-products. Charge both
        // frontiers, products, GCD and division scratch before any merge.
        if parts.len() > 1 {
            temp.add(16 * limb_bytes)?;
        }
        while parts.len() > 1 {
            let mut next = Vec::new();
            next.try_reserve_exact(parts.len().div_ceil(2))
                .map_err(|_| "managed_payload_ceiling")?;
            let mut it = parts.into_iter();
            while let Some(a) = it.next() {
                budget.check()?;
                next.push(match it.next() {
                    Some(b) => a + b,
                    None => a,
                });
            }
            parts = next;
        }
        Ok(order(parts.first().map_or(Ordering::Equal, |x| {
            x.numer().cmp(&BigInt::zero())
        })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn weighted_blue_ties_fixed_purple_but_not_after_repricing() -> Result<()> {
        let budget = Budget::new();
        let stock = [20, 10, 0];
        let rates = [18, 10, 1].map(|v| Q::from_integer(v.into()));
        let prices = Prices::new(stock, stock, &rates, &budget)?;
        // 1.9 * 10/38 = 10/20, but the second dynamic blue costs 10/28.
        for (model, order) in [
            (Model::A0, Ordering::Equal),
            (Model::Guard, Ordering::Greater),
        ] {
            let result =
                prices.compare(596, [2, 1, 0], model, 0, 1, &budget, |_, _| Ok(Some(0)))?;
            assert_eq!(result[0], order);
            assert_eq!(result[1], Ordering::Greater);
        }
        Ok(())
    }

    #[test]
    fn sub_tick_supply_difference_breaks_equal_floor_prices() {
        let b = Budget::new();
        let denominator = BigInt::from(1u32) << 799usize;
        let one = Q::from_integer(1.into());
        let p = Prices::new(
            [10, 10, 0],
            [10, 10, 0],
            &[one.clone(), Q::new(&denominator + 1, denominator), one],
            &b,
        )
        .unwrap();
        assert_eq!(
            p.compare(
                598,
                [1, 1, 0],
                Model::Guard,
                0,
                1,
                &b,
                |_, _| unreachable!()
            )
            .unwrap()[0],
            Ordering::Greater
        );
    }

    #[test]
    fn adaptive_compare_terms_resolves_extreme_mixed_and_repricing_gaps() {
        let b = Budget::new();
        let ten_pow = |e: usize| BigInt::parse_bytes(format!("1{}", "0".repeat(e)).as_bytes(), 10).unwrap();
        // Extreme mixed rates where cheap colors collapse to zero under global Q64.
        let p_mix = Prices::new(
            [100, 100, 100],
            [100, 100, 100],
            &[
                Q::from_integer(1.into()),
                Q::new(ten_pow(500), 393.into()),
                Q::new(ten_pow(400), 138.into()),
            ],
            &b,
        )
        .unwrap();
        let mut terms = HashMap::new();
        terms.insert((0, 0), BigInt::zero());
        terms.insert((1, 0), BigInt::from(1_000_000i64));
        terms.insert((2, 0), BigInt::from(-1i64));
        let ord = p_mix
            .compare_terms(Model::Guard, terms, BigInt::zero(), BigInt::zero(), 128, &b)
            .unwrap();
        assert_eq!(ord[0], Ordering::Less);

        // Near-equal 1e36 dynamic prices whose 64-bit floors coincide across 3+ terms.
        let huge = Q::from_integer(ten_pow(36));
        let p_huge = Prices::new(
            [2600, 720, 270],
            [2600, 720, 270],
            &[huge.clone(), huge, Q::from_integer(1.into())],
            &b,
        )
        .unwrap();
        // (10/(2600+1e36) + 10/(2590+1e36)) < (10/(720+1e36) + 10/(710+1e36))
        let mut terms = HashMap::new();
        terms.insert((0, 0), BigInt::from(1));
        terms.insert((0, 1), BigInt::from(1));
        terms.insert((1, 0), BigInt::from(-1));
        terms.insert((1, 1), BigInt::from(-1));
        let ord = p_huge
            .compare_terms(Model::Guard, terms, BigInt::zero(), BigInt::zero(), 128, &b)
            .unwrap();
        assert_eq!(ord[0], Ordering::Less);
    }
}
