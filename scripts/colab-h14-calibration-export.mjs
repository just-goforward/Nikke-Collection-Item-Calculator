import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

/**
 * Input: one same-input baseline/H14 trial pair per simulation or telemetry session.
 * Only a source, grade, probability decile and paired outcome counts leave this process.
 */
export function exportH14Calibration(rows, { minBucketCount = 5 } = {}) {
  if (!Number.isSafeInteger(minBucketCount) || minBucketCount < 2) throw Error("minBucketCount must be an integer >= 2");
  if (!Array.isArray(rows)) throw Error("Expected a JSON array of paired trials");
  const cohorts = new Map();
  const sessions = new Map();
  for (const row of rows) {
    if (!row || typeof row !== "object") throw Error("Expected a paired trial");
    const { source, grade, predictedSuccess, baselineSuccess, h14Success } = row;
    if (!["simulation", "telemetry"].includes(source) || !["R", "SR"].includes(grade) ||
      !Number.isFinite(predictedSuccess) || predictedSuccess < 0 || predictedSuccess > 1 ||
      typeof baselineSuccess !== "boolean" || typeof h14Success !== "boolean" ||
      row.batchLimit !== 15 || row.horizonDays !== 14) throw Error("Invalid H14 paired trial");
    const probabilityDecile = Math.min(9, Math.floor(10 * predictedSuccess));
    const key = `${source}/${grade}/${probabilityDecile}`;
    const outcome = baselineSuccess ? (h14Success ? "both" : "baselineOnly") : (h14Success ? "h14Only" : "neither");
    if (source === "telemetry") {
      // Repeated measurements from one session must not satisfy the anonymity threshold.
      if (typeof row.sessionId !== "string" || !row.sessionId.trim()) throw Error("Telemetry requires a local session unit");
      const unit = createHash("sha256").update(row.sessionId).digest("hex");
      const contribution = `${key}/${outcome}`;
      if (sessions.has(unit)) {
        if (sessions.get(unit) !== contribution) throw Error("Conflicting trials for one telemetry session");
        continue;
      }
      sessions.set(unit, contribution);
    } else if (Object.hasOwn(row, "sessionId")) throw Error("Session measurements must use the telemetry source");
    let bucket = cohorts.get(key);
    if (!bucket) {
      bucket = { source, grade, probabilityDecile, count: 0, pairedOutcomes: { both: 0, baselineOnly: 0, h14Only: 0, neither: 0 } };
      cohorts.set(key, bucket);
    }
    bucket.count++;
    bucket.pairedOutcomes[outcome]++;
  }
  const buckets = [...cohorts.keys()].sort().map(key => cohorts.get(key)).filter(bucket => bucket.count >= minBucketCount);
  return {
    schema: "colab-h14-calibration-v1", batchLimit: 15, horizonDays: 14, minBucketCount,
    pairedTrials: { arms: ["baseline", "h14"], pairing: "same-input", telemetryUnit: "one-pair-per-session" },
    buckets,
  };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { input: { type: "string" }, "min-bucket-count": { type: "string" } } });
    if (!values.input) throw Error("Expected --input <paired-trials.json>");
    const rows = JSON.parse(await readFile(values.input, "utf8"));
    const minBucketCount = values["min-bucket-count"] === undefined ? 5 : Number(values["min-bucket-count"]);
    console.log(JSON.stringify(exportH14Calibration(rows, { minBucketCount })));
  } catch {
    // JSON parse errors may quote raw telemetry. Never forward their messages.
    console.error("H14 export rejected; check the input, trial schema and minimum bucket count.");
    process.exitCode = 1;
  }
}
