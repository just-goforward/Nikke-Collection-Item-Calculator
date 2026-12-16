use super::*;
use serde_json::{json, Value};

const END: f64 = f64::MAX;

fn input(bytes: &[u8]) {
    assert!(!b_guard_input(bytes.len()).is_null());
    BUFFER.with_borrow_mut(|b| b.copy_from_slice(bytes));
}
fn send(value: Value) { input(value.to_string().as_bytes()); }
fn output() -> Vec<u8> {
    let len = b_guard_h14_output_len();
    BUFFER.with_borrow(|b| b[..len].to_vec())
}
fn q(n: u32, d: u32) -> Value {
    json!({"numerator":n.to_string(),"denominator":d.to_string()})
}
fn prepare() -> Value {
    let one = q(1, 1);
    json!({
        "model":{
            "snapshotVersion":"certified-daily-v1",
            "events":[{"day":1,"id":"first","refs":[{"lawId":"deterministic:10,10,0","count":1}]}],
            "laws":[], "priors":[one,q(0,1),q(0,1)],
            "populationPrior":[q(1,7),q(2,7),q(3,7),q(1,7)],
            "dispatch":[{"lawId":"regular-box-v1","count":2}], "shop":[], "solo":[], "cadence":one,
            "dispatchExpected":vec![vec![one;3];3], "classes":[]
        },
        "stock":[20,10,10],"sid":570,"maxUnits":[15,6,1],"batchLimit":2,"maxSupportPoints":25000
    })
}
fn begin() -> Value {
    let key = "a".repeat(64);
    json!({"algorithm":"joint-spectral-mixture-v3","sourceIdentity":key,"sourceKey":key,"projectionKey":key,
        "stock":[20,10,10],"sid":570,"windows":vec![[0;3];14],"sourceErrorBounds":vec![0;14],"hostPerformedWork":0})
}
fn packet(kind: u32, day: u32, count: u32) -> Vec<u8> {
    let out = output();
    for (i, value) in [0x3253514a, kind, day, u32::MAX, count].into_iter().enumerate() {
        assert_eq!(&out[4*i..4*i+4], &value.to_le_bytes());
    }
    let len = u32::from_le_bytes(out[20..24].try_into().unwrap()) as usize;
    assert_eq!(out.len(), 24 + 20 * count as usize + len);
    out[24..].to_vec()
}
fn next(kind: u32, day: u32, count: u32) -> Vec<u8> {
    assert_eq!(b_guard_h14_joint_next(END, 0), 0);
    packet(kind, day, count)
}

#[test]
fn recurring_rates_and_interleaved_endpoints_preserve_the_acknowledged_stream() {
    send(prepare());
    assert_eq!(b_guard_h14_prepare(END, 0), 0);
    assert_eq!(serde_json::from_slice::<Value>(&output()).unwrap(), json!({"recurringRate":[q(24,5),q(2,5),q(0,1)]}));
    send(begin());
    assert_eq!(b_guard_h14_joint_begin(END, 0), 0);
    packet(0, 0, 0);
    for day in 1..=14 {
        next(1, day, 0);
        assert_eq!(next(2, day, 0), br#"{"rowCount":1}"#);
        let rows = next(3, day, 1);
        assert_eq!(&rows[..12], &[3,0,0,0,2,0,0,0,1,0,0,0]);
        assert_eq!(&rows[12..], &1f64.to_le_bytes());
        input(&rows[..12]);
        assert_eq!(b_guard_h14_prob_batch(1, 2, END, 0), 0);
        let tail: Value = serde_json::from_slice(&output()[32..]).unwrap();
        assert_eq!(tail["exactP"][0], q(1, 1));
        input(&rows[..12]);
        assert_eq!(b_guard_h14_batch_regret(1, day as usize, 0, 2, 1, END, 0), 0);
        assert_eq!(output(), [0u8; 20]);
        send(json!({"units":[1,0,0],"threshold":q(1,10)}));
        assert_eq!(b_guard_h14_prob_threshold(END, 0), 0);
        assert_eq!(output(), [0u8; 4]);
        next(4, day, 0);
        next(5, day, 0);
        assert_eq!(b_guard_h14_joint_ack(day as usize, END, 0), 0);
    }
    next(6, 14, 0);
    assert_eq!(b_guard_h14_joint_ack(14, END, 0), 2);
    assert_eq!(packet(7,14,0), br#"{"lastAckedDay":14,"reason":"joint_source_lifecycle"}"#);
    b_guard_h14_clear();
}

#[test]
fn spectral_folding_keeps_joint_mass_and_floors_stock_plus_gain() {
    let mut data = prepare();
    data["stock"] = json!([9,60,10]);
    data["model"]["events"][0]["refs"][0]["lawId"] = json!("two");
    data["model"]["laws"] = json!([{"id":"two","kind":"finite","outcomes":[
        {"pieces":[0,0,0],"mass":q(1,4)},{"pieces":[1,0,0],"mass":q(3,4)}
    ]}]);
    send(data);
    assert_eq!(b_guard_h14_prepare(END, 0), 0);
    let mut stream = begin();
    stream["stock"] = json!([9,60,10]);
    stream["windows"] = json!(vec![[-9,0,0];14]);
    send(stream);
    assert_eq!(b_guard_h14_joint_begin(END, 0), 0);
    next(1,1,0);
    next(2,1,0);
    let rows = next(3,1,2);
    for (i, expected) in [0.25,0.75].into_iter().enumerate() {
        let row = &rows[i*20..][..20];
        assert_eq!(&row[..12], &[i as u8,0,0,0,6,0,0,0,1,0,0,0]);
        assert!((f64::from_le_bytes(row[12..].try_into().unwrap()) - expected).abs() <= 2e-13);
    }
    b_guard_h14_clear();
}

#[test]
fn malformed_rows_limits_and_deadlines_use_their_own_error_channels() {
    send(prepare());
    assert_eq!(b_guard_h14_prepare(END, budget::MANAGED), 1);
    assert_eq!(output(), b"managed_payload_ceiling");
    send(prepare());
    assert_eq!(b_guard_h14_prepare(f64::NAN, 0), 1);
    assert_eq!(output(), b"managed_payload_ceiling");
    let mut data = prepare();
    data["model"]["priors"][1] = q(1,1);
    send(data);
    assert_eq!(b_guard_h14_prepare(END, 0), 1);
    assert_eq!(output(), b"invalid_cohort_weights");
    send(prepare());
    assert_eq!(b_guard_h14_prepare(END, 0), 0);
    input(&[0; 11]);
    assert_eq!(b_guard_h14_batch_regret(1, 1, 0, 1, 1, END, 0), 1);
    assert_eq!(output(), b"batch_regret_input");
    for (count, evidence) in [(0,0),(33,0),(1,3),(2,1)] {
        input(&[0; 12]);
        assert_eq!(b_guard_h14_prob_batch(count, evidence, END, 0), 1);
        assert_eq!(output(), b"fused_batch_input");
    }
    send(json!({"units":[1,0,0],"threshold":q(1,0)}));
    assert_eq!(b_guard_h14_prob_threshold(END, 0), 1);
    assert_eq!(output(), b"invalid_rational");
    send(begin());
    assert_eq!(b_guard_h14_joint_begin(END, 0), 0);
    assert_eq!(b_guard_h14_joint_next(0., 0), 1);
    assert_eq!(packet(7,0,0), br#"{"lastAckedDay":0,"reason":"request_budget_exhausted"}"#);
    b_guard_h14_clear();
}

#[test]
fn d0_bounds_and_h14_are_released_before_the_next_owner_allocates() {
    // LIVE also counts the native harness. Isolate its baseline from concurrent tests.
    const CHILD: &str = "B_GUARD_HEAP_TEST_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", std::thread::current().name().unwrap(), "--test-threads=1"])
            .env(CHILD, "1").output().unwrap();
        assert!(result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{}\n{}", String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
        return;
    }
    let live = allocation::b_guard_heap_live;
    let baseline = live();
    {
        let b = Budget::new();
        let mut bounds = crate::bounds::Bounds::new([1; 3], [1; 3], std::array::from_fn(|_| vec![1]), &b).unwrap();
        bounds.min_attempts(570, 1, 0, &b).unwrap();
        bounds.retain();
    }
    assert!(PREVIOUS.with_borrow(Option::is_some));
    send(prepare());
    assert_eq!(b_guard_h14_prepare(END, 0), 0);
    assert!(PREVIOUS.with_borrow(Option::is_none));
    send(begin());
    assert_eq!(b_guard_h14_joint_begin(END, 0), 0);
    next(1,1,0);
    next(2,1,0);
    next(3,1,1);
    next(4,1,0);
    next(5,1,0);
    allocation::b_guard_reset_heap_peak();
    assert_eq!(b_guard_h14_joint_ack(1, END, 0), 0);
    assert_eq!(allocation::b_guard_heap_peak(), live());
    assert!(live() > baseline);
    b_guard_h14_clear();
    assert_eq!(b_guard_h14_output_len(), 0);
    assert_eq!(live(), baseline);
    send(prepare());
    assert_eq!(b_guard_h14_prepare(END, 0), 0);
    send(json!({"model":"A0","grade":"SR","level":15,"exp":0,"stock":[0,0,0],"rates":vec![q(1,1);3]}));
    assert!(b_guard_solve(END, 0) > 0);
    input(&[0;12]);
    assert_eq!(b_guard_h14_prob_batch(1, 0, END, 0), 1);
    assert_eq!(output(), b"wasm_not_initialized");
    b_guard_h14_clear();
    assert_eq!(live(), baseline);
}
