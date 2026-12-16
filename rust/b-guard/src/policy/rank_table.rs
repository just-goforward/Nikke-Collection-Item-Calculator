use super::{Key, Plan};
use crate::{game::CAPS, Budget, Result, Units, TERMINAL};

// Q32 cost, Q45 attempts and Q54 risk need 40, 53 and 55 bits. The
// remaining bits hold both 14-bit blue endpoints and the full tie mask.
#[derive(Clone, Copy, Default)]
struct Packed([u64; 3]);

impl Packed {
    fn new(p: Plan) -> Self {
        Self([
            p.cost | (p.floor as u64) << 40 | (p.mask as u64) << 54,
            p.attempts | (p.upper as u64 & 2047) << 53,
            p.risk | (p.upper as u64 >> 11) << 55,
        ])
    }

    fn plan(self) -> Plan {
        let [x, y, z] = self.0;
        Plan {
            cost: x & ((1 << 40) - 1),
            attempts: y & ((1 << 53) - 1),
            risk: z & ((1 << 55) - 1),
            floor: (x >> 40) as u16 & 16383,
            upper: ((y >> 53) | ((z >> 55) << 11)) as u16,
            mask: (x >> 54) as u8,
        }
    }
}

const WIDTH: usize = 8;
const BLOCK: usize = 256;
const SLOTS: usize = (CAPS[0][0] + 2).div_ceil(WIDTH);
const _: () = assert!(CAPS[0][0] >= CAPS[150][0]);

#[derive(Default)]
struct Stage {
    rows: Vec<u32>,
    stride: usize,
}

#[derive(Default)]
struct Group {
    range: Packed,
    ids: [u32; SLOTS],
}

#[derive(Default)]
struct Page {
    cells: [Packed; WIDTH],
    group: u32,
    slot: usize,
    boundary: bool,
}

#[derive(Default)]
pub(super) struct Table {
    stages: Vec<Stage>,
    groups: Vec<Vec<Group>>,
    pages: Vec<Vec<Page>>,
    victim: usize,
    bytes: usize,
    directory: usize,
}

// Leave room for bounds, exact decisions and replay even during slab growth.
fn charge(total: &mut usize, bytes: usize, budget: &Budget) -> bool {
    let need = *total + 2 * bytes;
    if !budget.make_room(need) || budget.reserve(bytes).is_err() {
        return false;
    }
    *total += bytes;
    true
}

fn push<T>(v: &mut Vec<Vec<T>>, total: &mut usize, x: T, budget: &Budget) -> Result<Option<usize>> {
    if v.last().is_none_or(|slab| slab.len() == BLOCK) {
        if !charge(
            total,
            BLOCK * size_of::<T>() + 4 * size_of::<Vec<T>>(),
            budget,
        ) {
            return Ok(None);
        }
        let mut block = Vec::new();
        block
            .try_reserve_exact(BLOCK)
            .map_err(|_| "managed_payload_ceiling")?;
        v.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
        v.push(block);
    }
    let i = (v.len() - 1) * BLOCK;
    let slab = v.last_mut().unwrap();
    slab.push(x);
    Ok(Some(i + slab.len() - 1))
}

impl Table {
    #[inline]
    fn row(&self, [s, _, p, y]: Key) -> Option<usize> {
        let stage = self.stages.get(s as usize)?;
        let id = *stage.rows.get(p as usize * stage.stride + y as usize)?;
        (id as usize).checked_sub(1)
    }

    #[inline]
    pub(super) fn find(&self, key: Key, blue: u16) -> Option<Plan> {
        let row = self.row(key)?;
        let group = &self.groups[row / BLOCK][row % BLOCK];
        let plan = group.range.plan();
        if plan.mask != 0 && plan.floor <= blue && blue <= plan.upper {
            return Some(plan);
        }
        let b = key[1] as usize;
        let j = (group.ids[b / WIDTH] as usize).checked_sub(1)?;
        let exact = self.pages[j / BLOCK][j % BLOCK].cells[b % WIDTH].plan();
        (exact.mask != 0).then_some(exact)
    }

    fn allocate(&mut self, [s, _, p, y]: Key, initial: Units, budget: &Budget) -> Result<Option<usize>> {
        if self.stages.is_empty() {
            if !charge(&mut self.directory, 2 * TERMINAL * size_of::<Stage>(), budget) {
                return Ok(None);
            }
            self.stages
                .try_reserve_exact(2 * TERMINAL)
                .map_err(|_| "managed_payload_ceiling")?;
            self.stages.resize_with(2 * TERMINAL, Stage::default);
        }
        let stage = &mut self.stages[s as usize];
        if stage.rows.is_empty() {
            let bound = |k: usize| {
                1 + initial[k].min(if (s as usize) < TERMINAL {
                    CAPS[s as usize][k] + 1
                } else {
                    CAPS[0][k].max(CAPS[150][k])
                })
            };
            let len = bound(1) * bound(2);
            if !charge(&mut self.directory, len * size_of::<u32>(), budget) {
                return Ok(None);
            }
            stage.stride = bound(2);
            stage.rows = crate::budget::filled(len, 0)?;
        }
        let Some(row) = push(&mut self.groups, &mut self.directory, Group::default(), budget)? else {
            return Ok(None);
        };
        stage.rows[p as usize * stage.stride + y as usize] = row as u32 + 1;
        Ok(Some(row))
    }

    fn page(&mut self, row: usize, slot: usize, s: usize, budget: &Budget) -> Result<Option<usize>> {
        let boundary = s.is_multiple_of(if s < 150 { 50 } else { 150 });
        let make = || Page {
            group: row as u32,
            slot,
            boundary,
            ..Default::default()
        };
        let id = if let Some(id) = push(&mut self.pages, &mut self.bytes, make(), budget)? {
            id
        } else {
            // Only ordinary outcomes reach interior rows. Never evict a shared block entry.
            let n = self.pages.len() * BLOCK;
            let Some(id) = (0..n).find_map(|_| {
                let i = self.victim;
                self.victim = (self.victim + 1) % n;
                (!self.pages[i / BLOCK][i % BLOCK].boundary).then_some(i)
            }) else {
                return Ok(None);
            };
            let old = &mut self.pages[id / BLOCK][id % BLOCK];
            let r = old.group as usize;
            self.groups[r / BLOCK][r % BLOCK].ids[old.slot] = 0;
            *old = make();
            id
        };
        self.groups[row / BLOCK][row % BLOCK].ids[slot] = id as u32 + 1;
        Ok(Some(id))
    }

    pub(super) fn save(&mut self, key: Key, plan: Plan, initial: Units, budget: &Budget) -> Result<()> {
        let row = match self.row(key) {
            Some(row) => row,
            None => match self.allocate(key, initial, budget)? {
                Some(row) => row,
                None => return Ok(()),
            },
        };
        let group = &mut self.groups[row / BLOCK][row % BLOCK];
        if plan.floor < plan.upper {
            let prev = group.range.plan();
            if prev.mask == 0 || (prev.upper <= plan.upper && prev.floor >= plan.floor) {
                group.range = Packed::new(plan);
                return Ok(());
            }
        }
        let b = key[1] as usize;
        let id = group.ids[b / WIDTH];
        let j = if id != 0 {
            id as usize - 1
        } else {
            let Some(id) = self.page(row, b / WIDTH, key[0] as usize % TERMINAL, budget)? else {
                return Ok(());
            };
            id
        };
        self.pages[j / BLOCK][j % BLOCK].cells[b % WIDTH] = Packed::new(plan);
        Ok(())
    }
}
