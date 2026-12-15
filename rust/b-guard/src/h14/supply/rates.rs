use super::*;

impl Supply {
    fn expected(&mut self, refs: &[LawRef]) -> Result<[Q; 3]> {
        let mut gain = std::array::from_fn(|_| Q::zero());
        for r in refs {
            if r.count == 0 { continue; }
            for cohort in 0..self.priors.len() {
                self.check()?;
                if self.priors[cohort].is_zero() { continue; }
                let values = if r.law_id == "dispatch-board-v1" && self.finite_law(&r.law_id).is_none() {
                    let row = &self.model.dispatch_expected[cohort];
                    [row[0].rational()?, row[1].rational()?, row[2].rational()?]
                } else {
                    let rows = self.law(&r.law_id, cohort)?;
                    std::array::from_fn(|k| rows.iter()
                        .map(|o| &o.mass * Q::from_integer(o.pieces[k].into())).sum())
                };
                for k in 0..3 {
                    gain[k] += &self.priors[cohort] * &values[k] * Q::from_integer(r.count.into());
                }
            }
        }
        Ok(gain)
    }

    pub(in crate::h14) fn recurring_rates(&mut self) -> Result<[Q; 3]> {
        let dispatch = self.expected(&self.model.dispatch.clone())?;
        let shop = self.expected(&self.model.shop.clone())?;
        let solo = self.expected(&self.model.solo.clone())?;
        let cadence = self.model.cadence.rational()?;
        if cadence <= Q::zero() { return Err("invalid_cadence"); }
        Ok(std::array::from_fn(|k| {
            &dispatch[k] + &shop[k] / Q::from_integer(7.into()) + &solo[k] / &cadence
        }))
    }
}
