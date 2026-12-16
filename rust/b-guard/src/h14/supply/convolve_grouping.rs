use super::*;

// Only box draws and dispatch-board outcomes are convolved here. Repeated
// calendar laws are powers of one physical law in the joint spectrum.
#[derive(Default)]
pub(super) struct Groups {
    rows: Vec<Outcome>,
    indices: HashMap<Pieces, usize>,
}

impl Groups {
    fn reserve(&mut self, n: usize) -> Result<()> {
        self.rows.try_reserve_exact(n).map_err(|_| MEMORY)?;
        self.indices.try_reserve(n).map_err(|_| MEMORY)
    }

    pub(super) fn push(&mut self, pieces: Pieces, mass: Q, meter: &mut Meter) -> Result<()> {
        if let Some(&i) = self.indices.get(&pieces) {
            self.rows[i].mass = source_add(&self.rows[i].mass, &mass, meter)?;
        } else {
            if self.rows.len() >= SUPPORT { return Err("certified_supply_support_limit"); }
            self.rows.try_reserve(1).map_err(|_| MEMORY)?;
            self.indices.try_reserve(1).map_err(|_| MEMORY)?;
            self.indices.insert(pieces, self.rows.len());
            self.rows.push(Outcome { pieces, mass });
        }
        Ok(())
    }

    pub(super) fn finish(self) -> Vec<Outcome> { self.rows }
}

impl Supply {
    pub(super) fn convolve(&mut self, a: &[Outcome], b: &[Outcome]) -> Result<Vec<Outcome>> {
        let mut groups = Groups::default();
        groups.reserve(a.len().checked_mul(b.len()).ok_or(MEMORY)?.min(SUPPORT))?;
        for x in a {
            for y in b {
                self.check()?;
                charge(&mut self.meter, 8)?;
                let mut pieces = [0; 3];
                for k in 0..3 { pieces[k] = checked_sum(x.pieces[k], y.pieces[k])?; }
                let mass = source_multiply(&x.mass, &y.mass, &mut self.meter)?;
                groups.push(pieces, mass, &mut self.meter)?;
            }
        }
        Ok(groups.finish())
    }
}
