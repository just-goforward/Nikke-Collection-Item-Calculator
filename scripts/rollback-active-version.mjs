import { readFileSync } from "node:fs";

const { versions } = JSON.parse(readFileSync(process.argv[2], "utf8")) ?? {};
if (!Array.isArray(versions) || versions.length !== 1)
  throw new Error("forecast_previous_deployment_not_single");

const version = versions[0];
if (
  version?.percentage !== 100 ||
  typeof version.version_id !== "string" ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(version.version_id)
)
  throw new Error("forecast_previous_deployment_invalid");

console.log(version.version_id);
