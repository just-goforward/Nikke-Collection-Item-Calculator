use super::{Key, Plan};
use crate::{budget, game::CAPS, Budget, Result, Units, TERMINAL};

pub(super) struct Table {
    first: usize,
    dimensions: Units,
    cells: Vec<Plan>,
}

impl Table {
    pub fn new(first: usize, initial: Units, budget: &Budget) -> Result<Option<Self>> {
        let dimensions: Units = std::array::from_fn(|k| 1 + initial[k].min(CAPS[first][k] + 1));
        let volume = dimensions.into_iter().product::<usize>();
        let count = (TERMINAL - first) * volume;
        // Bound all three possible memos (P, A0 and Guard) before recursing.
        // A one-colour policy uses just P and the requested model.
        let memos = if initial.iter().filter(|&&x| x > 0).count() > 1 {
            3
        } else {
            2
        };
        if count > budget::MEMO_LIMIT / memos {
            return Ok(None);
        }
        budget.reserve(2 * count * size_of::<Plan>())?;
        Ok(Some(Self {
            first,
            dimensions,
            cells: budget::filled(2 * count, Plan::default())?,
        }))
    }

    fn index(&self, [s, b, p, y]: Key) -> usize {
        let [blue, purple, yellow] = self.dimensions;
        let stage = (s as usize % TERMINAL - self.first) * 2 + s as usize / TERMINAL;
        let row = (stage * blue + b as usize) * purple + p as usize;
        row * yellow + y as usize
    }

    pub fn get(&self, key: Key) -> Plan {
        self.cells[self.index(key)]
    }

    pub fn save(&mut self, key: Key, plan: Plan) {
        let i = self.index(key);
        self.cells[i] = plan;
    }
}
