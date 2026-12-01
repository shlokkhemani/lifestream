import type { Conn } from "./ledger.js";
import type { Epoch } from "./placeholders.js";

export const V2_HANDLE_PREFIXES = ["p", "c", "l", "i", "w", "g"] as const;
export type V2HandlePrefix = (typeof V2_HANDLE_PREFIXES)[number];

export const GRANT_RETENTION_MS = 30 * 86_400_000;
export const CHAT_RETENTION_MS = 90 * 86_400_000;

export interface V2ScopeCounters {
  p: number;
  c: number;
  l: number;
  i: number;
  w: number;
  g: number;
}

export function emptyV2Counters(): V2ScopeCounters {
  return { p: 1, c: 1, l: 1, i: 1, w: 1, g: 1 };
}

export interface V2OpensDay {
  readonly page: "days";
  readonly day: string;
  readonly focus?: string;
}

export interface V2PersonHandleMeta {
  readonly kind: "person";
  readonly entity_id: string;
  readonly title: string;
  readonly role?: "person" | "bot" | "business";
  readonly subtitle?: string;
  readonly is_self?: boolean;
}

export interface V2ThreadHandleMeta {
  readonly kind: "thread";
  readonly thread_key: string;
  readonly title: string;
  readonly family: "messages" | "callaudio" | "ai";
  readonly source: string;
  readonly is_group?: boolean;
  readonly opens?: V2OpensDay;
}

export interface V2PlaceHandleMeta {
  readonly kind: "place";
  readonly place_id: string;
  readonly title: string;
  readonly subtitle?: string;
}

export interface V2ItemHandleMeta {
  readonly kind: "item";
  readonly title: string;
  readonly family: string;
  readonly unit?: string;
  readonly record?: { readonly source: string; readonly kind: string; readonly key: string };
  readonly item?: string;
  readonly day: string;
  readonly at_ms?: number;
  readonly end_ms?: number;
  readonly from_s?: number;
  readonly chat_key?: string;
  readonly image_blob?: string;
  readonly opens?: V2OpensDay;
}

export interface V2EpisodeHandleMeta {
  readonly kind: "episode";
  readonly episode_id: string;
  readonly machine: string;
  readonly day: string;
  readonly app: string;
  readonly site?: string;
  readonly title: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly matched_at_ms?: number;
  readonly opens?: V2OpensDay;
}

export interface V2GroupHandleMeta {
  readonly kind: "group";
  readonly title: string;
  readonly row_ref: string;
  readonly collection: string;
  readonly sources?: readonly string[];
}

export type V2HandleMeta =
  | V2PersonHandleMeta
  | V2ThreadHandleMeta
  | V2PlaceHandleMeta
  | V2ItemHandleMeta
  | V2EpisodeHandleMeta
  | V2GroupHandleMeta;

export interface V2HandleEntry {
  readonly scope: string;
  readonly handle: string;
  readonly prefix: V2HandlePrefix;
  readonly target_key: string;
  readonly meta: V2HandleMeta;
  readonly created_ms: number;
}

export interface NewV2HandleEntry {
  readonly handle: string;
  readonly prefix: V2HandlePrefix;
  readonly target_key: string;
  readonly meta: V2HandleMeta;
}

export interface V2LoadedScope {
  readonly scope: string;
  readonly epoch: number;
  readonly counters: V2ScopeCounters;
  readonly isNewScope: boolean;
  readonly g0Used?: boolean;
}

export interface V2LookupResult {
  readonly epoch: number;
  readonly entries: V2HandleEntry[];
}

export interface V2CommitInput {
  readonly scope: string;
  readonly readEpoch: number;
  readonly nowMs: number;
  readonly entries: readonly NewV2HandleEntry[];
  readonly nextCounters: V2ScopeCounters;
  readonly touchOnly?: boolean;
}

export type V2CommitResult =
  | { readonly committed: true; readonly entries: V2HandleEntry[]; readonly counters: V2ScopeCounters; readonly g0Used?: boolean }
  | { readonly staleEpoch: true }
  | { readonly erasing: true };

export interface V2PruneResult {
  readonly grantScopesPruned: number;
  readonly chatScopesPruned: number;
  readonly entriesDeleted: number;
}

export interface V2HandlesStore {
  loadScope(scope: string): V2LoadedScope;
  lookupByHandles(scope: string, handles: readonly string[]): V2LookupResult;
  lookupByTargets(scope: string, targetKeys: readonly string[]): V2LookupResult;
  commitBatch(input: V2CommitInput): V2CommitResult;
  prune(nowMs: number): V2PruneResult;
}

const BATCH = 200;

interface ScopeRow {
  next_p: number;
  next_c: number;
  next_l: number;
  next_i: number;
  next_w: number;
  next_g: number;
  g0_used: number;
}

interface EntryRow {
  scope: string;
  handle: string;
  prefix: string;
  target_key: string;
  meta_json: string;
  created_ms: number;
}

function rowToCounters(row: ScopeRow | undefined): V2ScopeCounters {
  if (row === undefined) return emptyV2Counters();
  return {
    p: Math.max(1, row.next_p),
    c: Math.max(1, row.next_c),
    l: Math.max(1, row.next_l),
    i: Math.max(1, row.next_i),
    w: Math.max(1, row.next_w),
    g: Math.max(1, row.next_g),
  };
}

function rowToEntry(row: EntryRow): V2HandleEntry {
  return {
    scope: row.scope,
    handle: row.handle,
    prefix: row.prefix as V2HandlePrefix,
    target_key: row.target_key,
    meta: JSON.parse(row.meta_json) as V2HandleMeta,
    created_ms: row.created_ms,
  };
}

function handleNumberOf(prefix: V2HandlePrefix, handle: string): number {
  if (!handle.startsWith(prefix)) throw new TypeError(`handle ${JSON.stringify(handle)} does not match prefix ${prefix}`);
  const rest = handle.slice(1);
  if (!/^(?:0|[1-9][0-9]*)$/u.test(rest)) throw new TypeError(`invalid v2 handle ${JSON.stringify(handle)}`);
  const num = Number(rest);
  if (num === 0 && prefix !== "p" && prefix !== "g") {
    throw new TypeError(`zero handle ${JSON.stringify(handle)} is only valid for prefixes p and g`);
  }
  return num;
}

export function v2HandlesOver(conn: Conn, epochOf: () => Epoch): {
  store: V2HandlesStore;
  forget(): void;
} {
  const { sql, write } = conn;
  const selectScope = sql<ScopeRow>("SELECT next_p, next_c, next_l, next_i, next_w, next_g, g0_used FROM v2_handle_scopes WHERE scope = ?");
  const upsertScope = sql(`INSERT INTO v2_handle_scopes (scope, next_p, next_c, next_l, next_i, next_w, next_g, g0_used, updated_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET
      next_p = max(next_p, excluded.next_p),
      next_c = max(next_c, excluded.next_c),
      next_l = max(next_l, excluded.next_l),
      next_i = max(next_i, excluded.next_i),
      next_w = max(next_w, excluded.next_w),
      next_g = max(next_g, excluded.next_g),
      g0_used = max(g0_used, excluded.g0_used),
      updated_ms = excluded.updated_ms`);
  const markAllG0Used = sql("UPDATE v2_handle_scopes SET g0_used = 1");
  const placeholders = new Array<string>(BATCH).fill("?").join(", ");
  const byHandleBatch = sql<EntryRow>(`SELECT scope, handle, prefix, target_key, meta_json, created_ms FROM v2_handle_entries WHERE scope = ? AND handle IN (${placeholders})`);
  const byTargetBatch = sql<EntryRow>(`SELECT scope, handle, prefix, target_key, meta_json, created_ms FROM v2_handle_entries WHERE scope = ? AND target_key IN (${placeholders})`);
  const byHandleOne = sql<EntryRow>("SELECT scope, handle, prefix, target_key, meta_json, created_ms FROM v2_handle_entries WHERE scope = ? AND handle = ?");
  const byTargetOne = sql<EntryRow>("SELECT scope, handle, prefix, target_key, meta_json, created_ms FROM v2_handle_entries WHERE scope = ? AND target_key = ?");
  const insertEntry = sql("INSERT INTO v2_handle_entries (scope, handle, prefix, target_key, meta_json, created_ms) VALUES (?, ?, ?, ?, ?, ?)");
  const staleScopes = sql<{ scope: string; updated_ms: number }>("SELECT scope, updated_ms FROM v2_handle_scopes WHERE updated_ms < ?");
  const deleteScopeEntries = sql("DELETE FROM v2_handle_entries WHERE scope = ?");
  const deleteStaleEntries = sql("DELETE FROM v2_handle_entries WHERE (scope LIKE 'grant:%' AND created_ms < ?) OR (scope LIKE 'chat:%' AND created_ms < ?)");
  const deleteAllEntries = sql("DELETE FROM v2_handle_entries");

  const runBatch = (statement: typeof byHandleBatch, scope: string, keys: readonly string[]): V2HandleEntry[] => {
    if (keys.length === 0) return [];
    const unique = [...new Set(keys)];
    const found = new Map<string, V2HandleEntry>();
    for (let offset = 0; offset < unique.length; offset += BATCH) {
      const slice = unique.slice(offset, offset + BATCH);
      const pad = slice[0]!;
      while (slice.length < BATCH) slice.push(pad);
      for (const row of statement.all(scope, ...slice)) {
        found.set(row.handle, rowToEntry(row));
      }
    }
    return [...found.values()];
  };

  const store: V2HandlesStore = {
    loadScope(scope) {
      const { epoch } = epochOf();
      const row = selectScope.get(scope);
      const counters = rowToCounters(row);
      return {
        scope,
        epoch,
        counters,
        isNewScope: row === undefined,
        ...(row !== undefined && row.g0_used !== 0 ? { g0Used: true as const } : {}),
      };
    },

    lookupByHandles(scope, handles) {
      const { epoch } = epochOf();
      return { epoch, entries: runBatch(byHandleBatch, scope, handles) };
    },

    lookupByTargets(scope, targetKeys) {
      const { epoch } = epochOf();
      return { epoch, entries: runBatch(byTargetBatch, scope, targetKeys) };
    },

    commitBatch(input) {
      return write((): V2CommitResult => {
        const { epoch, erasing } = epochOf();
        if (erasing) return { erasing: true };
        if (epoch !== input.readEpoch) return { staleEpoch: true };

        const existingRow = selectScope.get(input.scope);
        let g0Used = existingRow !== undefined && existingRow.g0_used !== 0;
        const existing = rowToCounters(existingRow);
        const merged: V2ScopeCounters = {
          p: Math.max(existing.p, input.nextCounters.p, 1),
          c: Math.max(existing.c, input.nextCounters.c, 1),
          l: Math.max(existing.l, input.nextCounters.l, 1),
          i: Math.max(existing.i, input.nextCounters.i, 1),
          w: Math.max(existing.w, input.nextCounters.w, 1),
          g: Math.max(existing.g, input.nextCounters.g, 1),
        };

        if (input.touchOnly === true) {
          upsertScope.run(input.scope, merged.p, merged.c, merged.l, merged.i, merged.w, merged.g, g0Used ? 1 : 0, input.nowMs);
          return { committed: true, entries: [], counters: merged, ...(g0Used ? { g0Used: true as const } : {}) };
        }

        const existingByTarget = new Map<string, V2HandleEntry>();
        for (const entry of runBatch(byTargetBatch, input.scope, input.entries.map((each) => each.target_key))) {
          existingByTarget.set(entry.target_key, entry);
        }

        const resolved: V2HandleEntry[] = [];
        for (const item of input.entries) {
          const prior = existingByTarget.get(item.target_key);
          if (prior !== undefined) {
            resolved.push(prior);
            continue;
          }
          const direct = byTargetOne.get(input.scope, item.target_key);
          if (direct !== undefined) {
            const entry = rowToEntry(direct);
            existingByTarget.set(entry.target_key, entry);
            resolved.push(entry);
            continue;
          }

          let candidateHandle = item.handle;
          let candidateNum = handleNumberOf(item.prefix, candidateHandle);
          const disallowG0 = item.prefix === "g" && candidateNum === 0 && g0Used;
          if (disallowG0) {
            candidateNum = merged.g;
            merged.g = candidateNum + 1;
            candidateHandle = `g${candidateNum}`;
          }
          while (byHandleOne.get(input.scope, candidateHandle) !== undefined) {
            candidateNum = merged[item.prefix];
            merged[item.prefix] = candidateNum + 1;
            candidateHandle = `${item.prefix}${candidateNum}`;
          }
          if (candidateHandle === "g0") g0Used = true;
          if (candidateNum >= 1 && merged[item.prefix] <= candidateNum) {
            merged[item.prefix] = candidateNum + 1;
          }

          const metaJson = JSON.stringify(item.meta);
          insertEntry.run(input.scope, candidateHandle, item.prefix, item.target_key, metaJson, input.nowMs);
          const committedEntry: V2HandleEntry = {
            scope: input.scope,
            handle: candidateHandle,
            prefix: item.prefix,
            target_key: item.target_key,
            meta: item.meta,
            created_ms: input.nowMs,
          };
          existingByTarget.set(committedEntry.target_key, committedEntry);
          resolved.push(committedEntry);
        }

        upsertScope.run(input.scope, merged.p, merged.c, merged.l, merged.i, merged.w, merged.g, g0Used ? 1 : 0, input.nowMs);
        return { committed: true, entries: resolved, counters: merged, ...(g0Used ? { g0Used: true as const } : {}) };
      });
    },

    prune(nowMs) {
      return write((): V2PruneResult => {
        const grantCutoff = nowMs - GRANT_RETENTION_MS;
        const chatCutoff = nowMs - CHAT_RETENTION_MS;
        let grantScopesPruned = 0;
        let chatScopesPruned = 0;
        let entriesDeleted = 0;
        for (const row of staleScopes.all(grantCutoff)) {
          if (row.scope.startsWith("grant:") && row.updated_ms < grantCutoff) {
            const removed = deleteScopeEntries.run(row.scope).changes;
            if (removed > 0) {
              grantScopesPruned += 1;
              entriesDeleted += removed;
            }
          } else if (row.scope.startsWith("chat:") && row.updated_ms < chatCutoff) {
            const removed = deleteScopeEntries.run(row.scope).changes;
            if (removed > 0) {
              chatScopesPruned += 1;
              entriesDeleted += removed;
            }
          }
        }
        entriesDeleted += deleteStaleEntries.run(grantCutoff, chatCutoff).changes;
        return { grantScopesPruned, chatScopesPruned, entriesDeleted };
      });
    },
  };

  return {
    store,
    forget() {
      deleteAllEntries.run();
      markAllG0Used.run();
    },
  };
}
