use super::*;

fn q(n:i64,d:i64) -> Q { Q::new(n.into(),d.into()) }
fn f(v:&Json) -> Q { Q::from_float(v.as_f64().unwrap()).unwrap() }
fn exact(v:&Json) -> Q { serde_json::from_value::<WireQ>(v.clone()).unwrap().rational().unwrap() }
fn cmd(j:Json) -> Result<Json> { handle_v4_command(serde_json::from_value(j).unwrap()) }
fn root(s:usize,x:Units,days:i64) -> Json {
    json!({"op":"horizonGapSolve","methodVersion":1,"clockContract":"fixedFailureClockV1",
        "sid":s,"stock":x,"asOf":0,"cutoff":days*86_400_000})
}
fn contains(j:&Json,x:&Q) {
    assert!(f(&j[0])<=*x && *x<=f(&j[1]), "{j} does not contain {x}");
}
type Tree = Vec<Vec<Vec<(Units,i64)>>>;

fn supply(tree:&Tree) -> Json {
    let mut dict = serde_json::Map::new();
    let mut epochs = vec![];
    for (i,by) in tree.iter().enumerate() {
        let mut cohorts = vec![];
        for rows in by {
            let total = rows.iter().map(|r|r.1).sum();
            cohorts.push(rows.iter().map(|(x,n)|json!({"pieces":x,"mass":wire(&q(*n,total))})).collect::<Vec<_>>());
        }
        let id = format!("event-{i}-v1");
        dict.insert(id.clone(),json!({"kind":"finite","outcomesByCohort":cohorts}));
        epochs.push(json!({"at":(i+1)*86_400_000,"refs":[{"lawId":id,"count":1}]}));
    }
    let c = tree[0].len();
    json!({"epochs":epochs,"laws":dict,"prior":vec![wire(&q(1,c as i64));c]})
}

// Bellman recursion has no quit action before cutoff. Only successful
// branches escape the subsequent clock increments.
struct Oracle<'a> { tree:&'a Tree, edges:Vec<[Edge;3]> }
impl Oracle<'_> {
    fn wait(&self,i:usize,s:usize,x:Units,w:&[Q]) -> Q {
        if i>self.tree.len() { return Q::zero(); }
        if i==self.tree.len() { return self.best(i+1,s,x,w)-q(1,400); }
        let mut net = BTreeMap::new();
        for (c,rows) in self.tree[i].iter().enumerate() {
            let d = rows.iter().map(|r|r.1).sum();
            for (v,n) in rows {
                net.entry(*v).or_insert_with(||vec![Q::zero();w.len()])[c] += &w[c]*q(*n,d);
            }
        }
        let mut j = -q(1,400);
        for (v,joint) in net {
            let p:Q = joint.iter().sum();
            if p.is_zero() { continue; }
            let posterior:Vec<_> = joint.iter().map(|a|a/&p).collect();
            j += p*self.best(i+1,s,from_fn(|k|x[k]+v[k]),&posterior);
        }
        j
    }
    fn use_k(&self,i:usize,s:usize,mut x:Units,w:&[Q],k:usize) -> Q {
        x[k] -= 10;
        let [r,g,n] = self.edges[s][k];
        let mut j = q(r as i64,1000)*self.best(i,g,x,w);
        if r!=1000 { j += q(1000-r as i64,1000)*self.best(i,n,x,w); }
        j
    }
    fn best(&self,i:usize,s:usize,x:Units,w:&[Q]) -> Q {
        if s==TERMINAL { return Q::one(); }
        let mut j = self.wait(i,s,x,w);
        for k in 0..3 {
            if x[k]>=10 { j = j.max(self.use_k(i,s,x,w,k)); }
        }
        j
    }
}

#[test]
fn every_first_action_encloses_the_observation_bellman_value() {
    let tree = vec![
        vec![vec![([1,0,4],2),([0,4,0],1)],vec![([1,0,4],1),([0,4,0],3)]],
        vec![vec![([10,0,0],1),([0,6,0],1)],vec![([0,0,6],1)]],
    ];
    let oracle = Oracle { tree:&tree,edges:canonical_edges() };
    for (s,x) in [(569,[10,10,10]),(570,[19,6,0]),(450,[0,16,6])] {
        let mut req = root(s,x,3);
        req["supply"] = supply(&tree);
        let res = cmd(req).unwrap();
        let prior = [q(1,2),q(1,2)];
        contains(&res["actions"]["WAIT"]["interval"],&oracle.wait(0,s,x,&prior));
        for k in 0..3 {
            if x[k]>=10 {
                contains(&res["actions"][format!("USE({k})")]["interval"],&oracle.use_k(0,s,x,&prior,k));
            }
        }
    }
}

fn brute(s:usize,x:Units,edges:&[[Edge;3]],memo:&mut HashMap<(usize,Units),Q>) -> Q {
    if s==TERMINAL { return Q::one(); }
    if let Some(v) = memo.get(&(s,x)) { return v.clone(); }
    let mut best = Q::zero();
    for k in 0..3 {
        if x[k]==0 { continue; }
        let mut left=x;
        left[k]-=1;
        let [r,g,n]=edges[s][k];
        let mut v=q(r as i64,1000)*brute(g,left,edges,memo);
        if r!=1000 { v+=q(1000-r as i64,1000)*brute(n,left,edges,memo); }
        best=best.max(v);
    }
    memo.insert((s,x),best.clone());
    best
}

#[test]
fn closed_form_and_minimal_frontier_match_unpruned_game_tree() {
    let edges=canonical_edges();
    let mut memo=HashMap::new();
    let mut ep=horizon_endpoint::HorizonEndpoint::new(Limits::default().budget().unwrap()).unwrap();
    for s in [450,563,569].into_iter().chain(570..600) {
        let front=ep.frontier(s,[3,3,2]).unwrap();
        for b in 0..=3 { for p in 0..=3 { for y in 0..=2 {
            let x = [b,p,y];
            let v=brute(s,x,&edges,&mut memo);
            assert_eq!(ep.value(s,x).unwrap(),v,"{s} {x:?}");
            let minimal=v.is_one() && (0..3).all(|k|{
                if x[k]==0 {return true;}
                let mut prev=x; prev[k]-=1;
                !brute(s,prev,&edges,&mut memo).is_one()
            });
            assert_eq!(front.contains(&x),minimal,"{s} {x:?}");
        }}}
    }
}

#[test]
fn mixed_box_factor_matches_independent_single_box_products() {
    let mut expected=BTreeMap::from([([0;3],Q::one())]);
    for law in [vec![([3,0,0],q(4,5)),([0,1,0],q(1,5))];1].into_iter()
        .chain(std::iter::repeat_n(vec![([5,0,0],q(7,10)),([0,2,0],q(1,5)),([0,0,2],q(1,10))],3)) {
        let mut next=BTreeMap::<Units,Q>::new();
        for (v,p) in expected {
            for (w,m) in &law { *next.entry(from_fn(|k|v[k]+w[k])).or_default()+=&p*m; }
        }
        expected=next;
    }
    let budget=Limits::default().budget().unwrap();
    assert_eq!(horizon_boxes::joint(1,3,MAX_ROWS,&budget).unwrap(),expected);
    let capped=horizon_boxes::joint(1,3,3,&budget).unwrap();
    assert!(capped.values().sum::<Q>()<Q::one());
    for (v,p) in capped { assert!(p<=expected[&v]); }
}

#[test]
fn deadline_reach_cost_uses_the_same_receipts_for_both_endpoints() {
    let tree=vec![vec![vec![([0;3],2),([0,10,0],1)],vec![([0,0,10],1)]]];
    let mut req=root(538,[10,10,10],2);
    req["supply"]=supply(&tree);
    let result=cmd(req).unwrap();
    let edges=canonical_edges();
    let mut memo=HashMap::new();
    for k in 0..3 {
        let mut cost=Q::zero();
        for rows in &tree[0] {
            let d=rows.iter().map(|r|r.1).sum::<i64>();
            for (v,n) in rows {
                let mut x=from_fn(|i|1+v[i]/10);
                let best=brute(538,x,&edges,&mut memo);
                x[k]-=1;
                let [p,g,s]=edges[538][k];
                let forced=q(p as i64,1000)*brute(g,x,&edges,&mut memo)
                    +q(1000-p as i64,1000)*brute(s,x,&edges,&mut memo);
                cost+=q(*n,2*d)*(best-forced);
            }
        }
        contains(&result["actions"][format!("USE({k})")]["reachCost"],&cost);
    }
}

#[test]
fn free_opening_preserves_residues_and_recommends_only_revealed_kits() {
    let mut req=root(599,[7,9,0],1);
    req["heldBoxes"]=json!({"regular":1});
    req["perOutcome"]=json!(true);
    let res=cmd(req.clone()).unwrap();
    assert_eq!(res["bestAction"],"OPEN_BOXES_FIRST");
    assert_eq!(exact(&res["expectedOptimalReach"]),Q::one());
    assert_eq!(exact(&res["meanPlugInReach"]),Q::zero());
    for (action,p) in [("USE(0)",q(4,5)),("USE(1)",q(1,5))] {
        assert_eq!(exact(&res["endpointActionDistribution"][action]),p);
        assert!(res["outcomes"].as_array().unwrap().iter().any(|o|o["plan"]["bestAction"]==action));
    }
    req["evaluateIfOpened"]=json!(false);
    assert_eq!(cmd(req).unwrap()["status"],"open_boxes_first");
}

#[test]
fn prefix_envelope_certifies_the_same_seven_day_gap_at_all_horizons() {
    let tree=vec![vec![vec![([0;3],1),([10,0,0],1)]],vec![vec![([0,0,10],1)]]];
    for h in [14,28,56] {
        let mut req=root(570,[10,0,0],h);
        req["supply"]=supply(&tree);
        req["supply"]["epochs"][0]["at"]=json!(7*86_400_000);
        req["supply"]["epochs"][1]["at"]=json!((h-1)*86_400_000);
        let res=cmd(req).unwrap();
        assert_eq!(res["status"],"certified");
        assert_eq!(res["bestAction"],"USE(0)");
        contains(&res["gap"],&q(-7,4000));
        assert!(f(&res["gap"][1])-f(&res["gap"][0])<q(1,1_000_000_000_000));
    }
}

#[test]
fn insufficient_kits_certify_weak_wait_dominance_without_stopping_the_clock() {
    let res=cmd(root(0,[10,9,9],14)).unwrap();
    assert_eq!(res["bestAction"],"WAIT");
    assert_eq!(res["forcedWaitDominance"],true);
    assert_eq!(res["status"],"certified");
    for a in ["WAIT","USE(0)"] { contains(&res["actions"][a]["interval"],&q(-14,400)); }
    assert_eq!(res["gap"],json!([0.0,0.0]));
}

#[test]
fn persistent_cohort_prefixes_do_not_mix_between_epochs_or_include_endpoints() {
    let event=vec![vec![([5,0,0],1)],vec![([0;3],1)]];
    let mut req=root(599,[0;3],3);
    req["supply"]=supply(&vec![event.clone();4]);
    req["supply"]["epochs"][3]["at"]=json!(0);
    req["lambdaPerDay"]=json!(0);
    let res=cmd(req).unwrap();
    assert_eq!(res["actions"]["WAIT"]["interval"],json!([0.5,0.5]));
}

#[test]
fn cached_raw_dispatch_updates_only_on_net_receipts_and_honors_box_overrides() {
    let one=wire(&Q::one());
    let mut req=root(599,[7,0,0],1);
    let mut model=json!({"prior":[wire(&q(1,2)),wire(&q(1,2))],"laws":{
        "dispatch-v1":{"kind":"rawDispatch","outcomesByCohort":[
            [{"raw":[3,0,0,0,0],"mass":one}],[{"raw":[0,0,0,1,0],"mass":one}]]}},
        "epochs":[{"at":0,"refs":[{"lawId":"dispatch-v1","count":1}]}]});
    req["observations"]=json!([{"at":0,"pieces":[3,0,0]}]);
    req["heldBoxes"]=json!({"regular":1});
    req["supply"]=model.clone();
    let inline=cmd(req.clone()).unwrap();
    assert_eq!(exact(&inline["posterior"][0]),q(5,9));
    assert_eq!(exact(&inline["expectedOptimalReach"]),q(4,5));
    model["laws"]["regular-box-v1"]=json!({"kind":"finite","outcomes":[{"pieces":[3,0,0],"mass":one}]});
    cmd(json!({"op":"configureHorizonSupply","supply":model})).unwrap();
    req.as_object_mut().unwrap().remove("supply");
    req["useCachedSupply"]=json!(true);
    let cached=cmd(req.clone()).unwrap();
    assert_eq!(exact(&cached["posterior"][0]),q(1,2));
    assert_eq!(exact(&cached["expectedOptimalReach"]),Q::one());
    cmd(json!({"op":"clearHorizonSupply"})).unwrap();
    assert_eq!(cmd(req).unwrap_err(),"horizon_supply_not_configured");
}

#[test]
fn hard_limits_refuse_and_truncated_supply_carries_its_probability_deficit() {
    let mut req=root(599,[7,0,0],2);
    req["supply"]=json!({"epochs":[{"at":86_400_000,"refs":[{"lawId":"regular-box-v1","count":1}]}]});
    req["exactSupportBudget"]=json!(1);
    let res=cmd(req.clone()).unwrap();
    assert!(f(&res["omittedMass"])>=q(1,5));
    contains(&res["actions"]["WAIT"]["interval"],&(q(4,5)-q(1,400)-q(1,2000)));
    req["limits"]=json!({"maxTransitions":0});
    assert_eq!(cmd(req.clone()).unwrap_err(),"v4_transition_limit");
    req["limits"]=json!({"maxMemoEntries":0});
    assert_eq!(cmd(req).unwrap_err(),"v4_memo_limit");
}

#[test]
fn statistical_envelopes_and_heldout_policies_track_the_exact_observation_oracle() {
    let event=vec![vec![([10,0,0],1)],vec![([0;3],1)]];
    let tree=vec![event.clone(),event];
    let prior=[q(1,2),q(1,2)];
    let oracle=Oracle { tree:&tree,edges:canonical_edges() };
    let stock=[10,0,0];
    let mut req=root(570,stock,3);
    req["supply"]=supply(&tree);
    req["mode"]=json!("statistical");
    req["sampleBudget"]=json!(1024);
    let res=cmd(req.clone()).unwrap();
    assert_eq!(res["modeUsed"],"statistical");
    assert_eq!(res["status"],"statistical");
    assert_eq!(res["samples"],1024);
    assert_eq!(res["evaluationSamples"],512);
    for (a,j) in [("WAIT",oracle.wait(0,570,stock,&prior)),("USE(0)",oracle.use_k(0,570,stock,&prior,0))] {
        let action=&res["actions"][a];
        assert_eq!(action["evidence"],"statistical");
        for field in ["lower","upper"] {
            let se=action["se"][field].as_f64().unwrap();
            let mean=action["mean"][field].as_f64().unwrap();
            assert!((mean-number(&j)).abs()<=3.*se,"{a} {field} {j} {mean} {se}");
            let ci=&action["ci95"][field];
            assert_eq!(ci[0].as_f64().unwrap(),mean-1.96*se);
            assert_eq!(ci[1].as_f64().unwrap(),mean+1.96*se);
        }
        assert_eq!(action["mean"]["reachCost"],0.);
    }
    let contrast=&res["actions"]["USE(0)"]["pairedEnvelopeDifference"];
    assert!((contrast["mean"].as_f64().unwrap()+0.1/400.).abs()<1e-14);
    assert!(contrast["se"].as_f64().unwrap()<1e-15);
    let gap=&res["gap"];
    assert!(f(&gap[0])<=f(&gap[1]));
    for i in 0..2 { assert!((gap[i].as_f64().unwrap()+0.1/400.).abs()<1e-14); }
    assert_eq!(res,cmd(req.clone()).unwrap());
    req["sid"]=json!(0);
    let dominated=cmd(req).unwrap();
    assert_eq!(dominated["status"],"certified");
    assert_eq!(dominated["forcedWaitDominance"],true);
    assert_eq!(dominated["actions"]["WAIT"]["evidence"],"statistical");
}

#[test]
fn f64_endpoint_handles_sparse_states_and_sr14_caps_without_changing_the_game() {
    let mut ep=horizon_endpoint::FastHorizonEndpoint::new(Limits::default().budget().unwrap()).unwrap();
    let edges=canonical_edges();
    let mut memo=HashMap::new();
    for s in [148,300,450,540,569,570,598,599] {
        for x in [[0;3],[3,2,1],[4,3,0],[2,0,2]] {
            assert!((ep.value(s,x).unwrap()-number(&brute(s,x,&edges,&mut memo))).abs()<2e-14);
            for k in 0..3 {
                if x[k]==0 { continue; }
                let [p,g,n]=edges[s][k];
                let mut left=x; left[k]-=1;
                let target=q(p as i64,1000)*brute(g,left,&edges,&mut memo)
                        +q(1000-p as i64,1000)*brute(n,left,&edges,&mut memo);
                assert!((ep.forced_use(s,x,k).unwrap()-number(&target)).abs()<2e-14);
            }
        }
    }
    assert_eq!(ep.value(148,[usize::MAX,0,0]).unwrap(),1.);
}

#[path="horizon_boundary_build.rs"]
mod boundary_build;

#[test]
fn boundary_payload_replays_the_current_canonical_game() {
    assert!(boundary_build::generate().as_slice()==include_bytes!("horizon_boundary.bin"),
        "regenerate the boundary payload for the canonical game");
}

#[test]
fn boundary_values_and_greedy_choices_match_the_rational_endpoint() {
    let mut fast=horizon_endpoint::FastHorizonEndpoint::new(Limits::default().budget().unwrap()).unwrap();
    for s in [encode(false,5,0),encode(false,10,0),encode(true,5,0)] {
        for x in [[0;3],[2,3,1],[0,2,3],[5,0,1],[0,0,30]] {
            let mut oracle=horizon_endpoint::HorizonEndpoint::new(Limits::default().budget().unwrap()).unwrap();
            let exact=oracle.value(s,x).unwrap();
            assert!((fast.value(s,x).unwrap()-number(&exact)).abs()<2e-14,"{s} {x:?}");
            match fast.greedy(s,x).unwrap() {
                None=>assert!(exact.is_zero()),
                Some(k)=>assert!((number(&oracle.forced_use(s,x,k).unwrap())-number(&exact)).abs()<2e-14),
            }
        }
    }
}

#[test]
fn prefix_saturation_requires_every_legal_first_action_to_win() {
    let mut req=root(encode(true,13,2900),[0,10,10],5);
    req["supply"]=supply(&vec![vec![vec![([0,0,10],1)]],vec![vec![([0;3],1)]]]);
    req["supply"]["epochs"][0]["at"]=json!(2*86_400_000);
    req["supply"]["epochs"][1]["at"]=json!(4*86_400_000);
    req["mode"]=json!("statistical");
    req["sampleBudget"]=json!(64);
    let res=cmd(req).unwrap();
    // Purple leaves a certain SR14 yellow. Yellow first can miss twice until day two.
    for (a,j) in [("WAIT",1.-2./400.),("USE(1)",1.),("USE(2)",1.-2./400.*0.4*0.55)] {
        assert!((res["actions"][a]["mean"]["upper"].as_f64().unwrap()-j).abs()<1e-14);
        assert_eq!(res["actions"][a]["mean"]["reachCost"],0.);
    }
}

#[test]
fn guaranteed_root_preserves_first_wait_time_and_immediate_terminal_mass() {
    let mut req=root(encode(true,13,2900),[0,10,20],9);
    req["supply"]=supply(&vec![vec![vec![([0;3],1),([7,3,2],2)]]]);
    req["supply"]["epochs"][0]["at"]=json!(3*86_400_000);
    req["mode"]=json!("statistical");
    req["sampleBudget"]=json!(64);
    let res=cmd(req).unwrap();
    for (a,start,j) in [("WAIT",1,1.-3./400.),("USE(1)",0,1.),("USE(2)",0,1.)] {
        let action=&res["actions"][a];
        assert_eq!(action["startEpoch"],start);
        for field in ["lower","upper"] {
            assert!((action["mean"][field].as_f64().unwrap()-j).abs()<1e-14);
            assert_eq!(action["se"][field],0.);
        }
    }
}

#[test]
fn every_worst_edge_witness_is_an_exact_win() {
    let fast=horizon_endpoint::FastHorizonEndpoint::new(Limits::default().budget().unwrap()).unwrap();
    let r14=encode(false,14,0);
    let two_late_clears=[0,9,22];
    let mut exact=horizon_endpoint::HorizonEndpoint::new(Limits::default().budget().unwrap()).unwrap();
    assert!(fast.is_deterministic_sure_win(r14,two_late_clears).unwrap());
    assert!(exact.value(r14,two_late_clears).unwrap().is_one());
    for (s,y) in [(encode(false,14,0),26),(encode(true,9,0),13),
                  (encode(true,10,0),12),(encode(true,14,0),0)] {
        let mut proved=0;
        for (b,p) in [(1,1),(1,4),(3,5),(0,6)] {
            let x=[b,p,y];
            let witness=fast.is_deterministic_sure_win(s,x).unwrap();
            let mut exact=horizon_endpoint::HorizonEndpoint::new(Limits::default().budget().unwrap()).unwrap();
            let value=exact.value(s,x).unwrap();
            if witness {
                assert!(value.is_one(),"{s}, {x:?}: {value}");
                proved+=1;
            }
        }
        assert!(proved>0,"no mixed-stock witness at {s}");
    }
}

fn physical_h56() -> Json {
    let raw=|x:[usize;5],n,d|json!({"raw":x,"mass":wire(&q(n,d))});
    let laws=json!({"dispatch-board-v1":{"kind":"rawDispatch","outcomesByCohort":[
        [raw([1,2,0,0,0],7,10),raw([4,0,0,1,0],3,10)],
        [raw([2,0,1,0,0],2,5),raw([1,2,0,0,1],3,5)]]}});
    let epochs=(0..56_i64).map(|day|json!({"at":(2*day+1)*43_200_000,"refs":[
        {"lawId":"dispatch-board-v1","count":2},{"lawId":"regular-box-v1","count":1},
        {"lawId":"box-ii-v1","count":if day%7==0 {3} else {1}}]})).collect::<Vec<_>>();
    let mut req=root(540,[10,10,4],56);
    req["supply"]=json!({"prior":[wire(&q(2,3)),wire(&q(1,3))],"laws":laws,"epochs":epochs});
    req["sampleBudget"]=json!(512);
    req["seed"]=json!(-927);
    req
}

#[test]
fn h56_dispatch_and_boxes_sample_all_epochs_under_request_limits() {
    let req=physical_h56();
    let b=Limits::default().budget().unwrap();
    let input=serde_json::from_value(req["supply"].clone()).unwrap();
    let started=std::time::Instant::now();
    let model=horizon_supply::SupplyModel::compile(Some(input),&b).unwrap();
    let w=model.fast_window(0,56*86_400_000,&[],MAX_ROWS,&b).unwrap();
    let compiled=started.elapsed();
    assert_eq!(w.times.len(),58);
    let started=std::time::Instant::now();
    let res=cmd(req).unwrap();
    eprintln!("H56: typed supply + f64 window compilation {compiled:?}, solve {:?}, samples {}, transitions {}, memo rows {}",
        started.elapsed(),res["samples"],res["work"],res["memoRows"]);
    assert_eq!(res["modeUsed"],"statistical");
    assert_eq!(res["autoFallback"],"exact_support_budget");
    assert_eq!(res["samples"],512);
    assert_eq!(res["status"],"statistical");
    assert_eq!(res["omittedMass"],0);
    assert!(res["work"].as_u64().unwrap()<=MAX_WORK as u64 && res["memoRows"].as_u64().unwrap()<=MAX_ROWS as u64);
    for a in ["WAIT","USE(0)","USE(1)"] {
        let act=&res["actions"][a];
        assert_eq!(act["evidence"],"statistical");
        assert!(f(&act["lower"])<=f(&act["upper"]));
        assert!(f(&act["reachCost"][0])<=f(&act["mean"]["reachCost"]) && f(&act["mean"]["reachCost"])<=f(&act["reachCost"][1]));
    }
}

#[test]
fn early_grade_h56_mixed_worlds_complete_without_exhausting_endpoint_resources() {
    let mut req=physical_h56();
    for (s,stock) in [(encode(true,10,0),[0;3]),(encode(true,9,0),[30,0,10]),
                      (encode(false,14,0),[10,10,10])] {
        req["sid"]=json!(s); req["stock"]=json!(stock);
        let r=cmd(req.clone()).unwrap_or_else(|e|panic!("H56 sid {s}: {e}"));
        assert_eq!(r["samples"],512);
        assert_eq!(r["omittedMass"],0);
        assert_eq!(r["actions"]["WAIT"]["evidence"],"statistical");
        assert!(r["work"].as_u64().unwrap()<=MAX_WORK as u64);
        assert!(r["memoRows"].as_u64().unwrap()<=MAX_ROWS as u64);
        eprintln!("H56 sid {s}: work {}, rational rows {}, floating entries {}",r["work"],r["memoRows"],r["fastMemoEntries"]);
    }
}

#[test]
fn long_schedule_skips_exact_probe_and_marks_statistical_tolerance() {
    let mut req=root(570,[10,0,0],14);
    req["supply"]=json!({"epochs":(1..=9).map(|at|json!({"at":at,"refs":[]})).collect::<Vec<_>>()});
    req["sampleBudget"]=json!(64);
    req["tolerance"]=json!(1);
    let r=cmd(req).unwrap();
    assert_eq!(r["autoFallback"],"long_horizon_schedule");
    assert_eq!(r["status"],"statistical_within_tolerance");
}

#[test]
fn auto_mode_preserves_exact_results_and_charges_probe_and_sampling_to_one_budget() {
    let mut req=root(599,[10,0,0],1);
    req["sampleBudget"]=json!(64);
    let small=cmd(req.clone()).unwrap();
    assert_eq!(small["modeUsed"],"rigorous");
    assert_eq!(small["samples"],0);
    req["workBudget"]=json!(7000);
    let fallback=cmd(req.clone()).unwrap();
    assert_eq!(fallback["autoFallback"],"v4_transition_limit");
    assert_eq!(fallback["samples"],64);
    assert!(fallback["work"].as_u64().unwrap()<=7000);
    req["workBudget"]=json!(0);
    assert_eq!(cmd(req).unwrap_err(),"v4_transition_limit");
}

#[test]
fn statistical_opening_preserves_net_posterior_and_the_actual_mean_threshold() {
    let mut req=root(599,[7,9,0],56);
    req["heldBoxes"]=json!({"regular":1});
    req["mode"]=json!("statistical");
    req["sampleBudget"]=json!(256);
    let r=cmd(req.clone()).unwrap();
    assert_eq!(r["bestAction"],"OPEN_BOXES_FIRST");
    assert_eq!(r["expectedOptimalReach"],1.);
    assert_eq!(r["meanPlugInReach"],0.);
    assert_eq!(r["ci95"],json!([1.,1.]));
    req["heldBoxes"]=json!({"regular":150,"boxII":120});
    let r=cmd(req.clone()).unwrap();
    assert_eq!(r["status"],"open_boxes_first");
    assert_eq!(r["samples"],256);
    assert_eq!(r["expectedOptimalReach"],1.);
    let one=wire(&Q::one());
    req["stock"]=json!([7,0,0]);
    req["heldBoxes"]=json!({"regular":1});
    req["supply"]=json!({"prior":[wire(&q(1,2)),wire(&q(1,2))],
        "laws":{"regular-box-v1":{"kind":"finite","outcomesByCohort":[
            [{"pieces":[3,0,0],"mass":one}],[{"pieces":[0,1,0],"mass":one}]]},
            "dispatch-v1":{"kind":"rawDispatch","outcomes":[{"raw":[0,0,0,1,0],"mass":one}]}},
        "epochs":[{"at":0,"refs":[{"lawId":"dispatch-v1","count":1}]}]});
    req["observations"]=json!([{"at":0,"pieces":[0,1,0]}]);
    let r=cmd(req).unwrap();
    assert_eq!(exact(&r["posterior"][1]),Q::one());
    assert_eq!(r["expectedOptimalReach"],0.);
    assert_eq!(r["meanPlugInReach"],0.);
}
