use crate::{game, Budget, Decision, Model, Policy, Result, Units, Wire, Q, TERMINAL};
use num_bigint::BigUint;
use num_traits::Zero;
use std::collections::HashMap;

fn batch(
    policy: &mut Policy,
    mut s: usize,
    mut u: Units,
    model: Model,
    kit: Option<usize>,
    limit: usize,
    budget: &Budget,
) -> Result<usize> {
    let Some(k) = kit else { return Ok(0) };
    let mut uses = 0;
    loop {
        budget.tick()?;
        let [p, _, n] = game::edge(s, k);
        uses += 1;
        u[k] -= 1;
        if uses == limit
            || p == 1000
            || n == TERMINAL
            || !game::same_level(s, n)
            || policy.action(n, u, model, budget)?.1 & (1 << k) == 0
        {
            return Ok(uses);
        }
        s = n;
    }
}

pub(super) fn decide(
    policy: &mut Policy,
    start: usize,
    initial: Units,
    model: Model,
    limit: usize,
    optimum: &Q,
    budget: &Budget,
) -> Result<Decision> {
    let root = policy.root(start, initial, model, budget)?;
    let uses = batch(policy, start, initial, model, root.kit, limit, budget)?;
    let unit = budget.power(root.e);
    let slot = 128 + unit.bits().div_ceil(8) as usize;
    let mut workspace = budget.workspace();
    // Eight accumulators and their total coexist with both probability frontiers.
    workspace.add(9 * (size_of::<BigUint>() + (unit.bits() + 12).div_ceil(8) as usize))?;
    workspace.add(slot)?;
    // A forced tied continuation is not a fresh recommendation. Keep remaining room in the key.
    let mut layer = HashMap::new();
    layer.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
    layer.insert((start, initial, None::<(usize, usize)>), unit.clone());
    let mut p = BigUint::zero();
    let mut risk = BigUint::zero();
    let mut consumed = [BigUint::zero(), BigUint::zero(), BigUint::zero()];
    let mut by_color = consumed.clone();
    while !layer.is_empty() {
        budget.check()?;
        let mut next = HashMap::new();
        let old_len = layer.len();
        for ((s, u, forced), mut mass) in layer {
            budget.tick()?;
            if s == TERMINAL {
                p += mass;
                continue;
            }
            let (kit, mask) = policy.action(s, u, model, budget)?;
            let Some(canonical) = kit else { continue };
            let (k, room) = forced
                .filter(|(k, _)| mask & (1 << k) != 0)
                .unwrap_or((canonical, limit));
            if u[k] == 0 {
                return Err("infeasible_batch");
            }
            consumed[k] += &mass;
            if u[k] == 1 {
                by_color[k] += &mass;
                if !(0..3).any(|j| initial[j] > 0 && u[j] == 0) {
                    risk += &mass;
                }
            }
            let mut rest = u;
            rest[k] -= 1;
            let [per, g, n] = game::edge(s, k);
            let chain =
                (room > 1 && n != TERMINAL && game::same_level(s, n)).then_some((k, room - 1));
            let mut push = |child, continuation, part: BigUint| -> Result<()> {
                let key = (child, rest, continuation);
                if let Some(existing) = next.get_mut(&key) {
                    *existing += part;
                } else {
                    workspace.add(slot)?;
                    next.try_reserve(1).map_err(|_| "managed_payload_ceiling")?;
                    next.insert(key, part);
                }
                Ok(())
            };
            if per == 1000 || (g == n && chain.is_none()) {
                push(g, None, mass)?;
            } else {
                // Each remaining attempt contributes a factor of 1000 to the mass.
                let great = (&mass / 1000u32) * per;
                mass -= &great;
                push(g, None, great)?;
                push(n, chain, mass)?;
            }
        }
        workspace.remove(slot * old_len);
        layer = next;
    }
    for amount in &mut consumed {
        *amount *= 10u32;
    }
    let total: BigUint = consumed.iter().sum();
    if total != root.attempts * 10u32 || risk != root.risk {
        return Err("batch_policy_mismatch");
    }
    if Q::new(p.clone().into(), unit.clone().into()) != *optimum {
        return Err("policy_lost_success_probability");
    }
    let wire = |x| Wire::ratio(x, unit);
    Ok(Decision {
        kit: root.kit,
        mask: root.mask,
        uses,
        p: wire(p),
        total: wire(total),
        depleted: wire(risk),
        consumed: consumed.map(wire),
        by_color: by_color.map(wire),
    })
}
