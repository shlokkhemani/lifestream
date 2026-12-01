import type Database from "better-sqlite3";
import { digest, isSqliteError, type JsonObject } from "@lifestreamprotocol/core";
import { foldText } from "./v2/tokens.js";
import { Work } from "./work.js";

export type EntityType = "person" | "bot" | "business" | "thread" | "place";
export type EntityFilterType = "person" | "thread" | "place";
export type ThreadKind = "messages" | "callaudio" | "ai";
export type EntityReach = Readonly<Record<string, readonly [count: number, firstDay: string, lastDay: string]>>;

export interface EntityHandle {
  readonly id: string;
  readonly kind: string;
  readonly value: string;
  readonly network?: string | null;
  readonly account?: string | null;
}

export interface EntityThreadMeta {
  readonly thread_key: string;
  readonly kind: ThreadKind;
  readonly source_slug: string;
  readonly is_group: boolean;
}

export interface DirectoryThreadInfo {
  readonly thread_key: string;
  readonly kind: ThreadKind;
  readonly title: string;
  readonly source_slug: string;
  readonly is_group: boolean;
  readonly msg_count: number;
  readonly last_ms: number;
  readonly members: readonly string[];
}

export interface EntityDirInput {
  readonly entity_id: string;
  readonly type: EntityType;
  readonly is_self?: boolean;
  readonly name: string;
  readonly subtitle?: string | null;
  readonly handles?: readonly EntityHandle[];
  readonly reach?: EntityReach;
  readonly thread_count?: number;
  readonly last_ms?: number;
  readonly score?: number;
  readonly aliases?: readonly string[];
  readonly thread?: EntityThreadMeta;
}

export interface EntityThreadInput {
  readonly person_id: string;
  readonly kind: ThreadKind;
  readonly thread_key: string;
  readonly title: string;
  readonly source_slug: string;
  readonly is_group: boolean;
  readonly msg_count: number;
  readonly last_ms: number;
  readonly rank_score: number;
}

export interface EntityRecord {
  readonly id: number;
  readonly entity_id: string;
  readonly type: EntityType;
  readonly is_self: boolean;
  readonly name: string;
  readonly subtitle: string | null;
  readonly handles: readonly EntityHandle[];
  readonly reach: EntityReach;
  readonly thread_count: number;
  readonly last_ms: number;
  readonly score: number;
  readonly thread?: EntityThreadMeta;
}

export interface EntityThread {
  readonly person_id: string;
  readonly kind: ThreadKind;
  readonly thread_key: string;
  readonly title: string;
  readonly source_slug: string;
  readonly is_group: boolean;
  readonly msg_count: number;
  readonly last_ms: number;
  readonly rank_score: number;
}

export interface SearchEntityOptions {
  readonly types?: readonly EntityFilterType[];
  readonly limit?: number;
  readonly threadsPerKind?: number;
}

export interface ReadPersonThreadsOptions {
  readonly kind?: ThreadKind;
  readonly limit?: number;
}

export interface EntitySearchHit {
  readonly entity: EntityRecord;
  readonly rank: number;
  readonly tier: number;
  readonly threads: readonly EntityThread[];
}

interface RawEntityRow {
  readonly id: number;
  readonly entity_id: string;
  readonly type: EntityType;
  readonly is_self: number;
  readonly name: string;
  readonly subtitle: string | null;
  readonly handles_json: string;
  readonly reach_json: string;
  readonly thread_count: number;
  readonly last_ms: number;
  readonly score: number;
  readonly thread_meta_json: string | null;
}

interface RawSearchRow extends RawEntityRow {
  readonly fts_aliases: string;
  readonly rank: number;
}

interface RawThreadRow {
  readonly person_id: string;
  readonly kind: ThreadKind;
  readonly thread_key: string;
  readonly title: string;
  readonly source_slug: string;
  readonly is_group: number;
  readonly msg_count: number;
  readonly last_ms: number;
  readonly rank_score: number;
}

const DAY_MS = 86_400_000;
const DECAY_HALF_LIFE_DAYS = 30;
const DIRECTORY_META = "directory:version";
const DEFAULT_SEARCH_LIMIT = 10;
const DEFAULT_THREADS_PER_KIND = 5;
const DEFAULT_READ_THREADS_LIMIT = 25;
const DEFAULT_WORK_BUDGET = 10_000;
const MAX_FETCH_LIMIT = 500;
const SELF_QUERIES = new Set(["me", "self", "myself"]);
const HANDLE_TIER = 1;
const PREFIX_TIER = 2;
export const NAME_TIER = 3;
const PERSON_TYPES: readonly EntityType[] = ["person", "bot", "business"];
const ALL_THREAD_KINDS: readonly ThreadKind[] = ["messages", "callaudio", "ai"];

const ENTITY_COLS = "e.id, e.entity_id, e.type, e.is_self, e.name, e.subtitle, e.handles_json, e.reach_json, e.thread_count, e.last_ms, e.score, e.thread_meta_json";
const BARE_ENTITY_COLS = "id, entity_id, type, is_self, name, subtitle, handles_json, reach_json, thread_count, last_ms, score, thread_meta_json";
const THREAD_COLS = "person_id, kind, thread_key, title, source_slug, is_group, msg_count, last_ms, rank_score";

export const ENTITY_DIR_OWN: readonly string[] = [
  `CREATE TABLE entity_dir (
    id               INTEGER PRIMARY KEY,
    entity_id        TEXT NOT NULL UNIQUE,
    type             TEXT NOT NULL,
    is_self          INTEGER NOT NULL DEFAULT 0,
    name             TEXT NOT NULL,
    subtitle         TEXT,
    handles_json     TEXT NOT NULL,
    reach_json       TEXT NOT NULL,
    thread_count     INTEGER NOT NULL DEFAULT 0,
    last_ms          INTEGER NOT NULL DEFAULT 0,
    score            REAL NOT NULL DEFAULT 0,
    thread_meta_json TEXT
  ) STRICT`,
  "CREATE INDEX entity_dir_type_score ON entity_dir(type, score DESC)",
  "CREATE INDEX entity_dir_self ON entity_dir(is_self)",
  `CREATE TABLE entity_threads (
    person_id   TEXT NOT NULL,
    kind        TEXT NOT NULL,
    thread_key  TEXT NOT NULL,
    title       TEXT NOT NULL,
    source_slug TEXT NOT NULL,
    is_group    INTEGER NOT NULL,
    msg_count   INTEGER NOT NULL,
    last_ms     INTEGER NOT NULL,
    rank_score  REAL NOT NULL,
    PRIMARY KEY (person_id, kind, rank_score DESC, thread_key)
  ) STRICT, WITHOUT ROWID`,
  "CREATE INDEX entity_threads_key ON entity_threads(thread_key, rank_score DESC, person_id ASC)",
  "CREATE VIRTUAL TABLE entity_dir_fts USING fts5(name, aliases, handles, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3')",
  "INSERT INTO entity_dir_fts(entity_dir_fts, rank) VALUES ('rank', 'bm25(10.0, 5.0, 2.0)')",
];

export const DIRECTORY_SQL = {
  searchAll: `SELECT ${ENTITY_COLS}, entity_dir_fts.aliases AS fts_aliases, entity_dir_fts.rank AS rank FROM entity_dir_fts CROSS JOIN entity_dir e ON e.id = entity_dir_fts.rowid WHERE entity_dir_fts MATCH ? ORDER BY rank LIMIT ?`,
  searchOneType: `SELECT ${ENTITY_COLS}, entity_dir_fts.aliases AS fts_aliases, entity_dir_fts.rank AS rank FROM entity_dir_fts CROSS JOIN entity_dir e ON e.id = entity_dir_fts.rowid WHERE entity_dir_fts MATCH ? AND e.type = ? ORDER BY rank LIMIT ?`,
  searchTwoTypes: `SELECT ${ENTITY_COLS}, entity_dir_fts.aliases AS fts_aliases, entity_dir_fts.rank AS rank FROM entity_dir_fts CROSS JOIN entity_dir e ON e.id = entity_dir_fts.rowid WHERE entity_dir_fts MATCH ? AND (e.type = ? OR e.type = ?) ORDER BY rank LIMIT ?`,
  searchThreeTypes: `SELECT ${ENTITY_COLS}, entity_dir_fts.aliases AS fts_aliases, entity_dir_fts.rank AS rank FROM entity_dir_fts CROSS JOIN entity_dir e ON e.id = entity_dir_fts.rowid WHERE entity_dir_fts MATCH ? AND (e.type = ? OR e.type = ? OR e.type = ?) ORDER BY rank LIMIT ?`,
  searchNotType: `SELECT ${ENTITY_COLS}, entity_dir_fts.aliases AS fts_aliases, entity_dir_fts.rank AS rank FROM entity_dir_fts CROSS JOIN entity_dir e ON e.id = entity_dir_fts.rowid WHERE entity_dir_fts MATCH ? AND e.type != ? ORDER BY rank LIMIT ?`,
  readSelf: `SELECT ${BARE_ENTITY_COLS} FROM entity_dir INDEXED BY entity_dir_self WHERE is_self = ? LIMIT ?`,
  topByType: `SELECT ${BARE_ENTITY_COLS} FROM entity_dir INDEXED BY entity_dir_type_score WHERE type = ? ORDER BY score DESC LIMIT ?`,
  personThreadsByKind: `SELECT ${THREAD_COLS} FROM entity_threads WHERE person_id = ? AND kind = ? ORDER BY rank_score DESC, thread_key ASC LIMIT ?`,
  personThreadsAll: `SELECT ${THREAD_COLS} FROM entity_threads WHERE person_id = ? ORDER BY kind ASC, rank_score DESC, thread_key ASC LIMIT ?`,
  threadsByKey: `SELECT ${THREAD_COLS} FROM entity_threads INDEXED BY entity_threads_key WHERE thread_key = ? ORDER BY rank_score DESC, person_id ASC LIMIT ?`,
  entityById: `SELECT ${BARE_ENTITY_COLS} FROM entity_dir WHERE entity_id = ?`,
} as const;

export function clampScore(value: number): number {
  return Number.isFinite(value) ? (value === 0 ? 0 : value) : 0;
}

function clampInt(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const truncated = Math.trunc(value);
  return truncated === 0 ? 0 : truncated;
}

export function threadRankScore(lastMs: number, msgCount: number, nowMs: number): number {
  const safeLast = Number.isFinite(lastMs) ? lastMs : 0;
  const safeNow = Number.isFinite(nowMs) ? nowMs : safeLast;
  const safeCount = Number.isFinite(msgCount) && msgCount > 0 ? msgCount : 0;
  const ageDays = Math.max(0, (safeNow - safeLast) / DAY_MS);
  const decay = safeLast > 0 ? 1 / (1 + ageDays / DECAY_HALF_LIFE_DAYS) : 0;
  return clampScore(0.6 * decay + 0.4 * Math.log(1 + safeCount));
}

export function personEntityId(id: string): string {
  return id.startsWith("person:") ? id : `person:${id}`;
}

export function threadEntityId(key: string): string {
  return key.startsWith("thread:") ? key : `thread:${key}`;
}

export function placeEntityId(slug: string): string {
  return slug.startsWith("place:") ? slug : `place:${slug}`;
}

function isPersonType(type: EntityType): boolean {
  return type === "person" || type === "bot" || type === "business";
}

export function tokenizeDirectoryQuery(query: string): string[] {
  const folded = foldText(query).trim();
  if (folded === "") return [];
  if (/^[+\d\s().-]+$/u.test(folded)) {
    const digits = folded.replace(/[+\s().-]+/gu, "");
    if (digits.length >= 3) return [digits];
  }
  const tokens: string[] = [];
  for (const chunk of folded.split(/\s+/u)) {
    if (chunk === "") continue;
    if (/^[+\d().-]+$/u.test(chunk)) {
      const digits = chunk.replace(/\D+/gu, "");
      if (digits.length >= 3) {
        tokens.push(digits);
        continue;
      }
    }
    for (const part of chunk.split(/[^\p{L}\p{N}]+/u)) {
      if (part !== "") tokens.push(part);
    }
  }
  return tokens;
}

export function buildDirectoryFtsQuery(query: string): string | null {
  const folded = foldText(query).trim();
  if (folded === "") return null;
  if (/^[+\d\s().-]+$/u.test(folded)) {
    const digits = folded.replace(/[+\s().-]+/gu, "");
    if (digits.length >= 3) return `"${digits}"*`;
  }
  const clauses: string[] = [];
  for (const chunk of folded.split(/\s+/u)) {
    if (chunk === "") continue;
    if (chunk.includes("@")) {
      const parts = chunk.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
      if (parts.length >= 2) {
        clauses.push(parts.map((part, at) => (at === parts.length - 1 && part.length >= 2 ? `"${part}"*` : `"${part}"`)).join(" + "));
        continue;
      }
    }
    if (/^[+\d().-]+$/u.test(chunk)) {
      const digits = chunk.replace(/\D+/gu, "");
      if (digits.length >= 3) {
        clauses.push(`"${digits}"*`);
        continue;
      }
    }
    for (const part of chunk.split(/[^\p{L}\p{N}]+/u)) {
      if (part === "") continue;
      clauses.push(part.length >= 2 ? `"${part}"*` : `"${part}"`);
    }
  }
  return clauses.length === 0 ? null : clauses.join(" ");
}

function phoneTokens(raw: string): string[] {
  const digits = raw.replace(/\D+/gu, "");
  if (digits.length < 3) return [];
  const out = [digits];
  if (digits.length > 10) out.push(digits.slice(-10));
  if (digits.length > 7) out.push(digits.slice(-7));
  return out;
}

export function formatFtsHandles(handles: readonly EntityHandle[]): string {
  const tokens = new Set<string>();
  for (const handle of handles) {
    const value = handle.value.trim();
    const afterColon = handle.id.includes(":") ? handle.id.slice(handle.id.indexOf(":") + 1) : handle.id;
    if (handle.kind === "phone" || /^[+\d\s().-]+$/u.test(value)) {
      for (const token of [...phoneTokens(value), ...phoneTokens(afterColon)]) tokens.add(token);
      continue;
    }
    if (handle.kind === "jid") {
      const local = afterColon.includes("@") ? afterColon.slice(0, afterColon.indexOf("@")) : afterColon;
      if (/^\d{3,}$/u.test(local)) {
        for (const token of phoneTokens(local)) tokens.add(token);
      } else if (value !== "") {
        tokens.add(value.toLowerCase());
      }
      continue;
    }
    if (handle.kind === "email" || value.includes("@")) {
      const email = (value.includes("@") ? value : afterColon).trim().toLowerCase();
      if (email !== "") tokens.add(email);
      continue;
    }
    if (value !== "") tokens.add(value.toLowerCase());
  }
  return [...tokens].sort(compare).join(" ");
}

export function formatFtsAliases(name: string, aliases: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (value: string) => {
    const trimmed = value.trim();
    if (trimmed === "") return;
    const key = foldText(trimmed);
    if (key === "" || seen.has(key)) return;
    seen.add(key);
    out.push(trimmed);
  };
  const nameKey = foldText(name.trim());
  const addElided = (value: string) => {
    const elided = value.replace(/(\p{L})['\u2018\u2019](\p{L})/gu, "$1$2");
    if (elided !== value) add(elided);
  };
  addElided(name);
  for (const alias of aliases) {
    if (foldText(alias.trim()) !== nameKey) add(alias);
    addElided(alias);
  }
  return out.join("\n");
}

interface NormalizedEntry {
  readonly entity_id: string;
  readonly type: EntityType;
  readonly is_self: number;
  readonly name: string;
  readonly subtitle: string | null;
  readonly handles_json: string;
  readonly reach_json: string;
  readonly thread_count: number;
  readonly last_ms: number;
  readonly score: number;
  readonly thread_meta_json: string | null;
  readonly fts_aliases: string;
  readonly fts_handles: string;
}

interface NormalizedThread {
  readonly person_id: string;
  readonly kind: ThreadKind;
  readonly thread_key: string;
  readonly title: string;
  readonly source_slug: string;
  readonly is_group: number;
  readonly msg_count: number;
  readonly last_ms: number;
  readonly rank_score: number;
}

function normalizeEntries(entries: readonly EntityDirInput[]): NormalizedEntry[] {
  const byId = new Map<string, NormalizedEntry>();
  for (const entry of entries) {
    const handles = entry.handles ?? [];
    const subtitle = entry.subtitle != null && entry.subtitle.trim() !== "" ? entry.subtitle.trim() : null;
    const thread_meta_json = entry.thread === undefined
      ? null
      : JSON.stringify({
        thread_key: entry.thread.thread_key,
        kind: entry.thread.kind,
        source_slug: entry.thread.source_slug,
        is_group: entry.thread.is_group,
      });
    const normalized: NormalizedEntry = {
      entity_id: entry.entity_id,
      type: entry.type,
      is_self: entry.is_self === true ? 1 : 0,
      name: entry.name,
      subtitle,
      handles_json: JSON.stringify(handles),
      reach_json: JSON.stringify(entry.reach ?? {}),
      thread_count: Math.max(0, clampInt(entry.thread_count ?? 0)),
      last_ms: Math.max(0, clampInt(entry.last_ms ?? 0)),
      score: clampScore(entry.score ?? 0),
      thread_meta_json,
      fts_aliases: formatFtsAliases(entry.name, entry.aliases ?? []),
      fts_handles: formatFtsHandles(handles),
    };
    const held = byId.get(normalized.entity_id);
    if (held === undefined || normalized.score > held.score) byId.set(normalized.entity_id, normalized);
  }
  return [...byId.values()].sort((left, right) => compare(left.entity_id, right.entity_id));
}

function normalizeThreads(threads: readonly EntityThreadInput[]): NormalizedThread[] {
  const byKey = new Map<string, NormalizedThread>();
  for (const thread of threads) {
    const normalized: NormalizedThread = {
      person_id: thread.person_id,
      kind: thread.kind,
      thread_key: thread.thread_key,
      title: thread.title,
      source_slug: thread.source_slug,
      is_group: thread.is_group ? 1 : 0,
      msg_count: Math.max(0, clampInt(thread.msg_count)),
      last_ms: Math.max(0, clampInt(thread.last_ms)),
      rank_score: clampScore(thread.rank_score),
    };
    const key = `${normalized.person_id}\0${normalized.kind}\0${normalized.thread_key}`;
    const held = byKey.get(key);
    if (held === undefined || normalized.rank_score > held.rank_score) byKey.set(key, normalized);
  }
  return [...byKey.values()].sort(
    (left, right) => compare(left.person_id, right.person_id)
      || compare(left.kind, right.kind)
      || right.rank_score - left.rank_score
      || compare(left.thread_key, right.thread_key),
  );
}

function readDirectoryMeta(db: Database.Database): { hasMeta: boolean; value: string | undefined } {
  try {
    const value = db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(DIRECTORY_META) as string | undefined;
    return { hasMeta: true, value };
  } catch (error) {
    if (isSqliteError(error) && /no such table/u.test(error.message)) return { hasMeta: false, value: undefined };
    throw error;
  }
}

export function writeEntityDirectory(
  db: Database.Database,
  entries: readonly EntityDirInput[],
  threads: readonly EntityThreadInput[],
): { written: number; removed: number } {
  const normalizedEntries = normalizeEntries(entries);
  const normalizedThreads = normalizeThreads(threads);
  const version = digest({ entries: normalizedEntries, threads: normalizedThreads } as unknown as JsonObject);
  const meta = readDirectoryMeta(db);
  if (meta.hasMeta && meta.value === version) return { written: 0, removed: 0 };

  const writeAll = (): { written: number; removed: number } => {
    db.prepare("DELETE FROM entity_dir_fts").run();
    const removedDir = db.prepare("DELETE FROM entity_dir").run().changes;
    const removedThreads = db.prepare("DELETE FROM entity_threads").run().changes;

    const putDir = db.prepare(
      "INSERT INTO entity_dir (id, entity_id, type, is_self, name, subtitle, handles_json, reach_json, thread_count, last_ms, score, thread_meta_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const putFts = db.prepare("INSERT INTO entity_dir_fts (rowid, name, aliases, handles) VALUES (?, ?, ?, ?)");
    const putThread = db.prepare(
      "INSERT INTO entity_threads (person_id, kind, thread_key, title, source_slug, is_group, msg_count, last_ms, rank_score) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );

    let id = 1;
    for (const entry of normalizedEntries) {
      putDir.run(
        id,
        entry.entity_id,
        entry.type,
        entry.is_self,
        entry.name,
        entry.subtitle,
        entry.handles_json,
        entry.reach_json,
        entry.thread_count,
        entry.last_ms,
        entry.score,
        entry.thread_meta_json,
      );
      putFts.run(id, entry.name, entry.fts_aliases, entry.fts_handles);
      id++;
    }
    for (const thread of normalizedThreads) {
      putThread.run(
        thread.person_id,
        thread.kind,
        thread.thread_key,
        thread.title,
        thread.source_slug,
        thread.is_group,
        thread.msg_count,
        thread.last_ms,
        thread.rank_score,
      );
    }
    if (meta.hasMeta) {
      db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(DIRECTORY_META, version);
    }
    return {
      written: normalizedEntries.length + normalizedThreads.length,
      removed: removedDir + removedThreads,
    };
  };

  return db.inTransaction ? writeAll() : db.transaction(writeAll)();
}

function parseEntity(row: RawEntityRow): EntityRecord {
  const thread = row.thread_meta_json === null ? undefined : (JSON.parse(row.thread_meta_json) as EntityThreadMeta);
  return {
    id: row.id,
    entity_id: row.entity_id,
    type: row.type,
    is_self: row.is_self === 1,
    name: row.name,
    subtitle: row.subtitle,
    handles: JSON.parse(row.handles_json) as EntityHandle[],
    reach: JSON.parse(row.reach_json) as EntityReach,
    thread_count: row.thread_count,
    last_ms: row.last_ms,
    score: clampScore(row.score),
    ...(thread === undefined ? {} : { thread }),
  };
}

function parseThread(row: RawThreadRow): EntityThread {
  return {
    person_id: row.person_id,
    kind: row.kind,
    thread_key: row.thread_key,
    title: row.title,
    source_slug: row.source_slug,
    is_group: row.is_group === 1,
    msg_count: row.msg_count,
    last_ms: row.last_ms,
    rank_score: clampScore(row.rank_score),
  };
}

function parseLegacyThreadSubtitle(
  subtitle: string | null,
  rawKey: string,
): { readonly kind: ThreadKind; readonly source_slug: string; readonly is_group: boolean } {
  const trimmed = subtitle?.trim() ?? "";
  const fallbackSource = rawKey.includes(":") ? rawKey.slice(0, rawKey.indexOf(":")) : "";
  if (trimmed.endsWith(" · callaudio")) {
    return {
      kind: "callaudio",
      source_slug: trimmed.slice(0, -" · callaudio".length).trim() || fallbackSource,
      is_group: false,
    };
  }
  if (trimmed.endsWith(" · ai")) {
    return {
      kind: "ai",
      source_slug: trimmed.slice(0, -" · ai".length).trim() || fallbackSource,
      is_group: false,
    };
  }
  if (trimmed.endsWith(" group")) {
    return {
      kind: "messages",
      source_slug: trimmed.slice(0, -" group".length).trim() || fallbackSource,
      is_group: true,
    };
  }
  return {
    kind: "messages",
    source_slug: trimmed || fallbackSource,
    is_group: false,
  };
}

function reachCountOf(reach: EntityReach, kind: ThreadKind): number {
  const direct = reach[kind]?.[0];
  if (direct !== undefined) return direct;
  const first = Object.values(reach)[0]?.[0];
  return first ?? 0;
}

function meterOf(work?: Work): Work {
  return work ?? new Work(DEFAULT_WORK_BUDGET, false);
}

export function readSelfEntity(db: Database.Database, work?: Work): EntityRecord | undefined {
  const meter = meterOf(work);
  const { rows } = meter.walk<RawEntityRow>(db.prepare(DIRECTORY_SQL.readSelf), [1], 1);
  return rows[0] === undefined ? undefined : parseEntity(rows[0]);
}

export function readEntitiesById(
  db: Database.Database,
  entityIds: readonly string[],
  work?: Work,
): Map<string, EntityRecord> {
  const meter = meterOf(work);
  const statement = db.prepare(DIRECTORY_SQL.entityById);
  const found = new Map<string, EntityRecord>();
  for (const entityId of entityIds) {
    if (found.has(entityId)) continue;
    const row = meter.point<RawEntityRow>(statement, [entityId]);
    if (row !== undefined) found.set(entityId, parseEntity(row));
  }
  return found;
}

export function readPersonThreads(
  db: Database.Database,
  personId: string,
  options: ReadPersonThreadsOptions = {},
  work?: Work,
): EntityThread[] {
  const limit = Math.max(0, clampInt(options.limit ?? DEFAULT_READ_THREADS_LIMIT));
  if (limit === 0) return [];
  const meter = meterOf(work);
  if (options.kind !== undefined) {
    const { rows } = meter.walk<RawThreadRow>(db.prepare(DIRECTORY_SQL.personThreadsByKind), [personId, options.kind], limit);
    return rows.map(parseThread);
  }
  const { rows } = meter.walk<RawThreadRow>(db.prepare(DIRECTORY_SQL.personThreadsAll), [personId], limit);
  return rows.map(parseThread);
}

export function readThreadByKey(
  db: Database.Database,
  threadKey: string,
  work?: Work,
): DirectoryThreadInfo | undefined {
  const rawKey = threadKey.startsWith("thread:") ? threadKey.slice(7) : threadKey;
  if (rawKey === "") return undefined;
  const meter = meterOf(work);
  const rawEntity = meter.point<RawEntityRow>(db.prepare(DIRECTORY_SQL.entityById), [threadEntityId(rawKey)]);
  const entity = rawEntity !== undefined && rawEntity.type === "thread" ? parseEntity(rawEntity) : undefined;
  const threadRows = meter.walk<RawThreadRow>(db.prepare(DIRECTORY_SQL.threadsByKey), [rawKey], MAX_FETCH_LIMIT).rows.map(parseThread);
  if (entity === undefined && threadRows.length === 0) return undefined;

  const seenMembers = new Set<string>();
  const members: string[] = [];
  for (const row of threadRows) {
    if (seenMembers.has(row.person_id)) continue;
    seenMembers.add(row.person_id);
    members.push(row.person_id);
  }

  const firstRow = threadRows[0];
  if (entity !== undefined && entity.thread !== undefined) {
    const meta = entity.thread;
    return {
      thread_key: meta.thread_key,
      kind: meta.kind,
      title: entity.name,
      source_slug: meta.source_slug,
      is_group: meta.is_group,
      msg_count: Math.max(reachCountOf(entity.reach, meta.kind), firstRow?.msg_count ?? 0),
      last_ms: Math.max(entity.last_ms, firstRow?.last_ms ?? 0),
      members,
    };
  }
  if (firstRow !== undefined) {
    return {
      thread_key: firstRow.thread_key,
      kind: firstRow.kind,
      title: firstRow.title,
      source_slug: firstRow.source_slug,
      is_group: firstRow.is_group,
      msg_count: firstRow.msg_count,
      last_ms: firstRow.last_ms,
      members,
    };
  }
  const legacy = parseLegacyThreadSubtitle(entity!.subtitle, rawKey);
  return {
    thread_key: rawKey,
    kind: legacy.kind,
    title: entity!.name,
    source_slug: legacy.source_slug,
    is_group: legacy.is_group,
    msg_count: reachCountOf(entity!.reach, legacy.kind),
    last_ms: entity!.last_ms,
    members,
  };
}

function expandTypes(types: readonly EntityFilterType[] | undefined): readonly EntityType[] | null {
  if (types === undefined || types.length === 0) return null;
  const set = new Set<EntityType>();
  for (const filter of types) {
    if (filter === "person") {
      for (const each of PERSON_TYPES) set.add(each);
    } else if (filter === "thread") {
      set.add("thread");
    } else if (filter === "place") {
      set.add("place");
    }
  }
  if (set.size === 0 || set.size === 5) return null;
  return [...set];
}

function searchQueryFor(types: readonly EntityType[] | null): { sql: string; extraParams: readonly EntityType[] } {
  if (types === null) return { sql: DIRECTORY_SQL.searchAll, extraParams: [] };
  if (types.length === 1) return { sql: DIRECTORY_SQL.searchOneType, extraParams: types };
  if (types.length === 2) return { sql: DIRECTORY_SQL.searchTwoTypes, extraParams: types };
  if (types.length === 3) return { sql: DIRECTORY_SQL.searchThreeTypes, extraParams: types };
  const missing: EntityType = types.includes("place") ? "thread" : "place";
  return { sql: DIRECTORY_SQL.searchNotType, extraParams: [missing] };
}

function loadThreadsByKinds(db: Database.Database, personId: string, threadsPerKind: number, meter: Work): EntityThread[] {
  if (threadsPerKind <= 0) return [];
  const all: EntityThread[] = [];
  for (const kind of ALL_THREAD_KINDS) {
    all.push(...readPersonThreads(db, personId, { kind, limit: threadsPerKind }, meter));
  }
  return all;
}

export interface RankedMatch {
  readonly tier: number;
  readonly rank: number;
  readonly entity: Pick<EntityRecord, "type" | "score" | "entity_id">;
}

export function compareMatches(left: RankedMatch, right: RankedMatch): number {
  return right.tier - left.tier
    || Number(left.entity.type === "thread") - Number(right.entity.type === "thread")
    || right.entity.score - left.entity.score
    || left.rank - right.rank
    || compare(left.entity.entity_id, right.entity.entity_id);
}

function wordsOf(text: string): string[] {
  return text.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function namesOf(row: RawSearchRow): string[] {
  const aliases = row.fts_aliases === "" ? [] : row.fts_aliases.split("\n").map((each) => foldText(each).trim()).filter(Boolean);
  return [foldText(row.name).trim(), ...aliases];
}

export function exactEntityMatches(
  db: Database.Database,
  query: string,
  types: readonly EntityFilterType[],
  work?: Work,
): EntityRecord[] {
  const folded = foldText(query).trim();
  const words = wordsOf(folded);
  if (words.length === 0) return [];
  const { sql, extraParams } = searchQueryFor(expandTypes(types));
  const phrase = `{name aliases} : "${words.join(" ")}"`;
  return meterOf(work).walk<RawSearchRow>(db.prepare(sql), [phrase, ...extraParams], MAX_FETCH_LIMIT).rows
    .filter((row) => namesOf(row).includes(folded))
    .map(parseEntity);
}

export function searchEntityDir(
  db: Database.Database,
  query: string,
  options: SearchEntityOptions = {},
  work?: Work,
): EntitySearchHit[] {
  const limit = Math.max(0, clampInt(options.limit ?? DEFAULT_SEARCH_LIMIT));
  if (limit === 0) return [];
  const threadsPerKind = Math.max(0, clampInt(options.threadsPerKind ?? DEFAULT_THREADS_PER_KIND));
  const meter = meterOf(work);
  const folded = foldText(query).trim();
  if (folded === "") return [];

  const allowed = expandTypes(options.types);
  const allowsPerson = allowed === null || allowed.includes("person");
  if (allowsPerson && SELF_QUERIES.has(folded)) {
    const self = readSelfEntity(db, meter);
    if (self !== undefined) {
      return [{ entity: self, rank: 0, tier: NAME_TIER, threads: loadThreadsByKinds(db, self.entity_id, threadsPerKind, meter) }];
    }
  }

  const ftsQuery = buildDirectoryFtsQuery(query);
  if (ftsQuery === null) return [];

  const { sql, extraParams } = searchQueryFor(allowed);
  const stmt = db.prepare(sql);
  const fetchLimit = Math.min(Math.max(limit * 10, 150), MAX_FETCH_LIMIT);
  const merged = new Map<number, RawSearchRow>();
  if (!query.includes("@") && !/^[+\d\s().-]+$/u.test(folded)) {
    const nameMatch = `{name aliases} : (${ftsQuery})`;
    for (const row of meter.walk<RawSearchRow>(stmt, [nameMatch, ...extraParams], MAX_FETCH_LIMIT).rows) {
      merged.set(row.id, row);
    }
  }
  for (const row of meter.walk<RawSearchRow>(stmt, [ftsQuery, ...extraParams], fetchLimit).rows) {
    const existing = merged.get(row.id);
    if (existing === undefined || row.rank < existing.rank) merged.set(row.id, row);
  }
  const rawRows = [...merged.values()];
  if (rawRows.length === 0) return [];

  const queryWords = tokenizeDirectoryQuery(query);
  const tierOf = (row: RawSearchRow): number => {
    const names = namesOf(row);
    if (names.includes(folded)) return NAME_TIER;
    if (queryWords.length === 0) return HANDLE_TIER;
    const wordLists = names.map(wordsOf);
    if (wordLists.some((words) => queryWords.every((q) => words.includes(q)))) return NAME_TIER;
    if (wordLists.some((words) => queryWords.every((q) => words.some((w) => w.startsWith(q))))) return PREFIX_TIER;
    return HANDLE_TIER;
  };
  const ranked = rawRows
    .map((row) => ({ row, entity: { ...row, score: clampScore(row.score) }, rank: row.rank, tier: tierOf(row) }))
    .sort(compareMatches);

  const threadsByPerson = new Map<string, EntityThread[]>();
  const suppressedOf = (personIds: ReadonlySet<string>): Set<string> => {
    const suppressed = new Set<string>();
    for (const personId of personIds) {
      for (const thread of threadsByPerson.get(personId) ?? []) {
        if (!thread.is_group) suppressed.add(threadEntityId(thread.thread_key));
      }
    }
    return suppressed;
  };

  const candidatePeople = new Set<string>();
  for (const { row } of ranked) {
    if (!isPersonType(row.type)) continue;
    candidatePeople.add(row.entity_id);
    if (candidatePeople.size <= limit) {
      threadsByPerson.set(row.entity_id, loadThreadsByKinds(db, row.entity_id, threadsPerKind, meter));
    }
  }

  let selected = ranked.filter(({ row }) => !suppressedOf(candidatePeople).has(row.entity_id)).slice(0, limit);
  const finalPeople = new Set(selected.filter(({ row }) => isPersonType(row.type)).map(({ row }) => row.entity_id));
  if (finalPeople.size < candidatePeople.size) {
    const finalSuppressed = suppressedOf(finalPeople);
    selected = ranked.filter(({ row }) => !finalSuppressed.has(row.entity_id)).slice(0, limit);
  }

  return selected.map(({ row, tier }) => {
    const entity = parseEntity(row);
    let threads = threadsByPerson.get(entity.entity_id);
    if (threads === undefined) {
      threads = isPersonType(entity.type) ? loadThreadsByKinds(db, entity.entity_id, threadsPerKind, meter) : [];
    }
    return { entity, rank: clampScore(row.rank), tier, threads };
  });
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
