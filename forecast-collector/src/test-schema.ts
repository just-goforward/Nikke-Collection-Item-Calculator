import { applyD1Migrations } from "cloudflare:test";
import { executeTestSql } from "../../shared/testD1Sql";
import migration from "../fixtures/schema-v27-test.sql?raw";

export default async function applyForecastTestSchema(db: D1Database) {
  // D1 applies a 100 KB limit even to a script containing multiple statements.
  for (const chunk of migration.split("\n-- Migration 0035\n"))
    await executeTestSql(db, chunk, applyD1Migrations);
}
