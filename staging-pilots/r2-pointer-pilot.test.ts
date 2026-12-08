import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { canonicalPublicationJson } from "../shared/canonicalPublicationJson.ts";
import { ARTIFACT_DOMAIN, POINTER_DOMAIN, type PointerStatement } from "../shared/forecastPublicationBytes.ts";
import registry from "../shared/supplyForecasts.json";
import { createR2PointerPilot, TwoSlotReleaseStore } from "./r2-pointer-pilot.ts";

const issuedAt = Date.parse("2026-11-23T02:01:04Z");
const forecast = "/api/forecast";
const version = `${forecast}/version`;
const request = (path: string, method = "GET") => new Request(`https://pilot.invalid${path}`, {
  method, headers: { "CF-Connecting-IP": "192.0.2.1" },
});

async function pilot() {
  let time = issuedAt;
  const keys = await crypto.subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]) as CryptoKeyPair;
  const publicKeyBase64 = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("base64");
  const trust = { environment: "staging", keyId: "pilot", publicKeyBase64 };
  const entry = registry.forecasts.find(item => item.id === registry.approvedForecastId)!;
  const candidateId = "forecast-pilot-fixture";
  const candidate = JSON.stringify({ candidateId, certifiedSnapshot: entry.certifiedSnapshot,
    payloadVersion: 4, rulesVersion: "schedule-kit-v3", sourceStatus: "crosschecked" });
  const contentHash = createHash("sha256").update(candidate).digest("hex");
  const sign = async (value: unknown) => {
    const statement = canonicalPublicationJson(value);
    const bytes = await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(statement));
    return { statement, signature: Buffer.from(bytes).toString("base64") };
  };
  const publication = async (overrides: Partial<PointerStatement> = {}, bytes = candidate) => {
    const common = { environment: "staging", keyId: "pilot", candidateId,
      contentHash: createHash("sha256").update(bytes).digest("hex") };
    return {
      artifact: { authorization: await sign({ ...common, domain: ARTIFACT_DOMAIN }), candidate: bytes },
      pointer: await sign({ ...common, domain: POINTER_DOMAIN, mode: "active", sequence: 10,
        issuedAt, operationId: "1", ...overrides }),
    };
  };
  const wire = await publication();
  const objects = new Map([[`artifacts/${contentHash}.json`, candidate]]);
  const binding = {
    bucketName: "collection-kit-staging-serving-forecast",
    bucket: { async get(key: string) {
      const text = objects.get(key);
      return text === undefined ? null : new Response(text);
    } },
  };
  const store = new TwoSlotReleaseStore(trust, binding, () => time);
  const env = {
    ...binding, environment: "staging", releases: store,
    rateLimiter: { async limit() { return { success: true }; } },
  };
  const region = createR2PointerPilot(env);
  const activate = () => store.publish("reader-v1", "assets-v1", wire, issuedAt + 90_000);
  return { store, env, region, wire, publication, contentHash, objects, activate, time(ms: number) { time = issuedAt + ms; } };
}

describe("staging R2 reader", () => {
  it("never serves a production environment or accepts a mutation", async () => {
    const { env, region, activate } = await pilot();
    await activate();
    expect((await region(request(forecast, "POST"))).status).toBe(405);
    expect((await createR2PointerPilot({ ...env, environment: "production" })(request(version))).status).toBe(503);
  });

  it("returns only the legacy head keys at /version and only authorized UTF-8 bytes at the immutable URL", async () => {
    const { region, wire, contentHash, activate } = await pilot();
    await activate();
    const full = await region(request(forecast));
    const head = await region(request(version));
    for (const response of [full, head]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-type")?.split(";")[0]).toBe("application/json");
    }
    expect(await full.json()).toEqual({ ...wire, remainingMs: 60_000 });
    expect(await head.json()).toEqual({ pointer: wire.pointer, remainingMs: 60_000 });
    const bytes = await region(request(`${forecast}/bytes/${contentHash}`));
    expect(bytes.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(Buffer.from(await bytes.arrayBuffer())).toEqual(Buffer.from(wire.artifact.candidate));
  });

  it("refuses missing objects and mutable pointer bytes even under the expected object key", async () => {
    const { region, wire, contentHash, objects, activate } = await pilot();
    await activate();
    objects.clear();
    expect((await region(request(forecast))).status).toBe(503);
    objects.set(`artifacts/${contentHash}.json`, JSON.stringify(wire.pointer));
    for (const path of [forecast, `${forecast}/bytes/${contentHash}`, `${forecast}/bytes/${"0".repeat(64)}`]) {
      const response = await region(request(path));
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("closes on limiter or authority failure, including revocation during an R2 read", async () => {
    const { region, env, store, activate, contentHash } = await pilot();
    expect((await region(request(version))).status).toBe(503);
    await activate();
    const broken = createR2PointerPilot({ ...env, rateLimiter: { async limit() { throw Error("offline"); } } });
    expect((await broken(request(forecast))).status).toBe(503);
    const racing = createR2PointerPilot({ ...env, bucket: { get(key) {
      store.revoke();
      return env.bucket.get(key);
    } } });
    expect((await racing(request(`${forecast}/bytes/${contentHash}`))).status).toBe(503);
    expect((await region(request(version))).status).toBe(503);
    await expect(activate()).rejects.toThrow();
  });

  it("does not restart the authority window on a hit or release change; honors earlier expiry", async () => {
    const { time, region, store, wire, activate } = await pilot();
    await activate();
    time(50_000);
    expect((await (await region(request(forecast))).json()).remainingMs).toBe(10_000);
    await store.publish("reader-v2", "assets-v2", wire, issuedAt + 55_000);
    time(54_999);
    expect((await (await region(request(version))).json()).remainingMs).toBe(1);
    time(55_000);
    expect((await region(request(version))).status).toBe(503);
    await expect(store.rollback()).rejects.toThrow();
    time(60_000);
    expect((await region(request(version))).status).toBe(503);
  });

  it("does not admit unsigned, cross-environment, lower-sequence, or equivocal legacy heads", async () => {
    const { store, wire, publication, activate } = await pilot();
    await activate();
    const foreign = await publication({ environment: "production" });
    for (const bad of [foreign, { ...wire, pointer: { ...wire.pointer, statement: foreign.pointer.statement } },
      await publication({ sequence: 9 }), await publication({ operationId: "2" })])
      await expect(store.publish("new", "new", bad, issuedAt + 60_000)).rejects.toThrow();
    const next = await publication({ sequence: 11 });
    await store.publish("new", "new", next, issuedAt + 60_000);
    await expect(store.rollback()).rejects.toThrow();
    expect(store.current().pointer).toEqual(next.pointer);
    const fresh = await publication({ sequence: 12 });
    await store.rollback({ publication: fresh, expiresAt: issuedAt + 60_000 });
    expect(store.current()).toMatchObject({ generation: 3, reader: "reader-v1", assets: "assets-v1", pointer: fresh.pointer });
  });

  it("retains the committed release after an authenticated but incomplete publish, without forgetting observed equivocation", async () => {
    const { store, region, wire, activate, publication, objects } = await pilot();
    await activate();
    const different = `${wire.artifact.candidate}\n`;
    const key = `artifacts/${createHash("sha256").update(different).digest("hex")}.json`;
    const pending = await publication({ sequence: 11 }, different);
    await expect(store.publish("next", "next", { ...pending, artifact: null }, issuedAt + 60_000)).rejects.toThrow();
    await expect(store.publish("next", "next", pending, issuedAt + 60_000)).rejects.toThrow();
    objects.set(key, "incorrect bytes");
    await expect(store.publish("next", "next", pending, issuedAt + 60_000)).rejects.toThrow();
    const equivocal = await publication({ sequence: 11, operationId: "2" });
    await expect(store.publish("next", "next", equivocal, issuedAt + 60_000)).rejects.toThrow();
    expect(await (await region(request(forecast))).json()).toEqual({ ...wire, remainingMs: 60_000 });
    expect(store.current().generation).toBe(1);
    objects.set(key, different);
    await store.publish("next", "next", pending, issuedAt + 60_000);
    expect(store.current()).toMatchObject({ generation: 2, pointer: pending.pointer });
  });

  it("a publish finishing after another same-pointer commit cannot overwrite its generation", async () => {
    const { store, env, wire, activate } = await pilot();
    await activate();
    const get = env.bucket.get;
    let winner: Promise<void> | undefined;
    env.bucket.get = async key => {
      env.bucket.get = get;
      winner = store.publish("winner", "winner-assets", wire, issuedAt + 60_000);
      await winner;
      return get(key);
    };
    await expect(store.publish("stale", "stale-assets", wire, issuedAt + 60_000)).rejects.toThrow();
    await winner;
    expect(store.current()).toMatchObject({ generation: 2, reader: "winner", assets: "winner-assets" });
    await store.rollback();
    expect(store.current()).toMatchObject({ generation: 3, reader: "reader-v1", assets: "assets-v1" });
  });

  it("rejects backup and non-designated buckets before any regional object read", async () => {
    const { env, region, activate } = await pilot();
    await activate();
    expect((await region(request(version))).status).toBe(200);
    for (const bucketName of ["collection-kit-backups", "collection-kit-production-serving-forecast", "staging", ""]) {
      let reads = 0;
      const misconfigured = { ...env, bucketName, bucket: { async get() { reads++; return null; } } };
      const read = createR2PointerPilot(misconfigured);
      for (const path of [version, forecast, `${forecast}/release`, `${forecast}/bytes/${"0".repeat(64)}`])
        expect((await read(request(path))).status).toBe(503);
      expect(reads).toBe(0);
    }
  });

  it.each([[0, 1], [1, 0]])("rolls back warmed regions in read order %d then %d without cursor rewind", async (first, second) => {
    const { store, wire, activate, env, contentHash } = await pilot();
    const regions = [createR2PointerPilot(env), createR2PointerPilot(env)];
    const observe = async (generation: number, slot: string, revision: number, cursor: number) => {
      for (const n of [first, second]) {
        const read = regions[n]!;
        const head = () => read(request(version)).then(response => response.json());
        const legacy = { pointer: wire.pointer, remainingMs: 60_000 };
        if (n === 0) expect(await head()).toEqual(legacy);
        const manifest = await read(request(`${forecast}/release`));
        expect(manifest.headers.get("cache-control")).toBe("no-store");
        expect(await manifest.json()).toEqual({
          schema: "staging-release-v1", generation, reader: `reader-v${revision}`, assets: `assets-v${revision}`,
          contentHash, pointer: wire.pointer, remainingMs: 60_000,
        });
        if (n !== 0) expect(await head()).toEqual(legacy);
        expect(await (await read(request(`${forecast}/bytes/${contentHash}`))).text()).toBe(wire.artifact.candidate);
      }
      expect(store.current()).toMatchObject({ slot, ingestCursor: cursor, outboxSequence: cursor + 20 });
    };
    store.advanceIngest(100, 120);
    await activate();
    await observe(1, "slotA", 1, 100);
    store.advanceIngest(101, 121);
    await store.publish("reader-v2", "assets-v2", wire, issuedAt + 60_000);
    await observe(2, "slotB", 2, 101);
    store.advanceIngest(102, 122);
    await store.rollback();
    await observe(3, "slotA", 1, 102);
    expect(() => store.advanceIngest(101, 123)).toThrow();
    expect(() => store.advanceIngest(103, 121)).toThrow();
    store.advanceIngest(103, 123);
    await observe(3, "slotA", 1, 103);
  });
});
