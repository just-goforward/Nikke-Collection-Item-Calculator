import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { SITE_LOCALE_ORDER, SITE_ORIGIN } from "../shared/siteLocales.ts";

const viewports = [[360, 800], [390, 844], [768, 1024], [1440, 900]];
const themes = ["light", "dark"];
const required = {
  consoleErrors: 0, pageErrors: 0, horizontalOverflowPx: 0, wcagAAContrastPassed: true, ogMetadataPassed: true,
};

function directory(target, baseUrl) {
  if (target !== "local" && target !== "staging") throw Error("Only local and staging targets are allowed");
  const base = new URL(baseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.search || base.hash || base.username || base.password)
    throw Error("Expected an HTTP(S) site directory without credentials, query or fragment");
  if (target === "local" && !["localhost", "127.0.0.1", "[::1]"].includes(base.hostname))
    throw Error("Local target requires a loopback URL");
  if ([new URL(SITE_ORIGIN).hostname, `www.${new URL(SITE_ORIGIN).hostname}`].includes(base.hostname.replace(/\.$/, "")))
    throw Error("Production origin is not a diagnostic target");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  return base;
}

export function createQaMatrixPlan(target, baseUrl) {
  const base = directory(target, baseUrl);
  const cases = [];
  for (const locale of SITE_LOCALE_ORDER) for (const [width, height] of viewports) for (const theme of themes) {
    const url = new URL(locale === "ko" ? "./" : `${locale}/`, base).href;
    cases.push({ locale, width, height, theme, url,
      playwright: { locale, viewport: { width, height }, colorScheme: theme },
      polypane: { width, height, mediaFeatures: { "prefers-color-scheme": theme }, url },
    });
  }
  return {
    target, baseUrl: base.href, method: "GET", cases,
    diagnostics: {
      consoleErrors: "Count console error messages from before navigation through the completed checks.",
      pageErrors: "Count uncaught page errors over the same interval.",
      horizontalOverflowPx: "Measure max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth).",
      wcagAAContrastPassed: "Check WCAG AA text contrast in this theme: 4.5:1 for normal text, 3:1 for large text.",
      ogMetadataPassed: "Check localized og:title, og:description, og:locale, og:url and og:image against the rendered locale.",
    },
    report: { shape: "{target,baseUrl,results:[{locale,width,height,theme,...checks}]}", passingChecks: { ...required } },
  };
}

const combination = row => JSON.stringify([row.locale, row.width, row.height, row.theme]);

export function validateQaMatrixReport(plan, report) {
  const expected = createQaMatrixPlan(plan.target, plan.baseUrl);
  if (!report || report.target !== expected.target || directory(report.target, report.baseUrl).href !== expected.baseUrl ||
    !Array.isArray(report.results))
    throw Error("Report must match the requested target and base URL and contain results");
  const missing = new Set(expected.cases.map(combination));
  for (const row of report.results) {
    const key = combination(row);
    if (!missing.delete(key)) throw Error(`Unexpected or repeated combination: ${key}`);
    for (const [check, value] of Object.entries(required))
      if (row[check] !== value) throw Error(`${key}: ${check} failed or missing`);
  }
  if (missing.size) throw Error(`Missing combinations: ${[...missing].join(", ")}`);
  return { passed: true, combinations: report.results.length };
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      target: { type: "string" }, "base-url": { type: "string" }, json: { type: "boolean" }, report: { type: "string" },
    } });
    const plan = createQaMatrixPlan(values.target, values["base-url"]);
    const output = values.report === undefined ? plan :
      validateQaMatrixReport(plan, JSON.parse(await readFile(values.report, "utf8")));
    console.log(JSON.stringify(output, null, values.json ? undefined : 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
