use super::*;

pub(super) fn validate_laws(model: &Model) -> Result<()> {
    match model.snapshot_version.as_str() {
        "certified-daily-v1" | "certified-daily-v2" => return Ok(()),
        "certified-daily-v3" | "certified-daily-v4" | "certified-daily-v5" => {}
        _ => return Err("unsupported_snapshot_version"),
    }
    if model.laws.iter().any(|law| law.kind == "finite") {
        return Err("certified_v3_finite_law_forbidden");
    }
    let allowed = [
        ("dispatch-board-v1", "dispatch"),
        ("regular-box-v1", "box"),
        ("box-ii-v1", "box"),
    ];
    if model.laws.len() != allowed.len() || !allowed.iter().all(|(id, kind)| {
        model.laws.iter().any(|law| {
            law.id == *id && law.kind == *kind
                && law.model_version.as_ref().and_then(Json::as_str) == Some("documented-physical-supply-v2")
                && law.outcomes.is_none() && law.outcomes_by_cohort.is_none()
        })
    }) {
        return Err("certified_v3_law_not_allowlisted");
    }
    for r in model.dispatch.iter().chain(&model.shop).chain(&model.solo)
        .chain(model.events.iter().flat_map(|event| &event.refs)) {
        if r.law_id != "deterministic:10,10,0" && !allowed.iter().any(|(id, _)| r.law_id == *id) {
            return Err("certified_v3_law_not_allowlisted");
        }
    }
    Ok(())
}

pub(super) fn population_prior_is_allowed(version: &str, prior: &[Q]) -> bool {
    match version {
        "certified-daily-v1" | "certified-daily-v2" => true,
        "certified-daily-v3" | "certified-daily-v4" => prior == [1, 2, 3, 1].map(|n| Q::new(n.into(), 7.into())),
        "certified-daily-v5" => prior == [1, 2, 3].map(|n| Q::new(n.into(), 6.into())),
        _ => false,
    }
}
