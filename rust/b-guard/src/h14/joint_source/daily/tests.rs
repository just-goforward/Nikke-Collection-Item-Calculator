use super::*;

fn law(group: usize, z_prefix: usize) -> Law {
    Law {
        counts: [0; 14],
        atoms: vec![([0; 3], 1); 3],
        masses: [0.; 5],
        spectrum: Vec::new(),
        z_prefix,
        powers: Vec::new(),
        power_result: 0,
        group,
        first: true,
    }
}

fn product(offset: usize) -> Product {
    Product {
        schedule: [0; 14],
        powers: Vec::new(),
        outputs: [0; 14],
        offset,
    }
}

#[test]
fn specialization_requires_the_verified_shape_and_power_graph() -> Result<()> {
    let mut laws = [law(0, 0), law(1, 2), law(2, 3)];
    let mut products = [product(0), product(1), product(2)];
    laws[0].atoms.clear();
    laws[0].spectrum.resize(HALF, Complex::ZERO);
    assert!(
        Daily::compile(&laws[..2], &products[..2], &[0], [14; 3])
            .unwrap()
            .simple
    );
    assert!(
        !Daily::compile(&laws, &products, &[0], [14; 3])
            .unwrap()
            .simple
    );
    assert!(Daily::compile(&laws, &products, &[0, 2], [14; 3]).is_none());
    for k in 0..3 {
        let mut stops = [14; 3];
        stops[k] = 13;
        assert!(Daily::compile(&laws, &products, &[0], stops).is_none());
    }
    let accepted = |laws: &[Law], products: &[Product]| {
        Daily::compile(laws, products, &[0], [14; 3]).is_some()
    };
    assert!(!accepted(&laws[..1], &products[..1]));
    assert!(!accepted(&laws, &products[..2]));
    products[0].outputs[8] = NO_POWER;
    assert!(!accepted(&laws, &products));
    products[0].outputs[8] = 0;
    laws[1].first = false;
    assert!(!accepted(&laws, &products));
    laws[1].first = true;
    laws[2].group = 1;
    assert!(!accepted(&laws, &products));
    laws[2].group = 2;
    laws[1].z_prefix = 1;
    assert!(!accepted(&laws, &products));
    laws[1].z_prefix = 2;
    laws[2].z_prefix = 2;
    assert!(!accepted(&laws, &products));
    laws[2].z_prefix = 3;
    laws[1].spectrum.push(Complex::ZERO);
    assert!(!accepted(&laws, &products));
    laws[1].spectrum.clear();
    for n in [2, 3, 4, 5, 6, 7] {
        let mut builder = spectral::PowerBuilder::new();
        builder.compile(&[n], &mut Ledger::default(), || Ok(()))?;
        laws[1].powers = builder.steps().to_vec();
        laws[1].power_result = builder.outputs[0];
        let plan = Daily::compile(&laws, &products, &[0], [14; 3]).unwrap();
        assert_eq!(plan.fifth, n == 5);
    }
    laws[0].spectrum.pop();
    assert!(!accepted(&laws, &products));
    Ok(())
}

fn compare_fold<const SIMPLE: bool>() -> Result<()> {
    let variable = law(1, 2);
    let product = product(1);
    let plan = Daily {
        dense: &[],
        variable: &variable,
        product: &product,
        fixed: None,
        extra_slots: std::array::from_fn(|d| {
            [
                if d % 3 == 0 { 0 } else { NO_POWER },
                if !SIMPLE && d % 6 == 0 { 1 } else { NO_POWER },
            ]
        }),
        simple: SIMPLE,
        fifth: false,
    };
    let mut full = vec![[Complex::ZERO; 14]; SMALL];
    let mut reduced = full.clone();
    let powers = [
        Complex {
            re: -0.722,
            im: 0.123,
        },
        Complex { re: 0.625, im: 0. },
    ];
    let daily = Complex {
        re: -0.4,
        im: 0.592,
    };
    for sign in [1.0, -1.0, 1.0] {
        for pos in 0..SMALL {
            let (x, y, z) = (pos / 96, pos / 8 % 12, pos % 8);
            let mirror = x != 0;
            let neg = ((30 - x) % 30 * 12 + (12 - y) % 12) * 8 + (8 - z) % 8;
            let mut weight = Complex {
                re: sign * (pos % 7) as f64 / 9.0,
                im: -sign * (pos % 5) as f64 / 11.0,
            };
            plan.fold::<SIMPLE>(
                &mut reduced,
                pos,
                neg,
                mirror,
                weight,
                daily,
                powers[0],
                &powers,
            );
            for d in 0..14 {
                weight = weight.times(daily);
                if d % 3 == 0 {
                    weight = weight.times(powers[0]);
                }
                if !SIMPLE && d % 6 == 0 {
                    weight = weight.times(powers[1]);
                }
                full[pos][d] = full[pos][d].add(weight);
                if mirror {
                    full[neg][d].re += weight.re;
                    full[neg][d].im += -weight.im;
                }
            }
        }
    }
    restore(reduced.as_flattened_mut(), &mut Ledger::default(), f64::MAX)?;
    for (index, (a, b)) in full
        .as_flattened()
        .iter()
        .zip(reduced.as_flattened())
        .enumerate()
    {
        assert_eq!(
            [a.re.to_bits(), a.im.to_bits()],
            [b.re.to_bits(), b.im.to_bits()],
            "cell {index}"
        );
    }
    Ok(())
}

#[test]
fn one_sided_fold_preserves_bits_including_zero_plane_and_self_pairs() -> Result<()> {
    compare_fold::<true>()?;
    compare_fold::<false>()
}
