import { parentPort } from "node:worker_threads";
import { isSqliteError, openHandedFolder, trySharedLock, type DaySettings, type HandedFolder, type HomeFolder, type LevelName, type PlaceholderTable, type Wanted } from "@lifestreamprotocol/core";
import { callsLock, ledgerFileOf, openLedger, type Ledger, type NewOutbound, type TablePart, type V2CommitInput, type V2CommitResult } from "@lifestreamprotocol/model";
import { beginIn, endIn, personIn, writes, type CallBegin, type CallEnd, type PersonWriting } from "./access-ledger.js";
import { errorText } from "./job-error.js";
import { notNow, notNowRefusal, Refusal, RETRY_S, UNWRITABLE } from "./refusal.js";

export type V2FinalizePlaceholders = {
  readonly read: TablePart;
  readonly answered: PlaceholderTable;
};

export type V2FinalizeResult = V2CommitResult | { readonly dropped: true };

class Rollback {
  constructor(readonly result: V2FinalizeResult) {}
}

export interface WriterInit {
  root: string;
  machine: string;
  handed: HandedFolder;
  quiet: string;
}

export type Writing =
  | { epoch: true }
  | { level: { scope: string; start: LevelName | null; pick?: LevelName } }
  | { person: PersonWriting }
  | { part: { scope: string; wanted: Wanted } }
  | { save: { read: TablePart; answered: PlaceholderTable; outbound?: NewOutbound; end?: CallEnd } }
  | { begin: CallBegin }
  | { end: CallEnd }
  | { outbound: NewOutbound }
  | { list: { from: string; to: string; receiver?: string; before?: number; day: DaySettings } }
  | { carried: { record: { source: string; kind: string; key: string }; day: DaySettings } }
  | { asked: { item: { family: string; item: string }; day: DaySettings } }
  | { row: { seq: number; day: DaySettings } }
  | { v2Access: { reader: string } }
  | { v2LoadScope: { scope: string } }
  | { v2LookupHandles: { scope: string; handles: readonly string[] } }
  | { v2LookupTargets: { scope: string; targetKeys: readonly string[] } }
  | { v2CommitHandles: V2CommitInput }
  | { v2Finalize: { commit: V2CommitInput; placeholders?: V2FinalizePlaceholders; outbound?: NewOutbound; end?: CallEnd } }
  | { v2PruneHandles: { nowMs: number } };

export type ToWriter = { attach: WriterInit } | { detach: true } | { id: number; writing: Writing };
export type FromWriter = { id: number } & (
  | { value: unknown }
  | { refusal: { status: number; code: string; message: string; retryAfter?: number }; cause?: string }
  | { error: string }
);

const port = parentPort!;
let folder: HomeFolder | null = null;
let path = "";
let quiet = "";
let ledger: Ledger | null = null;

function opened(): Ledger {
  ledger ??= openLedger(folder!, { mode: "write" });
  return ledger;
}

function writing<T>(work: (ledger: Ledger) => T): T {
  const lock = trySharedLock(callsLock(path)) ?? notNow("busy", quiet);
  try {
    return work(opened());
  } finally {
    lock.release();
  }
}

function run(asked: Writing): unknown {
  if ("epoch" in asked) return opened().placeholders.epoch();
  if ("level" in asked) {
    const { scope, start, pick } = asked.level;
    const kept = opened().placeholders.keptLevel(scope);
    if (pick === undefined ? kept !== null || start === null : pick === kept) return kept;
    return writing((ledger) => ledger.placeholders.keepLevel(scope, pick ?? start!, pick === undefined));
  }
  if ("person" in asked) {
    return writes(asked.person) ? writing((ledger) => personIn(ledger, asked.person)) : personIn(opened(), asked.person);
  }
  if ("part" in asked) return opened().placeholders.part(asked.part.scope, asked.part.wanted);
  if ("save" in asked) {
    const { read, answered, outbound, end } = asked.save;
    return writing((ledger) => ledger.together(() => {
      const saved = ledger.placeholders.save(read, answered, outbound);
      if ("saved" in saved && end !== undefined) endIn(ledger, end);
      return saved;
    }));
  }
  if ("begin" in asked) return writing((ledger) => beginIn(ledger, asked.begin));
  if ("end" in asked) return writing((ledger) => endIn(ledger, asked.end));
  if ("outbound" in asked) return writing((ledger) => ledger.outbound.write(asked.outbound));
  if ("list" in asked) return opened().outbound.list(asked.list);
  if ("carried" in asked) return opened().outbound.carried(asked.carried.record, asked.carried.day);
  if ("asked" in asked) return opened().outbound.asked(asked.asked.item, asked.asked.day);
  if ("v2Access" in asked) {
    const db = opened();
    return db.access.moved() === null ? { moved: false } : { moved: true, access: db.access.get(asked.v2Access.reader) };
  }
  if ("v2LoadScope" in asked) return opened().v2Handles.loadScope(asked.v2LoadScope.scope);
  if ("v2LookupHandles" in asked) return opened().v2Handles.lookupByHandles(asked.v2LookupHandles.scope, asked.v2LookupHandles.handles);
  if ("v2LookupTargets" in asked) return opened().v2Handles.lookupByTargets(asked.v2LookupTargets.scope, asked.v2LookupTargets.targetKeys);
  if ("v2CommitHandles" in asked) return writing((ledger) => ledger.v2Handles.commitBatch(asked.v2CommitHandles));
  if ("v2Finalize" in asked) {
    const { commit, placeholders, outbound, end } = asked.v2Finalize;
    return writing((ledger): V2FinalizeResult => {
      try {
        return ledger.together((): V2FinalizeResult => {
          const { epoch, erasing } = ledger.placeholders.epoch();
          if (erasing) return { erasing: true };
          if (epoch !== commit.readEpoch) return { staleEpoch: true };
          if (placeholders !== undefined) {
            const saved = ledger.placeholders.save(placeholders.read, placeholders.answered);
            if ("erased" in saved) return { erasing: true };
            if ("dropped" in saved) return { dropped: true };
            if ("stale" in saved) {
              throw new Error(`${placeholders.read.table.scope}: the table was written since the call read its part, under its turn`);
            }
          }
          const res = ledger.v2Handles.commitBatch(commit);
          if (!("committed" in res)) {
            throw new Rollback(res);
          }
          if (outbound !== undefined) ledger.outbound.write(outbound);
          if (end !== undefined) endIn(ledger, end);
          return res;
        });
      } catch (error) {
        if (error instanceof Rollback) return error.result;
        throw error;
      }
    });
  }
  if ("v2PruneHandles" in asked) return writing((ledger) => ledger.v2Handles.prune(asked.v2PruneHandles.nowMs));
  return opened().outbound.row(asked.row.seq, asked.row.day) ?? null;
}

port.on("message", (message: ToWriter) => {
  if ("attach" in message) {
    try { ledger?.close(); } catch {}
    ledger = null;
    folder = openHandedFolder(message.attach.handed);
    path = ledgerFileOf(message.attach.root);
    quiet = message.attach.quiet;
    port.postMessage({ up: true });
    return;
  }
  if ("detach" in message) {
    try { ledger?.close(); } catch {}
    ledger = null;
    folder = null;
    path = "";
    quiet = "";
    port.postMessage({ detached: true });
    return;
  }
  const { id, writing: asked } = message;
  let answer: FromWriter;
  try {
    answer = { id, value: run(asked) };
  } catch (error) {
    let refusal: Refusal | null = error instanceof Refusal ? error : null;
    let cause: string | undefined;
    if (refusal === null && error instanceof RangeError) refusal = new Refusal(422, "BAD_REQUEST", error.message);
    if (refusal === null && (isSqliteError(error) || ledger === null || typeof (error as { code?: unknown }).code === "string")) {
      try { ledger?.close(); } catch {}
      ledger = null;
      refusal = notNowRefusal("busy", UNWRITABLE, RETRY_S);
      cause = errorText(error);
    }
    answer = refusal === null
      ? { id, error: errorText(error) }
      : { id, refusal: { status: refusal.status, code: refusal.code, message: refusal.words, ...(refusal.retryAfter === undefined ? {} : { retryAfter: refusal.retryAfter }) }, ...(cause === undefined ? {} : { cause }) };
  }
  port.postMessage(answer);
});
