import { randomInt } from "node:crypto";
import { canonical, type Json } from "@lifestreamprotocol/core";
import {
  type NewV2HandleEntry,
  type V2CommitInput,
  type V2CommitResult,
  type V2HandleEntry,
  type V2HandleMeta,
  type V2HandlePrefix,
  type V2LoadedScope,
  type V2LookupResult,
  type V2ScopeCounters,
} from "@lifestreamprotocol/model";
import { HANDLE_ATOM_SOURCE, MARK_CURSOR_RE, v2Error } from "./contract.js";

export const V2_HANDLE_LRU_MAX = 4_096;
export const V2_CURSOR_LRU_MAX = 2_048;

const DEFAULT_MAX_SCOPES = 256;
const MAX_MARK_CHARS = 4_096;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/u;

class LruMap<K, V> {
  readonly #map = new Map<K, V>();

  constructor(
    readonly maxSize: number,
    readonly onEvict?: (key: K, value: V) => void,
  ) {
    if (!Number.isInteger(maxSize) || maxSize < 1) {
      throw new RangeError(`LRU maxSize must be an integer >= 1; got ${maxSize}`);
    }
  }

  get size(): number {
    return this.#map.size;
  }

  has(key: K): boolean {
    return this.#map.has(key);
  }

  get(key: K): V | undefined {
    const value = this.#map.get(key);
    if (value === undefined) return undefined;
    this.#map.delete(key);
    this.#map.set(key, value);
    return value;
  }

  peek(key: K): V | undefined {
    return this.#map.get(key);
  }

  set(key: K, value: V): void {
    if (this.#map.has(key)) {
      this.#map.delete(key);
    } else if (this.#map.size >= this.maxSize) {
      const oldestKey = this.#map.keys().next().value as K;
      const oldestValue = this.#map.get(oldestKey)!;
      this.#map.delete(oldestKey);
      this.onEvict?.(oldestKey, oldestValue);
    }
    this.#map.set(key, value);
  }

  delete(key: K): boolean {
    const existing = this.#map.get(key);
    if (existing === undefined) return false;
    this.#map.delete(key);
    this.onEvict?.(key, existing);
    return true;
  }

  entries(): IterableIterator<[K, V]> {
    return this.#map.entries();
  }

  clear(): void {
    this.#map.clear();
  }
}

export interface V2HandlesBackend<TFinalize = unknown> {
  loadScope(scope: string): Promise<V2LoadedScope> | V2LoadedScope;
  lookupByHandles(scope: string, handles: readonly string[]): Promise<V2LookupResult> | V2LookupResult;
  lookupByTargets(scope: string, targetKeys: readonly string[]): Promise<V2LookupResult> | V2LookupResult;
  commitBatch(input: V2CommitInput, finalize?: TFinalize): Promise<V2CommitResult> | V2CommitResult;
}

export interface V2HandleCandidate {
  readonly prefix: V2HandlePrefix;
  readonly target_key: string;
  readonly meta: V2HandleMeta;
  readonly preferZero?: boolean;
}

export type V2StageCommitResult =
  | {
      readonly committed: true;
      readonly entries: V2HandleEntry[];
      readonly counters: V2ScopeCounters;
      readonly remapped: ReadonlyMap<string, string>;
    }
  | { readonly staleEpoch: true }
  | { readonly erasing: true };

export interface V2HandleAllocator<TFinalize = unknown> {
  prepareTargets(targetKeys: readonly string[], options?: { readonly checkG0?: boolean }): Promise<void>;
  assign(candidate: V2HandleCandidate): string;
  commit(nowMs: number, finalize?: TFinalize): Promise<V2StageCommitResult>;
}

export interface V2HandleSession<TFinalize = unknown> {
  readonly scope: string;
  readonly readEpoch: number;
  resolveHandles(handles: readonly string[]): Promise<Map<string, V2HandleEntry>>;
  stageAllocator(): V2HandleAllocator<TFinalize>;
}

const HANDLE_TOKEN_RE = new RegExp(`\\b${HANDLE_ATOM_SOURCE}\\b`, "gu");
const BRACKETED_HANDLE_RE = new RegExp(`\\[${HANDLE_ATOM_SOURCE}\\]`, "gu");

function remapDataValue(value: unknown, remapped: ReadonlyMap<string, string>, keyName?: string): unknown {
  if (typeof value === "string") {
    const exact = remapped.get(value);
    if (exact !== undefined) return exact;
    if (keyName === "header_target") {
      return value.replace(HANDLE_TOKEN_RE, (match) => remapped.get(match) ?? match);
    }
    if (value.includes("[")) {
      return value.replace(BRACKETED_HANDLE_RE, (match) => {
        const inner = match.slice(1, -1);
        const mapped = remapped.get(inner);
        return mapped === undefined ? match : `[${mapped}]`;
      });
    }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = remapDataValue(item, remapped);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto !== Object.prototype && proto !== null) return value;
    let changed = false;
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      const nextKey = remapped.get(k) ?? k;
      const nextVal = remapDataValue(v, remapped, nextKey);
      if (nextKey !== k || nextVal !== v) changed = true;
      out[nextKey] = nextVal;
    }
    return changed ? out : value;
  }
  return value;
}

export function applyHandleRemap<TData>(
  text: string,
  data: TData,
  remapped: ReadonlyMap<string, string>,
): { readonly text: string; readonly data: TData } {
  if (remapped.size === 0) return { text, data };
  const nextText = text.replace(HANDLE_TOKEN_RE, (match) => remapped.get(match) ?? match);
  const nextData = remapDataValue(data, remapped) as TData;
  return { text: nextText, data: nextData };
}

interface ScopeCache {
  epoch: number;
  counters: V2ScopeCounters;
  byHandle: LruMap<string, V2HandleEntry>;
  byTarget: Map<string, string>;
  isNewScope: boolean;
  g0Taken: boolean;
  g0Checked: boolean;
}

function cloneCounters(counters: V2ScopeCounters): V2ScopeCounters {
  return {
    p: counters.p,
    c: counters.c,
    l: counters.l,
    i: counters.i,
    w: counters.w,
    g: counters.g,
  };
}

function createScopeCache(epoch: number, counters: V2ScopeCounters, maxEntries: number, isNewScope: boolean, g0Used = false): ScopeCache {
  const byTarget = new Map<string, string>();
  const byHandle = new LruMap<string, V2HandleEntry>(maxEntries, (_handle, entry) => {
    if (byTarget.get(entry.target_key) === entry.handle) {
      byTarget.delete(entry.target_key);
    }
  });
  return {
    epoch,
    counters: cloneCounters(counters),
    byHandle,
    byTarget,
    isNewScope,
    g0Taken: g0Used,
    g0Checked: isNewScope || g0Used,
  };
}

function cacheEntry(state: ScopeCache, entry: V2HandleEntry): void {
  const prior = state.byHandle.peek(entry.handle);
  if (prior !== undefined && prior.target_key !== entry.target_key && state.byTarget.get(prior.target_key) === entry.handle) {
    state.byTarget.delete(prior.target_key);
  }
  state.byHandle.set(entry.handle, entry);
  state.byTarget.set(entry.target_key, entry.handle);
  if (entry.handle === "g0") {
    state.g0Taken = true;
    state.g0Checked = true;
  }
}

export class V2HandleBook<TFinalize = unknown> {
  readonly #backend: V2HandlesBackend<TFinalize>;
  readonly #maxEntriesPerScope: number;
  readonly #scopes: LruMap<string, ScopeCache>;

  constructor(
    backend: V2HandlesBackend<TFinalize>,
    options: { readonly maxEntriesPerScope?: number; readonly maxScopes?: number } = {},
  ) {
    this.#backend = backend;
    this.#maxEntriesPerScope = options.maxEntriesPerScope ?? V2_HANDLE_LRU_MAX;
    this.#scopes = new LruMap<string, ScopeCache>(options.maxScopes ?? DEFAULT_MAX_SCOPES);
  }

  #getValidScope(scope: string, epoch: number): ScopeCache | undefined {
    const existing = this.#scopes.get(scope);
    if (existing === undefined) return undefined;
    if (existing.epoch !== epoch) {
      this.#scopes.delete(scope);
      return undefined;
    }
    return existing;
  }

  async openSession(scope: string, readEpoch?: number): Promise<V2HandleSession<TFinalize>> {
    let state: ScopeCache | undefined;
    let sessionEpoch: number;

    if (readEpoch !== undefined) {
      sessionEpoch = readEpoch;
      state = this.#getValidScope(scope, readEpoch);
      if (state === undefined) {
        const loaded = await this.#backend.loadScope(scope);
        const isNewScope = loaded.isNewScope === true;
        const g0Used = loaded.g0Used === true;
        if (loaded.epoch === readEpoch) {
          state = createScopeCache(loaded.epoch, loaded.counters, this.#maxEntriesPerScope, isNewScope, g0Used);
          this.#scopes.set(scope, state);
        } else {
          state = createScopeCache(readEpoch, loaded.counters, this.#maxEntriesPerScope, isNewScope, g0Used);
        }
      }
    } else {
      const loaded = await this.#backend.loadScope(scope);
      const isNewScope = loaded.isNewScope === true;
      const g0Used = loaded.g0Used === true;
      sessionEpoch = loaded.epoch;
      state = this.#getValidScope(scope, loaded.epoch);
      if (state === undefined) {
        state = createScopeCache(loaded.epoch, loaded.counters, this.#maxEntriesPerScope, isNewScope, g0Used);
        this.#scopes.set(scope, state);
      } else {
        if (!isNewScope) state.isNewScope = false;
        if (g0Used) {
          state.g0Taken = true;
          state.g0Checked = true;
        }
        state.counters = {
          p: Math.max(state.counters.p, loaded.counters.p),
          c: Math.max(state.counters.c, loaded.counters.c),
          l: Math.max(state.counters.l, loaded.counters.l),
          i: Math.max(state.counters.i, loaded.counters.i),
          w: Math.max(state.counters.w, loaded.counters.w),
          g: Math.max(state.counters.g, loaded.counters.g),
        };
      }
    }

    const activeState = state;
    const book = this;

    return {
      scope,
      readEpoch: sessionEpoch,

      async resolveHandles(handles) {
        const out = new Map<string, V2HandleEntry>();
        const misses: string[] = [];
        const live = book.#getValidScope(scope, sessionEpoch);
        for (const handle of handles) {
          const hit = live?.byHandle.get(handle);
          if (hit !== undefined) {
            out.set(handle, hit);
          } else {
            misses.push(handle);
          }
        }
        if (misses.length === 0) return out;

        const fetched = await book.#backend.lookupByHandles(scope, misses);
        if (fetched.epoch !== sessionEpoch) {
          book.evictStaleEpoch(fetched.epoch);
          return out;
        }
        const targetCache = book.#getValidScope(scope, sessionEpoch);
        for (const entry of fetched.entries) {
          out.set(entry.handle, entry);
          if (targetCache !== undefined) cacheEntry(targetCache, entry);
        }
        return out;
      },

      stageAllocator() {
        const stagedCounters = cloneCounters(activeState.counters);
        const knownByTarget = new Map<string, string>();
        const pendingByTarget = new Map<string, NewV2HandleEntry>();
        const pendingOrder: NewV2HandleEntry[] = [];
        const stagedHandles = new Set<string>();
        let g0Taken = activeState.g0Taken || activeState.byHandle.has("g0");

        return {
          async prepareTargets(targetKeys, options) {
            const misses: string[] = [];
            const live = book.#getValidScope(scope, sessionEpoch);
            for (const key of targetKeys) {
              if (knownByTarget.has(key) || pendingByTarget.has(key)) continue;
              const cachedHandle = live?.byTarget.get(key);
              if (cachedHandle !== undefined) {
                live?.byHandle.get(cachedHandle);
                knownByTarget.set(key, cachedHandle);
                stagedHandles.add(cachedHandle);
              } else {
                misses.push(key);
              }
            }
            if (misses.length > 0) {
              const fetched = await book.#backend.lookupByTargets(scope, misses);
              if (fetched.epoch !== sessionEpoch) {
                book.evictStaleEpoch(fetched.epoch);
              } else {
                const targetCache = book.#getValidScope(scope, sessionEpoch);
                for (const entry of fetched.entries) {
                  knownByTarget.set(entry.target_key, entry.handle);
                  stagedHandles.add(entry.handle);
                  if (entry.handle === "g0") g0Taken = true;
                  if (targetCache !== undefined) cacheEntry(targetCache, entry);
                }
              }
            }
            const shouldCheckG0 = options?.checkG0 === true || targetKeys.some((key) => key.startsWith("group:"));
            if (shouldCheckG0 && !g0Taken && !activeState.g0Checked) {
              const fetched = await book.#backend.lookupByHandles(scope, ["g0"]);
              if (fetched.epoch === sessionEpoch) {
                const targetCache = book.#getValidScope(scope, sessionEpoch);
                const g0Entry = fetched.entries.find((each) => each.handle === "g0");
                if (g0Entry !== undefined) {
                  g0Taken = true;
                  knownByTarget.set(g0Entry.target_key, g0Entry.handle);
                  stagedHandles.add("g0");
                  if (targetCache !== undefined) cacheEntry(targetCache, g0Entry);
                } else if (targetCache !== undefined) {
                  targetCache.g0Checked = true;
                }
              } else {
                book.evictStaleEpoch(fetched.epoch);
              }
            }
          },

          assign(candidate) {
            const existingHandle = knownByTarget.get(candidate.target_key);
            if (existingHandle !== undefined) return existingHandle;
            const pending = pendingByTarget.get(candidate.target_key);
            if (pending !== undefined) return pending.handle;

            const live = book.#getValidScope(scope, sessionEpoch);
            const cachedHandle = live?.byTarget.get(candidate.target_key);
            if (cachedHandle !== undefined) {
              live?.byHandle.get(cachedHandle);
              knownByTarget.set(candidate.target_key, cachedHandle);
              stagedHandles.add(cachedHandle);
              return cachedHandle;
            }

            let handle: string;
            if (candidate.prefix === "p" && candidate.preferZero === true) {
              handle = "p0";
            } else if (candidate.prefix === "g" && candidate.preferZero === true && !g0Taken && !stagedHandles.has("g0")) {
              handle = "g0";
              g0Taken = true;
            } else {
              let num = stagedCounters[candidate.prefix];
              while (stagedHandles.has(`${candidate.prefix}${num}`) || live?.byHandle.has(`${candidate.prefix}${num}`) === true) {
                num += 1;
              }
              stagedCounters[candidate.prefix] = num + 1;
              handle = `${candidate.prefix}${num}`;
            }

            const entry: NewV2HandleEntry = {
              handle,
              prefix: candidate.prefix,
              target_key: candidate.target_key,
              meta: candidate.meta,
            };
            stagedHandles.add(handle);
            pendingByTarget.set(candidate.target_key, entry);
            pendingOrder.push(entry);
            return handle;
          },

          async commit(nowMs, finalize) {
            const result = await book.#backend.commitBatch({
              scope,
              readEpoch: sessionEpoch,
              nowMs,
              entries: pendingOrder,
              nextCounters: stagedCounters,
              touchOnly: pendingOrder.length === 0,
            }, finalize);
            if ("committed" in result) {
              const committedByTarget = new Map<string, string>();
              for (const entry of result.entries) {
                committedByTarget.set(entry.target_key, entry.handle);
              }
              const remapped = new Map<string, string>();
              for (const staged of pendingOrder) {
                const actual = committedByTarget.get(staged.target_key);
                if (actual !== undefined && actual !== staged.handle) {
                  remapped.set(staged.handle, actual);
                }
              }
              const usedG0 = result.g0Used === true || result.entries.some((e) => e.handle === "g0");
              let targetCache = book.#getValidScope(scope, sessionEpoch);
              if (targetCache === undefined) {
                targetCache = createScopeCache(sessionEpoch, result.counters, book.#maxEntriesPerScope, false, usedG0);
                book.#scopes.set(scope, targetCache);
              } else {
                targetCache.counters = cloneCounters(result.counters);
                targetCache.isNewScope = false;
                if (usedG0) {
                  targetCache.g0Taken = true;
                  targetCache.g0Checked = true;
                }
              }
              activeState.isNewScope = false;
              if (usedG0) {
                activeState.g0Taken = true;
                activeState.g0Checked = true;
              }
              for (const entry of result.entries) {
                cacheEntry(targetCache, entry);
              }
              return { ...result, remapped };
            } else {
              book.#scopes.delete(scope);
            }
            return result;
          },
        };
      },
    };
  }

  cachedEntry(scope: string, epoch: number, handle: string): V2HandleEntry | undefined {
    return this.#getValidScope(scope, epoch)?.byHandle.peek(handle);
  }

  cachedCount(scope: string): number {
    return this.#scopes.peek(scope)?.byHandle.size ?? 0;
  }

  evictScope(scope: string): void {
    this.#scopes.delete(scope);
  }

  evictStaleEpoch(currentEpoch: number): void {
    const stale: string[] = [];
    for (const [scope, state] of this.#scopes.entries()) {
      if (state.epoch !== currentEpoch) stale.push(scope);
    }
    for (const scope of stale) this.#scopes.delete(scope);
  }

  evictOlderThan(cutoffMs: number): number {
    let evicted = 0;
    for (const [, state] of this.#scopes.entries()) {
      const staleHandles: string[] = [];
      for (const [handle, entry] of state.byHandle.entries()) {
        if (entry.created_ms < cutoffMs) staleHandles.push(handle);
      }
      for (const handle of staleHandles) {
        if (state.byHandle.delete(handle)) evicted += 1;
      }
    }
    return evicted;
  }

  clear(): void {
    this.#scopes.clear();
  }
}

export type V2CursorTool = "resolve" | "search" | "count" | "read";

export interface V2CursorEntry<TState = unknown> {
  readonly cursor: string;
  readonly scope: string;
  readonly epoch: number;
  readonly tool: V2CursorTool;
  readonly rawFilter: Record<string, unknown>;
  readonly state: TState;
  readonly indexRevision?: string;
  readonly targetId?: string;
  readonly createdMs: number;
}

export interface V2CursorBookOptions {
  readonly maxEntries?: number;
  readonly maxSize?: number;
  readonly startAt?: number;
}

function defaultCursorStartAt(): number {
  return randomInt(100_000, 999_999) * 100 + 1;
}

export class V2CursorBook {
  readonly #entries: LruMap<string, V2CursorEntry>;
  #nextId: number;

  constructor(options: V2CursorBookOptions = {}) {
    const capacity = options.maxSize ?? options.maxEntries ?? V2_CURSOR_LRU_MAX;
    this.#entries = new LruMap<string, V2CursorEntry>(capacity);
    const startAt = options.startAt ?? defaultCursorStartAt();
    if (!Number.isSafeInteger(startAt) || startAt < 1) {
      throw new RangeError(`V2CursorBook startAt must be a safe integer >= 1; got ${startAt}`);
    }
    this.#nextId = startAt;
  }

  get size(): number {
    return this.#entries.size;
  }

  put<TState = unknown>(input: Omit<V2CursorEntry<TState>, "cursor">): string {
    const next = this.#nextId;
    this.#nextId = next + 1;
    const cursor = `cur_${next}`;
    const storageKey = `${input.scope}\0${input.epoch}\0${cursor}`;
    const entry: V2CursorEntry<TState> = {
      cursor,
      scope: input.scope,
      epoch: input.epoch,
      tool: input.tool,
      rawFilter: input.rawFilter,
      state: input.state,
      ...(input.indexRevision === undefined ? {} : { indexRevision: input.indexRevision }),
      ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
      createdMs: input.createdMs,
    };
    this.#entries.set(storageKey, entry);
    return cursor;
  }

  peek<TState = unknown>(scope: string, epoch: number, cursor: string): V2CursorEntry<TState> | undefined {
    const storageKey = `${scope}\0${epoch}\0${cursor}`;
    return this.#entries.peek(storageKey) as V2CursorEntry<TState> | undefined;
  }

  get<TState = unknown>(
    scope: string,
    epoch: number,
    cursor: string,
    options: { readonly tool?: V2CursorTool; readonly indexRevision?: string } = {},
  ): V2CursorEntry<TState> {
    const storageKey = `${scope}\0${epoch}\0${cursor}`;
    const entry = this.#entries.get(storageKey);
    if (entry === undefined) {
      v2Error("CURSOR_EXPIRED", `cursor ${JSON.stringify(cursor)} has expired or is no longer valid; re-run the query`);
    }
    if (options.tool !== undefined && entry.tool !== options.tool) {
      v2Error("INVALID_ARGUMENT", `cursor ${JSON.stringify(cursor)} belongs to \`${entry.tool}\`, not \`${options.tool}\``, { field: "cursor" });
    }
    if (options.indexRevision !== undefined && entry.indexRevision !== undefined && entry.indexRevision !== options.indexRevision) {
      this.#entries.delete(storageKey);
      v2Error("CURSOR_EXPIRED", `cursor ${JSON.stringify(cursor)} expired because the underlying index changed; re-run the query`);
    }
    return entry as V2CursorEntry<TState>;
  }

  evictScope(scope: string): void {
    const prefix = `${scope}\0`;
    const drop: string[] = [];
    for (const [key] of this.#entries.entries()) {
      if (key.startsWith(prefix)) drop.push(key);
    }
    for (const key of drop) this.#entries.delete(key);
  }

  evictStaleEpoch(currentEpoch: number): void {
    const drop: string[] = [];
    for (const [key, entry] of this.#entries.entries()) {
      if (entry.epoch !== currentEpoch) drop.push(key);
    }
    for (const key of drop) this.#entries.delete(key);
  }

  clear(): void {
    this.#entries.clear();
  }
}

function stripUndefined(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

const LINE_TARGET_PREFIX = "line:";

export function lineTargetKey(line: {
  readonly family: string;
  readonly day: string;
  readonly unit: string;
  readonly startMs: number | null;
  readonly lineId: string;
}): string {
  return `${LINE_TARGET_PREFIX}${line.family}\0${line.day}\0${line.unit}\0${line.startMs ?? ""}\0${line.lineId}`;
}

export function isLineTargetKey(targetKey: string): boolean {
  return targetKey.startsWith(LINE_TARGET_PREFIX);
}

export function lineIdOfTargetKey(targetKey: string): string | undefined {
  if (!isLineTargetKey(targetKey)) return undefined;
  const id = targetKey.slice(targetKey.lastIndexOf("\0") + 1);
  return id === "" ? undefined : id;
}

export function encodeGroupRowRef<T extends { readonly collection: string }>(descriptor: T): string {
  const payload = stripUndefined({ v: 2, ...descriptor });
  const encoded = Buffer.from(canonical(payload), "utf8").toString("base64url");
  return `row.${encoded}`;
}

export function decodeGroupRowRef<T extends { readonly collection: string } = { readonly collection: string }>(ref: string): T | null {
  if (!ref.startsWith("row.")) return null;
  const body = ref.slice(4);
  if (body.length === 0 || !BASE64URL_RE.test(body)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.v !== 2) return null;
  if (typeof record.collection !== "string" || record.collection.length === 0) return null;
  const { v: _version, ...rest } = record;
  return rest as unknown as T;
}

export interface ArrivalMarkFilter {
  readonly families?: readonly string[];
  readonly sources?: readonly string[];
}

export interface ArrivalMarkPayload {
  readonly s: number;
  readonly t: number;
  readonly f: Readonly<Record<string, number>>;
  readonly filter?: ArrivalMarkFilter;
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function encodeArrivalMark(mark: ArrivalMarkPayload): string {
  if (!isNonNegSafeInt(mark.s)) {
    throw new RangeError(`arrival mark \`s\` must be a non-negative safe integer; got ${String(mark.s)}`);
  }
  if (!isNonNegSafeInt(mark.t)) {
    throw new RangeError(`arrival mark \`t\` must be a non-negative safe integer; got ${String(mark.t)}`);
  }
  const floors: Record<string, number> = {};
  for (const key of Object.keys(mark.f).sort()) {
    const value = mark.f[key];
    if (!isNonNegSafeInt(value)) {
      throw new RangeError(`arrival mark floor \`f.${key}\` must be a non-negative safe integer; got ${String(value)}`);
    }
    floors[key] = value;
  }
  let q: Record<string, readonly string[]> | undefined;
  if (mark.filter !== undefined) {
    const nextQ: Record<string, readonly string[]> = {};
    if (mark.filter.families !== undefined && mark.filter.families.length > 0) {
      nextQ.families = [...new Set(mark.filter.families)].sort();
    }
    if (mark.filter.sources !== undefined && mark.filter.sources.length > 0) {
      nextQ.sources = [...new Set(mark.filter.sources)].sort();
    }
    if (Object.keys(nextQ).length > 0) q = nextQ;
  }
  const body: Record<string, unknown> = {
    k: "arrived",
    s: mark.s,
    t: mark.t,
    f: floors,
    ...(q === undefined ? {} : { q }),
  };
  return `mark_${Buffer.from(canonical(body as Json), "utf8").toString("base64url")}`;
}

export function decodeArrivalMark(token: string): ArrivalMarkPayload {
  if (!MARK_CURSOR_RE.test(token) || token.length > MAX_MARK_CHARS) {
    v2Error("INVALID_ARGUMENT", `invalid arrival cursor ${JSON.stringify(token)}; expected a mark_… token`, { field: "cursor" });
  }
  const encoded = token.slice(5);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    v2Error("INVALID_ARGUMENT", "malformed arrival cursor payload", { field: "cursor" });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    v2Error("INVALID_ARGUMENT", "invalid arrival cursor structure", { field: "cursor" });
  }
  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "k" && key !== "s" && key !== "t" && key !== "f" && key !== "q") {
      v2Error("INVALID_ARGUMENT", `unexpected key \`${key}\` in arrival cursor`, { field: "cursor" });
    }
  }
  if (obj.k !== "arrived") {
    v2Error("INVALID_ARGUMENT", "arrival cursor kind must be \"arrived\"", { field: "cursor" });
  }
  if (!isNonNegSafeInt(obj.s)) {
    v2Error("INVALID_ARGUMENT", "arrival cursor `s` must be a non-negative integer", { field: "cursor" });
  }
  if (!isNonNegSafeInt(obj.t)) {
    v2Error("INVALID_ARGUMENT", "arrival cursor `t` must be a non-negative integer", { field: "cursor" });
  }

  const f: Record<string, number> = {};
  if (obj.f !== undefined) {
    if (typeof obj.f !== "object" || obj.f === null || Array.isArray(obj.f)) {
      v2Error("INVALID_ARGUMENT", "arrival cursor `f` must be an object", { field: "cursor" });
    }
    for (const [family, floor] of Object.entries(obj.f as Record<string, unknown>)) {
      if (family.length === 0 || !isNonNegSafeInt(floor)) {
        v2Error("INVALID_ARGUMENT", `invalid arrival cursor floor for \`${family}\``, { field: "cursor" });
      }
      f[family] = floor;
    }
  }

  let filter: ArrivalMarkFilter | undefined;
  if (obj.q !== undefined) {
    if (typeof obj.q !== "object" || obj.q === null || Array.isArray(obj.q)) {
      v2Error("INVALID_ARGUMENT", "arrival cursor `q` must be an object", { field: "cursor" });
    }
    const qObj = obj.q as Record<string, unknown>;
    for (const key of Object.keys(qObj)) {
      if (key !== "families" && key !== "sources") {
        v2Error("INVALID_ARGUMENT", `unexpected key \`q.${key}\` in arrival cursor`, { field: "cursor" });
      }
    }
    const parseList = (value: unknown, label: string): string[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.length === 0)) {
        v2Error("INVALID_ARGUMENT", `arrival cursor \`q.${label}\` must be an array of strings`, { field: "cursor" });
      }
      return value as string[];
    };
    const families = parseList(qObj.families, "families");
    const sources = parseList(qObj.sources, "sources");
    if (families !== undefined || sources !== undefined) {
      filter = {
        ...(families === undefined ? {} : { families }),
        ...(sources === undefined ? {} : { sources }),
      };
    }
  }

  return {
    s: obj.s,
    t: obj.t,
    f,
    ...(filter === undefined ? {} : { filter }),
  };
}
