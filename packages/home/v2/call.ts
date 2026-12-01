import {
  isObject,
  type Counts,
  type DaySettings,
  type Json,
  type JsonObject,
  type Level,
  type PlaceholderTable,
} from "@lifestreamprotocol/core";
import type {
  NewOutbound,
  TablePart,
  V2HandleEntry,
  Withheld,
} from "@lifestreamprotocol/model";
import {
  categoryOf,
  compile,
  sealsAny,
  type Sealed,
} from "@lifestreamprotocol/privacy";
import { ASK_READER, noAccess } from "../access.js";
import { parsedOr, type CallEnd } from "../access-ledger.js";
import type { EditorAccount } from "../access-edit.js";
import type { WithheldBy } from "../call.js";
import type { HiddenReader } from "../principals.js";
import type { Timed } from "../reader.js";
import type { Readers } from "../readers.js";
import type { Held } from "../reads.js";
import { refuse, Refusal, starting } from "../refusal.js";
import type { Retrieval } from "../settings.js";
import type { Settling } from "../settled.js";
import type { V2FinalizePlaceholders, Writer } from "../writers.js";
import {
  COLLECTION_CATALOG,
  coerceSelfHandle,
  extractRawFilter,
  HANDLE_RE,
  isV2Error,
  parseCountRequest,
  parseReadRequest,
  parseResolveRequest,
  parseSearchRequest,
  SIZING_KEYS,
  V2Error,
  v2Error,
  validateCursorEcho,
  type CursorEchoKind,
  type ParsedCountRequest,
  type ParsedReadRequest,
  type ParsedResolveRequest,
  type ParsedSearchRequest,
} from "./contract.js";
import type {
  SerializedReadImage,
  SerializedV2Error,
  V2CallerKind,
  V2CursorSlot,
  V2Draft,
  V2ReaderPayload,
  V2ReaderTelemetry,
  V2RefSlot,
  V2ToolName,
  V2WireData,
} from "./draft.js";
import type { V2SealInput } from "./gate.js";
import {
  V2CursorBook,
  V2HandleBook,
  type V2CursorTool,
  type V2HandlesBackend,
} from "./handles.js";
import {
  buildCategoryMap,
  mintAmbiguousCandidates,
  mintDraft,
} from "./mint.js";
import type { ReadCursorState } from "./read.js";
import {
  executeV2OnReader,
  serializeV2Error,
  type V2PreEmbedded,
  type V2ReaderAsk,
  type V2ReaderDeps,
  type V2SerializedSeal,
} from "./reader.js";
import {
  renderCatalog,
  renderV2Error,
  type V2ResolveData,
} from "./render.js";
import {
  embedWithSoftDeadline,
  QueryEmbedCache,
} from "./search.js";
import { stripForEmbedding } from "./tokens.js";

export {
  executeV2OnReader,
  type SerializedReadImage,
  type SerializedV2Error,
  type V2CallerKind,
  type V2CursorSlot,
  type V2Draft,
  type V2PreEmbedded,
  type V2ReaderAsk,
  type V2ReaderDeps,
  type V2ReaderPayload,
  type V2ReaderTelemetry,
  type V2RefSlot,
  type V2SerializedSeal,
  type V2ToolName,
  type V2WireData,
};

export const V2_CATALOG_ROUTE = "/v2/catalog";
export const V2_RESOLVE_ROUTE = "/v2/resolve";
export const V2_SEARCH_ROUTE = "/v2/search";
export const V2_COUNT_ROUTE = "/v2/count";
export const V2_READ_ROUTE = "/v2/read";
export const V2_TOOL_ROUTES = [
  V2_RESOLVE_ROUTE,
  V2_SEARCH_ROUTE,
  V2_COUNT_ROUTE,
  V2_READ_ROUTE,
] as const;

export type V2ToolRoute = (typeof V2_TOOL_ROUTES)[number];

const ROUTE_TO_TOOL: Readonly<Record<V2ToolRoute, V2ToolName>> = {
  "/v2/resolve": "resolve",
  "/v2/search": "search",
  "/v2/count": "count",
  "/v2/read": "read",
};

const PRUNE_INTERVAL_MS = 24 * 3_600_000;
const RESOLVE_SETTLE_MS = 500;
const EMBED_SOFT_DEADLINE_MS = 100;
const STATIC_ERROR_CODES: ReadonlySet<string> = new Set([
  "NOT_NOW",
  "CURSOR_EXPIRED",
  "HIDE_NOT_READY",
  "THROUGH_SERVER",
  "PRINCIPAL_SCOPE",
  "ACCESS_REVOKED",
  "INDEX_BUILDING",
  "PARSE_ERROR",
]);

export interface V2PrivacyContext {
  readonly scope: string;
  readonly level: Level;
  readonly reader: HiddenReader;
  readonly epoch: number;
  readonly receiver: string | null;
  readonly route: string | null;
  readonly callId?: string;
  readonly shown?: readonly string[];
  readonly notSearched?: readonly string[];
  readonly writtenQuery?: string;
  readonly writtenQueries?: readonly string[];
}

export interface V2WayInResult {
  readonly args: JsonObject;
  readonly sealed: V2SealInput | null;
  readonly notSearched?: readonly string[];
  readonly writtenQuery?: string;
  readonly writtenQueries?: readonly string[];
}

export interface V2WayOutResult<TData extends V2WireData = V2WireData> {
  readonly draft: V2Draft<TData>;
  readonly counts?: Counts;
  readonly detector?: string | null;
  readonly pictures?: number;
  readonly placeholderSave?: { readonly part: TablePart; readonly table: PlaceholderTable };
}

export interface V2PrivacySeam {
  wayIn(
    ctx: V2PrivacyContext,
    tool: V2ToolName,
    rawArgs: JsonObject,
  ): Promise<V2WayInResult | "retry">;
  wayOut<TData extends V2WireData = V2WireData>(
    ctx: V2PrivacyContext,
    tool: V2ToolName,
    draft: V2Draft<TData>,
  ): Promise<V2WayOutResult<TData> | "retry">;
  wayOutError(
    ctx: V2PrivacyContext,
    tool: V2ToolName,
    error: SerializedV2Error,
  ): Promise<SerializedV2Error | "retry">;
  sealForReader?(reader: HiddenReader): Promise<V2SealInput | null>;
}

export interface V2Telemetry {
  readonly caller: V2CallerKind;
  readonly status: number;
  readonly errorCode?: string;
  readonly queuedMs: number;
  readonly timed: Timed | null;
  readonly embedMs?: number;
  readonly embedCached?: boolean;
  readonly vecMs?: number;
  readonly respChars: number;
  readonly imagesReturned: number;
  readonly itemsReturned: number;
  readonly capped: boolean;
  readonly scannedFrom?: string;
}

export interface V2HttpOutcome {
  readonly status: number;
  readonly body: JsonObject;
  readonly retryAfter?: number;
  readonly telemetry: V2Telemetry;
}

export interface V2CoordinatorOptions {
  readonly writer: Pick<
    Writer,
    | "epoch"
    | "begin"
    | "end"
    | "v2Access"
    | "v2LoadScope"
    | "v2LookupHandles"
    | "v2LookupTargets"
    | "v2CommitHandles"
    | "v2Finalize"
    | "v2PruneHandles"
  >;
  readonly readers: Readers;
  readonly settling: Settling;
  readonly machine: string;
  readonly day: () => DaySettings;
  readonly retrieval: () => Retrieval;
  readonly clock: () => number;
  readonly existing: () => Promise<readonly EditorAccount[]>;
  readonly leavesOf: (model: string) => Promise<string | null | undefined>;
  readonly heldMeta: () => Omit<Held, "photos" | "typed" | "meaning">;
  readonly embedQuery?: (text: string, signal?: AbortSignal) => Promise<{ readonly model: string; readonly vector: Float32Array | readonly number[] } | null>;
  readonly embedModel?: () => string | null;
  readonly privacyFilter?: V2PrivacySeam;
  readonly embedDeadlineMs?: number;
  readonly resolveSettleMs?: number;
}

export interface V2Coordinator {
  handleTool(
    reader: HiddenReader,
    route: V2ToolRoute,
    rawBody: unknown,
    options: { readonly initialize?: boolean; readonly signal: AbortSignal },
  ): Promise<V2HttpOutcome>;
  handleCatalog(
    reader: HiddenReader,
    options: { readonly signal: AbortSignal; readonly to?: string },
  ): Promise<V2HttpOutcome>;
}

interface PendingFinalize {
  readonly placeholders?: V2FinalizePlaceholders;
  readonly outbound?: NewOutbound;
  readonly end?: CallEnd;
}

interface CursorMeta {
  readonly writtenFilter: Record<string, unknown>;
  readonly effectiveFilter: Record<string, unknown>;
  readonly writtenQuery?: string;
  readonly writtenQueries?: readonly string[];
  readonly notSearched?: readonly string[];
}

function deserializeV2Error(raw: SerializedV2Error): V2Error {
  return new V2Error(raw.code, raw.message, {
    ...raw.details,
    ...(raw.retryAfter === undefined ? {} : { retry_after: raw.retryAfter }),
  });
}

function serializeSeal(sealed: V2SealInput): V2SerializedSeal {
  if ("except" in sealed) {
    return {
      except: [...sealed.except],
      ...(sealed.ownerId === undefined ? {} : { ownerId: sealed.ownerId }),
    };
  }
  return {
    people: [...sealed.people],
    ...(sealed.handles === undefined ? {} : { handles: [...sealed.handles] }),
  };
}

function sealFromHidden(sealed: Sealed): V2SerializedSeal {
  return "except" in sealed
    ? { except: [...sealed.except] }
    : { people: [...sealed.people], ...(sealed.handles.length === 0 ? {} : { handles: [...sealed.handles] }) };
}

function generationOfRevision(revision: string): string {
  const idx = revision.indexOf(":");
  return idx === -1 ? revision : revision.slice(0, idx);
}

function unwrapArgsObject(
  rawBody: unknown,
  tool: V2ToolName,
  isChat: boolean,
): { readonly args: JsonObject; readonly to?: unknown; readonly shown?: readonly string[] } {
  if (!isObject(rawBody)) {
    v2Error("INVALID_ARGUMENT", `${tool} request body must be a JSON object`);
  }
  const shown = isChat && Array.isArray(rawBody.shown)
    ? rawBody.shown.filter((s): s is string => typeof s === "string")
    : undefined;
  if (Object.hasOwn(rawBody, "args") && isObject(rawBody.args)) {
    return {
      args: rawBody.args as JsonObject,
      ...(Object.hasOwn(rawBody, "to") ? { to: rawBody.to } : {}),
      ...(shown === undefined ? {} : { shown }),
    };
  }
  if (isChat && (Object.hasOwn(rawBody, "to") || shown !== undefined)) {
    const { to, shown: _shown, ...rest } = rawBody as Record<string, unknown>;
    return {
      args: rest as JsonObject,
      ...(Object.hasOwn(rawBody, "to") ? { to } : {}),
      ...(shown === undefined ? {} : { shown }),
    };
  }
  return { args: rawBody as JsonObject };
}

function collectReferencedHandles(tool: V2ToolName, req: unknown, cursorState: unknown, cursorTargetId?: string): string[] {
  const handles = new Set<string>();
  const maybeAdd = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const coerced = coerceSelfHandle(raw.trim());
    if (coerced === "p0") return;
    if (HANDLE_RE.test(coerced)) handles.add(coerced);
  };

  if (tool === "resolve") {
    const r = req as ParsedResolveRequest;
    for (const id of r.ids ?? []) maybeAdd(id);
  } else if (tool === "search") {
    const r = req as ParsedSearchRequest;
    for (const p of r.people ?? []) maybeAdd(p);
    maybeAdd(r.thread);
    maybeAdd(r.place);
  } else if (tool === "count") {
    const r = req as ParsedCountRequest;
    for (const p of r.people ?? []) maybeAdd(p);
    maybeAdd(r.thread);
    maybeAdd(r.place);
  } else {
    const r = req as ParsedReadRequest;
    if (r.target.kind === "ids") {
      for (const id of r.target.ids) maybeAdd(id);
    } else if (r.target.kind === "thread") {
      maybeAdd(r.target.thread);
    }
    for (const p of r.people ?? []) maybeAdd(p);
    maybeAdd(r.place);
    maybeAdd(cursorTargetId);
    const cs = cursorState as ReadCursorState | undefined;
    if (cs !== undefined) {
      if (cs.kind === "full_slice") {
        maybeAdd(cs.targetHandle);
        for (const h of cs.remainingHandles ?? []) maybeAdd(h);
        for (const h of cs.pendingImageHandles ?? []) maybeAdd(h);
      } else if (cs.kind === "images_page") {
        maybeAdd(cs.targetHandle);
        for (const h of cs.ids ?? []) maybeAdd(h);
      } else if (cs.kind === "group_items") {
        maybeAdd(cs.handle);
        for (const h of cs.remainingHandles ?? []) maybeAdd(h);
      }
    }
  }
  return [...handles];
}

function withheldArrayOf(by: WithheldBy | undefined, least: boolean): Withheld[] {
  if (by === undefined) return [];
  return Object.entries(by)
    .filter(([, n]) => n !== undefined && n > 0)
    .map(([line, n]) => ({ line, n: n!, least }));
}

export function openV2Coordinator(options: V2CoordinatorOptions): V2Coordinator {
  const { writer, readers, settling, day, clock, existing, leavesOf, heldMeta } = options;
  const embedDeadlineMs = options.embedDeadlineMs ?? EMBED_SOFT_DEADLINE_MS;
  const resolveSettleMs = options.resolveSettleMs ?? RESOLVE_SETTLE_MS;

  const backend: V2HandlesBackend<PendingFinalize> = {
    loadScope: (scope) => writer.v2LoadScope(scope),
    lookupByHandles: (scope, handles) => writer.v2LookupHandles(scope, handles),
    lookupByTargets: (scope, targetKeys) => writer.v2LookupTargets(scope, targetKeys),
    commitBatch: async (input, finalize) => {
      if (finalize !== undefined) {
        const res = await writer.v2Finalize({
          commit: input,
          ...(finalize.placeholders === undefined ? {} : { placeholders: finalize.placeholders }),
          ...(finalize.outbound === undefined ? {} : { outbound: finalize.outbound }),
          ...(finalize.end === undefined ? {} : { end: finalize.end }),
        });
        if ("dropped" in res) {
          refuse(410, "TABLE_DROPPED", "This agent's access was removed: its placeholders are gone");
        }
        return res;
      }
      return writer.v2CommitHandles(input);
    },
  };

  const handleBook = new V2HandleBook<PendingFinalize>(backend);
  const cursorBook = new V2CursorBook();
  const cursorMeta = new WeakMap<Record<string, unknown>, CursorMeta>();
  const embedCache = new QueryEmbedCache();
  const scopeLocks = new Map<string, Promise<void>>();
  let lastPruneMs = 0;

  const withScopeLock = async <T>(scope: string, fn: () => Promise<T>): Promise<T> => {
    const prior = scopeLocks.get(scope) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    const chain = prior.then(() => next);
    scopeLocks.set(scope, chain);
    await prior;
    try {
      return await fn();
    } finally {
      release();
      if (scopeLocks.get(scope) === chain) scopeLocks.delete(scope);
    }
  };

  const maybePrune = (nowMs: number): void => {
    if (nowMs - lastPruneMs < PRUNE_INTERVAL_MS) return;
    lastPruneMs = nowMs;
    void writer.v2PruneHandles(nowMs).catch(() => undefined);
  };

  const requireModelPrincipal = (reader: HiddenReader): {
    readonly caller: V2CallerKind;
    readonly scope: string;
    readonly callReader: string;
  } => {
    if (reader.agent === null && reader.turn === undefined) {
      refuse(403, "PRINCIPAL_SCOPE", "A model reads these routes on an agent's pass or a turn's: the person reads them by GET");
    }
    if (reader.agent !== null) {
      return { caller: "mcp", scope: reader.agent.table, callReader: reader.pass };
    }
    return { caller: "chat", scope: reader.turn!.table, callReader: ASK_READER };
  };

  const dispatchReader = async (
    route: string,
    v2Ask: V2ReaderAsk,
    signal: AbortSignal,
  ): Promise<{ readonly payload: V2ReaderPayload; readonly epoch: number; readonly timed: Timed | null; readonly queuedMs: number }> => {
    const { reply, epoch, read } = await readers.ask(route, {
      computed: {
        ask: () => ({
          url: route,
          now_ms: clock(),
          gzip: false,
          reader: "model" as const,
          held: heldMeta(),
          v2: v2Ask,
        }),
      },
    }, signal);
    const bodyStr = typeof reply.body === "string" ? reply.body : Buffer.from(reply.body).toString("utf8");
    const payload = JSON.parse(bodyStr) as V2ReaderPayload;
    return {
      payload,
      epoch,
      timed: read?.timed ?? null,
      queuedMs: read?.queued_ms ?? 0,
    };
  };

  const dispatchResolveSettled = async (
    v2Ask: V2ReaderAsk,
    signal: AbortSignal,
  ): Promise<{ readonly payload: V2ReaderPayload; readonly epoch: number; readonly timed: Timed | null; readonly queuedMs: number }> => {
    let first = await dispatchReader(V2_RESOLVE_ROUTE, v2Ask, signal);
    if (first.payload.kind !== "draft" || first.payload.draft.counting !== true) {
      return first;
    }
    let rung = false;
    let ring: (() => void) | null = null;
    const woken = (): void => {
      if (ring !== null) {
        const fn = ring;
        ring = null;
        fn();
      } else {
        rung = true;
      }
    };
    const nextEvent = (): Promise<void> => new Promise<void>((resolve) => {
      if (rung) {
        rung = false;
        resolve();
      } else {
        ring = resolve;
      }
    });
    const OVER = Symbol("over");
    let endTimer = (): void => undefined;
    const over = new Promise<typeof OVER>((resolve) => {
      if (settling.bound !== undefined) {
        endTimer = settling.bound(() => resolve(OVER));
      } else {
        const t = setTimeout(() => resolve(OVER), resolveSettleMs);
        t.unref?.();
        endTimer = () => clearTimeout(t);
      }
    });
    const watching = settling.feed.watch(["people", "places"], woken);
    try {
      const unwatch = await Promise.race([watching, over]);
      if (unwatch !== OVER && unwatch !== null) {
        const waited = await Promise.race([nextEvent(), over]);
        if (waited !== OVER) {
          const again = await dispatchReader(V2_RESOLVE_ROUTE, v2Ask, signal);
          if (again.payload.kind === "draft" && again.payload.draft.counting !== true) {
            return again;
          }
          first = again;
        }
      }
    } finally {
      endTimer();
      void watching.then((u) => u?.());
    }
    if (first.payload.kind === "draft" && first.payload.draft.counting === true) {
      const resolveData = first.payload.draft.data as V2ResolveData;
      return {
        ...first,
        payload: {
          ...first.payload,
          draft: {
            ...first.payload.draft,
            data: { ...resolveData, updating: true },
          },
        },
      };
    }
    return first;
  };

  const preEmbedSearch = async (query: string | undefined, order: string, signal: AbortSignal): Promise<V2PreEmbedded | undefined> => {
    if (query === undefined || query.trim() === "" || order !== "relevance" || options.embedQuery === undefined) {
      return undefined;
    }
    const stripped = stripForEmbedding(query);
    if (stripped === "") return undefined;
    const model = options.embedModel?.() ?? "default";
    const t0 = performance.now();
    const cached = embedCache.get(model, stripped);
    if (cached !== undefined) {
      return {
        vector: Array.from(cached),
        model,
        embedMs: Math.round(performance.now() - t0),
        embedCached: true,
        semanticStatus: "used",
      };
    }
    let usedModel = model;
    const embedded = await embedWithSoftDeadline(
      async (text, abortSig) => {
        const combined = AbortSignal.any(abortSig === undefined ? [signal] : [signal, abortSig]);
        const res = await options.embedQuery!(text, combined);
        if (res === null) return null;
        usedModel = res.model;
        return res.vector;
      },
      stripped,
      embedDeadlineMs,
    );
    const embedMs = Math.round(performance.now() - t0);
    if (embedded.vector !== null) {
      embedCache.set(usedModel, stripped, embedded.vector);
      return {
        vector: Array.from(embedded.vector),
        model: usedModel,
        embedMs,
        embedCached: false,
        semanticStatus: "used",
      };
    }
    return {
      vector: null,
      model: usedModel,
      embedMs,
      embedCached: false,
      semanticStatus: "unavailable",
    };
  };

  return {
    async handleCatalog(reader, { signal, to }) {
      const { caller, callReader } = requireModelPrincipal(reader);
      const nowMs = clock();
      const heldAccess = await writer.v2Access(callReader);
      if (!heldAccess.moved) return starting();
      const access = heldAccess.access === undefined ? noAccess(callReader) : parsedOr(heldAccess.access.lines);

      let level: Level;
      if (reader.agent !== null) {
        level = access.hide;
      } else if (to !== undefined) {
        const leaves = await leavesOf(to);
        if (leaves === undefined) {
          const err = new V2Error("INVALID_ARGUMENT", `${to}: no connection lists this model`, { field: "to" });
          const text = renderV2Error(err);
          return {
            status: err.status,
            body: { ok: false, code: err.code, message: err.message, text, ...err.details } as unknown as JsonObject,
            telemetry: { caller, status: err.status, errorCode: err.code, queuedMs: 0, timed: null, respChars: text.length, imagesReturned: 0, itemsReturned: 0, capped: false },
          };
        }
        level = leaves === null ? "none" : reader.turn!.level;
      } else {
        level = reader.turn!.level;
      }

      const sealedPeople = sealsAny(reader.sealed) ? sealFromHidden(reader.sealed!) : undefined;
      const unhidden = level === "none" && sealedPeople === undefined;
      if (!unhidden && options.privacyFilter === undefined) {
        const err = new V2Error(
          "OUTSIDE_ACCESS",
          "Hidden and sealed access on /v2/* is not enabled yet.",
          { gate: "privacy" },
        );
        const text = renderV2Error(err);
        return {
          status: err.status,
          body: { ok: false, code: err.code, message: err.message, text, ...err.details } as unknown as JsonObject,
          telemetry: { caller, status: err.status, errorCode: err.code, queuedMs: 0, timed: null, respChars: text.length, imagesReturned: 0, itemsReturned: 0, capped: false },
        };
      }

      const gated = compile(access, nowMs, () => null) === null ? undefined : access;
      const { payload, timed, queuedMs } = await dispatchReader(V2_CATALOG_ROUTE, {
        tool: "catalog",
        caller,
        ...(gated === undefined ? {} : { access: gated }),
        ...(sealedPeople === undefined ? {} : { sealed: sealedPeople }),
      }, signal);

      if (payload.kind === "error") {
        const err = deserializeV2Error(payload.error);
        const text = renderV2Error(err);
        return {
          status: err.status,
          ...(err.retryAfter === undefined ? {} : { retryAfter: err.retryAfter }),
          body: { ok: false, code: err.code, message: err.message, text, ...err.details } as unknown as JsonObject,
          telemetry: { caller, status: err.status, errorCode: err.code, queuedMs, timed, respChars: text.length, imagesReturned: 0, itemsReturned: 0, capped: false },
        };
      }

      if (payload.kind !== "catalog") {
        throw new Error(`unexpected reader payload kind ${payload.kind} for catalog`);
      }

      const text = renderCatalog(payload.data);
      const collections = payload.collections.map((name) => ({
        name,
        family: COLLECTION_CATALOG[name].family,
        keys: COLLECTION_CATALOG[name].keys,
        measures: COLLECTION_CATALOG[name].measures,
      }));
      const data = { ...payload.data, collections, retrieval: options.retrieval() };
      return {
        status: 200,
        body: { ok: true, data: data as unknown as Json, text, images: [] },
        telemetry: {
          caller,
          status: 200,
          queuedMs,
          timed,
          respChars: text.length,
          imagesReturned: 0,
          itemsReturned: payload.telemetry.itemsReturned,
          capped: false,
        },
      };
    },

    async handleTool(reader, route, rawBody, { initialize = false, signal }) {
      const tool = ROUTE_TO_TOOL[route];
      const { caller, scope, callReader } = requireModelPrincipal(reader);
      const atMs = clock();
      const daySettings = day();
      let timed: Timed | null = null;
      let queuedMs = 0;
      let embedMs: number | undefined;
      let embedCached: boolean | undefined;
      let vecMs: number | undefined;
      let capped = false;
      let scannedFrom: string | undefined;

      let sentJson: Json = null;
      try {
        sentJson = JSON.parse(JSON.stringify(isObject(rawBody) && Object.hasOwn(rawBody, "args") ? rawBody.args : rawBody ?? null)) as Json;
      } catch {
        sentJson = null;
      }

      const existingAccounts = await existing();
      const categoryMap = buildCategoryMap(existingAccounts);
      const begun = await writer.begin({
        reader: callReader,
        tool,
        sent: sentJson,
        at_ms: atMs,
        initialize,
        existing: existingAccounts,
      });
      if ("moved" in begun) return starting();

      const callId = begun.id;
      const access = begun.access === undefined ? noAccess(callReader) : parsedOr(begun.access.lines);

      const endCall = async (end: Omit<CallEnd, "id" | "ms">): Promise<void> => {
        await writer.end({ id: callId, ms: Math.max(0, clock() - atMs), ...end }).catch(() => false);
      };

      let activePrivacyCtx: V2PrivacyContext | undefined;
      let wayInCompleted = false;

      const failOutcome = async (err: V2Error, withheldBy?: WithheldBy, alreadyFiltered = false): Promise<V2HttpOutcome> => {
        let finalErr = err;
        if (
          !alreadyFiltered
          && wayInCompleted
          && activePrivacyCtx !== undefined
          && options.privacyFilter !== undefined
          && !STATIC_ERROR_CODES.has(err.code)
        ) {
          const serialized = serializeV2Error(err);
          let errCtx = activePrivacyCtx;
          let filtered: SerializedV2Error | "retry" = "retry";
          try {
            for (let errTry = 0; errTry < 2; errTry++) {
              filtered = await withScopeLock(scope, async () =>
                await options.privacyFilter!.wayOutError(errCtx, tool, serialized),
              );
              if (filtered !== "retry") break;
              const nextEpoch = await writer.epoch();
              if (nextEpoch.erasing) break;
              errCtx = { ...errCtx, epoch: nextEpoch.epoch };
            }
            finalErr = filtered === "retry"
              ? new V2Error("NOT_NOW", "Lifestream is erasing something; retry shortly", { retry_after: 5 })
              : deserializeV2Error(filtered);
          } catch (filterErr) {
            await endCall({
              result: filterErr instanceof Refusal && filterErr.status < 500 ? "refused" : "failed",
              ...(filterErr instanceof Refusal
                ? { code: filterErr.code, words: filterErr.words }
                : { words: filterErr instanceof Error ? filterErr.message : String(filterErr) }),
              withheld: withheldArrayOf(withheldBy, false),
            });
            throw filterErr;
          }
        }
        const text = renderV2Error(finalErr);
        await endCall({
          result: finalErr.status >= 500 ? "failed" : "refused",
          code: finalErr.code,
          words: finalErr.message,
          withheld: withheldArrayOf(withheldBy, false),
        });
        return {
          status: finalErr.status,
          ...(finalErr.retryAfter === undefined ? {} : { retryAfter: finalErr.retryAfter }),
          body: { ok: false, code: finalErr.code, message: finalErr.message, text, ...finalErr.details } as unknown as JsonObject,
          telemetry: {
            caller,
            status: finalErr.status,
            errorCode: finalErr.code,
            queuedMs,
            timed,
            ...(embedMs === undefined ? {} : { embedMs }),
            ...(embedCached === undefined ? {} : { embedCached }),
            ...(vecMs === undefined ? {} : { vecMs }),
            respChars: text.length,
            imagesReturned: 0,
            itemsReturned: 0,
            capped,
            ...(scannedFrom === undefined ? {} : { scannedFrom }),
          },
        };
      };

      try {
        const isChat = reader.agent === null && reader.turn !== undefined;
        const { args: unwrappedArgs, to: rawTo, shown } = unwrapArgsObject(rawBody, tool, isChat);

        let receiver: string | null;
        let outboundRoute: string | null;
        let level: Level;

        if (reader.agent !== null) {
          receiver = reader.agent.name;
          outboundRoute = null;
          level = access.hide;
        } else {
          if (typeof rawTo !== "string" || rawTo === "") {
            v2Error("INVALID_ARGUMENT", "to is the id of the model Chat sends this to", { field: "to" });
          }
          const leaves = await leavesOf(rawTo);
          if (leaves === undefined) {
            v2Error("INVALID_ARGUMENT", `${rawTo}: no connection lists this model`, { field: "to" });
          }
          receiver = leaves;
          outboundRoute = rawTo;
          level = receiver === null ? "none" : reader.turn!.level;
        }

        const baseSealed: V2SerializedSeal | undefined = sealsAny(reader.sealed) ? sealFromHidden(reader.sealed!) : undefined;
        const unhidden = level === "none" && baseSealed === undefined;
        if (!unhidden && options.privacyFilter === undefined) {
          return await failOutcome(new V2Error(
            "OUTSIDE_ACCESS",
            "Hidden and sealed access on /v2/* is not enabled yet.",
            { gate: "privacy" },
          ));
        }

        const gated = compile(access, atMs, categoryOf(existingAccounts)) === null ? undefined : access;
        const parseCtx = { now_ms: atMs, settings: daySettings };

        for (let attempt = 0; attempt < 2; attempt++) {
          const epochState = await writer.epoch();
          if (epochState.erasing) {
            if (attempt === 0) continue;
            return await failOutcome(new V2Error("NOT_NOW", "Lifestream is erasing something; retry shortly", { retry_after: 5 }));
          }
          const readEpoch = epochState.epoch;
          handleBook.evictStaleEpoch(readEpoch);
          cursorBook.evictStaleEpoch(readEpoch);

          let sealedPeople: V2SerializedSeal | undefined = baseSealed;
          let privacyCtx: V2PrivacyContext = {
            scope,
            level,
            reader,
            epoch: readEpoch,
            receiver,
            route: outboundRoute,
            callId,
            ...(shown === undefined ? {} : { shown }),
          };
          activePrivacyCtx = privacyCtx;
          wayInCompleted = false;

          let effectiveRawArgs: Record<string, unknown>;
          let cursorState: unknown;
          let cursorTargetId: string | undefined;
          let rawFilter: Record<string, unknown>;
          let savedIndexRevision: string | undefined;

          const incomingCursor = typeof unwrappedArgs.cursor === "string" && unwrappedArgs.cursor.trim() !== ""
            ? unwrappedArgs.cursor.trim()
            : undefined;
          if (incomingCursor !== undefined && incomingCursor.startsWith("cur_")) {
            const entry = cursorBook.get(scope, readEpoch, incomingCursor, { tool: tool as V2CursorTool });
            const meta = cursorMeta.get(entry.rawFilter);
            const savedWrittenFilter = meta?.writtenFilter ?? entry.rawFilter;
            const savedEffectiveFilter = meta?.effectiveFilter ?? entry.rawFilter;
            const echoKind: CursorEchoKind = entry.targetId === undefined ? "ram" : { kind: "ram", targetId: entry.targetId };
            validateCursorEcho(unwrappedArgs, savedWrittenFilter, echoKind);
            const readCursorKind = tool === "read" && isObject(entry.state) && typeof entry.state.kind === "string"
              ? entry.state.kind
              : undefined;
            let merged: Record<string, unknown>;
            if (tool === "read" && (readCursorKind === "thread_page" || readCursorKind === "episode_page") && Array.isArray(savedEffectiveFilter.ids)) {
              merged = { cursor: incomingCursor };
            } else {
              merged = { ...savedEffectiveFilter, cursor: incomingCursor };
              if (tool === "read" && entry.targetId !== undefined && Array.isArray(merged.ids)) {
                merged.ids = [entry.targetId];
              }
            }
            for (const key of SIZING_KEYS) {
              if (unwrappedArgs[key] !== undefined) merged[key] = unwrappedArgs[key];
            }
            effectiveRawArgs = merged;
            cursorState = entry.state;
            cursorTargetId = entry.targetId;
            rawFilter = entry.rawFilter;
            savedIndexRevision = entry.indexRevision;

            if (!unhidden) {
              if (sealsAny(reader.sealed) && options.privacyFilter!.sealForReader !== undefined) {
                const resolvedSeal = await options.privacyFilter!.sealForReader(reader);
                if (resolvedSeal !== null) sealedPeople = serializeSeal(resolvedSeal);
              }
              privacyCtx = {
                ...privacyCtx,
                ...(meta?.notSearched === undefined ? {} : { notSearched: meta.notSearched }),
                ...(meta?.writtenQuery === undefined ? {} : { writtenQuery: meta.writtenQuery }),
                ...(meta?.writtenQueries === undefined ? {} : { writtenQueries: meta.writtenQueries }),
              };
              activePrivacyCtx = privacyCtx;
              wayInCompleted = true;
            }
          } else {
            const writtenFilter = extractRawFilter(unwrappedArgs);
            let checkedRawArgs: Record<string, unknown> = unwrappedArgs;
            if (!unhidden) {
              const wayInRes = await options.privacyFilter!.wayIn(privacyCtx, tool, unwrappedArgs);
              if (wayInRes === "retry") {
                if (attempt === 0) continue;
                return await failOutcome(new V2Error("NOT_NOW", "Lifestream is erasing something; retry shortly", { retry_after: 5 }));
              }
              checkedRawArgs = wayInRes.args;
              if (wayInRes.sealed !== null) {
                sealedPeople = serializeSeal(wayInRes.sealed);
              }
              privacyCtx = {
                ...privacyCtx,
                ...(wayInRes.notSearched === undefined ? {} : { notSearched: wayInRes.notSearched }),
                ...(wayInRes.writtenQuery === undefined ? {} : { writtenQuery: wayInRes.writtenQuery }),
                ...(wayInRes.writtenQueries === undefined ? {} : { writtenQueries: wayInRes.writtenQueries }),
              };
              activePrivacyCtx = privacyCtx;
              wayInCompleted = true;
            }
            const effectiveFilter = extractRawFilter(checkedRawArgs);
            cursorMeta.set(writtenFilter, {
              writtenFilter,
              effectiveFilter,
              ...(privacyCtx.writtenQuery === undefined ? {} : { writtenQuery: privacyCtx.writtenQuery }),
              ...(privacyCtx.writtenQueries === undefined ? {} : { writtenQueries: privacyCtx.writtenQueries }),
              ...(privacyCtx.notSearched === undefined ? {} : { notSearched: privacyCtx.notSearched }),
            });
            effectiveRawArgs = checkedRawArgs;
            rawFilter = writtenFilter;
          }

          let parsedReq: ParsedResolveRequest | ParsedSearchRequest | ParsedCountRequest | ParsedReadRequest;
          if (tool === "resolve") parsedReq = parseResolveRequest(effectiveRawArgs, parseCtx);
          else if (tool === "search") parsedReq = parseSearchRequest(effectiveRawArgs, parseCtx);
          else if (tool === "count") parsedReq = parseCountRequest(effectiveRawArgs, parseCtx);
          else parsedReq = parseReadRequest(effectiveRawArgs, parseCtx);

          const neededHandles = collectReferencedHandles(tool, parsedReq, cursorState, cursorTargetId);
          const session = await handleBook.openSession(scope, readEpoch);
          const resolvedMap = neededHandles.length === 0 ? new Map<string, V2HandleEntry>() : await session.resolveHandles(neededHandles);
          const missingHandle = neededHandles.find((h) => !resolvedMap.has(h));
          if (missingHandle !== undefined) {
            const afterLookup = await writer.epoch();
            if ((afterLookup.epoch !== readEpoch || afterLookup.erasing) && attempt === 0) {
              continue;
            }
            v2Error("ENTITY_NOT_FOUND", `Handle ${missingHandle} was not issued in this session or was erased; call resolve or search first`);
          }

          const preEmbedded = tool === "search"
            ? await preEmbedSearch((parsedReq as ParsedSearchRequest).query, (parsedReq as ParsedSearchRequest).order, signal)
            : undefined;
          if (preEmbedded !== undefined) {
            embedMs = preEmbedded.embedMs;
            embedCached = preEmbedded.embedCached;
          }

          const v2Ask: V2ReaderAsk = {
            tool,
            caller,
            args: parsedReq,
            ...(cursorState === undefined ? {} : { cursorState }),
            ...(resolvedMap.size === 0 ? {} : { resolvedHandles: Object.fromEntries(resolvedMap) }),
            ...(gated === undefined ? {} : { access: gated }),
            ...(sealedPeople === undefined ? {} : { sealed: sealedPeople }),
            ...(preEmbedded === undefined ? {} : { preEmbedded }),
          };

          const dispatched = tool === "resolve"
            ? await dispatchResolveSettled(v2Ask, signal)
            : await dispatchReader(route, v2Ask, signal);
          timed = dispatched.timed;
          queuedMs = dispatched.queuedMs;

          const payload = dispatched.payload;
          vecMs = payload.telemetry.vecMs;
          capped = payload.telemetry.capped;
          scannedFrom = payload.telemetry.scannedFrom;

          if (payload.kind === "error") {
            if (payload.error.code === "CURSOR_EXPIRED" && incomingCursor !== undefined && incomingCursor.startsWith("cur_")) {
              try {
                cursorBook.get(scope, readEpoch, incomingCursor, { indexRevision: "\0expired" });
              } catch {}
            }
            let err: V2Error;
            const filterPayloadErr = !unhidden && !STATIC_ERROR_CODES.has(payload.error.code);
            if (filterPayloadErr || payload.error.code === "AMBIGUOUS_ENTITY") {
              const locked = await withScopeLock(scope, async (): Promise<V2Error | "retry"> => {
                const filteredError = filterPayloadErr
                  ? await options.privacyFilter!.wayOutError(privacyCtx, tool, payload.error)
                  : payload.error;
                if (filteredError === "retry") return "retry";
                const deserialized = deserializeV2Error(filteredError);
                if (deserialized.code === "AMBIGUOUS_ENTITY") {
                  const ambSession = await handleBook.openSession(scope, readEpoch);
                  return await mintAmbiguousCandidates(deserialized, ambSession.stageAllocator(), clock());
                }
                return deserialized;
              });
              if (locked === "retry") {
                if (attempt === 0) continue;
                return await failOutcome(new V2Error("NOT_NOW", "Lifestream is erasing something; retry shortly", { retry_after: 5 }), payload.withheldBy, true);
              }
              err = locked;
            } else {
              err = deserializeV2Error(payload.error);
            }
            return await failOutcome(err, payload.withheldBy, filterPayloadErr);
          }

          if (payload.kind !== "draft") {
            throw new Error(`unexpected reader payload kind ${payload.kind} for ${tool}`);
          }

          if (
            savedIndexRevision !== undefined
            && payload.draft.indexRevision !== undefined
            && generationOfRevision(payload.draft.indexRevision) !== generationOfRevision(savedIndexRevision)
          ) {
            if (incomingCursor !== undefined && incomingCursor.startsWith("cur_")) {
              try {
                cursorBook.get(scope, readEpoch, incomingCursor, { indexRevision: payload.draft.indexRevision });
              } catch {}
            }
            return await failOutcome(
              new V2Error("CURSOR_EXPIRED", `cursor ${JSON.stringify(incomingCursor)} expired because the underlying index was rebuilt; re-run the query`),
              payload.draft.withheldBy,
            );
          }

          const committedOutcome = await withScopeLock(scope, async (): Promise<V2HttpOutcome | "retry"> => {
            const commitSession = await handleBook.openSession(scope, readEpoch);
            const allocator = commitSession.stageAllocator();
            const commitNow = clock();

            let activeDraft = payload.draft;
            let outboundCounts: Counts = {};
            let outboundDetector: string | null = null;
            let outboundPictures: number | undefined;
            let placeholderSave: { readonly part: TablePart; readonly table: PlaceholderTable } | undefined;
            if (!unhidden) {
              const wayOutRes = await options.privacyFilter!.wayOut(privacyCtx, tool, payload.draft);
              if (wayOutRes === "retry") return "retry";
              activeDraft = wayOutRes.draft;
              if (wayOutRes.counts !== undefined) outboundCounts = wayOutRes.counts;
              if (wayOutRes.detector !== undefined) outboundDetector = wayOutRes.detector;
              if (wayOutRes.pictures !== undefined) outboundPictures = wayOutRes.pictures;
              placeholderSave = wayOutRes.placeholderSave;
            }

            const minted = await mintDraft({
              draft: activeDraft,
              scope,
              epoch: readEpoch,
              rawFilter,
              allocator,
              cursorBook,
              categoryMap,
              clock: daySettings,
              nowMs: commitNow,
            });
            let wire = minted.wire;

            const outboundRow: NewOutbound | undefined = receiver === null ? undefined : {
              at_ms: commitNow,
              receiver,
              route: outboundRoute,
              by: reader.pass,
              what: "read",
              tool,
              level,
              counts: outboundCounts,
              detector: outboundDetector,
              chars: wire.text.length,
              pictures: outboundPictures ?? wire.images.length,
              key: null,
              attempt: null,
              refs: minted.outboundRefs,
              call: callId,
            };
            const endRow: CallEnd = {
              id: callId,
              ms: Math.max(0, commitNow - atMs),
              result: "answered",
              words: null,
              withheld: withheldArrayOf(activeDraft.withheldBy, activeDraft.withheldLeast ?? capped),
              read: JSON.parse(JSON.stringify(effectiveRawArgs)) as Json,
              items: [...minted.callItems],
            };

            const finalizePayload: PendingFinalize = {
              ...(placeholderSave === undefined ? {} : { placeholders: { read: placeholderSave.part, answered: placeholderSave.table } }),
              ...(outboundRow === undefined ? {} : { outbound: outboundRow }),
              end: endRow,
            };
            const commitResult = await allocator.commit(commitNow, finalizePayload);
            if ("erasing" in commitResult || "staleEpoch" in commitResult) {
              return "retry";
            }
            if (commitResult.remapped.size > 0) {
              wire = minted.applyRemap(commitResult.remapped);
            }

            maybePrune(commitNow);

            return {
              status: 200,
              body: {
                ok: true,
                data: wire.data as unknown as Json,
                text: wire.text,
                cited: wire.cited as unknown as Json,
                images: wire.images as unknown as Json,
              },
              telemetry: {
                caller,
                status: 200,
                queuedMs,
                timed,
                ...(embedMs === undefined ? {} : { embedMs }),
                ...(embedCached === undefined ? {} : { embedCached }),
                ...(vecMs === undefined ? {} : { vecMs }),
                respChars: wire.text.length,
                imagesReturned: wire.images.length,
                itemsReturned: payload.telemetry.itemsReturned,
                capped,
                ...(scannedFrom === undefined ? {} : { scannedFrom }),
              },
            };
          });

          if (committedOutcome === "retry") {
            if (attempt === 0) continue;
            return await failOutcome(new V2Error("NOT_NOW", "Lifestream is erasing something; retry shortly", { retry_after: 5 }));
          }
          return committedOutcome;
        }

        return await failOutcome(new V2Error("NOT_NOW", "Lifestream is erasing something; retry shortly", { retry_after: 5 }));
      } catch (error) {
        if (isV2Error(error)) {
          return await failOutcome(error);
        }
        if (error instanceof Refusal) {
          await endCall({
            result: error.status >= 500 ? "failed" : "refused",
            code: error.code,
            words: error.words,
            withheld: [],
          });
          throw error;
        }
        await endCall({
          result: "failed",
          words: error instanceof Error ? error.message : String(error),
          withheld: [],
        });
        throw error;
      }
    },
  };
}
