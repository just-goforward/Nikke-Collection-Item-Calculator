import * as fc from "fast-check";
import { afterEach, expect, test, vi } from "vitest";
import { assertProperty, expectDefectProperty } from "./propertyHarness.ts";

const options = {
  name: "runner",
  numRuns: 4,
  timeLimitMs: 2_000,
  identity: { file: "example.ts", generatorSource: "example", sources: { subject: "test" } },
};

afterEach(() => vi.restoreAllMocks());

test("the property runner executes every requested example", async () => {
  const predicate = vi.fn(async () => true);
  await assertProperty(fc.asyncProperty(fc.integer(), predicate), options);
  expect(predicate).toHaveBeenCalledTimes(options.numRuns);
});

test("a counterexample carries reproducible diagnostics and can witness a known defect", async () => {
  const property = fc.asyncProperty(fc.constant(7), async () => false);
  const error = await assertProperty(property, options).catch((reason: Error) => reason);
  if (!(error instanceof Error)) throw new Error("missing counterexample");
  expect(error.message).toMatch(/^property_failed /);
  expect(JSON.parse(error.message.slice("property_failed ".length))).toMatchObject({
    seed: 20_260_720,
    path: expect.any(String),
    counterexample: "[7]",
    interrupted: false,
    fastCheckVersion: fc.__version,
    generatorSourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    sourceSha256: { subject: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
  await expect(expectDefectProperty(property, options)).rejects.toThrow(/^known_defect_reproduced /);
});

test("a timeout fails a contract without counting as a known defect", async () => {
  const property = fc.asyncProperty(fc.constant(1), async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  const limited = { ...options, timeLimitMs: 5 };
  await expect(assertProperty(property, limited)).rejects.toThrow(/property_failed .*"interrupted":true/);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await expect(expectDefectProperty(property, limited)).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[defect-not-reproduced\].*"counterexample":null/));
});
