use super::*;
use serde_json::{json, Value};

// Fixed denominator 1000^(all remaining uses), with no caps, pruning,
// certainty checks or rounding. Terminal paths retain every unused factor.
#[derive(Default)]
struct Oracle(HashMap<(usize, Units), BigUint>);
impl Oracle {
    fn scale(u: Units) -> BigUint {
        BigUint::from(1000u32).pow(u.iter().sum::<usize>() as u32)
    }
    fn numerator(&mut self, s: usize, u: Units) -> BigUint {
        if s == TERMINAL { return Self::scale(u); }
        if let Some(v) = self.0.get(&(s, u)) { return v.clone(); }
        let mut best = BigUint::zero();
        for k in 0..3 {
            if u[k] == 0 { continue; }
            let mut rest = u;
            rest[k] -= 1;
            let [p, g, n] = game::edge(s, k);
            let mut value = self.numerator(g, rest) * p;
            if p < 1000 { value += self.numerator(n, rest) * (1000 - p); }
            best = best.max(value);
        }
        self.0.insert((s, u), best.clone());
        best
    }
    fn q(&mut self, s: usize, u: Units) -> Q {
        Q::new(self.numerator(s, u).into(), Self::scale(u).into())
    }
    fn forced(&mut self, s: usize, mut u: Units, k: usize, uses: usize) -> Q {
        if uses == 0 { return self.q(s, u); }
        u[k] -= 1;
        let [p, g, n] = game::edge(s, k);
        let great = self.q(g, u) * crate::BigInt::from(p);
        let normal = self.forced(n, u, k, uses - 1) * crate::BigInt::from(1000 - p);
        (great + normal) / crate::BigInt::from(1000)
    }
}

fn enclosed([lo, hi]: Interval, target: &Q) {
    assert!((0.0..=1.0).contains(&lo) && (lo..=1.0).contains(&hi));
    assert!(Q::from_float(lo).unwrap() <= *target && *target <= Q::from_float(hi).unwrap(),
        "{target} outside [{lo}, {hi}]");
}

fn compare(solver: &mut ProbSolver, oracle: &mut Oracle, u: Units) -> Result<Q> {
    let s = solver.sid;
    let target = oracle.q(s, u);
    let cell = solver.visit(s, u)?;
    let interval = solver.errors.bounds(cell);
    enclosed(interval, &target);
    assert!(interval[0] <= cell.0 && cell.0 <= interval[1]);
    assert_eq!(cell.1, target.is_zero() || target.is_one());
    let (n, e) = solver.exact_prob(s, u)?;
    assert_eq!(Q::new(n.into(), BigUint::from(1000u32).pow(e as u32).into()), target,
        "s={s} u={u:?}");
    Ok(target)
}

#[test]
fn sparse_max_and_exact_pruning_match_full_action_oracle() -> Result<()> {
    for sid in [0, 100, 150, 450, 570] {
        let mut oracle = Oracle::default();
        let mut solver = ProbSolver::new(sid, [usize::MAX; 3])?;
        for b in (0..=5).rev() {
            for p in 0..=3 {
                for y in (0..=2).rev() {
                    compare(&mut solver, &mut oracle, [b, p, y])?;
                }
            }
        }
        let u = [4, 2, 1];
        let target = compare(&mut solver, &mut oracle, u)?;
        let delta = Q::new(1.into(), (BigUint::one() << 200usize).into());
        assert_eq!(solver.threshold(u, &target - &delta)?, Ordering::Greater);
        assert_eq!(solver.threshold(u, target.clone())?, Ordering::Equal);
        assert_eq!(solver.threshold(u, &target + &delta)?, Ordering::Less);
    }
    Ok(())
}

#[test]
fn point_roots_at_shortest_and_worst_path_boundaries() -> Result<()> {
    for (sid, shortest) in [(0, 5), (100, 3), (150, 3), (450, 1), (570, 1)] {
        let mut solver = ProbSolver::new(sid, [usize::MAX; 3])?;
        let mut oracle = Oracle::default();
        let mut state = sid;
        let mut worst = 0;
        while state != TERMINAL {
            let [p, g, n] = game::edge(state, 2);
            state = if p == 1000 { g } else { n };
            worst += 1;
        }
        assert!(compare(&mut solver, &mut oracle, [0, 0, worst])?.is_one());
        assert!(!compare(&mut solver, &mut oracle, [0, 0, worst-1])?.is_one());
        assert!(compare(&mut solver, &mut oracle, [shortest-1, 0, 0])?.is_zero());
        assert!(!compare(&mut solver, &mut oracle, [shortest, 0, 0])?.is_zero());
        assert_eq!(solver.threshold([usize::MAX; 3], Q::one())?, Ordering::Equal);
        assert_eq!(solver.threshold([0; 3], Q::zero())?, Ordering::Equal);
    }
    let mut terminal = ProbSolver::new(TERMINAL, [0; 3])?;
    assert!(compare(&mut terminal, &mut Oracle::default(), [0; 3])?.is_one());
    Ok(())
}

fn f64_at(bytes: &[u8], i: usize) -> f64 {
    f64::from_le_bytes(bytes[i..i+8].try_into().unwrap())
}

#[test]
fn required_evidence_is_rational_even_for_a_single_nonbinary_root() -> Result<()> {
    let mut solver = ProbSolver::new(570, [1, 0, 1])?;
    let rows = [[1, 0, 0], [0; 3], [0, 0, 1]];
    for evidence in [0, 1, 2, 1] {
        let out = solver.batch(&rows, evidence)?;
        assert_eq!(&out[..4], &3u32.to_le_bytes());
        let len = u32::from_le_bytes(out[4..8].try_into().unwrap()) as usize;
        assert_eq!(out.len(), 80 + len);
        let tail: Value = serde_json::from_slice(&out[80..]).unwrap();
        assert_eq!(tail["stats"]["endpointImplementation"], "b-guard-prob-v1");
        assert!(tail["stats"]["endpointRelativeError"].as_f64().unwrap() <= 2e-13);
        for (i, u) in rows.into_iter().enumerate() {
            let at = 8 + i * 24;
            let target = Oracle::default().q(570, u);
            let lower = f64_at(&out, at+8);
            let upper = f64_at(&out, at+16);
            enclosed([lower, upper], &target);
            assert!((lower..=upper).contains(&f64_at(&out, at)));
            let proof = &tail["exactP"][i];
            if evidence == 0 { assert!(proof.is_null()); }
            if evidence == 2 || (evidence == 1 && i != 0) {
                assert_eq!(*proof, json!({"numerator":target.numer().to_string(),"denominator":target.denom().to_string()}));
            }
        }
    }
    Ok(())
}

#[test]
fn regret_encloses_forced_normal_chain_and_compares_strictly_at_equality() -> Result<()> {
    for (s, u, k, uses, ticks) in [
        (0, [5, 1, 1], 0, 3, 1), (100, [2, 1, 2], 0, 2, 400),
        (150, [3, 1, 2], 1, 1, 10000), (450, [4, 2, 1], 0, 3, 200),
        (570, [3, 1, 0], 0, 2, 1), (565, [0, 1, 1], 2, 1, 2199),
        (565, [0, 1, 1], 2, 1, 2200), (565, [0, 1, 1], 2, 1, 2201),
    ] {
        let mut solver = ProbSolver::new(s, u)?;
        solver.current_request = (s, u.map(|n| n as u64 * 10), uses);
        let mut oracle = Oracle::default();
        let target = oracle.q(s, u) - oracle.forced(s, u, k, uses);
        let row = solver.batch_regret_rows(&[u], 14, k, uses, ticks)?;
        assert_eq!(row.len(), 20);
        enclosed([f64_at(&row, 0), f64_at(&row, 8)], &target);
        let above = target > Q::new(ticks.into(), 10_000.into());
        assert_eq!(i32::from_le_bytes(row[16..].try_into().unwrap()), i32::from(above));
    }
    Ok(())
}

#[test]
fn certain_final_positive_successor_proves_exact_zero_regret() -> Result<()> {
    for (s, u, kit, uses) in [(570, [3, 0, 1], 0, 3), (570, [0, 0, 1], 2, 1), (0, [225, 0, 0], 0, 5)] {
        let mut solver = ProbSolver::new(s, u)?;
        solver.current_request = (s, u.map(|n| n as u64 * 10), uses);
        assert_eq!(solver.batch_regret_rows(&[u], 1, kit, uses, 1)?, [0u8; 20]);
    }
    Ok(())
}

#[test]
fn regret_rejects_unbound_unaffordable_and_cross_level_batches() -> Result<()> {
    let mut solver = ProbSolver::new(0, [10; 3])?;
    solver.current_request = (0, [60, 19, 20], 6);
    let u = [[6, 1, 2]];
    for (day, k, uses, ticks) in [(0,0,1,1), (15,0,1,1), (1,0,1,0), (1,0,1,10001),
        (1,0,6,1), (1,2,2,1)] {
        assert_eq!(solver.batch_regret_rows(&u, day, k, uses, ticks), Err("batch_regret_input"));
    }
    for (k, uses) in [(3,1), (0,0), (0,7), (1,2)] {
        assert_eq!(solver.batch_regret_rows(&u, 1, k, uses, 1), Err("batch_regret_current_binding"));
    }
    assert_eq!(solver.batch_regret_rows(&[], 1, 0, 1, 1), Err("batch_regret_input"));
    assert_eq!(solver.batch_regret_rows(&[u[0]; 33], 1, 0, 1, 1), Err("batch_regret_input"));
    assert_eq!(solver.batch_regret_rows(&[[1,0,0]], 1, 0, 2, 1), Err("batch_regret_infeasible"));
    solver.current_request.0 = 1;
    assert_eq!(solver.batch_regret_rows(&u, 1, 0, 1, 1), Err("batch_regret_current_binding"));
    Ok(())
}
