import assert from "node:assert/strict";
import test from "node:test";
import { exportH14Calibration } from "./colab-h14-calibration-export.mjs";

const sample = {
  source: "simulation", horizonDays: 14, batchLimit: 15, grade: "SR", predictedSuccess: 0.73,
  baselineSuccess: false, h14Success: true,
};
const simulated = count => Array.from({ length: count }, () => ({ ...sample }));
const sessions = count => Array.from({ length: count }, (_, i) => ({
  ...sample, source: "telemetry", sessionId: `session-fixture-${i}`,
  ip: "private-fixture", email: "private-fixture", userId: "private-fixture", cookie: "private-fixture",
  authorization: "private-fixture", userAgent: "private-fixture", fingerprint: "private-fixture",
  nested: { unexpected: "private-fixture" },
}));

test("exports only allowlisted cohort counts and preserves the paired trial outcome table", () => {
  const rows = sessions(5);
  rows[1].baselineSuccess = true;
  rows[2].h14Success = false;
  rows[3].baselineSuccess = true;
  rows[3].h14Success = false;
  const data = exportH14Calibration([...rows, ...simulated(4)]);
  assert.deepEqual(data, {
    schema: "colab-h14-calibration-v1", horizonDays: 14, batchLimit: 15, minBucketCount: 5,
    pairedTrials: { arms: ["baseline", "h14"], pairing: "same-input", telemetryUnit: "one-pair-per-session" },
    buckets: [{ source: "telemetry", grade: "SR", probabilityDecile: 7, count: 5,
      pairedOutcomes: { both: 1, baselineOnly: 1, h14Only: 2, neither: 1 } }],
  });
  assert.deepEqual(exportH14Calibration([...simulated(4), ...rows.reverse()]), data);
});

test("applies k separately to each cohort, counts distinct sessions and withholds suppressed totals", () => {
  const rows = sessions(4);
  assert.deepEqual(exportH14Calibration([...rows, ...rows, ...simulated(4)]).buckets, []);
  const six = sessions(6);
  const result = exportH14Calibration([...six, ...six, ...simulated(5)], { minBucketCount: 6 });
  assert.deepEqual(result.buckets.map(b => [b.source, b.count]), [["telemetry", 6]]);
  assert.equal(exportH14Calibration(simulated(5)).buckets[0].count, 5);
  assert.throws(() => exportH14Calibration([{ ...sample, source: "telemetry" }]));
  assert.throws(() => exportH14Calibration(rows.map(row => ({ ...row, source: "simulation" }))));
  assert.throws(() => exportH14Calibration([six[0], { ...six[0], baselineSuccess: true }]));
});

test("rejects identity smuggling through dimensions, unpaired trials and invalid privacy thresholds", () => {
  for (const override of [{ grade: "private-fixture" }, { source: "private-fixture" }, { predictedSuccess: NaN },
    { predictedSuccess: 1.1 }, { h14Success: undefined }, { baselineSuccess: 1 }, { batchLimit: 10 }, { horizonDays: 7 }])
    assert.throws(() => exportH14Calibration([{ ...sample, ...override }]));
  for (const minBucketCount of [1, -1, 4.9, "5", Infinity]) assert.throws(() => exportH14Calibration([], { minBucketCount }));
});
