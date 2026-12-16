#[cfg(any(target_arch = "wasm32", test))]
mod allocation;
mod bounds;
mod budget;
mod game;
#[cfg(all(feature = "grid", any(target_arch = "wasm32", test)))]
mod grid;
#[cfg(any(target_arch = "wasm32", test))]
mod h14;
mod policy;
mod prices;
mod primary;
mod replay;
#[cfg(any(target_arch = "wasm32", test))]
mod wasm;

use budget::Budget;
use num_bigint::{BigInt, BigUint};
use num_rational::BigRational as Q;
use num_traits::Zero;
use policy::Policy;
use prices::Prices;
use primary::Primary;
use serde::{
    de::{value::MapAccessDeserializer, MapAccess, Visitor},
    Deserialize, Serialize,
};
use serde_json::json;
use std::{fmt, marker::PhantomData};

type Units = [usize; 3];
type Result<T> = std::result::Result<T, &'static str>;
const TERMINAL: usize = 600;
const MAX_STOCK: usize = 100_000;
pub const MAX_INPUT_BYTES: usize = budget::INPUT;
// The v1 research wire covers the 250-digit forecast and 2^-799 tie cases.
const MAX_RATE_DIGITS: usize = 1024;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, Deserialize)]
enum Model {
    A0,
    #[serde(rename = "B-Guard")]
    Guard,
}

// Serde's derived struct visitor also accepts positional arrays.
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Fields<T>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Fields<T> {
            type Value = T;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("an object")
            }

            fn visit_map<M: MapAccess<'de>>(self, map: M) -> std::result::Result<T, M::Error> {
                T::deserialize(MapAccessDeserializer::new(map))
            }
        }
        d.deserialize_map(Fields(PhantomData)).map(Object)
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Wire {
    numerator: String,
    denominator: String,
}

impl Wire {
    fn rate(&self) -> Result<Q> {
        let decimal = |s: &str| {
            if s.is_empty() || s.len() > MAX_RATE_DIGITS || !s.bytes().all(|b| b.is_ascii_digit()) {
                return Err("invalid_daily_rates");
            }
            BigInt::parse_bytes(s.as_bytes(), 10).ok_or("invalid_daily_rates")
        };
        let denominator = decimal(&self.denominator)?;
        if denominator.is_zero() {
            return Err("invalid_daily_rates");
        }
        Ok(Q::new(decimal(&self.numerator)?, denominator))
    }

    fn ratio(n: BigUint, d: &BigUint) -> Self {
        let q = Q::new(n.into(), d.clone().into());
        Self {
            numerator: q.numer().to_string(),
            denominator: q.denom().to_string(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    grade: String,
    level: usize,
    exp: usize,
    stock: Units,
    #[serde(default, deserialize_with = "present")]
    basis: Option<Units>,
    rates: [Object<Wire>; 3],
    model: Model,
    #[serde(default, deserialize_with = "present")]
    batch_limit: Option<usize>,
}

fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Decision {
    kit: Option<usize>,
    mask: u8,
    uses: usize,
    p: Wire,
    total: Wire,
    depleted: Wire,
    consumed: [Wire; 3],
    by_color: [Wire; 3],
}

struct Setup {
    stock: Units,
    basis: Units,
    initial: Units,
    rates: [Q; 3],
}

fn setup(
    stock: Units,
    basis: Option<Units>,
    rates: [Object<Wire>; 3],
    limit: usize,
    budget: &Budget,
) -> Result<Setup> {
    let basis = basis.unwrap_or(stock);
    if stock.iter().any(|&x| x > MAX_STOCK) {
        return Err("invalid_stock");
    }
    if (0..3).any(|k| basis[k] < stock[k] || basis[k] > MAX_STOCK) {
        return Err("invalid_price_basis");
    }
    if !(1..=1000).contains(&limit) {
        return Err("invalid_batch_limit");
    }
    let [Object(blue), Object(purple), Object(yellow)] = rates;
    let rates = [blue.rate()?, purple.rate()?, yellow.rate()?];
    let initial = stock.map(|n| n / 10);
    budget.check()?;
    Ok(Setup {
        stock,
        basis,
        initial,
        rates,
    })
}

impl Setup {
    fn policy(self, primary: Primary, budget: &Budget) -> Result<Policy> {
        let prices = Prices::new(self.stock, self.basis, &self.rates, budget)?;
        let bounds = prices.bounds(budget)?;
        Ok(Policy::new(self.initial, prices, primary, bounds))
    }
}

fn decide(request: Request, budget: &Budget) -> Result<Decision> {
    if request.model == Model::A0 {
        budget.discard_previous();
    }
    let start = game::encode(&request.grade, request.level, request.exp)?;
    let limit = request.batch_limit.unwrap_or(10);
    let setup = setup(request.stock, request.basis, request.rates, limit, budget)?;
    let initial = setup.initial;
    let mut primary = Primary::new(start, initial, budget)?;
    let optimum = primary.success(start, initial, budget)?;
    let mut policy = setup.policy(primary, budget)?;
    if request.model == Model::Guard && game::certain(start, initial) {
        policy.sweep(start, budget)?;
    }
    let decision = replay::decide(
        &mut policy,
        start,
        initial,
        request.model,
        limit,
        &optimum,
        budget,
    )?;
    budget.check()?;
    policy.retain_bounds();
    Ok(decision)
}

fn stats(budget: &Budget) -> serde_json::Value {
    let peak = budget.peak.get();
    #[cfg(target_arch = "wasm32")]
    let peak = peak.max(allocation::b_guard_heap_peak());
    json!({"memoEntries":budget.entries.get(),"managedPeakBytes":peak})
}

fn respond<'de, T: Deserialize<'de>>(
    input: &'de [u8],
    budget: &Budget,
    solve: impl FnOnce(T, &Budget) -> Result<Vec<u8>>,
) -> Vec<u8> {
    let run = || {
        budget.check()?;
        if input.len() > budget::INPUT {
            return Err("input_too_large");
        }
        budget.reserve(input.len() * 2)?;
        let Object(request) =
            serde_json::from_slice(input).map_err(|_| "invalid_hybrid_request")?;
        let output = solve(request, budget)?;
        if output.len() > budget::OUTPUT {
            return Err("response_too_large");
        }
        budget.check()?;
        Ok(output)
    };
    run().unwrap_or_else(|error| json!({"error":error}).to_string().into_bytes())
}

fn response(input: &[u8], budget: &Budget) -> Vec<u8> {
    respond(input, budget, |request, budget| {
        let value = decide(request, budget)?;
        serde_json::to_vec(&json!({"value":value,"stats":stats(budget)}))
            .map_err(|_| "invalid_hybrid_response")
    })
}

pub fn solve_json(input: &[u8]) -> Vec<u8> {
    response(input, &Budget::new().warmed())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn request() -> Value {
        let rate = json!({"numerator":"1","denominator":"1"});
        json!({"model":"B-Guard","grade":"SR","level":14,"exp":2600,
            "stock":[20,10,0],"rates":[rate,rate,rate]})
    }

    fn run(req: Value) -> Value {
        serde_json::from_slice(&solve_json(req.to_string().as_bytes())).unwrap()
    }

    #[test]
    fn guard_prevents_certain_purple_depletion() {
        let out = run(request());
        assert_eq!(out["value"]["kit"], 0);
        assert_eq!(out["value"]["uses"], 2);
        assert_eq!(
            out["value"]["depleted"],
            json!({"numerator":"9","denominator":"10"})
        );
    }

    #[test]
    fn zero_supply_prices_the_last_usable_unit_at_one() {
        let mut req = request();
        req["exp"] = json!(2900);
        for rate in req["rates"].as_array_mut().unwrap() {
            rate["numerator"] = json!("0");
        }
        for (stock, mask) in [([10, 10, 0], 3), ([10, 10, 10], 7)] {
            req["stock"] = json!(stock);
            for model in ["A0", "B-Guard"] {
                req["model"] = json!(model);
                let out = run(req.clone());
                assert_eq!(out["value"]["mask"], mask, "{out}");
                assert_eq!(out["value"]["kit"], 0);
                assert_eq!(
                    out["value"]["depleted"],
                    json!({"numerator":"1","denominator":"1"})
                );
            }
        }
    }

    #[test]
    fn malformed_rates_or_untrusted_stock_cannot_produce_recommendations() {
        for (field, value) in [
            ("stock", json!([100001, 0, 0])),
            ("basis", json!([19, 10, 0])),
            ("exp", json!(2510)),
            ("model", json!("B-exact")),
            ("batchLimit", json!(0)),
        ] {
            let mut req = request();
            req[field] = value;
            assert!(run(req)["error"].is_string());
        }
        let mut numeric = request();
        numeric["rates"][1]["denominator"] = json!(1);
        assert_eq!(run(numeric)["error"], "invalid_hybrid_request");
        for v in [json!("1_0"), json!("-1"), json!("0"), json!("")] {
            let mut req = request();
            req["rates"][1]["denominator"] = v;
            assert_eq!(run(req)["error"], "invalid_daily_rates");
        }
    }

    #[test]
    fn expired_or_unaffordable_work_returns_only_a_refusal() {
        for (b, error) in [
            (
                Budget::until(0.0, budget::MANAGED),
                "request_budget_exhausted",
            ),
            (Budget::until(f64::MAX, 1), "managed_payload_ceiling"),
        ] {
            let data = response(request().to_string().as_bytes(), &b);
            assert_eq!(
                serde_json::from_slice::<Value>(&data).unwrap(),
                json!({"error":error})
            );
        }
    }

    #[test]
    fn explicit_null_does_not_reset_the_price_basis_or_batch_limit() {
        for field in ["basis", "batchLimit"] {
            let mut req = request();
            req[field] = Value::Null;
            assert_eq!(run(req), json!({"error":"invalid_hybrid_request"}));
        }
    }

    #[test]
    fn oversized_supply_component_is_rejected_before_integer_conversion() {
        let mut req = request();
        req["rates"][0]["numerator"] = Value::String("9".repeat(1025));
        assert_eq!(run(req)["error"], "invalid_daily_rates");
    }
}
