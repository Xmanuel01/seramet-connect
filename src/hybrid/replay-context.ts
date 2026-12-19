import {
  configureTransactionRecordIdNamespace,
  transactionRecordIdNamespace,
} from "@/lib/transaction-engine";

/**
 * Deterministic command execution for hybrid Phase 4 (docs/hybrid/phase-4/EVENT_ORDERING.md).
 *
 * A command a till committed offline is later replayed by the cloud through the same business
 * rules. For the replay to produce the same records, the parts of the shared rules that are not
 * functions of the command must be fixed for the duration of the rules:
 *
 * - the clock (`new Date()`, `Date.now()`): fixed to the instant the till committed the command,
 *   so business dates, due dates and drawer times are those of the sale, not of the upload;
 * - generated identifiers (`crypto.randomUUID()`): drawn from a sequence seeded by the command's
 *   own identifier, so a record the till created under a generated identifier has the same
 *   identifier in the cloud and later commands that name it resolve to the same record;
 * - the record identifier namespace of the installation (ORD-<NS>-00001).
 *
 * The business rules (`applyServerMutation`) are synchronous. The context is installed and
 * removed around that synchronous call only, so no other request served by the same isolate can
 * observe it: JavaScript runs one synchronous section at a time. Calling this with an
 * asynchronous function is refused, because the context would leak across the await.
 */
export type ReplayContext = {
  /** ISO time the command was committed on the till; becomes "now" inside the rules. */
  clock: string;
  /** Seed for generated identifiers: the till's command identifier. */
  uuidSeed: string;
  /** Installation record namespace, when the command was committed by an installation. */
  recordNamespace?: string;
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** 32-bit FNV-1a, used only to turn the seed into PRNG state (not for security). */
function fnv1a(text: string, salt: number) {
  let hash = 0x811c9dc5 ^ salt;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** xoshiro128** seeded from the command identifier: a reproducible identifier stream. */
export function seededUuidFactory(seed: string) {
  let a = fnv1a(seed, 1);
  let b = fnv1a(seed, 2);
  let c = fnv1a(seed, 3);
  let d = fnv1a(seed, 4);
  if ((a | b | c | d) === 0) a = 1;
  const next = () => {
    const result = Math.imul(rotl(Math.imul(b, 5), 7), 9) >>> 0;
    const t = b << 9;
    c ^= a;
    d ^= b;
    b ^= c;
    a ^= d;
    c ^= t;
    d = rotl(d, 11);
    return result;
  };
  return (): `${string}-${string}-${string}-${string}-${string}` => {
    const bytes = new Uint8Array(16);
    for (let index = 0; index < 16; index += 4) {
      const word = next();
      bytes[index] = word & 0xff;
      bytes[index + 1] = (word >>> 8) & 0xff;
      bytes[index + 2] = (word >>> 16) & 0xff;
      bytes[index + 3] = (word >>> 24) & 0xff;
    }
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
}

function rotl(value: number, shift: number) {
  return (value << shift) | (value >>> (32 - shift));
}

let active = false;

export function assertReplayContext(context: ReplayContext) {
  if (!ISO.test(context.clock) || !Number.isFinite(Date.parse(context.clock)))
    throw new Error("Replay clock must be an ISO UTC instant");
  if (context.uuidSeed.length < 8 || context.uuidSeed.length > 200)
    throw new Error("Replay seed must be 8 to 200 characters");
}

/**
 * Runs `rules` with the clock, identifier stream and namespace of `context`, then restores the
 * process state exactly, also when `rules` throws.
 */
export function withReplayContext<T>(context: ReplayContext, rules: () => T): T {
  assertReplayContext(context);
  if (active) throw new Error("Replay contexts cannot be nested");
  const RealDate = globalThis.Date;
  const fixed = RealDate.parse(context.clock);
  class ReplayDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(fixed);
      else super(...(args as [string | number | Date]));
    }
    static override now() {
      return fixed;
    }
  }
  const cryptoObject = globalThis.crypto;
  const ownUuid = Object.getOwnPropertyDescriptor(cryptoObject, "randomUUID");
  const previousNamespace = transactionRecordIdNamespace();
  active = true;
  globalThis.Date = ReplayDate as DateConstructor;
  Object.defineProperty(cryptoObject, "randomUUID", {
    configurable: true,
    writable: true,
    value: seededUuidFactory(context.uuidSeed),
  });
  try {
    configureTransactionRecordIdNamespace(context.recordNamespace);
    const result = rules();
    if (result && typeof (result as { then?: unknown }).then === "function")
      throw new Error("Replay contexts only wrap synchronous business rules");
    return result;
  } finally {
    globalThis.Date = RealDate;
    if (ownUuid) Object.defineProperty(cryptoObject, "randomUUID", ownUuid);
    else delete (cryptoObject as { randomUUID?: unknown }).randomUUID;
    configureTransactionRecordIdNamespace(previousNamespace);
    active = false;
  }
}
