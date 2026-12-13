use crate::{bounds::Bounds, game, Budget, Model, Result, Units, Q, TERMINAL};
use num_bigint::BigInt;
use num_traits::{ToPrimitive, Zero};
use std::{cmp::Ordering, collections::HashMap};

struct Price {
    numerator: BigInt,
    denominator: BigInt,
    floor: u64,
}

impl Price {
    fn new(pieces: usize, rate: &Q, budget: &Budget) -> Result<Self> {
        // 10*d needs at most four extra bits. The raw-stock factor is at most 100,000.
        let bits =
            rate.denom().bits() + 4 + (rate.denom().bits() + 17).max(rate.numer().bits()) + 1;
        let bytes = bits.div_ceil(8) as usize;
        budget.reserve(bytes)?;
        let mut scratch = budget.workspace();
        scratch.add(4 * (size_of::<Q>() + bytes + 8))?;
        let n = rate.denom() * 10u32;
        let d = rate.denom() * pieces + rate.numer();
        // Only usable stock (>=10) is priced. One is exactly one tick above u64::MAX.
        let floor = if n == d {
            u64::MAX
        } else {
            ((&n << 64usize) / &d).to_u64().ok_or("invalid_price")?
        };
        Ok(Self {
            numerator: n,
            denominator: d,
            floor,
        })
    }
}

pub(crate) struct Prices {
    initial: Units,
    fixed: [Option<Price>; 3],
    dynamic: [Vec<Price>; 3],
}

impl Prices {
    pub(crate) fn new(stock: Units, basis: Units, rates: &[Q; 3], budget: &Budget) -> Result<Self> {
        let initial = stock.map(|x| x / 10);
        budget.reserve(size_of::<Self>())?;
        let mut fixed = [None, None, None];
        let mut dynamic = std::array::from_fn(|_| Vec::new());
        for k in 0..3 {
            if initial[k] == 0 {
                continue;
            }
            fixed[k] = Some(Price::new(basis[k], &rates[k], budget)?);
            let len = initial[k].min(game::CAPS.iter().map(|u| u[k]).max().unwrap());
            budget.reserve(len * size_of::<Price>())?;
            dynamic[k]
                .try_reserve_exact(len)
                .map_err(|_| "managed_payload_ceiling")?;
            for spent in 0..len {
                budget.tick()?;
                dynamic[k].push(Price::new(stock[k] - 10 * spent, &rates[k], budget)?);
            }
        }
        Ok(Self {
            initial,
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
    ) -> Result<Ordering> {
        let mut temp = budget.workspace();
        let unit = BigInt::from(budget.power(game::exponent(s, u)).clone());
        let slot = 96 + unit.bits().div_ceil(8) as usize;
        let mut terms = HashMap::<(usize, usize), BigInt>::new();
        let mut layer = HashMap::<(usize, Units), BigInt>::new();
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
                    terms.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                }
                *terms.entry((k, spent)).or_default() += &mass;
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
        Ok(parts
            .first()
            .map_or(Ordering::Equal, |x| x.numer().cmp(&BigInt::zero())))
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
            assert_eq!(result, order);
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
            .unwrap(),
            Ordering::Greater
        );
    }
}
