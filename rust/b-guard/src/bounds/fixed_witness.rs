use super::mix;
use crate::game::{cap, edge, CAPS};
use crate::{Budget, Result, Units, TERMINAL};

#[derive(Default)]
struct Row {
    cost: u64,
    mask: u8,
    optimal: u8,
    need: [u16; 3],
    tied: bool,
    blue: Vec<u16>,
}

#[derive(Default)]
pub(super) struct Witness {
    prices: [u64; 3],
    rows: Vec<Row>,
}

// Every great jumps to the same boundary the positive-mass worst path
// eventually reaches. It can follow that path's suffix with surplus stock.
fn worst(s: usize, k: usize) -> usize {
    let [p, g, n] = edge(s, k);
    if p == 1000 {
        g
    } else {
        n
    }
}

impl Witness {
    fn row(&self, s: usize) -> Row {
        let costs: [u64; 3] = std::array::from_fn(|k| {
            let [p, g, n] = edge(s, k);
            let great = self.rows[TERMINAL - g].cost;
            let normal = self.rows[TERMINAL - n].cost;
            self.prices[k] + mix(p, great, normal)
        });
        let cost = *costs.iter().min().unwrap();
        let mut row = Row {
            cost,
            need: [u16::MAX; 3],
            ..Row::default()
        };
        for (k, candidate) in costs.into_iter().enumerate() {
            if candidate <= cost + 2 * CAPS[s][0] as u64 {
                row.mask |= 1 << k;
            }
            if candidate == cost {
                let child = &self.rows[TERMINAL - worst(s, k)];
                row.tied |= row.optimal != 0 || child.tied;
                row.optimal |= 1 << k;
                let mut need = child.need;
                need[k] += 1;
                row.need = row.need.min(need);
            }
        }
        row
    }

    fn blue(&mut self, s: usize, purple: usize, yellow: usize, budget: &Budget) -> Result<u16> {
        const UNKNOWN: u16 = u16::MAX - 1;
        let i = TERMINAL - s;
        let row = &mut self.rows[i];
        // Lexicographic minimum is one real witness, minimizing blue first.
        let [b, p, y] = row.need;
        if purple >= p as usize && yellow >= y as usize {
            return Ok(b);
        }
        if !row.tied {
            return Ok(u16::MAX);
        }
        let u = cap(s, [usize::MAX, purple, yellow]);
        let stride = CAPS[s][2] + 1;
        let pos = u[1] * stride + u[2];
        if row.blue.is_empty() {
            let len = (CAPS[s][1] + 1) * stride;
            budget.reserve(len * size_of::<u16>())?;
            row.blue = crate::budget::filled(len, UNKNOWN)?;
        }
        if row.blue[pos] != UNKNOWN {
            return Ok(row.blue[pos]);
        }
        budget.tick()?;
        let optimal = row.optimal;
        let mut best = u16::MAX;
        for k in 0..3 {
            if optimal & (1 << k) == 0 || u[k] == 0 {
                continue;
            }
            let mut rest = u;
            rest[k] -= 1;
            let next = self.blue(worst(s, k), rest[1], rest[2], budget)?;
            best = best.min(next.saturating_add(u16::from(k == 0)));
        }
        self.rows[i].blue[pos] = best;
        Ok(best)
    }

    pub(super) fn mask(
        &mut self,
        s: usize,
        u: Units,
        prices: [u64; 3],
        budget: &Budget,
    ) -> Result<Option<u8>> {
        if prices != self.prices {
            for row in self.rows.drain(..) {
                budget.release(row.blue.len() * size_of::<u16>());
            }
            self.prices = prices;
        }
        let len = TERMINAL - s + 1;
        if len > self.rows.capacity() {
            budget.reserve((len - self.rows.capacity()) * size_of::<Row>())?;
            self.rows
                .try_reserve_exact(len - self.rows.len())
                .map_err(|_| "managed_payload_ceiling")?;
        }
        if self.rows.is_empty() {
            self.rows.push(Row::default());
        }
        while self.rows.len() < len {
            budget.tick()?;
            self.rows.push(self.row(TERMINAL - self.rows.len()));
        }
        let blue = self.blue(s, u[1], u[2], budget)?;
        Ok((blue as usize <= u[0].min(CAPS[s][0])).then_some(self.rows[len - 1].mask))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bounds::UNIT;

    #[test]
    fn only_positive_mass_outcomes_require_stock_and_floor_gaps_preserve_ties() {
        let mut w = Witness::default();
        let budget = Budget::new();
        let prices = [3 * UNIT / 10, 57 * UNIT / 100, UNIT];
        assert_eq!(w.mask(596, [2, 1, 0], prices, &budget), Ok(Some(3)));
        assert_eq!(w.mask(596, [1, 1, 0], prices, &budget), Ok(None));
        assert_eq!(w.mask(570, [0, 0, 1], [UNIT; 3], &budget), Ok(Some(4)));
    }

    #[test]
    fn a_purple_miss_can_finish_with_either_tied_kit() {
        let mut w = Witness::default();
        let budget = Budget::new();
        let prices = [UNIT / 4, UNIT / 4, UNIT];
        assert_eq!(w.mask(593, [0, 2, 0], prices, &budget), Ok(Some(2)));
        assert_eq!(w.mask(593, [0, 1, 1], prices, &budget), Ok(None));
        assert_eq!(w.mask(593, [1, 1, 0], prices, &budget), Ok(Some(2)));
    }
}
