use crate::{budget, game, present, replay, Budget, Model, Object, Primary, Result, Units, Wire};
use serde::{
    de::{Error, SeqAccess, Visitor},
    Deserialize, Deserializer,
};
use std::{fmt, io::Write};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    stock: Units,
    #[serde(default, deserialize_with = "present")]
    basis: Option<Units>,
    rates: [Object<Wire>; 3],
    model: Model,
    batch_limit: usize,
    #[serde(deserialize_with = "starts")]
    states: Vec<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct State {
    grade: String,
    level: usize,
    exp: usize,
}

fn starts<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Vec<usize>, D::Error> {
    struct Starts;
    impl<'de> Visitor<'de> for Starts {
        type Value = Vec<usize>;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("1..150 increasing states from one block")
        }

        fn visit_seq<A: SeqAccess<'de>>(
            self,
            mut seq: A,
        ) -> std::result::Result<Self::Value, A::Error> {
            let mut starts = Vec::new();
            let mut block = None;
            while let Some(Object(state)) = seq.next_element::<Object<State>>()? {
                let key = match (state.grade.as_str(), state.level) {
                    ("R", 0..=14) => state.level / 5,
                    ("SR", 0..=14) => 3 + state.level / 5,
                    _ => return Err(A::Error::custom("invalid grid state")),
                };
                let start =
                    game::encode(&state.grade, state.level, state.exp).map_err(A::Error::custom)?;
                if starts.len() == 150
                    || *block.get_or_insert(key) != key
                    || starts.last().is_some_and(|&prev| start <= prev)
                {
                    return Err(A::Error::custom("invalid grid order or block"));
                }
                starts.try_reserve(1).map_err(A::Error::custom)?;
                starts.push(start);
            }
            if starts.is_empty() {
                return Err(A::Error::invalid_length(0, &self));
            }
            Ok(starts)
        }
    }
    d.deserialize_seq(Starts)
}

fn solve(request: Request, budget: &Budget) -> Result<Vec<u8>> {
    let limit = request.batch_limit;
    let setup = crate::setup(request.stock, request.basis, request.rates, limit, budget)?;
    let initial = setup.initial;
    // Serialize each replay directly into one charged buffer, never a tree of all decisions.
    budget.reserve(budget::OUTPUT)?;
    let mut output = Vec::new();
    output
        .try_reserve_exact(budget::OUTPUT)
        .map_err(|_| "managed_payload_ceiling")?;
    output.resize(budget::OUTPUT, 0);
    let mut dst = &mut output[..];
    dst.write_all(br#"{"value":["#)
        .map_err(|_| "response_too_large")?;
    let primary = Primary::for_grid(&request.states, initial, budget)?;
    let mut policy = setup.policy(primary, budget)?;
    for (i, start) in request.states.into_iter().enumerate() {
        budget.check()?;
        let optimum = policy.root_success(start, budget)?;
        let decision = replay::decide(
            &mut policy,
            start,
            initial,
            request.model,
            limit,
            &optimum,
            budget,
        )?;
        if i != 0 {
            dst.write_all(b",").map_err(|_| "response_too_large")?;
        }
        serde_json::to_writer(&mut dst, &decision).map_err(|_| "response_too_large")?;
    }
    write!(dst, "],\"stats\":{}}}", crate::stats(budget)).map_err(|_| "response_too_large")?;
    let length = budget::OUTPUT - dst.len();
    output.truncate(length);
    Ok(output)
}

pub(super) fn response(input: &[u8], budget: &Budget) -> Vec<u8> {
    crate::respond(input, budget, solve)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn state(grade: &str, level: usize, exp: usize) -> Value {
        json!({"grade":grade,"level":level,"exp":exp})
    }

    fn request(states: Vec<Value>) -> Value {
        let rate = json!({"numerator":"1","denominator":"1"});
        json!({"model":"B-Guard","batchLimit":10,"stock":[20,0,0],
            "rates":[rate,rate,rate],"states":states})
    }

    fn run(req: Value) -> Value {
        let data = response(req.to_string().as_bytes(), &Budget::new());
        serde_json::from_slice(&data).unwrap()
    }

    #[test]
    fn blue_replays_preserve_order_across_the_two_miss_threshold() {
        let out = run(request(vec![
            state("SR", 14, 2500),
            state("SR", 14, 2600),
            state("SR", 14, 2800),
        ]));
        let zero = json!({"numerator":"0","denominator":"1"});
        let one = json!({"numerator":"1","denominator":"1"});
        let two_tries = json!({"numerator":"19","denominator":"100"});
        let miss = json!({"numerator":"9","denominator":"10"});
        let nineteen = json!({"numerator":"19","denominator":"1"});
        let ten = json!({"numerator":"10","denominator":"1"});
        assert_eq!(
            out["value"],
            json!([
                {"kit":0,"mask":1,"uses":2,"p":two_tries,"total":nineteen,"depleted":miss,
                 "consumed":[nineteen,zero,zero],"byColor":[miss,zero,zero]},
                {"kit":0,"mask":1,"uses":2,"p":one,"total":nineteen,"depleted":miss,
                 "consumed":[nineteen,zero,zero],"byColor":[miss,zero,zero]},
                {"kit":0,"mask":1,"uses":1,"p":one,"total":ten,"depleted":zero,
                 "consumed":[ten,zero,zero],"byColor":[zero,zero,zero]}
            ])
        );
        assert!(out["stats"]["memoEntries"].is_u64());
        assert!(out["stats"]["managedPeakBytes"].is_u64());
    }

    #[test]
    fn full_sr_block_honors_fixed_basis_and_batch_limit() {
        let mut req = request(
            (0..150)
                .map(|i| state("SR", 10 + i / 30, i % 30 * 100))
                .collect(),
        );
        req["model"] = json!("A0");
        req["stock"] = json!([20, 10, 0]);
        req["basis"] = json!([20, 30, 0]);
        req["batchLimit"] = json!(1);
        let out = run(req);
        let values = out["value"].as_array().unwrap();
        assert_eq!(values.len(), 150);
        assert!(values.iter().all(|v| v["uses"] == 1));
        assert_eq!(values[149]["kit"], 1);
    }

    #[test]
    fn exhausting_the_shared_memo_discards_earlier_decisions() {
        let req = request(vec![state("SR", 14, 2800), state("SR", 14, 2900)]);
        let budget = Budget::new();
        budget.entries.set(249_999);
        let data = response(req.to_string().as_bytes(), &budget);
        assert_eq!(
            serde_json::from_slice::<Value>(&data).unwrap(),
            json!({"error":"exact_memo_limit"})
        );
    }

    #[test]
    fn positional_arrays_cannot_replace_wire_objects() {
        let mut grid = request(vec![state("SR", 14, 2800)]);
        let rates = grid["rates"].clone();
        let stock = grid["stock"].clone();
        let mut single = json!({"grade":"SR","level":14,"exp":2800,
            "model":"B-Guard","rates":rates,"stock":stock,"batchLimit":10});
        let run_single = |req: Value| {
            serde_json::from_slice::<Value>(&crate::solve_json(req.to_string().as_bytes())).unwrap()
        };
        assert!(run(grid.clone())["value"].is_array());
        assert!(run_single(single.clone())["value"].is_object());
        let positional_grid = json!([stock, stock, rates, "B-Guard", 10, grid["states"]]);
        let positional_single = json!(["SR", 14, 2800, stock, stock, rates, "B-Guard", 10]);
        grid["rates"][0] = json!(["1", "1"]);
        single["rates"][0] = json!(["1", "1"]);
        let cases = [
            ("grid request", run(positional_grid)),
            ("grid state", run(request(vec![json!(["SR", 14, 2800])]))),
            ("grid rate", run(grid)),
            ("single request", run_single(positional_single)),
            ("single rate", run_single(single)),
        ];
        let failures: Vec<_> = cases
            .into_iter()
            .filter_map(|(name, out)| {
                (out != json!({"error":"invalid_hybrid_request"})).then_some(name)
            })
            .collect();
        assert!(failures.is_empty(), "did not refuse: {failures:?}");
    }

    #[test]
    fn rare_grid_includes_the_initial_level() {
        let mut req = request(vec![state("R", 0, 0), state("R", 1, 0)]);
        req["stock"] = json!([0, 0, 50]);
        let out = run(req);
        for i in 0..2 {
            assert_eq!(out["value"][i]["kit"], 2);
            assert_eq!(out["value"][i]["p"], json!({"numerator":"3","denominator":"100"}));
        }
    }

    #[test]
    fn malformed_batches_return_only_a_refusal() {
        let first = state("SR", 4, 2800);
        for states in [
            vec![],
            vec![first.clone(), first.clone()],
            vec![first.clone(), state("SR", 4, 2700)],
            vec![first.clone(), state("SR", 5, 0)],
            vec![state("R", 1, 0), state("SR", 1, 0)],
            vec![state("R", 15, 0)],
            vec![state("R", 16, 0)],
            vec![state("SR", 15, 0)],
            vec![first.clone(), state("SR", 4, 2901)],
            vec![first.clone(); 151],
        ] {
            assert_eq!(
                run(request(states)),
                json!({"error":"invalid_hybrid_request"})
            );
        }
        for (key, value, reason) in [
            ("batchLimit", json!(0), "invalid_batch_limit"),
            ("basis", Value::Null, "invalid_hybrid_request"),
            ("basis", json!([19, 0, 0]), "invalid_price_basis"),
            ("grade", json!("R"), "invalid_hybrid_request"),
        ] {
            let mut req = request(vec![first.clone()]);
            req[key] = value;
            assert_eq!(run(req), json!({"error":reason}));
        }
    }
}
