use super::*;

fn key(row: &Projected) -> (u64, [u32; 3]) {
    (row.weight, row.units)
}

#[test]
fn projection_sort_and_prelude_keep_every_tie_in_packet_order() -> Result<()> {
    // The byte passes rely on every unit fitting in one byte.
    assert!(game::CAPS.iter().flatten().all(|&cap| cap <= 255));
    for n in [0, 1, 2, 31, 32, 63, 64, 65, 257, SMALL, SMALL + 4] {
        let mut rows: Vec<_> = (0..n)
            .rev()
            .map(|i| Projected {
                // Unique, with ties in each individual byte.
                units: [(i % 226) as u32, (i / 226) as u32, (i % 7) as u32],
                weight: [5, 1, 1, 256, 1 << 48, 1 << 56, M, M - 1, 1 << 32][i % 9],
            })
            .collect();
        let mut expected = rows.clone();
        expected.sort_by_key(|r| r.units);
        let mut ledger = Ledger::default();
        sort_projected::<false>(&mut rows, &mut ledger, f64::MAX)?;
        assert!(rows.iter().map(key).eq(expected.iter().map(key)));
        expected.sort_by_key(key);
        let mut sum = 0.0;
        let mut prefix = 0;
        for row in &expected {
            sum = (sum + row.weight as f64 * MASS_SCALE).next_up();
            if sum > 1e-6 {
                break;
            }
            prefix += 1;
        }
        expected[prefix..].sort_by_key(|r| r.units);
        order_rows(&mut rows, &mut ledger, f64::MAX)?;
        assert!(rows.iter().map(key).eq(expected.iter().map(key)), "len {n}");
    }
    Ok(())
}

#[test]
fn projection_rejects_bad_bounds_and_respects_existing_limits() -> Result<()> {
    let mut rows = vec![
        Projected {
            units: [0; 3],
            weight: 1
        };
        SMALL + 5
    ];
    let mut ledger = Ledger::default();
    assert_eq!(
        sort_projected::<false>(&mut rows, &mut ledger, f64::MAX),
        Err(CONTRACT)
    );
    rows.pop();
    rows[0].units[0] = 256;
    assert_eq!(
        sort_projected::<false>(&mut rows, &mut ledger, f64::MAX),
        Err(CONTRACT)
    );
    rows[0].units[0] = 0;
    assert_eq!(
        sort_projected::<true>(&mut rows, &mut ledger, 0.0),
        Err("request_budget_exhausted")
    );
    ledger.charge(Conversion, 1_600_000_000 - ledger.total)?;
    assert_eq!(
        sort_projected::<true>(&mut rows, &mut ledger, f64::MAX),
        Err(WORK)
    );
    assert_eq!(ledger.total, 1_600_000_000);
    Ok(())
}
