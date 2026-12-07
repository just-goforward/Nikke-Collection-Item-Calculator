import { readFileSync } from "node:fs";
import { z } from "zod";

const version = z.object({
  percentage: z.literal(100),
  version_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
});
const deployment = z.object({ versions: z.tuple([version]) });
const [, , path] = process.argv;
if (!path || process.argv.length !== 3) throw new Error("Expected a deployment status JSON file");
const result = deployment.parse(JSON.parse(readFileSync(path, "utf8")));
console.log(result.versions[0].version_id);
