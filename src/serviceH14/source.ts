import { CertifiedLimit, reserveTargetPayload } from "../certified/budget";
import type { WasmKernel } from "../certified/wasmBackend";
import { assertJointSourceModelBinding, certifyJointSourcePlan } from "./sourcePlan";
import type { JointSource, JointSourceEvent, JointSourcePlan, UnitMass } from "./types";
import { validate } from "../certified/validation";
import type { CertifiedForecastIdentity } from "../../shared/certifiedForecastIdentity";
import type { ServiceH14SessionCache } from "./admission";

type Exports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  certified_input(length: number): number;
  certified_output_ptr(): number;
  certified_output_len(): number;
  certified_joint_version(): number;
  certified_joint_begin(): number;
  certified_joint_next(): number;
};
function assertJointExports(exports: WebAssembly.Exports): asserts exports is Exports {
  if (!(exports["memory"] instanceof WebAssembly.Memory) ||
    ["certified_input", "certified_output_ptr", "certified_output_len",
      "certified_joint_version", "certified_joint_begin", "certified_joint_next"]
      .some((name) => typeof exports[name] !== "function"))
    throw new Error("joint_source_stream_contract");
}
const NONE = 0xffffffff;
const MAX_CHUNK = 24 + 32 * 20 + 4096;
const ROW_WORKSPACE = 32 * 256;
const CHUNK_WORKSPACE = MAX_CHUNK + 4096 * 16;
const LIMITS: Readonly<Record<string, true>> = {
  request_budget_exhausted: true, joint_source_work_limit: true, joint_source_memory_limit: true,
  joint_source_integer_limit: true, managed_payload_ceiling: true, certified_supply_support_limit: true, exact_support_limit: true,
};
const ERRORS: Readonly<Record<string, true>> = {
  joint_source_contract: true, joint_source_lifecycle: true, certified_law_raw_pieces_invalid: true,
};
export function isJointSourceLimitReason(reason: string): boolean {
  return Object.hasOwn(LIMITS, reason);
}
export const EARLY_DECISION_REASON = "decision_certified";
/** Only orderly stops can authenticate a committed prefix; traps cannot. */
export function isCertifiedPrefixStop(reason:string|null):boolean {
  return reason!==null && (reason===EARLY_DECISION_REASON || isJointSourceLimitReason(reason) ||
    /^(rust_heap_payload_ceiling|wasm_linear_memory_ceiling|exact_memo_limit|response_payload_ceiling)$/.test(reason));
}
function contract(): never { throw new Error("joint_source_stream_contract"); }

/** Row scratch is borrowed only for the synchronous consumer callback. No
 * WASM-backed view survives the callback boundary. */
export function openJointSource(kernel: WasmKernel, plan: JointSourcePlan, identity?:CertifiedForecastIdentity, cache?:ServiceH14SessionCache): JointSource {
  assertJointSourceModelBinding(plan, kernel.getPreparedSourceInput(), kernel.budget);
  const priors=validate(kernel.getPreparedSourceInput(), () => kernel.budget.checkNumerical());
  const cacheable=identity&&cache&&plan.hostPerformedWork===0;
  if(cacheable)cache.restoreSpectral(identity,plan,kernel.budget.checkNumerical);
  certifyJointSourcePlan(plan, priors, kernel.budget);
  if(cacheable)cache.rememberSpectral(identity,plan);
  let started = false, disposed = false, reading = false, done = false;
  let phase: "init" | "date" | "mixture" | "rows" | "end" | "ack" | "done" = "init";
  let day = 1, lastAcked = 0, expectedRows = 0, seenRows = 0;
  reserveTargetPayload(kernel.budget, ROW_WORKSPACE);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const rowScratch = Array.from({length:32},():{units:[number,number,number];mass:number}=>({units:[0,0,0],mass:0}));
  const decoded:UnitMass[]=[];

  function decode(view: DataView, status: number): JointSourceEvent {
    if (view.byteLength < 24 || view.getUint32(0, true) !== 0x3253514a) contract();
    const kind = view.getUint32(4, true), d = view.getUint32(8, true), c = view.getUint32(12, true);
    const rows = view.getUint32(16, true), metadataBytes = view.getUint32(20, true);
    if (rows > 32 || metadataBytes > 4096 || 24 + rows * 20 + metadataBytes !== view.byteLength ||
      (kind !== 3 && rows !== 0) || (status!==0 && status!==1 && status!==2)) contract();
    let metadata: unknown = null;
    if (metadataBytes) {
      try { metadata = JSON.parse(decoder.decode(new Uint8Array(view.buffer,view.byteOffset+24+rows*20,metadataBytes))); }
      catch { contract(); }
    }
    if (kind === 7) {
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
        Object.keys(metadata).length !== 2 || !Object.hasOwn(metadata, "reason") || !Object.hasOwn(metadata, "lastAckedDay")) contract();
      const reason: unknown = Reflect.get(metadata, "reason"), ack: unknown = Reflect.get(metadata, "lastAckedDay");
      if (typeof reason !== "string" || ack !== lastAcked || d !== lastAcked || c !== NONE ||
        !(status === 1 ? isJointSourceLimitReason(reason) : status === 2 && Object.hasOwn(ERRORS, reason))) contract();
      done = true;
      return { kind: "error", reason, lastAckedDay: lastAcked };
    }
    if (status !== 0 || (kind !== 2 && metadataBytes !== 0)) contract();
    if (kind === 0) {
      if (phase !== "init" || d !== 0 || c !== NONE) contract();
      phase = "date";
      return { kind: "init", streamKind: "prior-mixture" };
    }
    if (kind === 6) {
      if (phase !== "done" || d !== 14 || c !== NONE || lastAcked !== 14) contract();
      done = true;
      return { kind: "done" };
    }
    if (d !== day || day > 14) contract();
    if (kind === 1) {
      if (phase !== "date" || c !== NONE) contract();
      phase = "mixture";
      return { kind: "date_begin", day };
    }
    if (kind === 5) {
      if (phase !== "end" || c !== NONE) contract();
      phase = "ack";
      return { kind: "date_end", day };
    }
    if (c !== NONE) contract();
    const bounds = plan.dates[day];
    if (!bounds) contract();
    if (kind === 2) {
      if (phase !== "mixture" || !metadata || typeof metadata !== "object" || Array.isArray(metadata) ||
        Object.keys(metadata).length !== 1 || !Object.hasOwn(metadata, "rowCount")) contract();
      const count: unknown = Reflect.get(metadata, "rowCount");
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 1_000_000) contract();
      expectedRows = count;
      seenRows = 0;
      phase = "rows";
      return { kind: "mixture_begin", day, rowCount: count };
    }
    if (kind === 3) {
      if (phase !== "rows" || rows === 0 || seenRows + rows > expectedRows) contract();
      decoded.length=rows;
      for (let i = 0; i < rows; i++) {
        const offset = 24 + i * 20;
        const row=rowScratch[i]!, {units}=row;
        for(const k of [0,1,2] as const){
          const u=view.getUint32(offset+4*k,true);
          if(u<bounds.minUnits[k]||u>bounds.maxUnits[k])contract();
          units[k]=u;
        }
        const mass = view.getFloat64(offset + 12, true);
        if (!Number.isFinite(mass) || mass <= 0 || mass > 1) contract();
        row.mass=mass;decoded[i]=row;
      }
      seenRows += rows;
      return { kind: "rows", day, rows: decoded };
    }
    if (kind === 4) {
      if (phase !== "rows" || seenRows !== expectedRows) contract();
      phase = "end";
      return { kind: "mixture_end", day };
    }
    return contract();
  }

  return {
    read(consume) {
      if (disposed || reading) contract();
      if (done) return "done";
      if (phase === "ack") contract();
      reading = true;
      let inputWorkspace = 0;
      try {
        kernel.budget.reserve(CHUNK_WORKSPACE);
        kernel.budget.check();
        // Identities, projection and independently certified windows/errors;
        // never producer-supplied evaluated probability laws.
        const command = started ? null : JSON.stringify({ algorithm: plan.algorithm, sourceIdentity: plan.sourceIdentity,
          sourceKey: plan.sourceKey, projectionKey: plan.projectionKey, sid: plan.sid, stock: plan.stock,
          windows: plan.dates.slice(1).map(date => date.window),
          sourceErrorBounds: plan.dates.slice(1).map(date => date.sourceL1Upper),
          hostPerformedWork: plan.hostPerformedWork });
        inputWorkspace = command === null ? 0 : command.length * 5 + 256;
        kernel.budget.reserve(inputWorkspace);
        const event = kernel.withBinaryRequest((raw) => {
          assertJointExports(raw);
          const exports = raw;
          if (exports.certified_joint_version() !== 2) contract();
          let status: number;
          if (command !== null) {
            const input = new TextEncoder().encode(command);
            if (input.length > 4096) contract();
            const pointer = exports.certified_input(input.length);
            if (!pointer) throw new CertifiedLimit("managed_payload_ceiling");
            new Uint8Array(exports.memory.buffer, pointer, input.length).set(input);
            status = exports.certified_joint_begin();
            started = true;
          } else status = exports.certified_joint_next();
          const length = exports.certified_output_len(), pointer = exports.certified_output_ptr();
          if (!Number.isInteger(length) || length < 24 || length > MAX_CHUNK || !Number.isInteger(pointer) ||
            pointer < 0 || pointer + length > exports.memory.buffer.byteLength) contract();
          return decode(new DataView(exports.memory.buffer, pointer, length), status);
        });
        consume(event);
        return "event";
      } finally {
        kernel.budget.release(inputWorkspace);
        kernel.budget.release(CHUNK_WORKSPACE);
        reading = false;
      }
    },
    ackDate(value) {
      if (disposed || done || phase !== "ack" || value !== day) contract();
      const status = kernel.ackSourceDate(value);
      if (status === 1) throw new CertifiedLimit("request_budget_exhausted");
      if (status !== 0) contract();
      lastAcked = day;
      day++;
      phase = lastAcked === 14 ? "done" : "date";
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      // Cleanup only: no renewed clock and no source-owner/Engine teardown.
      try{kernel.cleanupSourcePart("joint");}
      finally{kernel.budget.release(ROW_WORKSPACE);}
    },
  };
}
