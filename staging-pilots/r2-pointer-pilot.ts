import { canonicalPublicationJson } from "../shared/canonicalPublicationJson.ts";
import {
  type PublicationBytes,
  type SignedPublicationBytes,
  verifyPublicationBytes,
} from "../shared/forecastPublicationBytes.ts";
import { publicationBytesHash } from "../shared/publicationBytesHash.ts";

export interface R2LikeBucket {
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
}

type ServingBinding = { bucketName: string; bucket: R2LikeBucket };
const servingBucket = "collection-kit-staging-serving-forecast";

type Slot = "slotA" | "slotB";
type Release = {
  reader: string;
  assets: string;
  pointer: SignedPublicationBytes;
  authorization: SignedPublicationBytes;
  contentHash: string;
  sequence: number;
  deadline: number;
};
type Trust = { environment: string; keyId: string; publicKeyBase64: string };

function unavailable(): never {
  throw new Error("staging_release_unavailable");
}

async function readArtifact(binding: ServingBinding, contentHash: string) {
  if (binding.bucketName !== servingBucket) unavailable();
  const object = await binding.bucket.get(`artifacts/${contentHash}.json`);
  if (!object) unavailable();
  const bytes = await object.arrayBuffer();
  // Preserve the BOM and reject malformed UTF-8: re-encoding must recover the exact R2 bytes.
  const candidate = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (await publicationBytesHash(candidate) !== contentHash) unavailable();
  return { candidate, bytes };
}

/** One staging authority shared by regional readers. Ingest progress never lives in a release slot. */
export class TwoSlotReleaseStore {
  readonly #trust: Trust;
  readonly #binding: ServingBinding;
  readonly #now: () => number;
  readonly #slots: Partial<Record<Slot, Release>> = {};
  #active: Slot = "slotB";
  #generation = 0;
  #ingestCursor = 0;
  #outboxSequence = 0;
  #observedSequence = 0;
  #observedWire = "";
  #revokedThrough = 0;

  constructor(trust: Trust, binding: ServingBinding, now = Date.now) {
    if (trust.environment !== "staging" || binding.bucketName !== servingBucket) unavailable();
    this.#trust = { ...trust };
    this.#binding = { ...binding };
    this.#now = now;
  }

  get #inactive(): Slot {
    return this.#active === "slotA" ? "slotB" : "slotA";
  }

  publish(reader: string, assets: string, publication: PublicationBytes, expiresAt: number) {
    return this.#publish(reader, assets, publication, expiresAt);
  }

  async #publish(reader: string, assets: string, publication: PublicationBytes, expiresAt: number, rollbackHash?: string) {
    const expected = this.#generation;
    const wire = structuredClone(publication);
    const identity = canonicalPublicationJson(wire.pointer);
    const { pointer } = await verifyPublicationBytes(wire, {
      ...this.#trust, environment: "staging", minimumSequence: this.#observedSequence,
      onPointer: sequence => {
        if (sequence <= this.#revokedThrough || sequence < this.#observedSequence ||
          (sequence === this.#observedSequence && this.#observedWire !== identity)) unavailable();
        // Anti-replay observations gate future commits, never reads of the committed slot.
        this.#observedSequence = sequence;
        this.#observedWire = identity;
      },
    });
    const now = this.#now();
    const deadline = Math.min(expiresAt, pointer.issuedAt + 60_000);
    if (!reader || !assets || !Number.isSafeInteger(expiresAt) || pointer.issuedAt > now ||
      deadline <= now || (rollbackHash !== undefined && rollbackHash !== pointer.contentHash)) unavailable();
    if (pointer.mode === "off") {
      this.#canCommit(pointer.sequence, expected);
      this.revoke();
      this.#generation++;
      return;
    }
    if (!wire.artifact || !pointer.contentHash) unavailable();
    await readArtifact(this.#binding, pointer.contentHash);
    const release = {
      reader, assets, pointer: wire.pointer, authorization: wire.artifact.authorization,
      contentHash: pointer.contentHash, sequence: pointer.sequence,
      deadline,
    };
    this.#activate(release, expected);
  }

  revoke() {
    this.#revokedThrough = this.#observedSequence;
  }

  async rollback(replacement?: { publication: PublicationBytes; expiresAt: number }) {
    const release = this.#slots[this.#inactive];
    if (!release) unavailable();
    if (replacement) return this.#publish(release.reader, release.assets,
      replacement.publication, replacement.expiresAt, release.contentHash);
    const expected = this.#generation;
    await readArtifact(this.#binding, release.contentHash);
    this.#activate(release, expected);
  }

  advanceIngest(ingestCursor: number, outboxSequence: number) {
    if (!Number.isSafeInteger(ingestCursor) || ingestCursor < this.#ingestCursor ||
      !Number.isSafeInteger(outboxSequence) || outboxSequence < this.#outboxSequence)
      throw new Error("staging_ingest_rewind");
    this.#ingestCursor = ingestCursor;
    this.#outboxSequence = outboxSequence;
  }

  #remaining(release: Release | undefined) {
    const remainingMs = release && release.deadline - this.#now();
    if (!release || release.sequence <= this.#revokedThrough ||
      typeof remainingMs !== "number" || !Number.isSafeInteger(remainingMs) ||
      remainingMs <= 0 || remainingMs > 60_000) unavailable();
    return remainingMs;
  }

  #canCommit(sequence: number, expected: number) {
    if (expected !== this.#generation || sequence !== this.#observedSequence ||
      sequence <= this.#revokedThrough || !Number.isSafeInteger(expected + 1)) unavailable();
  }

  #activate(release: Release, expected: number) {
    this.#canCommit(release.sequence, expected);
    const current = this.#slots[this.#active];
    if (current?.sequence === release.sequence)
      release = { ...release, deadline: Math.min(release.deadline, current.deadline) };
    this.#remaining(release);
    this.#active = this.#inactive;
    this.#slots[this.#active] = release;
    this.#generation++;
  }

  head() {
    return { generation: this.#generation, remainingMs: this.#remaining(this.#slots[this.#active]) };
  }

  current() {
    const release = this.#slots[this.#active];
    if (!release) unavailable();
    return {
      ...structuredClone(release), remainingMs: this.#remaining(release),
      slot: this.#active, generation: this.#generation,
      ingestCursor: this.#ingestCursor, outboxSequence: this.#outboxSequence,
    };
  }
}

type Bindings = ServingBinding & {
  environment: string;
  releases: TwoSlotReleaseStore;
  rateLimiter: { limit(input: { key: string }): Promise<{ success: boolean }> };
};

export function createR2PointerPilot(env: Bindings) {
  let cached: ReturnType<TwoSlotReleaseStore["current"]> | undefined;
  const json = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  return async (request: Request): Promise<Response> => {
    if (env.environment !== "staging" || env.bucketName !== servingBucket || !env.bucket)
      return json({ error: "staging_only" }, 503);
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const path = new URL(request.url).pathname;
    const hash = /^\/api\/forecast\/bytes\/([0-9a-f]{64})$/.exec(path)?.[1];
    if (path !== "/api/forecast" && path !== "/api/forecast/version" && path !== "/api/forecast/release" && !hash)
      return json({ error: "not_found" }, 404);
    try {
      const key = request.headers.get("CF-Connecting-IP");
      if (!key) return json({ error: "rate_limited" }, 429);
      const { success } = await env.rateLimiter.limit({ key });
      if (success === false) return json({ error: "rate_limited" }, 429);
      if (success !== true) unavailable();
      const head = env.releases.head();
      if (cached?.generation !== head.generation) cached = env.releases.current();
      const { pointer, authorization, contentHash, reader, assets } = cached;
      if (path === "/api/forecast/version") return json({ pointer, remainingMs: head.remainingMs });
      if (path === "/api/forecast/release") return json({
        schema: "staging-release-v1", ...head, reader, assets, contentHash, pointer,
      });
      if (hash && hash !== contentHash) unavailable();
      const { bytes, candidate } = await readArtifact(env, contentHash);
      const { generation, remainingMs } = env.releases.head();
      if (generation !== head.generation) unavailable();
      return hash ? new Response(bytes, { headers: {
        "Content-Type": "application/json", "Cache-Control": "public, max-age=31536000, immutable",
      } }) : json({ pointer, artifact: { authorization, candidate }, remainingMs });
    } catch {
      return json({ error: "forecast_unavailable" }, 503);
    }
  };
}
