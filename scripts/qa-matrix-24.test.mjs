import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createQaMatrixPlan, validateQaMatrixReport } from "./qa-matrix-24.mjs";

const baseUrl = "https://qa.invalid/preview/";
const plan = createQaMatrixPlan("staging", baseUrl);
const checks = { consoleErrors: 0, pageErrors: 0, horizontalOverflowPx: 0, wcagAAContrastPassed: true, ogMetadataPassed: true };
function recording() {
  const results = [];
  for (const locale of ["ko", "en", "ja"]) for (const [width, height] of [[360, 800], [390, 844], [768, 1024], [1440, 900]])
    for (const theme of ["light", "dark"]) results.push({ locale, width, height, theme, ...checks });
  return { target: "staging", baseUrl, results };
}

test("CLI emits runnable viewport, locale, theme and URL settings for every required combination", () => {
  const script = fileURLToPath(new URL("./qa-matrix-24.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script, "--target", "staging", "--base-url", baseUrl, "--json"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const { cases } = JSON.parse(run.stdout);
  assert.equal(cases.length, 24);
  for (const { locale, width, height, theme } of recording().results) {
    const url = `${baseUrl}${locale === "ko" ? "" : `${locale}/`}`;
    const entry = cases.find(c => c.url === url && c.locale === locale && c.width === width && c.height === height && c.theme === theme);
    assert.deepEqual(entry?.playwright, { viewport: { width, height }, locale, colorScheme: theme });
    assert.deepEqual(entry.polypane, { width, height, url, mediaFeatures: { "prefers-color-scheme": theme } });
  }
});

test("report requires all 24 distinct cases for the selected site, independent of recording order", () => {
  const report = recording();
  report.results.reverse();
  assert.deepEqual(validateQaMatrixReport(plan, report), { passed: true, combinations: 24 });
  assert.throws(() => validateQaMatrixReport(plan, { ...report, baseUrl: "https://other.invalid/" }));
  assert.throws(() => validateQaMatrixReport(plan, { ...report, target: "local" }));
  assert.throws(() => validateQaMatrixReport(plan, { ...report, results: report.results.slice(1) }));
  assert.throws(() => validateQaMatrixReport({ ...plan, cases: [] }, { ...report, results: [] }));
  report.results[0] = report.results[1];
  assert.throws(() => validateQaMatrixReport(plan, report));
});

test("missing checks, nonzero errors and overflow, failed AA or OG never pass", () => {
  for (const [check, passing] of Object.entries(checks)) {
    const report = recording();
    delete report.results[0][check];
    assert.throws(() => validateQaMatrixReport(plan, report), new RegExp(check));
    report.results[0][check] = passing === true ? false : 1;
    assert.throws(() => validateQaMatrixReport(plan, report), new RegExp(check));
  }
});

test("permits local diagnostics but refuses production targets and mislabeled production URLs", () => {
  assert.equal(createQaMatrixPlan("local", "http://127.0.0.1:4317").method, "GET");
  assert.throws(() => createQaMatrixPlan("production", baseUrl));
  assert.throws(() => createQaMatrixPlan("staging", "https://nikkecollection.com/"));
  assert.throws(() => createQaMatrixPlan("local", baseUrl));
});
