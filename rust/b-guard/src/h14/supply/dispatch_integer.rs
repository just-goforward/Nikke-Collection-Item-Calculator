//! Fixed-size board projection with one exact integer scale per reroll.
//! Only the spectral source consumes this representation. Prices and all
//! other callers continue to receive reduced rational probabilities.
use super::*;

const N: usize = 14;
const INITIAL: u32 = 400;
const MAX_WEIGHT: u32 = 15;
const SCALE: u32 = 100_000_000;
const INCONSISTENT: &str = "certified_dispatch_mass_not_one";

#[derive(Default)]
struct Bucket<const K: usize> {
    rows: Vec<([u8; K], BigUint)>,
    index: HashMap<[u8; K], usize>,
}

impl<const K: usize> Bucket<K> {
    fn add(&mut self, key: [u8; K], mass: BigUint, meter: &mut Meter) -> Result<()> {
        charge(meter, 2)?;
        if let Some(&at) = self.index.get(&key) {
            self.rows[at].1 += mass;
        } else {
            if self.rows.len() >= SUPPORT {
                return Err("certified_supply_support_limit");
            }
            self.index.try_reserve(1).map_err(|_| MEMORY)?;
            self.rows.try_reserve(1).map_err(|_| MEMORY)?;
            self.index.insert(key, self.rows.len());
            self.rows.push((key, mass));
        }
        Ok(())
    }
}

pub(super) fn supported(classes: &[Class], cohort: usize) -> bool {
    cohort < 4
        && classes.len() == N
        && classes.iter().all(|c| {
            (1..=MAX_WEIGHT).contains(&c.weight)
                && c.raw.iter().all(|&v| v <= 3)
                && c.raw[3] + c.raw[4] <= 2
        })
        && classes.iter().map(|c| 4 * c.weight).sum::<u32>() == INITIAL
}

impl Supply {
    pub(super) fn dispatch_integer(&mut self, cohort: usize) -> Result<Dist> {
        let classes = self.model.classes.clone();
        // Every within-board draw strictly reduces the positive total weight.
        // With at most four draws, the denominators are distinct factors in
        // [355,400]. Thus their product divides 'board' along every path,
        // including paths that start with slots retained from a prior board.
        // Four boards and eight boxes fit in 2048 bits before reduction.
        charge(&mut self.meter, 12 * N as u64 + 48)?;
        let board = (INITIAL - 3 * MAX_WEIGHT..=INITIAL).fold(BigUint::one(), |p, k| p * k);
        let mut denominator = BigUint::one();
        let mut kept = vec![([0u8; N], BigUint::one())];
        let mut raw = Bucket::<5>::default();
        for round in 0..=cohort {
            denominator *= &board;
            let mut levels: [Bucket<N>; 5] = std::array::from_fn(|_| Bucket::default());
            for (counts, mass) in std::mem::take(&mut kept) {
                charge(&mut self.meter, (N + 2) as u64)?;
                let size = counts.iter().copied().sum::<u8>() as usize;
                levels[size].add(counts, mass * &board, &mut self.meter)?;
            }
            for size in 0..4 {
                let batch = std::mem::take(&mut levels[size]);
                for (counts, mass) in batch.rows {
                    self.check()?;
                    charge(&mut self.meter, 6 * N as u64 + 2)?;
                    let weight = |i: usize| (4 - counts[i] as u32) * classes[i].weight;
                    let total: u32 = (0..N).map(weight).sum();
                    if &mass % total != BigUint::zero() {
                        return Err(INCONSISTENT);
                    }
                    let share = mass / total;
                    for i in 0..N {
                        let mut next = counts;
                        next[i] += 1;
                        levels[size + 1].add(next, &share * weight(i), &mut self.meter)?;
                    }
                }
            }
            let mut retained = Bucket::<N>::default();
            for (mut counts, mass) in std::mem::take(&mut levels[4]).rows {
                self.check()?;
                if round < cohort {
                    charge(&mut self.meter, N as u64)?;
                    for i in 0..N {
                        if !classes[i].keep {
                            counts[i] = 0;
                        }
                    }
                    retained.add(counts, mass, &mut self.meter)?;
                } else {
                    charge(&mut self.meter, 10 * N as u64)?;
                    let pieces = std::array::from_fn(|k| {
                        (0..N)
                            .map(|i| counts[i] * classes[i].raw[k] as u8)
                            .sum::<u8>()
                    });
                    raw.add(pieces, mass, &mut self.meter)?;
                }
            }
            kept = retained.rows;
        }

        // The existing box laws have denominators dividing ten. Bounds on
        // the number of boxes come from the input shape check above.
        denominator *= SCALE;
        if denominator.bits() > 2048 {
            return Err("joint_source_integer_limit");
        }
        let mut combined = Bucket::<3>::default();
        for (pieces, mass) in raw.rows {
            let boxes = self.boxes(pieces[3] as usize, pieces[4] as usize)?;
            for b in boxes.iter() {
                self.check()?;
                charge(&mut self.meter, 12)?;
                let d = b.mass.denom().to_u32().ok_or(INCONSISTENT)?;
                let n = b.mass.numer().to_u32().ok_or(INCONSISTENT)?;
                if d == 0 || SCALE % d != 0 || n > d {
                    return Err(INCONSISTENT);
                }
                let key = [
                    pieces[0] + b.pieces[0] as u8,
                    pieces[1] + b.pieces[1] as u8,
                    pieces[2] + b.pieces[2] as u8,
                ];
                combined.add(key, &mass * (n * (SCALE / d)), &mut self.meter)?;
            }
        }
        let mut total = BigUint::zero();
        let mut result = Vec::new();
        result
            .try_reserve_exact(combined.rows.len())
            .map_err(|_| MEMORY)?;
        let denominator = BigInt::from(denominator);
        for (pieces, mass) in combined.rows {
            self.check()?;
            charge(&mut self.meter, 5)?;
            total += &mass;
            // No arithmetic with an unreduced Ratio: the projection reads
            // only its numerator and denominator, then truncates once to Q63.
            result.push(Outcome {
                pieces: pieces.map(u64::from),
                mass: Q::new_raw(mass.into(), denominator.clone()),
            });
        }
        if BigInt::from(total) != denominator {
            return Err(INCONSISTENT);
        }
        Ok(Rc::new(result))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn source() -> Result<Supply> {
        let classes = [
            (15, false, [2, 0, 0, 0, 0]),
            (15, false, [3, 0, 0, 0, 0]),
            (6, true, [0, 2, 0, 0, 0]),
            (3, true, [0, 3, 0, 0, 0]),
            (4, true, [0, 0, 1, 0, 0]),
            (2, true, [0, 0, 2, 0, 0]),
            (15, false, [0, 0, 0, 1, 0]),
            (8, true, [0, 0, 0, 2, 0]),
            (8, true, [0, 0, 0, 0, 1]),
            (4, true, [0, 0, 0, 0, 2]),
            (3, false, [0; 5]),
            (7, false, [0; 5]),
            (7, false, [0; 5]),
            (3, false, [0; 5]),
        ]
        .map(|(weight, keep, raw)| json!({ "weight":weight, "keep":keep, "raw":raw }));
        let one = json!({"numerator":"1","denominator":"1"});
        let priors = [1, 2, 3, 1].map(|n| json!({"numerator":n.to_string(),"denominator":"7"}));
        let model = serde_json::from_value(json!({
            "snapshotVersion":"certified-daily-v2", "events":[], "laws":[],
            "priors":priors,"populationPrior":priors,"classes":classes,
            "dispatch":[],"shop":[],"solo":[],"cadence":one,"dispatchExpected":vec![vec![one;3];4]
        }))
        .unwrap();
        Supply::new(model, f64::MAX)
    }

    #[test]
    fn integer_dispatch_matches_every_reduced_probability_before_projection() -> Result<()> {
        let mut source = source()?;
        for cohort in 0..4 {
            assert!(supported(&source.model.classes, cohort));
            source.clear_source_memos();
            source.meter = Some(Ledger::default());
            let reduced = source.dispatch(cohort)?;
            let earlier_cost = source.meter.take().unwrap().total;
            source.clear_source_memos();
            source.meter = Some(Ledger::default());
            let projected = source.law("dispatch-board-v1", cohort)?;
            assert!(source.meter.take().unwrap().total < earlier_cost);
            assert_eq!(reduced.len(), 1141);
            assert_eq!(projected.len(), reduced.len());
            for (a, b) in reduced.iter().zip(projected.iter()) {
                assert_eq!(a.pieces, b.pieces);
                assert_eq!(
                    a.mass.numer() * b.mass.denom(),
                    b.mass.numer() * a.mass.denom()
                );
                assert!(b.mass.denom().bits() <= 2048);
            }
        }
        Ok(())
    }

    #[test]
    fn changed_board_shapes_and_finite_overrides_are_checked() -> Result<()> {
        let mut source = source()?;
        assert!(!supported(&source.model.classes, 4));
        let mut changed = source.model.classes.clone();
        changed[0].raw[3] = 3;
        assert!(!supported(&changed, 0));
        changed[0].raw[3] = 0;
        changed[0].weight = 16;
        changed[1].weight = 14;
        assert!(!supported(&changed, 0));
        source.meter = Some(Ledger::default());
        source.model.laws.push(
            serde_json::from_value(json!({
                "id":"dispatch-board-v1","kind":"finite",
                "outcomes":[{"pieces":[2,1,3],"mass":{"numerator":"1","denominator":"1"}}]
            }))
            .unwrap(),
        );
        let law = source.law("dispatch-board-v1", 0)?;
        assert_eq!(law.len(), 1);
        assert_eq!(law[0].pieces, [2, 1, 3]);
        Ok(())
    }
}
