import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type Database from "better-sqlite3";
import {
  accountOf, addDays, CHECKPOINT_PAGES, civilDay, dayBounds, flush, GONE, isSqliteError, selects,
  type DaySettings, type Head, type HomeFolder, type OpenView, type RecordRef, type SourceRow, type Statement, type StoreKind, type Version,
} from "@lifestreamprotocol/core";
import { RENDERER_VERSION, textFamilyOf, type Change, type Family, type MailTag, type NameSpan } from "@lifestreamprotocol/families";
import { dayFile, readDayHead } from "../derive.js";
import { openEmbedder, type Embedder } from "../embedder.js";
import { failpoint } from "../failpoint.js";
import type { Forgetting, HeldDays, Index, IndexCursor, IndexState } from "../index-file.js";
import { errorText, homeFault, type HelperEnv } from "../jobs.js";
import { readHome } from "../lifecycle.js";
import type { MarkQueue, QueueFile } from "../marking.js";
import { readerOf } from "../registry.js";
import { busy, meaningSettingsOf, type EmbedWaits } from "../screen-index.js";
import {
  changeVectorModel, compactVectors, createVectorTables, landVectors, purgeVectors, scopeOf, sliceAndNormalize, sweepVectorFiles, vectorFiles, yearShardOf,
  type VectorAsked, type VectorConfig, type VectorFile, type VectorReply, type VectorScope,
} from "../screen-vectors.js";
import { isDated, readDay, RUN_DAYS, searchInputs, textFamilies, textsOf } from "../search.js";
import {
  statementName, type Against, type IndexedDay, type IndexPosition, type RecordEntry, type Texts, type Unmarked,
} from "../search-index.js";
import { meaningModel } from "../search-route.js";
import { TIMED, UNTIMED } from "../search-scan.js";
import { Work } from "../work.js";
import { allocateMillisecondSlot, embedPass, removeDbFiles, sweepGenerations, type EmbedReport } from "./embed-pass.js";
import {
  ALL_TAG, canonicalHandle, comboPairs, factFtsTableName, FACTS_V2_FORMAT, FACTS_V2_SCHEMA, FactsLayerV2, familyTagV2, handleTagV2,
  lookupKvExactV2, measureSlotOf, pointFactV2, scanFactFtsV2, sourceTagV2, threadTagV2, walkDayTotalsV2, walkFactsV2, walkTallyMonthsV2, yearOfDay,
  type DayTotalRow, type FactCoveringRow, type FactFtsHit, type FactFullRow, type TallyMonthRow,
} from "./index-facts.js";
import {
  extractHandles, foldText, indexCodeVariants, openSkeletons, SKELETONS_SCHEMA, vocabularyWordsOf, type SkeletonStore,
} from "./tokens.js";

export * from "./index-facts.js";

export const INDEX_V2_FORMAT = "v2-2";
export const INDEX_V2_STORE: StoreKind = { role: "index", remade: true };
export const INDEX_V2_VECTOR_DIM = 384;
const DAYS_FILLED = "filled";

export const BURST_GAP_MS = 5 * 60_000;
export const BURST_MAX_ITEMS = 10;
export const BURST_MAX_CHARS = 2_000;
export const MAX_BURST_SPAN_MS = 30 * 60_000;

export const CHUNK_TRIGGER_CHARS = 2_400;
export const CHUNK_TARGET_CHARS = 1_800;
export const CHUNK_OVERLAP_CHARS = 200;

export const SCAN_BUDGET = 5_000;
export const NEWEST_YEAR_BUDGET = 1_500;

export const BURST_FAMILIES: ReadonlySet<string> = new Set(["messages", "ai", "callaudio"]);
export const TOLD_FAMILIES: ReadonlySet<string> = new Set(["voice", "callaudio"]);

const VALID_YEAR = /^\d{4}$/u;
const BUSY_MS = 60_000;
const READ_WAIT_MS = 5_000;
const MARK_WAIT_MS = 100;
const CACHE_KB = 131_072;
const ERASED_US = -1;
const WHOLE = Number.MAX_SAFE_INTEGER - 1;
const CHUNK_STATEMENTS = 2_000;
const RUN_STATEMENTS = 50_000;
const RUN_MS = 60_000;
const HELD_WAIT_MS = 10_000;
const EMBED_AGAIN_MS = 60_000;

const SCHEMA_V2 = `
CREATE TABLE IF NOT EXISTS meta (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS search_units (
  slot INTEGER PRIMARY KEY,
  unit_kind TEXT NOT NULL,
  family TEXT NOT NULL,
  source TEXT NOT NULL,
  accounts TEXT NOT NULL,
  thread_key TEXT,
  day TEXT NOT NULL,
  year TEXT NOT NULL,
  start_ms INTEGER,
  end_ms INTEGER,
  dated INTEGER NOT NULL DEFAULT 0,
  bulk INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 1,
  item_count INTEGER NOT NULL DEFAULT 1,
  char_count INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '',
  meta TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  items_json TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  vyear TEXT,
  vrow INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS search_units_day ON search_units(day, family, slot);
CREATE INDEX IF NOT EXISTS search_units_family_day ON search_units(family, day, slot);
CREATE INDEX IF NOT EXISTS search_units_thread ON search_units(thread_key, day, slot) WHERE thread_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS search_units_open ON search_units(thread_key, day, closed) WHERE closed = 0;
CREATE INDEX IF NOT EXISTS search_units_hash ON search_units(text_hash);
CREATE INDEX IF NOT EXISTS search_units_vec_day ON search_units(day, vyear, vrow) WHERE vrow IS NOT NULL;

CREATE TABLE IF NOT EXISTS unit_records (
  account TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  source TEXT NOT NULL,
  slot INTEGER NOT NULL,
  item_idx INTEGER NOT NULL,
  version TEXT NOT NULL,
  PRIMARY KEY (account, kind, key, source, slot, item_idx)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS unit_records_slot ON unit_records(slot);

CREATE TABLE IF NOT EXISTS unit_items (
  family TEXT NOT NULL,
  item TEXT NOT NULL,
  slot INTEGER NOT NULL,
  item_idx INTEGER NOT NULL,
  PRIMARY KEY (family, item, slot)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS unit_items_slot ON unit_items(slot);

CREATE TABLE IF NOT EXISTS days (
  day TEXT PRIMARY KEY,
  inputs TEXT NOT NULL,
  mtime_us INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS thread_days (
  thread_key TEXT NOT NULL,
  day TEXT NOT NULL,
  first_slot INTEGER NOT NULL,
  last_slot INTEGER NOT NULL,
  item_count INTEGER NOT NULL,
  PRIMARY KEY (thread_key, day)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS fts_shards (
  kind TEXT NOT NULL,
  year TEXT NOT NULL,
  PRIMARY KEY (kind, year)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS v2_embed_queue (
  text_hash TEXT PRIMARY KEY,
  day TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS v2_embed_queue_day ON v2_embed_queue(day);

CREATE TABLE IF NOT EXISTS v2_embed_skipped (
  text_hash TEXT PRIMARY KEY
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS unmarked (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  slot INTEGER NOT NULL UNIQUE
) STRICT;
`;

export function searchV2FileOf(root: string, machine: string): string {
  return join(machine, "search", readHome(root).id, "index-v2.db");
}

function lineAccountsOf(record: RecordRef | undefined, stated: readonly string[] | undefined, told: ReadonlySet<string> | undefined): string {
  const accounts = new Set(stated ?? (record === undefined ? [] : [accountOf(record.source)]));
  for (const account of told ?? []) accounts.add(account);
  return [...accounts].sort().join("\x1e");
}

export function accountsRestedOn(row: { readonly accounts: string; readonly source: string }): string[] {
  if (row.accounts !== "") return row.accounts.split("\x1e");
  if (row.source === "") return [];
  return [row.source.includes(":") ? accountOf(row.source) : row.source];
}

function stemOf(file: string): string {
  return basename(file).replace(/\.db$/u, "");
}

export function buildingV2FileOf(file: string): string {
  return join(dirname(file), `${stemOf(file)}.building.db`);
}

export function vectorsV2RootOf(file: string): string {
  return join(dirname(file), "v2-index-vectors");
}

export function vectorsV2DirOf(file: string, generation: string): string {
  return join(vectorsV2RootOf(file), generation);
}

export function unitFtsTableName(year: string): string {
  if (!VALID_YEAR.test(year)) throw new Error(`invalid fts year ${JSON.stringify(year)}`);
  return `fts_${year}`;
}

export function ensureUnitFtsShard(db: Database.Database, year: string): string {
  const table = unitFtsTableName(year);
  const exists = db.prepare("SELECT 1 FROM fts_shards WHERE kind = 'unit' AND year = ?").pluck().get(year);
  if (exists !== undefined) return table;
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
      title_col, meta_col, body_col, tags_col,
      content='', contentless_delete=1,
      tokenize='unicode61 remove_diacritics 2',
      prefix='3'
    );
    INSERT INTO ${table}(${table}, rank) VALUES ('rank', 'bm25(8.0, 5.0, 1.0, 0.0)');
    INSERT INTO ${table}(${table}, rank) VALUES ('secure-delete', 1);
  `);
  db.prepare("INSERT OR IGNORE INTO fts_shards (kind, year) VALUES ('unit', ?)").run(year);
  return table;
}

export function vectorConfigOf(zone: string): VectorConfig {
  return {
    dim: INDEX_V2_VECTOR_DIM,
    sketch: true,
    shardOf: (ms: number) => yearShardOf(ms, zone),
    shardOfDay: (day: string) => yearOfDay(day),
    tables: {
      meta: "meta",
      files: "v2_vector_file",
      vectors: "v2_vector",
      queue: "v2_embed_queue",
      units: "search_units",
      shardColumn: "year",
      unitShardColumn: "vyear",
      unitRowColumn: "vrow",
      unitDayColumn: "day",
      hashColumn: "text_hash",
    },
  };
}

export interface MailBulkInput {
  readonly bulk?: boolean | undefined;
  readonly route?: "read" | "bulk" | "junk" | undefined;
  readonly mailTag?: Pick<MailTag, "from" | "kind"> | null | undefined;
  readonly listUnsubscribe?: string | null | undefined;
  readonly listId?: string | null | undefined;
  readonly precedence?: string | null | undefined;
  readonly hasVevent?: boolean | undefined;
  readonly headers?: Readonly<Record<string, string | undefined>> | undefined;
  readonly text?: string | undefined;
}

export function isBulkMail(input: MailBulkInput): boolean {
  if (input.bulk === true) return true;
  if (input.route === "bulk" || input.route === "junk") return true;
  if (input.mailTag != null) {
    if (input.mailTag.from === "machine") return true;
    if (input.mailTag.kind === "newsletter" || input.mailTag.kind === "promotion" || input.mailTag.kind === "invite") return true;
  }
  if (input.listUnsubscribe != null && input.listUnsubscribe.trim() !== "") return true;
  if (input.listId != null && input.listId.trim() !== "") return true;
  const prec = input.precedence?.trim().toLowerCase();
  if (prec === "bulk" || prec === "list") return true;
  if (input.headers !== undefined) {
    for (const [k, v] of Object.entries(input.headers)) {
      if (v === undefined || v.trim() === "") continue;
      const lower = k.toLowerCase();
      if (lower === "list-unsubscribe" || lower === "list-id") return true;
      if (lower === "precedence" && (v.trim().toLowerCase() === "bulk" || v.trim().toLowerCase() === "list")) return true;
    }
  }
  if (input.hasVevent === true) return true;
  if (input.text !== undefined) {
    if (/BEGIN:VEVENT\b/u.test(input.text) || /\[invitation:/u.test(input.text) || /\bList-Unsubscribe\s*:/iu.test(input.text)) return true;
  }
  return false;
}

export function chunkDocument(
  text: string,
  triggerChars = CHUNK_TRIGGER_CHARS,
  targetChars = CHUNK_TARGET_CHARS,
  overlapChars = CHUNK_OVERLAP_CHARS,
): string[] {
  if (text.length <= triggerChars) return [text];
  const paragraphs = text.split(/\n{2,}/u).map((p) => p.trim()).filter((p) => p.length > 0);
  const units: string[] = [];
  for (const para of paragraphs) {
    if (para.length <= targetChars) {
      units.push(para);
      continue;
    }
    let offset = 0;
    while (offset < para.length) {
      if (para.length - offset <= targetChars) {
        units.push(para.slice(offset));
        break;
      }
      let cut = offset + targetChars;
      const space = para.lastIndexOf(" ", cut);
      if (space > offset + Math.floor(targetChars / 2)) cut = space;
      units.push(para.slice(offset, cut).trim());
      offset = Math.max(offset + 1, cut - overlapChars);
      while (offset < para.length && para[offset] === " ") offset++;
    }
  }
  if (units.length <= 1) return units.length === 0 ? [text] : units;

  const chunks: string[] = [];
  let current = "";
  for (const unit of units) {
    if (current === "") {
      current = unit;
      continue;
    }
    if (current.length + 2 + unit.length <= targetChars) {
      current = `${current}\n\n${unit}`;
      continue;
    }
    chunks.push(current);
    const tail = overlapTail(current, overlapChars);
    current = tail === "" ? unit : `${tail}\n\n${unit}`;
  }
  if (current !== "") chunks.push(current);
  return chunks;
}

function overlapTail(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length === 0) return "";
  if (text.length <= maxChars) return text;
  const start = text.length - maxChars;
  const space = text.indexOf(" ", start);
  const cut = space >= 0 && space < text.length - 16 ? space + 1 : start;
  return text.slice(cut).trim();
}

export interface UnitItemSlice {
  readonly n?: number;
  readonly item?: string;
  readonly record?: RecordRef;
  readonly version?: string;
  readonly start_ms: number | null;
  readonly end_ms: number | null;
  readonly sender?: readonly string[];
  readonly who?: readonly string[];
  readonly is_group?: boolean;
  readonly text: string;
  readonly title?: string;
  readonly names?: readonly NameSpan[];
  readonly pictures?: number;
  readonly dated?: boolean;
  readonly unit?: string;
  readonly link?: string | null;
  readonly chunk_index?: number;
  readonly chunk_count?: number;
  readonly day?: string;
  readonly accounts?: string;
}

export interface BurstItemInput {
  readonly family: string;
  readonly source: string;
  readonly threadKey: string;
  readonly isGroup?: boolean | undefined;
  readonly n?: number | undefined;
  readonly item?: string | undefined;
  readonly record?: RecordRef | undefined;
  readonly version?: string | undefined;
  readonly start_ms: number;
  readonly end_ms?: number | null | undefined;
  readonly sender?: readonly string[] | undefined;
  readonly who?: readonly string[] | undefined;
  readonly text: string;
  readonly title?: string | undefined;
  readonly names?: readonly NameSpan[] | undefined;
  readonly pictures?: number | undefined;
  readonly dated?: boolean | undefined;
  readonly unit?: string | undefined;
  readonly day?: string | undefined;
  readonly accounts?: string | undefined;
}

function slicesToBurstInputs(row: SearchUnitRow, slices: readonly UnitItemSlice[]): BurstItemInput[] {
  return slices.map((slice) => ({
    family: row.family,
    source: slice.record?.source ?? row.source,
    threadKey: row.thread_key!,
    isGroup: slice.is_group,
    n: slice.n,
    item: slice.item,
    record: slice.record,
    version: slice.version,
    start_ms: slice.start_ms ?? row.start_ms ?? 0,
    end_ms: slice.end_ms,
    sender: slice.sender,
    who: slice.who,
    text: slice.text,
    title: slice.title,
    names: slice.names,
    pictures: slice.pictures,
    dated: slice.dated,
    unit: slice.unit,
    day: slice.day ?? row.day,
    accounts: slice.accounts,
  }));
}

export interface GroupedBurst {
  readonly family: string;
  readonly source: string;
  readonly accounts: string;
  readonly threadKey: string;
  readonly day: string;
  readonly isGroup: boolean;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly charCount: number;
  readonly closed: boolean;
  readonly items: readonly UnitItemSlice[];
}

export function groupBurstItems(
  inputs: readonly BurstItemInput[],
  clock: DaySettings,
  nowMs?: number,
): GroupedBurst[] {
  if (inputs.length === 0) return [];
  const sorted = [...inputs].sort((a, b) =>
    a.family.localeCompare(b.family)
    || a.threadKey.localeCompare(b.threadKey)
    || a.start_ms - b.start_ms
    || (a.n ?? 0) - (b.n ?? 0),
  );

  const out: GroupedBurst[] = [];
  let active: {
    family: string;
    source: string;
    accounts: string;
    threadKey: string;
    day: string;
    isGroup: boolean;
    start_ms: number;
    end_ms: number;
    charCount: number;
    items: UnitItemSlice[];
  } | null = null;

  const flushActive = (forceClosed: boolean): void => {
    if (active === null) return;
    const hitCap = active.items.length >= BURST_MAX_ITEMS
      || active.charCount >= BURST_MAX_CHARS
      || active.end_ms - active.start_ms >= MAX_BURST_SPAN_MS;
    const expired = nowMs !== undefined && (nowMs - active.end_ms > BURST_GAP_MS || active.day < civilDay(nowMs, clock));
    out.push({
      family: active.family,
      source: active.source,
      accounts: active.accounts,
      threadKey: active.threadKey,
      day: active.day,
      isGroup: active.isGroup,
      start_ms: active.start_ms,
      end_ms: active.end_ms,
      charCount: active.charCount,
      closed: forceClosed || hitCap || expired,
      items: active.items,
    });
    active = null;
  };

  for (const input of sorted) {
    const day = input.day ?? civilDay(input.start_ms, clock);
    const endMs = input.end_ms ?? input.start_ms;
    const accounts = input.accounts ?? accountOf(input.source);
    const slice: UnitItemSlice = {
      ...(input.n === undefined ? {} : { n: input.n }),
      ...(input.item === undefined ? {} : { item: input.item }),
      ...(input.record === undefined ? {} : { record: input.record }),
      ...(input.version === undefined ? {} : { version: input.version }),
      start_ms: input.start_ms,
      end_ms: endMs,
      ...(input.sender === undefined ? {} : { sender: [...input.sender] }),
      ...(input.who === undefined ? {} : { who: [...input.who] }),
      ...(input.isGroup === undefined ? {} : { is_group: input.isGroup }),
      text: input.text,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.names === undefined ? {} : { names: input.names }),
      ...(input.pictures === undefined ? {} : { pictures: input.pictures }),
      ...(input.dated === undefined ? {} : { dated: input.dated }),
      ...(input.unit === undefined ? {} : { unit: input.unit }),
      day,
      ...(input.accounts === undefined ? {} : { accounts: input.accounts }),
    };

    const sameStream = active !== null
      && active.family === input.family
      && active.threadKey === input.threadKey
      && active.day === day
      && active.accounts === accounts;
    const canJoin = sameStream
      && active!.items.length < BURST_MAX_ITEMS
      && active!.charCount + input.text.length <= BURST_MAX_CHARS
      && input.start_ms - active!.end_ms <= BURST_GAP_MS
      && endMs - active!.start_ms <= MAX_BURST_SPAN_MS;

    if (!canJoin) {
      flushActive(sameStream || (active !== null && active.family === input.family && active.threadKey === input.threadKey && active.day < day));
      active = {
        family: input.family,
        source: input.source,
        accounts,
        threadKey: input.threadKey,
        day,
        isGroup: input.isGroup === true,
        start_ms: input.start_ms,
        end_ms: endMs,
        charCount: input.text.length,
        items: [slice],
      };
    } else {
      active!.items.push(slice);
      active!.end_ms = Math.max(active!.end_ms, endMs);
      active!.charCount += input.text.length;
      if (input.isGroup === true) active!.isGroup = true;
    }
  }
  flushActive(false);
  return out;
}

export function buildUnitTags(opts: {
  readonly family: string;
  readonly sources: readonly string[];
  readonly threadKey?: string | null;
  readonly isGroup?: boolean;
  readonly speakers?: readonly string[];
  readonly participants?: readonly string[];
}): string {
  const tags = new Set<string>([familyTagV2(opts.family), ALL_TAG]);
  for (const source of opts.sources) {
    if (source !== "") tags.add(sourceTagV2(source));
  }
  if (opts.threadKey !== undefined && opts.threadKey !== null && opts.threadKey !== "") {
    tags.add(threadTagV2(opts.threadKey));
  }
  const handles = opts.isGroup === true
    ? (opts.speakers ?? [])
    : [...(opts.speakers ?? []), ...(opts.participants ?? [])];
  for (const handle of handles) {
    if (handle.trim() !== "") tags.add(handleTagV2(handle));
  }
  return [...tags].join(" ");
}

export function buildUnitMeta(title: string, body: string, handles: readonly string[] = []): string {
  const parts: string[] = [];
  const combined = title === "" ? body : `${title}\n${body}`;
  const codes = indexCodeVariants(combined);
  if (codes !== "") parts.push(codes);
  const extracted = extractHandles(combined);
  for (const phone of extracted.phones) parts.push(phone);
  for (const email of extracted.emails) parts.push(email);
  for (const h of handles) {
    if (h.trim() !== "") parts.push(canonicalHandle(h));
  }
  return [...new Set(parts)].join(" ");
}

function hashText(title: string, body: string): string {
  return createHash("sha256").update(title).update("\0").update(body).digest("hex").slice(0, 32);
}

export interface SearchUnitRow {
  readonly slot: number;
  readonly unit_kind: "burst" | "standalone" | "chunk";
  readonly family: string;
  readonly source: string;
  readonly accounts: string;
  readonly thread_key: string | null;
  readonly day: string;
  readonly year: string;
  readonly start_ms: number | null;
  readonly end_ms: number | null;
  readonly dated: number;
  readonly bulk: number;
  readonly closed: number;
  readonly item_count: number;
  readonly char_count: number;
  readonly title: string;
  readonly meta: string;
  readonly body: string;
  readonly tags: string;
  readonly items_json: string;
  readonly text_hash: string;
  readonly vyear: string | null;
  readonly vrow: number | null;
}

export interface ThreadDayRow {
  readonly thread_key: string;
  readonly day: string;
  readonly first_slot: number;
  readonly last_slot: number;
  readonly item_count: number;
}

export interface RecordEntryV2 extends RecordEntry {
  readonly bulk?: boolean;
  readonly mailTag?: Pick<MailTag, "from" | "kind"> | null;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly hasVevent?: boolean;
  readonly threadKey?: string | null;
  readonly isGroup?: boolean;
  readonly sender?: readonly string[];
  readonly dedupKey?: string;
}

export interface IndexV2Options {
  readonly clock: DaySettings;
  readonly meaning?: false | string;
  readonly settings?: string;
}

export interface LexicalScanOptions {
  readonly match: string;
  readonly fromSlot?: number;
  readonly toSlot?: number;
  readonly fromYear?: string;
  readonly toYear?: string;
  readonly newest?: boolean;
  readonly budget?: number;
  readonly newestYearBudget?: number;
}

export interface UnitMatchWalk {
  readonly match: string;
  readonly fromSlot: number;
  readonly toSlot: number;
  readonly newest: boolean;
  readonly limit: number;
}

export interface LexicalUnitHit {
  readonly slot: number;
  readonly rank: number;
  readonly unit: SearchUnitRow;
}

export interface LexicalScanResult {
  readonly hits: LexicalUnitHit[];
  readonly capped: boolean;
  readonly scannedFrom: string | null;
  readonly shardsScanned: string[];
  readonly rowsScanned: number;
}

export function allocateShardBudgets(
  orderedShards: readonly string[],
  totalBudget = SCAN_BUDGET,
  newestCap = NEWEST_YEAR_BUDGET,
): Map<string, number> {
  const out = new Map<string, number>();
  if (orderedShards.length === 0 || totalBudget <= 0) return out;
  if (orderedShards.length === 1) {
    out.set(orderedShards[0]!, totalBudget);
    return out;
  }
  const firstBudget = Math.min(newestCap, totalBudget);
  out.set(orderedShards[0]!, firstBudget);
  const rest = orderedShards.slice(1);
  const remaining = Math.max(0, totalBudget - firstBudget);
  const base = Math.max(1, Math.floor(remaining / rest.length));
  let extra = Math.max(0, remaining - base * rest.length);
  for (const year of rest) {
    const share = base + (extra > 0 ? 1 : 0);
    if (extra > 0) extra -= 1;
    out.set(year, share);
  }
  return out;
}

export interface TrackPlayRow {
  readonly sort_key: number;
  readonly id: string;
  readonly day: string;
  readonly time_ms: number;
  readonly app: string;
  readonly album: string;
  readonly times: number;
}

export interface TrackPlaysResult {
  readonly total: number;
  readonly byMonth: ReadonlyMap<string, number>;
  readonly firstDay: string | null;
  readonly lastDay: string | null;
  readonly album: string | null;
  readonly plays: readonly TrackPlayRow[];
  readonly more: boolean;
}

export interface IndexV2Read {
  readonly clock: DaySettings;
  readonly revision: string;
  readonly generation: string;
  readonly seq: number;
  readonly db: Database.Database;
  readonly vectorsDir: string;
  readonly vectorModel: string | null;
  held(from: string, to: string, work: Work): HeldDays;
  heldSpan(work: Work): { readonly first: string; readonly last: string } | undefined;
  readTrackPlays(
    track: string,
    artist: string | null,
    opts: { readonly limit: number; readonly after?: { readonly timeMs: number; readonly sortKey: number } },
    work: Work,
  ): TrackPlaysResult;
  scanUnits(opts: LexicalScanOptions, work: Work): LexicalScanResult;
  walkUnitsMatching(opts: UnitMatchWalk, work: Work): { rows: SearchUnitRow[]; more: boolean };
  pointUnit(slot: number, work: Work): SearchUnitRow | undefined;
  walkThreadDays(threadKey: string, opts: { fromDay?: string; toDay?: string; newest?: boolean; limit: number }, work: Work): { rows: ThreadDayRow[]; more: boolean };
  lookupRecord(record: RecordRef, work: Work, limit?: number): { slot: number; item_idx: number; version: string }[];
  lookupToldItem(family: string, item: string, work: Work, limit?: number): { slot: number; item_idx: number }[];
  skeletons(): SkeletonStore;
  vectorScope(days?: { from: string; to: string }): VectorScope | null;
  walkFacts(
    opts: {
      readonly of: string;
      readonly fromMs?: number;
      readonly toMs?: number;
      readonly newest?: boolean;
      readonly after?: { readonly timeMs: number; readonly sortKey: number };
      readonly limit: number;
    },
    work: Work,
  ): { rows: FactCoveringRow[]; more: boolean };
  pointFact(sortKey: number, work: Work): FactFullRow | undefined;
  walkDayTotals(opts: { of: string; fromDay?: string; toDay?: string; newest?: boolean; limit: number }, work: Work): { rows: DayTotalRow[]; more: boolean };
  walkTallyMonths(opts: { of: string; combo?: number; crew?: number; fromMonth?: string; toMonth?: string; newest?: boolean; limit: number }, work: Work): { rows: TallyMonthRow[]; more: boolean };
  lookupKvExact(of: string, key: string, value: string, work: Work, limit?: number): { id: number; val: string; n: number }[];
  scanFactFts(opts: { match: string; fromSortKey?: number; toSortKey?: number; fromYear?: string; toYear?: string; newest?: boolean; limit: number }, work: Work): { hits: FactFtsHit[]; capped: boolean; shardsScanned: string[] };
}

function clockName(clock: DaySettings): string {
  return JSON.stringify({ zone: clock.zone, day_start_hour: clock.day_start_hour });
}

function sameAgainst(held: Against | undefined, asked: Against): boolean {
  return held !== undefined && held.store === asked.store && (asked.model === null || held.model === asked.model);
}

function openDb(folder: HomeFolder, path: string, readonly: boolean, exists: boolean, published: boolean, waitMs?: number): Database.Database {
  if (readonly) return folder.store(INDEX_V2_STORE, path, { mode: "read", mustExist: exists, timeout: waitMs ?? READ_WAIT_MS });
  const db = folder.store(INDEX_V2_STORE, path, { mustExist: exists, timeout: waitMs ?? BUSY_MS, sync: published ? "FULL" : "NORMAL", sorts: "memory" });
  db.pragma(`wal_autocheckpoint = ${CHECKPOINT_PAGES}`);
  if (waitMs === undefined) db.pragma(`cache_size = -${CACHE_KB}`);
  return db;
}

function meaningGeneration(folder: HomeFolder, path: string): string[] {
  const index = IndexV2.read(folder, path);
  if (index === undefined) return [];
  try {
    return index.meaning ? [index.generation()] : [];
  } finally {
    index.close();
  }
}

export class IndexV2 implements QueueFile {
  readonly #stmts = new Map<string, Database.Statement>();
  readonly #spent = { write_ms: 0, commit_ms: 0 };
  #skeletons: SkeletonStore | undefined;
  #facts: FactsLayerV2 | undefined;
  #clock: DaySettings | undefined;
  #settings: string | undefined;
  #meaning = false;

  private constructor(
    private readonly folder: HomeFolder,
    private readonly db: Database.Database,
    private readonly path: string,
    private readonly target?: string,
  ) {
    this.#meaning = this.#meta("meaning") === "true";
  }

  static write(
    folder: HomeFolder,
    file: string,
    fits: (position: IndexPosition, building: boolean) => boolean,
    reread: number,
    options: IndexV2Options | DaySettings,
  ): IndexV2 {
    const opts: IndexV2Options = "clock" in options ? options : { clock: options };
    mkdirSync(dirname(file), { recursive: true });
    const building = buildingV2FileOf(file);
    for (const [path, whole] of [[file, undefined], [building, file]] as const) {
      IndexV2.#finishPurge(folder, path, whole);
    }

    const resumed = IndexV2.#fitting(folder, building, fits, opts.clock, file);
    if (resumed !== undefined) {
      resumed.#settings = opts.settings;
      if (opts.meaning !== undefined) resumed.#meaningAs(opts.meaning);
      sweepGenerations(vectorsV2RootOf(file), [...resumed.#keptGenerations(), ...meaningGeneration(folder, file)]);
      return resumed;
    }

    const whole = IndexV2.#fitting(folder, file, fits, opts.clock);
    removeDbFiles(building);
    if (whole !== undefined) {
      whole.#settings = opts.settings;
      if (opts.meaning !== undefined) whole.#meaningAs(opts.meaning);
      sweepGenerations(vectorsV2RootOf(file), whole.#keptGenerations());
      return whole;
    }

    const created = IndexV2.#create(folder, building, file, reread, opts);
    sweepGenerations(vectorsV2RootOf(file), [...created.#keptGenerations(), ...meaningGeneration(folder, file)]);
    return created;
  }

  static #create(folder: HomeFolder, path: string, target: string, reread: number, opts: IndexV2Options): IndexV2 {
    const db = openDb(folder, path, false, false, false);
    const index = new IndexV2(folder, db, path, target);
    const cfg = vectorConfigOf(opts.clock.zone);
    db.exec(SCHEMA_V2);
    db.exec(SKELETONS_SCHEMA);
    db.exec(FACTS_V2_SCHEMA);
    createVectorTables(db, cfg);
    const generation = randomUUID();
    db.transaction(() => {
      index.#setMeta("format", INDEX_V2_FORMAT);
      index.#setMeta("facts_format", FACTS_V2_FORMAT);
      index.#setMeta("generation", generation);
      index.#setMeta("clock", clockName(opts.clock));
      index.#setMeta("meaning", "false");
      index.#setMeta("position", JSON.stringify({ seq: 0, statement: null, reread } satisfies IndexPosition));
      index.#setMeta("texts", JSON.stringify({ sources: [], owners: {} } satisfies Texts));
      index.#setMeta("revision", "0");
    })();
    index.#settings = opts.settings;
    if (opts.meaning !== undefined) index.#meaningAs(opts.meaning);
    return index;
  }

  static #fitting(
    folder: HomeFolder,
    path: string,
    fits: (position: IndexPosition, building: boolean) => boolean,
    clock: DaySettings,
    whole?: string,
  ): IndexV2 | undefined {
    const index = IndexV2.#open(folder, path, false, whole);
    if (index === undefined) return undefined;
    const position = index.position();
    if (
      position !== undefined
      && index.#meta("clock") === clockName(clock)
      && index.#meta("facts_format") === FACTS_V2_FORMAT
      && fits(position, whole !== undefined)
    ) {
      return index;
    }
    index.close();
    return undefined;
  }

  static #finishPurge(folder: HomeFolder, path: string, whole?: string): void {
    const index = IndexV2.#open(folder, path, false, whole);
    if (index === undefined) return;
    try {
      if (index.#meta("optimize_pending") !== undefined || index.#meta("purge_pending") !== undefined) {
        index.db.pragma("secure_delete = ON");
        try {
          if (index.#meta("optimize_pending") !== undefined) index.#optimizePending();
          if (index.#meta("purge_pending") !== undefined) index.#purge();
        } finally {
          index.db.pragma("secure_delete = FAST");
        }
      }
    } finally {
      index.close();
    }
  }

  static existing(folder: HomeFolder, file: string): IndexV2[] {
    return ([[file, undefined], [buildingV2FileOf(file), file]] as const).flatMap(([path, whole]) => {
      const index = IndexV2.#open(folder, path, false, whole);
      if (index !== undefined) return [index];
      removeDbFiles(path);
      return [];
    });
  }

  static read(folder: HomeFolder, file: string, waitMs?: number): IndexV2 | undefined {
    return IndexV2.#open(folder, file, true, undefined, waitMs);
  }

  static marking(folder: HomeFolder, file: string): IndexV2 | undefined {
    return IndexV2.#open(folder, file, false, undefined, MARK_WAIT_MS);
  }

  static stateMeaning(folder: HomeFolder, file: string, settings: string, waitMs: number): boolean {
    let took = true;
    for (const [path, whole] of [[file, undefined], [buildingV2FileOf(file), file]] as const) {
      const index = IndexV2.#open(folder, path, false, whole, waitMs);
      if (index === undefined) continue;
      try {
        if (index.#meta("meaning_settings") !== settings) index.#setMeta("meaning_settings", settings);
      } catch (error) {
        if (!(isSqliteError(error) && error.code === "SQLITE_BUSY")) throw error;
        took = false;
      } finally {
        index.close();
      }
    }
    return took;
  }

  static filled(folder: HomeFolder, file: string): boolean {
    let index: IndexV2 | undefined;
    try {
      index = IndexV2.read(folder, file, 0);
      return index !== undefined && index.#meta("days") === DAYS_FILLED;
    } catch (error) {
      if (busy(error)) return false;
      throw error;
    } finally {
      index?.close();
    }
  }

  markDaysFilled(files: Iterable<string>): void {
    if (this.#meta("days") === DAYS_FILLED) return;
    const held = this.days();
    for (const day of files) {
      const row = held.get(day);
      if (row === undefined || (row.inputs === "" && row.mtime_us !== ERASED_US)) return;
    }
    this.#write(() => this.#setMeta("days", DAYS_FILLED));
  }

  static progress(folder: HomeFolder, file: string): { read: number } {
    const build = IndexV2.#open(folder, buildingV2FileOf(file), true);
    if (build === undefined) return { read: 0 };
    try {
      return { read: build.position()?.seq ?? 0 };
    } finally {
      build.close();
    }
  }

  static #open(folder: HomeFolder, path: string, readonly: boolean, whole?: string, waitMs?: number): IndexV2 | undefined {
    let db: Database.Database;
    try {
      db = openDb(folder, path, readonly, true, whole === undefined, waitMs);
    } catch (error) {
      if (isSqliteError(error) && (error.code === "SQLITE_CANTOPEN" || error.code === "SQLITE_NOTADB")) return undefined;
      if (error instanceof TypeError && error.message.includes("directory does not exist")) return undefined;
      throw error;
    }
    const index = new IndexV2(folder, db, path, whole);
    if (index.#meta("format") === INDEX_V2_FORMAT) return index;
    index.close();
    return undefined;
  }

  get file(): string {
    return this.db.name;
  }

  get building(): boolean {
    return this.target !== undefined;
  }

  get clock(): DaySettings {
    return this.#clock ??= JSON.parse(this.#meta("clock")!) as DaySettings;
  }

  get meaning(): boolean {
    return this.#meaning;
  }

  get vectors(): string {
    return vectorsV2DirOf(this.target ?? this.path, this.generation());
  }

  get #vectorConfig(): VectorConfig {
    return vectorConfigOf(this.clock.zone);
  }

  generation(): string {
    return this.#meta("generation")!;
  }

  vectorModel(): string | null {
    return this.#meaning ? this.#meta("vector_model") ?? null : null;
  }

  position(): IndexPosition | undefined {
    return this.#json<IndexPosition>("position");
  }

  revision(): string {
    return `${this.generation()}:${this.#meta("revision") ?? "0"}`;
  }

  spent(): { write_ms: number; commit_ms: number } {
    return { ...this.#spent };
  }

  close(): void {
    if (this.db.open) this.db.close();
  }

  finish(): void {
    if (this.target === undefined) return;
    const built = buildingV2FileOf(this.target);
    const [folded] = this.db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
    if (folded!.busy !== 0) throw new Error(`the build ${built} could not fold its log in before publish: a reader held it`);
    this.db.close();
    for (const suffix of ["-wal", "-shm"]) rmSync(`${this.target}${suffix}`, { force: true });
    renameSync(built, this.target);
    flush(dirname(this.target));
    for (const suffix of ["-wal", "-shm"]) rmSync(`${built}${suffix}`, { force: true });
  }

  truncateLog(waitMs: number): boolean {
    const before = this.db.pragma("busy_timeout", { simple: true }) as number;
    this.db.pragma(`busy_timeout = ${Math.max(0, Math.floor(waitMs))}`);
    try {
      const [row] = this.db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
      return row!.busy === 0;
    } finally {
      this.db.pragma(`busy_timeout = ${before}`);
    }
  }

  #keptGenerations(): string[] {
    return this.#meaning ? [this.generation()] : [];
  }

  #meaningAs(meaning: false | string): void {
    if (meaning === false) {
      if (!this.#meaning) return;
      const vectors = this.vectors;
      this.db.transaction(() => {
        this.#get("DELETE FROM v2_embed_queue").run();
        this.#get("DELETE FROM v2_embed_skipped").run();
        this.#get("DELETE FROM v2_vector").run();
        this.#get("DELETE FROM v2_vector_file").run();
        this.#get("UPDATE search_units SET vyear = NULL, vrow = NULL WHERE vrow IS NOT NULL").run();
        this.#setMeta("meaning", "false");
        this.#get("DELETE FROM meta WHERE name IN ('vector_model', 'embed_waits', 'purge_pending')").run();
      }).immediate();
      this.#meaning = false;
      rmSync(vectors, { recursive: true, force: true });
      return;
    }
    if (!this.#meaning) {
      rmSync(this.vectors, { recursive: true, force: true });
      this.db.transaction(() => {
        createVectorTables(this.db, this.#vectorConfig);
        this.#setMeta("meaning", "true");
        this.#setMeta("vector_model", meaning);
        this.#get("INSERT OR IGNORE INTO v2_embed_queue (text_hash, day) SELECT text_hash, max(day) FROM search_units WHERE closed = 1 GROUP BY text_hash").run();
      }).immediate();
      this.#meaning = true;
      return;
    }
    if (this.vectorModel() !== meaning) {
      changeVectorModel(this.db, this.vectors, meaning, () => {
        this.#get("UPDATE search_units SET vyear = NULL, vrow = NULL WHERE vrow IS NOT NULL").run();
        this.#get("DELETE FROM v2_embed_queue").run();
        this.#get("DELETE FROM v2_embed_skipped").run();
        this.#get("DELETE FROM meta WHERE name = 'embed_waits'").run();
        this.#get("INSERT OR IGNORE INTO v2_embed_queue (text_hash, day) SELECT text_hash, max(day) FROM search_units WHERE closed = 1 GROUP BY text_hash").run();
      }, this.#vectorConfig);
    }
  }

  follow(texts: Texts): void {
    const stated = this.#meta("texts");
    if (stated === JSON.stringify(texts)) return;
    const stored = stated === undefined ? undefined : JSON.parse(stated) as Texts;
    this.#write(() => {
      if (stored !== undefined) {
        const rereading = this.#json<Record<string, string>>("rereading") ?? {};
        const known = new Set(stored.sources);
        const pairs = new Set([...Object.keys(stored.owners), ...Object.keys(texts.owners)]);
        const removedHashes = new Set<string>();
        const touchedThreads = new Set<string>();
        for (const pair of pairs) {
          const [source, kind] = pair.split("\0") as [string, string];
          if (!known.has(source) || (stored.owners[pair] ?? "") === (texts.owners[pair] ?? "")) continue;
          if (texts.owners[pair] !== undefined) {
            rereading[pair] = "";
            continue;
          }
          delete rereading[pair];
          const keys = this.#get("SELECT DISTINCT key FROM unit_records WHERE account = ? AND kind = ? AND source = ?").pluck().all(accountOf(source), kind, source) as string[];
          for (const key of keys) this.#dropRecord({ source, kind, key }, removedHashes, touchedThreads, new Set(), undefined);
        }
        this.#recomputeThreadDays(touchedThreads);
        this.#pruneVectors(removedHashes, false);
        this.#setMeta("rereading", JSON.stringify(rereading));
      }
      this.#setMeta("texts", JSON.stringify(texts));
    });
  }

  rereading(): { source: string; kind: string; after: string }[] {
    return Object.entries(this.#json<Record<string, string>>("rereading") ?? {})
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([pair, after]) => ({
        source: pair.slice(0, pair.indexOf("\0")),
        kind: pair.slice(pair.indexOf("\0") + 1),
        after,
      }));
  }

  versions(records: readonly RecordRef[]): Map<string, string> {
    const stmt = this.#get("SELECT version FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ? LIMIT 1").pluck();
    const out = new Map<string, string>();
    for (const record of records) {
      const version = stmt.get(accountOf(record.source), record.kind, record.key, record.source) as string | undefined;
      if (version !== undefined) out.set(refName(record), version);
    }
    return out;
  }

  told(): IndexPosition | undefined {
    this.#write(() => {}, true);
    return this.position();
  }

  records(
    puts: readonly RecordEntryV2[],
    removes: readonly RecordRef[],
    to: { position: IndexPosition } | { rereading: { source: string; kind: string; after: string }; after: string | null },
    told = false,
  ): void {
    this.#write(() => {
      const removedHashes = new Set<string>();
      const touchedThreads = new Set<string>();
      for (const rec of removes) this.#dropRecord(rec, removedHashes, touchedThreads, new Set(), undefined);
      for (const entry of puts) this.#putRecord(entry, removedHashes, touchedThreads);
      this.#recomputeThreadDays(touchedThreads);
      this.#pruneVectors(removedHashes, false);
      if ("position" in to) {
        this.#setMeta("position", JSON.stringify(to.position));
        return;
      }
      const rereading = this.#json<Record<string, string>>("rereading") ?? {};
      const pair = `${to.rereading.source}\0${to.rereading.kind}`;
      if (to.after === null) delete rereading[pair];
      else rereading[pair] = to.after;
      this.#setMeta("rereading", JSON.stringify(rereading));
    }, told);
  }

  putStandalone(entry: RecordEntryV2): number[] {
    const slots: number[] = [];
    this.#write(() => {
      const removedHashes = new Set<string>();
      const touchedThreads = new Set<string>();
      slots.push(...this.#putRecord(entry, removedHashes, touchedThreads));
      this.#recomputeThreadDays(touchedThreads);
      this.#pruneVectors(removedHashes, false);
    });
    return slots;
  }

  putBurstItems(items: readonly BurstItemInput[], nowMs?: number): number[] {
    if (items.length === 0) return [];
    const slots: number[] = [];
    this.#write(() => {
      const removedHashes = new Set<string>();
      const touchedThreads = new Set<string>();
      const byThreadDay = new Map<string, BurstItemInput[]>();
      for (const item of items) {
        const day = item.day ?? civilDay(item.start_ms, this.clock);
        const key = `${item.family}\0${item.threadKey}\0${day}`;
        const list = byThreadDay.get(key) ?? [];
        list.push({ ...item, day });
        byThreadDay.set(key, list);
      }

      for (const batch of byThreadDay.values()) {
        const first = batch[0]!;
        const day = first.day!;
        const openRow = this.#get(
          "SELECT * FROM search_units WHERE thread_key = ? AND day = ? AND family = ? AND closed = 0 ORDER BY slot DESC LIMIT 1",
        ).get(first.threadKey, day, first.family) as SearchUnitRow | undefined;

        let merged: BurstItemInput[] = batch;
        if (openRow !== undefined) {
          const prevSlices = JSON.parse(openRow.items_json) as UnitItemSlice[];
          const prevInputs = slicesToBurstInputs(openRow, prevSlices);
          this.#deleteUnit(openRow, removedHashes, new Set());
          merged = [...prevInputs, ...batch];
        }

        const bursts = groupBurstItems(merged, this.clock, nowMs);
        for (const burst of bursts) {
          const slot = this.#insertBurst(burst);
          slots.push(slot);
        }
        touchedThreads.add(`${first.threadKey}\0${day}`);
      }

      this.#recomputeThreadDays(touchedThreads);
      this.#pruneVectors(removedHashes, false);
    });
    return slots;
  }

  closeBursts(nowMs: number): number {
    let closedCount = 0;
    this.#write(() => {
      const today = civilDay(nowMs, this.clock);
      const openRows = this.#get("SELECT slot, day, end_ms, text_hash FROM search_units WHERE closed = 0").all() as {
        slot: number; day: string; end_ms: number | null; text_hash: string;
      }[];
      const markClosed = this.#get("UPDATE search_units SET closed = 1 WHERE slot = ?");
      for (const row of openRows) {
        const lastMs = row.end_ms ?? 0;
        if (nowMs - lastMs > BURST_GAP_MS || row.day < today) {
          markClosed.run(row.slot);
          this.#enqueueVector(row.text_hash, row.day);
          closedCount += 1;
        }
      }
    });
    return closedCount;
  }

  days(): Map<string, { inputs: string; mtime_us: number }> {
    const rows = this.#get("SELECT day, inputs, mtime_us FROM days").all() as { day: string; inputs: string; mtime_us: number }[];
    return new Map(rows.map((row) => [row.day, { inputs: row.inputs, mtime_us: row.mtime_us }]));
  }

  touchDay(day: string, indexed: IndexedDay): void {
    this.#write(() => {
      const held = this.#get("SELECT inputs FROM days WHERE day = ?").pluck().get(day) as string | undefined;
      if (indexed.still?.() === false || held === undefined || held === "") return;
      if (this.#factsLayer().touchDayNeedsRewrite(day, indexed.facts, indexed.mtime_us)) {
        this.#applyDay(day, indexed, false, Date.now(), new Set(), new Set());
      } else {
        this.#get("UPDATE days SET mtime_us = ? WHERE day = ?").run(indexed.mtime_us, day);
      }
    });
  }

  day(day: string, indexed: IndexedDay | null, nowMs = Date.now()): boolean {
    let written = false;
    this.#write(() => {
      if (indexed?.still?.() === false) return;
      this.#applyDay(day, indexed, false, nowMs, new Set(), new Set());
      written = true;
    });
    return written;
  }

  unread(daysMap: ReadonlyMap<string, number>): void {
    this.#write(() => {
      const erased = this.#get("SELECT 1 FROM days WHERE day = ? AND inputs = '' AND mtime_us = ?");
      for (const [day, mtimeUs] of daysMap) {
        if (erased.get(day, ERASED_US) !== undefined) continue;
        this.#applyDay(day, null, false, Date.now(), new Set(), new Set(), "unread");
        this.#get("UPDATE days SET mtime_us = ? WHERE day = ?").run(mtimeUs, day);
      }
    });
  }

  queued(limit: number): { textHash: string; text: string }[] {
    if (!this.#meaning) return [];
    return this.db.transaction(() => {
      const rows = this.#get(
        `SELECT q.text_hash, u.title, u.body FROM v2_embed_queue q
         JOIN search_units u ON u.slot = (SELECT min(slot) FROM search_units WHERE text_hash = q.text_hash AND closed = 1)
         ORDER BY q.day DESC, q.text_hash LIMIT ?`,
      ).all(limit) as { text_hash: string; title: string; body: string }[];
      return rows.map((row) => ({
        textHash: row.text_hash,
        text: row.title === "" ? row.body : `${row.title}\n${row.body}`,
      }));
    })();
  }

  queueLength(): number {
    if (!this.#meaning) return 0;
    return this.#get("SELECT count(*) FROM v2_embed_queue").pluck().get() as number;
  }

  land(asked: VectorAsked, replies: readonly VectorReply[]): { landed: number; dropped: number } {
    if (!this.#meaning) return { landed: 0, dropped: replies.length };
    const normalized: VectorReply[] = replies.map((reply) => ({
      ...reply,
      vector: sliceAndNormalize(reply.vector, INDEX_V2_VECTOR_DIM),
    }));
    return landVectors(this.db, this.folder, this.vectors, asked, normalized, this.#settings, this.#vectorConfig);
  }

  skip(textHashes: readonly string[]): void {
    if (!this.#meaning || textHashes.length === 0) return;
    this.#write(() => {
      for (const hash of textHashes) {
        this.#get("DELETE FROM v2_embed_queue WHERE text_hash = ?").run(hash);
        this.#get("INSERT OR IGNORE INTO v2_embed_skipped (text_hash) VALUES (?)").run(hash);
      }
    });
  }

  setWaits(waits: EmbedWaits | null): void {
    if (!this.#meaning) return;
    const value = waits === null ? undefined : JSON.stringify(waits);
    if (this.#meta("embed_waits") === value) return;
    this.#write(() => {
      if (value === undefined) this.#get("DELETE FROM meta WHERE name = 'embed_waits'").run();
      else this.#setMeta("embed_waits", value);
    });
  }

  compact(): string[] {
    const model = this.vectorModel();
    if (model === null) return [];
    const compacted = compactVectors(this.db, this.folder, this.vectors, model, undefined, this.#vectorConfig);
    sweepVectorFiles(this.db, this.folder, this.vectors, this.#vectorConfig);
    return compacted;
  }

  vectorFiles(): VectorFile[] {
    const model = this.vectorModel();
    return model === null ? [] : vectorFiles(this.db, this.vectors, model, this.#vectorConfig);
  }

  unmarked(against: Against & { model: string }, most: number): Unmarked[] {
    if (!sameAgainst(this.#json<Against>("marks"), against)) {
      this.db.transaction(() => {
        this.#get("INSERT INTO unmarked (slot) SELECT slot FROM search_units WHERE slot NOT IN (SELECT slot FROM unmarked) ORDER BY slot").run();
        this.#get("INSERT INTO unmarked_values (kv_id) SELECT id FROM fact_kv WHERE n > 0 AND detail = 1 AND id NOT IN (SELECT kv_id FROM unmarked_values) ORDER BY id").run();
        this.#setMeta("marks", JSON.stringify(against));
      }).immediate();
    }
    return this.db.transaction(() => {
      const values = (this.#get("SELECT u.n, v.val FROM unmarked_values u JOIN fact_kv v ON v.id = u.kv_id ORDER BY u.n DESC LIMIT ?").all(most) as { n: number; val: string }[])
        .map(({ n, val }): Unmarked => ({ of: "value", n, texts: [val] }));
      if (values.length >= most) return values;
      const entries = (this.#get("SELECT u.n, s.title, s.body FROM unmarked u JOIN search_units s ON s.slot = u.slot ORDER BY u.slot DESC LIMIT ?").all(most - values.length) as { n: number; title: string; body: string }[])
        .map(({ n, title, body }): Unmarked => ({ of: "entry", n, texts: [title, body].filter((t) => t.trim() !== "") }));
      return [...values, ...entries];
    })();
  }

  marked(rows: readonly Pick<Unmarked, "of" | "n">[]): void {
    const of = (which: Unmarked["of"]) => JSON.stringify(rows.filter((r) => r.of === which).map((r) => r.n));
    this.db.transaction(() => {
      this.#get("DELETE FROM unmarked WHERE n IN (SELECT value FROM json_each(?))").run(of("entry"));
      this.#get("DELETE FROM unmarked_values WHERE n IN (SELECT value FROM json_each(?))").run(of("value"));
    })();
  }

  markCounts(against: Against): { entries: number; unmarked: number } {
    return this.db.transaction(() => {
      const entries = (this.#get("SELECT count(*) FROM search_units").pluck().get() as number)
        + (this.#get("SELECT count(*) FROM fact_kv WHERE n > 0 AND detail = 1").pluck().get() as number);
      if (!sameAgainst(this.#json<Against>("marks"), against)) return { entries, unmarked: entries };
      const left = this.#get("SELECT (SELECT count(*) FROM unmarked) + (SELECT count(*) FROM unmarked_values)").pluck().get() as number;
      return { entries, unmarked: left };
    })();
  }

  textsOf(records: readonly RecordRef[], daysList: readonly string[]): string[] {
    return this.db.transaction(() => {
      const texts = new Set<string>();
      const slots = new Set<number>();
      const byRec = this.#get("SELECT slot FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ?").pluck();
      for (const rec of records) {
        for (const slot of byRec.all(accountOf(rec.source), rec.kind, rec.key, rec.source) as number[]) slots.add(slot);
      }
      const byDay = this.#get("SELECT slot FROM search_units WHERE day = ?").pluck();
      for (const day of daysList) {
        for (const slot of byDay.all(day) as number[]) slots.add(slot);
      }
      const unitStmt = this.#get("SELECT title, body FROM search_units WHERE slot = ?");
      for (const slot of slots) {
        const row = unitStmt.get(slot) as { title: string; body: string } | undefined;
        if (row === undefined) continue;
        if (row.title.trim() !== "") texts.add(row.title);
        if (row.body.trim() !== "") texts.add(row.body);
      }
      for (const val of this.#factsLayer().erasedDetailValues(daysList, records)) {
        if (val.trim() !== "") texts.add(val);
      }
      return [...texts];
    })();
  }

  forget(records: readonly RecordRef[], daysList: readonly string[], nowMs = Date.now()): { touchedUnitYears: string[]; touchedFactYears: string[] } {
    const touchedUnitYears = new Set<string>();
    const touchedFactYears = new Set<string>();

    this.db.pragma("secure_delete = ON");
    try {
      if (this.#meta("optimize_pending") !== undefined) this.#optimizePending();
      this.#write(() => {
        const removedHashes = new Set<string>();
        const touchedThreads = new Set<string>();

        for (const day of daysList) {
          this.#applyDay(day, null, true, nowMs, touchedUnitYears, touchedFactYears);
        }
        for (const rec of records) {
          this.#dropRecord(rec, removedHashes, touchedThreads, touchedUnitYears, nowMs);
          this.#factsLayer().forgetRecord(rec, touchedFactYears);
        }

        this.#recomputeThreadDays(touchedThreads);
        this.#pruneVectors(removedHashes, true);

        if (touchedUnitYears.size > 0 || touchedFactYears.size > 0) {
          const prior = this.#json<{ units: string[]; facts: string[] }>("optimize_pending") ?? { units: [], facts: [] };
          const units = [...new Set([...prior.units, ...touchedUnitYears])].sort();
          const facts = [...new Set([...prior.facts, ...touchedFactYears])].sort();
          this.#setMeta("optimize_pending", JSON.stringify({ units, facts }));
        }
      }, true);

      if (this.#meta("optimize_pending") !== undefined) this.#optimizePending();
      if (this.#meta("purge_pending") !== undefined) this.#purge();
    } finally {
      this.db.pragma("secure_delete = FAST");
    }

    return {
      touchedUnitYears: [...touchedUnitYears].sort(),
      touchedFactYears: [...touchedFactYears].sort(),
    };
  }

  #optimizePending(): void {
    const pending = this.#json<{ units: string[]; facts: string[] }>("optimize_pending");
    if (pending === undefined) return;
    const unitShardExists = this.#get("SELECT 1 FROM fts_shards WHERE kind = 'unit' AND year = ?").pluck();
    const factShardExists = this.#get("SELECT 1 FROM fts_shards WHERE kind = 'fact' AND year = ?").pluck();
    for (const year of pending.units) {
      if (unitShardExists.get(year) === undefined) continue;
      const table = unitFtsTableName(year);
      this.db.exec(`INSERT INTO ${table}(${table}) VALUES ('optimize')`);
    }
    for (const year of pending.facts) {
      if (factShardExists.get(year) === undefined) continue;
      const table = factFtsTableName(year);
      this.db.exec(`INSERT INTO ${table}(${table}) VALUES ('optimize')`);
    }
    this.#get("DELETE FROM meta WHERE name = 'optimize_pending'").run();
  }

  #purge(): void {
    const model = this.vectorModel();
    if (model !== null) {
      purgeVectors(this.db, this.folder, this.vectors, model, this.#vectorConfig);
    }
    this.#get("DELETE FROM meta WHERE name = 'purge_pending'").run();
  }

  snapshot<T>(work: (read: IndexV2Read) => T): T {
    this.db.exec("BEGIN");
    try {
      const read = this.#readHandle();
      return work(read);
    } finally {
      if (this.db.inTransaction) this.db.exec("COMMIT");
    }
  }

  hold(): { read: IndexV2Read; end(): void } {
    this.db.exec("BEGIN");
    try {
      return {
        read: this.#readHandle(),
        end: () => {
          if (this.db.open && this.db.inTransaction) this.db.exec("COMMIT");
        },
      };
    } catch (error) {
      if (this.db.open && this.db.inTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  #readHandle(): IndexV2Read {
    const db = this.db;
    const clock = this.clock;
    const vectorModel = this.vectorModel();
    const vectorsDir = this.vectors;
    const vecCfg = this.#vectorConfig;
    const unitYears = (opts: { readonly fromSlot?: number; readonly toSlot?: number; readonly fromYear?: string; readonly toYear?: string; readonly newest?: boolean }): string[] => {
      const dir = opts.newest === false ? "ASC" : "DESC";
      const allYears = db.prepare(`SELECT year FROM fts_shards WHERE kind = 'unit' ORDER BY year ${dir}`).pluck().all() as string[];
      const fromYear = opts.fromYear ?? (opts.fromSlot !== undefined && opts.fromSlot >= TIMED ? civilDay(Math.floor(opts.fromSlot / 1000), clock).slice(0, 4) : undefined);
      const toYear = opts.toYear ?? (opts.toSlot !== undefined && opts.toSlot >= TIMED && opts.toSlot < Number.MAX_SAFE_INTEGER ? civilDay(Math.floor(opts.toSlot / 1000), clock).slice(0, 4) : undefined);
      return allYears.filter((year) => {
        if (fromYear !== undefined && year !== "0000" && year < fromYear) return false;
        if (toYear !== undefined && year !== "0000" && year > toYear) return false;
        return true;
      });
    };

    return {
      clock,
      revision: this.revision(),
      generation: this.generation(),
      seq: this.position()?.seq ?? 0,
      db,
      vectorsDir,
      vectorModel,

      held(from, to, work) {
        const stmt = db.prepare("SELECT day, inputs, mtime_us FROM days WHERE day >= ? AND day <= ? ORDER BY day DESC LIMIT ?");
        const { rows, more } = work.walk<{ day: string; inputs: string; mtime_us: number }>(stmt, [from, to], WHOLE);
        const readFrom = !more ? from : rows.length === 0 ? addDays(to, 1) : rows.at(-1)!.day;
        return {
          from: readFrom,
          to,
          days: new Map(rows.reverse().map((row) => [row.day, { inputs: row.inputs, erased: row.inputs === "" && row.mtime_us === ERASED_US }])),
        };
      },

      heldSpan(work) {
        const edge = (table: "fact INDEXED BY fact_day" | "search_units INDEXED BY search_units_day", newest: boolean): string | undefined =>
          work.walk<{ day: string }>(
            db.prepare(`SELECT day FROM ${table} WHERE day ${newest ? "<=" : ">="} ? ORDER BY day ${newest ? "DESC" : "ASC"} LIMIT ?`),
            [newest ? "9999-12-31" : "0000-01-01"],
            1,
          ).rows[0]?.day;
        const days = [edge("fact INDEXED BY fact_day", false), edge("search_units INDEXED BY search_units_day", false),
          edge("fact INDEXED BY fact_day", true), edge("search_units INDEXED BY search_units_day", true)]
          .filter((day): day is string => day !== undefined)
          .sort();
        return days.length === 0 ? undefined : { first: days[0]!, last: days.at(-1)! };
      },

      readTrackPlays(track, artist, opts, work) {
        const foldedTrack = foldText(track);
        const foldedArtist = artist === null ? "" : foldText(artist);
        const trackKvRows = work.walk<{ id: number }>(
          db.prepare("SELECT id FROM fact_kv INDEXED BY fact_kv_exact WHERE of = 'plays' AND key = 'track' AND folded_val = ? LIMIT ?"),
          [foldedTrack],
          256,
        ).rows;
        if (trackKvRows.length === 0) {
          return { total: 0, byMonth: new Map(), firstDay: null, lastDay: null, album: null, plays: [], more: false };
        }

        const comboIds = new Set<number>();
        const comboKeyStmt = db.prepare("SELECT combo FROM combo_keys WHERE of = 'plays' AND key = 'track' AND kv_id = ? LIMIT ?");
        for (const { id: kvId } of trackKvRows) {
          for (const row of work.walk<{ combo: number }>(comboKeyStmt, [kvId], 512).rows) {
            comboIds.add(row.combo);
          }
        }
        if (comboIds.size === 0) {
          return { total: 0, byMonth: new Map(), firstDay: null, lastDay: null, album: null, plays: [], more: false };
        }

        const kvCache = new Map<number, string>();
        const kvValStmt = db.prepare("SELECT val FROM fact_kv WHERE id = ?");
        const kvValOf = (id: number): string => {
          let cached = kvCache.get(id);
          if (cached !== undefined) return cached;
          cached = work.point<{ val: string }>(kvValStmt, [id])?.val ?? "";
          kvCache.set(id, cached);
          return cached;
        };

        const comboStmt = db.prepare("SELECT keys FROM combos WHERE id = ?");
        const matchingCombos = new Map<number, { readonly album: string; readonly app: string }>();
        for (const comboId of comboIds) {
          const comboRow = work.point<{ keys: string }>(comboStmt, [comboId]);
          if (comboRow === undefined || comboRow.keys === "") continue;
          let artistVal: string | undefined;
          let albumVal = "";
          let appVal = "";
          for (const [k, kvId] of comboPairs(comboRow.keys)) {
            if (k === "artist") artistVal = kvValOf(kvId);
            else if (k === "album") albumVal = kvValOf(kvId);
            else if (k === "app") appVal = kvValOf(kvId);
          }
          const actualArtist = artistVal === undefined ? "" : foldText(artistVal);
          if (actualArtist !== foldedArtist) continue;
          matchingCombos.set(comboId, { album: albumVal, app: appVal });
        }
        if (matchingCombos.size === 0) {
          return { total: 0, byMonth: new Map(), firstDay: null, lastDay: null, album: null, plays: [], more: false };
        }

        const timesSlot = measureSlotOf("plays", "times");
        const timesExpr = timesSlot >= 0 ? `coalesce(m${timesSlot}, 1)` : "1";
        const walkComboStmt = db.prepare(
          `SELECT sort_key, id, day, time_ms, ${timesExpr} AS times FROM fact INDEXED BY fact_combo WHERE combo = ? AND (time_ms, sort_key) < (?, ?) ORDER BY time_ms DESC, sort_key DESC LIMIT ?`,
        );

        const byMonth = new Map<string, number>();
        let total = 0;
        let firstDay: string | null = null;
        let lastDay: string | null = null;
        let newestAlbumMs = Number.NEGATIVE_INFINITY;
        let album: string | null = null;
        const limit = Math.max(1, opts.limit);
        const candidates: TrackPlayRow[] = [];

        for (const [comboId, meta] of matchingCombos) {
          let cursorTime = Number.MAX_SAFE_INTEGER;
          let cursorSort = Number.MAX_SAFE_INTEGER;
          for (;;) {
            const walked = work.walk<{ sort_key: number; id: string; day: string; time_ms: number; times: number }>(
              walkComboStmt,
              [comboId, cursorTime, cursorSort],
              2_000,
            );
            for (const row of walked.rows) {
              const count = Math.max(1, Math.round(Number(row.times ?? 1)));
              const month = row.day.slice(0, 7);
              byMonth.set(month, (byMonth.get(month) ?? 0) + count);
              total += count;
              if (firstDay === null || row.day < firstDay) firstDay = row.day;
              if (lastDay === null || row.day > lastDay) lastDay = row.day;
              if (meta.album !== "" && row.time_ms > newestAlbumMs) {
                newestAlbumMs = row.time_ms;
                album = meta.album;
              }
              const passesAfter = opts.after === undefined
                || row.time_ms < opts.after.timeMs
                || (row.time_ms === opts.after.timeMs && row.sort_key < opts.after.sortKey);
              if (passesAfter && candidates.length < limit + 1) {
                candidates.push({
                  sort_key: row.sort_key,
                  id: row.id,
                  day: row.day,
                  time_ms: row.time_ms,
                  app: meta.app,
                  album: meta.album,
                  times: count,
                });
              }
            }
            if (!walked.more || walked.rows.length === 0) break;
            const tail = walked.rows.at(-1)!;
            cursorTime = tail.time_ms;
            cursorSort = tail.sort_key;
          }
        }

        candidates.sort((a, b) => b.time_ms - a.time_ms || b.sort_key - a.sort_key);
        const more = candidates.length > limit;
        const plays = more ? candidates.slice(0, limit) : candidates;
        return { total, byMonth, firstDay, lastDay, album, plays, more };
      },

      scanUnits(opts, work) {
        const dir = opts.newest === false ? "ASC" : "DESC";
        const activeYears = unitYears(opts);
        const totalBudget = opts.budget ?? SCAN_BUDGET;
        const budgets = allocateShardBudgets(activeYears, totalBudget, opts.newestYearBudget ?? NEWEST_YEAR_BUDGET);
        const lo = opts.fromSlot ?? UNTIMED;
        const hi = opts.toSlot ?? Number.MAX_SAFE_INTEGER;
        const hits: LexicalUnitHit[] = [];
        const shardsScanned: string[] = [];
        let capped = false;
        let scannedFrom: string | null = null;
        let rowsScanned = 0;

        for (const year of activeYears) {
          const limit = budgets.get(year) ?? 0;
          if (limit <= 0) continue;
          const table = unitFtsTableName(year);
          const sql = `SELECT f.rowid AS fts_slot, bm25(${table}, 8.0, 5.0, 1.0, 0.0) AS rank, u.* FROM ${table} f CROSS JOIN search_units u ON u.slot = f.rowid WHERE ${table} MATCH ? AND f.rowid >= ? AND f.rowid <= ? ORDER BY f.rowid ${dir} LIMIT ?`;
          const stmt = db.prepare(sql);
          const { rows, more } = work.walk<SearchUnitRow & { fts_slot: number; rank: number }>(stmt, [opts.match, lo, hi], limit);
          shardsScanned.push(year);
          rowsScanned += rows.length;
          for (const row of rows) {
            const { fts_slot: slot, rank, ...unit } = row;
            hits.push({ slot, rank, unit: unit as SearchUnitRow });
          }
          if (more) {
            capped = true;
            const last = rows.at(-1);
            if (last !== undefined && (scannedFrom === null || last.day < scannedFrom)) {
              scannedFrom = last.day;
            }
          }
        }

        return { hits, capped, scannedFrom, shardsScanned, rowsScanned };
      },

      walkUnitsMatching(opts, work) {
        const dir = opts.newest ? "DESC" : "ASC";
        const ahead = (a: number, b: number): number => (opts.newest ? b - a : a - b);
        const years = unitYears({
          fromSlot: opts.fromSlot,
          ...(opts.fromSlot < TIMED ? {} : { toSlot: opts.toSlot }),
          newest: opts.newest,
        });
        let rows: SearchUnitRow[] = [];
        let more = false;
        let seenTo: number | null | undefined;
        for (const year of years) {
          let lo = opts.fromSlot;
          let hi = opts.toSlot;
          if (rows.length >= opts.limit) {
            const cut = rows[opts.limit - 1]!.slot;
            if (opts.newest) lo = Math.max(lo, cut + 1);
            else hi = Math.min(hi, cut - 1);
            if (lo > hi) continue;
          }
          const table = unitFtsTableName(year);
          const stmt = db.prepare(`SELECT u.* FROM ${table} f CROSS JOIN search_units u ON u.slot = f.rowid WHERE ${table} MATCH ? AND f.rowid >= ? AND f.rowid <= ? ORDER BY f.rowid ${dir} LIMIT ?`);
          const walked = work.walk<SearchUnitRow>(stmt, [opts.match, lo, hi], opts.limit);
          rows.push(...walked.rows);
          rows.sort((a, b) => ahead(a.slot, b.slot));
          if (walked.more) {
            more = true;
            const last = walked.rows.at(-1)?.slot ?? null;
            if (seenTo === undefined || last === null || (seenTo !== null && ahead(last, seenTo) < 0)) seenTo = last;
          }
        }
        if (seenTo !== undefined) {
          const reached = seenTo;
          rows = reached === null ? [] : rows.filter((row) => ahead(row.slot, reached) <= 0);
        }
        if (rows.length >= opts.limit) {
          more = true;
          rows = rows.slice(0, opts.limit);
        }
        return { rows, more };
      },

      pointUnit(slot, work) {
        return work.point<SearchUnitRow>(db.prepare("SELECT * FROM search_units WHERE slot = ?"), [slot]);
      },

      walkThreadDays(threadKey, opts, work) {
        const dir = opts.newest === false ? "ASC" : "DESC";
        const from = opts.fromDay ?? "0000-01-01";
        const to = opts.toDay ?? "9999-12-31";
        const stmt = db.prepare(`SELECT thread_key, day, first_slot, last_slot, item_count FROM thread_days WHERE thread_key = ? AND day >= ? AND day <= ? ORDER BY day ${dir} LIMIT ?`);
        return work.walk<ThreadDayRow>(stmt, [threadKey, from, to], opts.limit);
      },

      lookupRecord(record, work, limit = 100) {
        const stmt = db.prepare("SELECT slot, item_idx, version FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ? LIMIT ?");
        return work.walk<{ slot: number; item_idx: number; version: string }>(stmt, [accountOf(record.source), record.kind, record.key, record.source], limit).rows;
      },

      lookupToldItem(family, item, work, limit = 100) {
        const stmt = db.prepare("SELECT slot, item_idx FROM unit_items WHERE family = ? AND item = ? LIMIT ?");
        return work.walk<{ slot: number; item_idx: number }>(stmt, [family, item], limit).rows;
      },

      skeletons: () => openSkeletons(db),

      vectorScope(days) {
        if (vectorModel === null) return null;
        return scopeOf(db, vectorsDir, vectorModel, days, vecCfg);
      },

      walkFacts: (opts, work) => walkFactsV2(db, work, opts),
      pointFact: (sortKey, work) => pointFactV2(db, work, sortKey),
      walkDayTotals: (opts, work) => walkDayTotalsV2(db, work, opts),
      walkTallyMonths: (opts, work) => walkTallyMonthsV2(db, work, opts),
      lookupKvExact: (of, key, value, work, limit) => lookupKvExactV2(db, work, of, key, value, limit),
      scanFactFts: (opts, work) => scanFactFtsV2(db, work, opts),
    };
  }

  #applyDay(
    day: string,
    indexed: IndexedDay | null,
    erased: boolean,
    nowMs: number,
    touchedUnitYears: Set<string>,
    touchedFactYears: Set<string>,
    none?: "unread",
  ): void {
    const removedHashes = new Set<string>();
    const touchedThreads = new Set<string>();

    const incomingBurstThreads = new Set<string>();
    if (indexed !== null) {
      for (const atom of indexed.atoms) {
        if (BURST_FAMILIES.has(atom.family) && (atom.chat !== undefined || atom.unit !== "")) {
          incomingBurstThreads.add(atom.chat ?? atom.unit);
        }
      }
    }
    const existingDayUnits = (erased || indexed === null
      ? this.#get("SELECT * FROM search_units WHERE day = ? AND unit_kind = 'burst'").all(day)
      : this.#get("SELECT * FROM search_units WHERE day = ? AND unit_kind = 'burst' AND (NOT EXISTS (SELECT 1 FROM unit_records r WHERE r.slot = search_units.slot AND r.version <> '') OR thread_key IN (SELECT value FROM json_each(?)))").all(day, JSON.stringify([...incomingBurstThreads]))) as SearchUnitRow[];
    for (const row of existingDayUnits) {
      this.#deleteUnit(row, removedHashes, touchedUnitYears);
      if (row.thread_key !== null) touchedThreads.add(`${row.thread_key}\0${day}`);
    }
    const existingAtomOnly = this.#get(
      "SELECT * FROM search_units WHERE day = ? AND unit_kind = 'standalone' AND NOT EXISTS (SELECT 1 FROM unit_records r WHERE r.slot = search_units.slot AND r.version <> '')",
    ).all(day) as SearchUnitRow[];
    for (const row of existingAtomOnly) {
      this.#deleteUnit(row, removedHashes, touchedUnitYears);
    }

    const atomTexts = new Map<number, string>();
    if (indexed !== null) {
      const burstInputs: BurstItemInput[] = [];
      const seenCalendarUnits = new Set<string>();
      const factWhoByLine = new Map<number, Set<string>>();
      const factAccountsByLine = new Map<number, Set<string>>();
      const factIsGroupByChat = new Map<string, boolean>();
      for (const fact of indexed.facts?.facts ?? []) {
        const chat = fact.keys["chat"];
        if (chat !== undefined) {
          const existing = factIsGroupByChat.get(chat) ?? false;
          if (fact.who.length > 2 || fact.keys["group"] !== undefined) factIsGroupByChat.set(chat, true);
          else factIsGroupByChat.set(chat, existing);
        }
        const restsOn = fact.from.accounts ?? (fact.from.record === undefined ? [] : [accountOf(fact.from.record.source)]);
        for (const n of fact.lines) {
          const set = factWhoByLine.get(n) ?? new Set<string>();
          for (const { handle } of fact.who) set.add(handle);
          factWhoByLine.set(n, set);
          if (fact.who.length === 0) continue;
          const accounts = factAccountsByLine.get(n) ?? new Set<string>();
          for (const account of restsOn) accounts.add(account);
          factAccountsByLine.set(n, accounts);
        }
      }

      for (const atom of indexed.atoms) {
        if (atom.text !== "") atomTexts.set(atom.n, atom.text);

        if (BURST_FAMILIES.has(atom.family) && (atom.chat !== undefined || atom.unit !== "")) {
          if (atom.record !== undefined) {
            this.#dropRecord(atom.record, removedHashes, touchedThreads, touchedUnitYears, nowMs);
          }
          const threadKey = atom.chat ?? atom.unit;
          const startMs = atom.start_ms ?? dayBounds(day, this.clock).start_ms;
          const who = [...(factWhoByLine.get(atom.n) ?? [])];
          const isGroup = factIsGroupByChat.get(threadKey) === true || (atom.sender !== undefined && who.length > 2);
          burstInputs.push({
            family: atom.family,
            source: atom.record?.source ?? "",
            threadKey,
            isGroup,
            n: atom.n,
            item: atom.item,
            record: atom.record,
            start_ms: startMs,
            end_ms: atom.end_ms ?? startMs,
            sender: atom.sender,
            who,
            text: atom.text,
            title: atom.title,
            names: atom.names,
            pictures: atom.pictures,
            dated: atom.dated,
            unit: atom.unit,
            day,
            accounts: lineAccountsOf(atom.record, atom.accounts, factAccountsByLine.get(atom.n)),
          });
          continue;
        }

        if (atom.family === "calendar") {
          if (seenCalendarUnits.has(atom.unit)) continue;
          seenCalendarUnits.add(atom.unit);
        }

        const hasRecord = atom.record !== undefined
          && this.#get("SELECT 1 FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ? LIMIT 1")
            .pluck().get(accountOf(atom.record.source), atom.record.kind, atom.record.key, atom.record.source) !== undefined;
        if (hasRecord) {
          if (TOLD_FAMILIES.has(atom.family) && atom.item !== undefined) {
            const slot = this.#get("SELECT slot FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ? LIMIT 1")
              .pluck().get(accountOf(atom.record!.source), atom.record!.kind, atom.record!.key, atom.record!.source) as number | undefined;
            if (slot !== undefined) {
              this.#get("INSERT OR IGNORE INTO unit_items (family, item, slot, item_idx) VALUES (?, ?, ?, 0)").run(atom.family, atom.item, slot);
            }
          }
          continue;
        }

        if (atom.text.trim() === "" && (atom.title ?? "").trim() === "") continue;
        const startMs = atom.start_ms ?? (atom.dated === true ? dayBounds(day, this.clock).start_ms : null);
        const endMs = atom.end_ms ?? startMs;
        const bulk = atom.family === "mail" && isBulkMail({ text: atom.text });
        const slice: UnitItemSlice = {
          n: atom.n,
          ...(atom.item === undefined ? {} : { item: atom.item }),
          ...(atom.record === undefined ? {} : { record: atom.record }),
          start_ms: startMs,
          end_ms: endMs,
          ...(atom.sender === undefined ? {} : { sender: atom.sender }),
          who: [...(factWhoByLine.get(atom.n) ?? [])],
          text: atom.text,
          ...(atom.title === undefined ? {} : { title: atom.title }),
          ...(atom.names === undefined ? {} : { names: atom.names }),
          ...(atom.pictures === undefined ? {} : { pictures: atom.pictures }),
          ...(atom.dated === undefined ? {} : { dated: atom.dated }),
          unit: atom.unit,
          day,
        };
        this.#insertUnitRow({
          unitKind: "standalone",
          family: atom.family,
          source: atom.record?.source ?? "",
          accounts: lineAccountsOf(atom.record, atom.accounts, factAccountsByLine.get(atom.n)),
          threadKey: null,
          day,
          startMs,
          endMs,
          dated: atom.dated === true,
          bulk,
          closed: true,
          title: atom.title ?? "",
          body: atom.text,
          isGroup: false,
          speakers: atom.sender ?? [],
          participants: [...(factWhoByLine.get(atom.n) ?? [])],
          items: [slice],
        });
      }

      if (burstInputs.length > 0) {
        const bursts = groupBurstItems(burstInputs, this.clock, nowMs);
        for (const burst of bursts) {
          this.#insertBurst(burst);
          touchedThreads.add(`${burst.threadKey}\0${burst.day}`);
        }
      }
    }

    this.#recomputeThreadDays(touchedThreads);
    const toldBefore = this.#factsLayer().recordsOn(day);
    this.#factsLayer().applyDay(day, indexed?.facts ?? null, atomTexts, indexed?.mtime_us ?? ERASED_US, this.clock, erased, touchedFactYears);
    for (const record of [...toldBefore, ...this.#factsLayer().recordsOn(day)]) this.#restOnFacts(record, touchedUnitYears);
    this.#pruneVectors(removedHashes, erased);

    if (erased) {
      this.#get("INSERT INTO days (day, inputs, mtime_us) VALUES (?, '', ?) ON CONFLICT(day) DO UPDATE SET inputs = '', mtime_us = excluded.mtime_us").run(day, ERASED_US);
    } else if (none === "unread") {
      this.#get("INSERT INTO days (day, inputs, mtime_us) VALUES (?, '', ?) ON CONFLICT(day) DO UPDATE SET inputs = '', mtime_us = excluded.mtime_us").run(day, 0);
    } else if (indexed === null) {
      this.#get("DELETE FROM days WHERE day = ? AND mtime_us <> ?").run(day, ERASED_US);
    } else {
      this.#get("INSERT INTO days (day, inputs, mtime_us) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET inputs = excluded.inputs, mtime_us = excluded.mtime_us").run(day, indexed.inputs, indexed.mtime_us);
    }
  }

  #putRecord(entry: RecordEntryV2, removedHashes: Set<string>, touchedThreads: Set<string>): number[] {
    const { source, kind, key } = entry.record;
    const account = accountOf(source);
    this.#dropRecord(entry.record, removedHashes, touchedThreads, new Set(), undefined);

    if (entry.family === "calendar") {
      const existingCopy = this.#get(
        "SELECT slot FROM unit_records WHERE account = ? AND kind = ? AND key = ? LIMIT 1",
      ).pluck().get(account, kind, key) as number | undefined;
      if (existingCopy !== undefined) {
        this.#get(
          "INSERT OR REPLACE INTO unit_records (account, kind, key, source, slot, item_idx, version) VALUES (?, ?, ?, ?, ?, 0, ?)",
        ).run(account, kind, key, source, existingCopy, entry.version);
        return [existingCopy];
      }
    }

    const startMs = entry.start_ms;
    const endMs = entry.end_ms ?? startMs;
    const day = startMs === null ? "0000-00-00" : civilDay(startMs, this.clock);
    const bulk = entry.family === "mail" && isBulkMail({
      bulk: entry.bulk,
      mailTag: entry.mailTag,
      headers: entry.headers,
      hasVevent: entry.hasVevent,
      text: entry.text,
    });

    if (BURST_FAMILIES.has(entry.family) && entry.threadKey !== undefined && entry.threadKey !== null && startMs !== null) {
      const openRow = this.#get(
        "SELECT * FROM search_units WHERE thread_key = ? AND day = ? AND family = ? AND closed = 0 ORDER BY slot DESC LIMIT 1",
      ).get(entry.threadKey, day, entry.family) as SearchUnitRow | undefined;
      const input: BurstItemInput = {
        family: entry.family,
        source,
        threadKey: entry.threadKey,
        isGroup: entry.isGroup,
        record: entry.record,
        version: entry.version,
        start_ms: startMs,
        end_ms: endMs,
        sender: entry.sender,
        who: entry.who,
        text: entry.text,
        title: entry.title,
        dated: entry.dated,
        day,
      };
      let merged: BurstItemInput[] = [input];
      if (openRow !== undefined) {
        const prevSlices = JSON.parse(openRow.items_json) as UnitItemSlice[];
        const prevInputs = slicesToBurstInputs(openRow, prevSlices);
        this.#deleteUnit(openRow, removedHashes, new Set());
        merged = [...prevInputs, input];
      }
      const bursts = groupBurstItems(merged, this.clock);
      const inserted = bursts.map((burst) => this.#insertBurst(burst));
      touchedThreads.add(`${entry.threadKey}\0${day}`);
      return inserted;
    }

    const chunks = chunkDocument(entry.text);
    const isChunked = chunks.length > 1;
    const slots: number[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const body = chunks[i]!;
      const slice: UnitItemSlice = {
        record: entry.record,
        version: entry.version,
        start_ms: startMs,
        end_ms: endMs,
        who: entry.who,
        ...(entry.sender === undefined ? {} : { sender: entry.sender }),
        text: body,
        title: entry.title,
        ...(entry.dated === undefined ? {} : { dated: entry.dated }),
        link: entry.link,
        ...(isChunked ? { chunk_index: i, chunk_count: chunks.length } : {}),
        day,
      };
      const slot = this.#insertUnitRow({
        unitKind: isChunked ? "chunk" : "standalone",
        family: entry.family,
        source,
        accounts: account,
        threadKey: null,
        day,
        startMs,
        endMs,
        dated: entry.dated === true,
        bulk,
        closed: true,
        title: entry.title,
        body,
        isGroup: false,
        speakers: entry.sender ?? [],
        participants: entry.who,
        items: [slice],
        recordItemIdx: i,
      });
      slots.push(slot);
    }
    this.#restOnFacts(entry.record, new Set());
    return slots;
  }

  #restOnFacts(record: RecordRef, touchedUnitYears: Set<string>): void {
    const told = this.#factsLayer().toldBy(record);
    const rows = this.#get(
      "SELECT u.* FROM unit_records r JOIN search_units u ON u.slot = r.slot WHERE r.account = ? AND r.kind = ? AND r.key = ? AND r.source = ? AND r.version <> '' AND u.thread_key IS NULL",
    ).all(accountOf(record.source), record.kind, record.key, record.source) as SearchUnitRow[];
    for (const row of rows) {
      const slices = JSON.parse(row.items_json) as UnitItemSlice[];
      const speakers = slices.flatMap((slice) => slice.sender ?? []);
      const participants = [...new Set([...slices.flatMap((slice) => slice.who ?? []), ...told.who])];
      const tags = buildUnitTags({ family: row.family, sources: [row.source], speakers, participants });
      const meta = buildUnitMeta(row.title, row.body, [...speakers, ...participants]);
      const accounts = lineAccountsOf(record, undefined, new Set(told.accounts));
      if (tags === row.tags && meta === row.meta && accounts === row.accounts) continue;
      this.#get("UPDATE search_units SET accounts = ?, meta = ?, tags = ? WHERE slot = ?").run(accounts, meta, tags, row.slot);
      const table = ensureUnitFtsShard(this.db, row.year);
      this.#get(`DELETE FROM ${table} WHERE rowid = ?`).run(row.slot);
      this.#get(`INSERT INTO ${table} (rowid, title_col, meta_col, body_col, tags_col) VALUES (?, ?, ?, ?, ?)`).run(row.slot, row.title, meta, row.body, tags);
      this.#get("INSERT OR IGNORE INTO unmarked (slot) VALUES (?)").run(row.slot);
      touchedUnitYears.add(row.year);
    }
  }

  #dropRecord(
    record: RecordRef,
    removedHashes: Set<string>,
    touchedThreads: Set<string>,
    touchedUnitYears: Set<string>,
    nowMs: number | undefined,
  ): void {
    const account = accountOf(record.source);
    const linked = this.#get(
      "SELECT slot, item_idx FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ?",
    ).all(account, record.kind, record.key, record.source) as { slot: number; item_idx: number }[];
    if (linked.length === 0) return;

    this.#get("DELETE FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ?").run(account, record.kind, record.key, record.source);
    const slots = [...new Set(linked.map((each) => each.slot))];
    const targetName = refName(record);
    for (const slot of slots) {
      const row = this.#get("SELECT * FROM search_units WHERE slot = ?").get(slot) as SearchUnitRow | undefined;
      if (row === undefined) continue;
      if (row.unit_kind !== "burst") {
        const otherCopies = this.#get("SELECT 1 FROM unit_records WHERE slot = ? LIMIT 1").pluck().get(slot);
        if (otherCopies !== undefined) continue;
        this.#deleteUnit(row, removedHashes, touchedUnitYears);
        continue;
      }
      this.#deleteUnit(row, removedHashes, touchedUnitYears);
      if (row.thread_key !== null) touchedThreads.add(`${row.thread_key}\0${row.day}`);
      const slices = (JSON.parse(row.items_json) as UnitItemSlice[]).filter(
        (slice) => slice.record === undefined || refName(slice.record) !== targetName,
      );
      if (slices.length === 0 || row.thread_key === null) continue;
      const rebuiltInputs = slicesToBurstInputs(row, slices);
      const bursts = groupBurstItems(rebuiltInputs, this.clock, nowMs);
      for (const burst of bursts) {
        this.#insertBurst(row.closed === 1 ? { ...burst, closed: true } : burst);
      }
    }
  }

  #insertBurst(burst: GroupedBurst): number {
    const sources = new Set<string>();
    if (burst.source !== "") sources.add(burst.source);
    const speakers = new Set<string>();
    const participants = new Set<string>();
    const titles: string[] = [];
    const bodyLines: string[] = [];
    for (const item of burst.items) {
      if (item.record !== undefined) sources.add(item.record.source);
      for (const s of item.sender ?? []) speakers.add(s);
      for (const w of item.who ?? []) participants.add(w);
      if (item.title !== undefined && item.title !== "" && !titles.includes(item.title)) titles.push(item.title);
      if (item.text !== "") bodyLines.push(item.text);
    }
    const primarySource = burst.source || [...sources][0] || "";
    return this.#insertUnitRow({
      unitKind: "burst",
      family: burst.family,
      source: primarySource,
      accounts: burst.accounts,
      threadKey: burst.threadKey,
      day: burst.day,
      startMs: burst.start_ms,
      endMs: burst.end_ms,
      dated: burst.items.every((item) => item.dated === true),
      bulk: false,
      closed: burst.closed,
      title: titles.join(" · "),
      body: bodyLines.join("\n"),
      isGroup: burst.isGroup,
      speakers: [...speakers],
      participants: [...participants],
      items: burst.items,
      extraSources: [...sources],
    });
  }

  #insertUnitRow(opts: {
    readonly unitKind: "burst" | "standalone" | "chunk";
    readonly family: string;
    readonly source: string;
    readonly accounts: string;
    readonly threadKey: string | null;
    readonly day: string;
    readonly startMs: number | null;
    readonly endMs: number | null;
    readonly dated: boolean;
    readonly bulk: boolean;
    readonly closed: boolean;
    readonly title: string;
    readonly body: string;
    readonly isGroup: boolean;
    readonly speakers: readonly string[];
    readonly participants: readonly string[];
    readonly items: readonly UnitItemSlice[];
    readonly extraSources?: readonly string[];
    readonly recordItemIdx?: number;
  }): number {
    const slot = this.#allocateSlot(opts.startMs);
    const year = yearOfDay(opts.day);
    const sources = opts.extraSources ?? (opts.source === "" ? [] : [opts.source]);
    const tags = buildUnitTags({
      family: opts.family,
      sources,
      threadKey: opts.threadKey,
      isGroup: opts.isGroup,
      speakers: opts.speakers,
      participants: opts.participants,
    });
    const handles = opts.isGroup ? opts.speakers : [...opts.speakers, ...opts.participants];
    const meta = buildUnitMeta(opts.title, opts.body, handles);
    const textHash = hashText(opts.title, opts.body);
    const itemsJson = JSON.stringify(opts.items);

    this.#get(
      `INSERT INTO search_units (slot, unit_kind, family, source, accounts, thread_key, day, year, start_ms, end_ms, dated, bulk, closed, item_count, char_count, title, meta, body, tags, items_json, text_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      slot, opts.unitKind, opts.family, opts.source, opts.accounts, opts.threadKey, opts.day, year,
      opts.startMs, opts.endMs, opts.dated ? 1 : 0, opts.bulk ? 1 : 0, opts.closed ? 1 : 0,
      opts.items.length, opts.body.length, opts.title, meta, opts.body, tags, itemsJson, textHash,
    );

    const table = ensureUnitFtsShard(this.db, year);
    this.#get(`INSERT INTO ${table} (rowid, title_col, meta_col, body_col, tags_col) VALUES (?, ?, ?, ?, ?)`).run(
      slot, opts.title, meta, opts.body, tags,
    );

    const vocab = vocabularyWordsOf(`${opts.title} ${opts.body}`);
    if (vocab.size > 0) this.#skeletonStore().increment(vocab);

    this.#get("INSERT OR IGNORE INTO unmarked (slot) VALUES (?)").run(slot);

    const insertRec = this.#get(
      "INSERT OR REPLACE INTO unit_records (account, kind, key, source, slot, item_idx, version) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const insertItem = TOLD_FAMILIES.has(opts.family)
      ? this.#get("INSERT OR REPLACE INTO unit_items (family, item, slot, item_idx) VALUES (?, ?, ?, ?)")
      : undefined;

    for (let idx = 0; idx < opts.items.length; idx++) {
      const slice = opts.items[idx]!;
      const itemIdx = opts.recordItemIdx ?? idx;
      if (slice.record !== undefined) {
        insertRec.run(accountOf(slice.record.source), slice.record.kind, slice.record.key, slice.record.source, slot, itemIdx, slice.version ?? "");
      }
      if (insertItem !== undefined && slice.item !== undefined && slice.item !== "") {
        insertItem.run(opts.family, slice.item, slot, idx);
      }
    }

    if (opts.closed) {
      this.#enqueueVector(textHash, opts.day);
    }

    return slot;
  }

  #deleteUnit(row: SearchUnitRow, removedHashes: Set<string>, touchedUnitYears: Set<string>): void {
    const exists = this.#get("SELECT 1 FROM fts_shards WHERE kind = 'unit' AND year = ?").pluck().get(row.year);
    if (exists !== undefined) {
      const table = unitFtsTableName(row.year);
      this.#get(`DELETE FROM ${table} WHERE rowid = ?`).run(row.slot);
      touchedUnitYears.add(row.year);
    }
    const vocab = vocabularyWordsOf(`${row.title} ${row.body}`);
    if (vocab.size > 0) this.#skeletonStore().decrement(vocab);
    this.#get("DELETE FROM unmarked WHERE slot = ?").run(row.slot);
    this.#get("DELETE FROM unit_records WHERE slot = ?").run(row.slot);
    this.#get("DELETE FROM unit_items WHERE slot = ?").run(row.slot);
    this.#get("DELETE FROM search_units WHERE slot = ?").run(row.slot);
    removedHashes.add(row.text_hash);
  }

  #recomputeThreadDays(touchedThreads: ReadonlySet<string>): void {
    if (touchedThreads.size === 0) return;
    const agg = this.#get(
      "SELECT min(slot) AS first_slot, max(slot) AS last_slot, coalesce(sum(item_count), 0) AS item_count FROM search_units WHERE thread_key = ? AND day = ?",
    );
    const del = this.#get("DELETE FROM thread_days WHERE thread_key = ? AND day = ?");
    const upsert = this.#get(
      "INSERT INTO thread_days (thread_key, day, first_slot, last_slot, item_count) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_key, day) DO UPDATE SET first_slot = excluded.first_slot, last_slot = excluded.last_slot, item_count = excluded.item_count",
    );
    for (const pair of touchedThreads) {
      const nul = pair.indexOf("\0");
      const threadKey = pair.slice(0, nul);
      const day = pair.slice(nul + 1);
      const row = agg.get(threadKey, day) as { first_slot: number | null; last_slot: number | null; item_count: number };
      if (row.first_slot === null || row.last_slot === null || row.item_count === 0) {
        del.run(threadKey, day);
      } else {
        upsert.run(threadKey, day, row.first_slot, row.last_slot, row.item_count);
      }
    }
  }

  #enqueueVector(textHash: string, day: string): void {
    if (!this.#meaning) return;
    const model = this.vectorModel();
    if (model === null) return;
    const existing = this.#get("SELECT year, row FROM v2_vector WHERE model = ? AND text_hash = ?").get(model, textHash) as { year: string; row: number } | undefined;
    if (existing !== undefined) {
      this.#get("UPDATE search_units SET vyear = ?, vrow = ? WHERE text_hash = ? AND vrow IS NULL").run(existing.year, existing.row, textHash);
      return;
    }
    const skipped = this.#get("SELECT 1 FROM v2_embed_skipped WHERE text_hash = ?").pluck().get(textHash);
    if (skipped !== undefined) return;
    this.#get(
      "INSERT INTO v2_embed_queue (text_hash, day) VALUES (?, ?) ON CONFLICT(text_hash) DO UPDATE SET day = max(v2_embed_queue.day, excluded.day)",
    ).run(textHash, day);
  }

  #pruneVectors(hashes: ReadonlySet<string>, erasing: boolean): void {
    if (!this.#meaning || hashes.size === 0) return;
    const list = JSON.stringify([...hashes]);
    const unnamed = "text_hash IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM search_units u WHERE u.text_hash = %t.text_hash AND u.closed = 1)";
    this.#get(`DELETE FROM v2_embed_queue WHERE ${unnamed.replace("%t", "v2_embed_queue")}`).run(list);
    this.#get(`DELETE FROM v2_embed_skipped WHERE ${unnamed.replace("%t", "v2_embed_skipped")}`).run(list);
    const removed = this.#get(
      `DELETE FROM v2_vector WHERE ${unnamed.replace("%t", "v2_vector")} RETURNING model, year`,
    ).all(list) as { model: string; year: string }[];
    if (removed.length > 0) {
      const byShard = new Map<string, number>();
      for (const { model, year } of removed) {
        const key = `${model}\0${year}`;
        byShard.set(key, (byShard.get(key) ?? 0) + 1);
      }
      for (const [key, count] of byShard) {
        const nul = key.indexOf("\0");
        const model = key.slice(0, nul);
        const year = key.slice(nul + 1);
        this.#get("UPDATE v2_vector_file SET named = max(0, named - ?) WHERE model = ? AND year = ?").run(count, model, year);
      }
    }
    this.#get(
      `UPDATE v2_embed_queue SET day = (SELECT max(day) FROM search_units u WHERE u.text_hash = v2_embed_queue.text_hash AND u.closed = 1)
       WHERE text_hash IN (SELECT value FROM json_each(?))`,
    ).run(list);
    if (erasing) {
      const dead = this.#get("SELECT 1 FROM v2_vector_file WHERE rows > named LIMIT 1").pluck().get();
      if (dead !== undefined) this.#setMeta("purge_pending", "true");
    }
  }

  #allocateSlot(startMs: number | null): number {
    if (startMs === null) {
      const top = this.#get(`SELECT max(slot) FROM search_units WHERE slot < ${TIMED}`).pluck().get() as number | null;
      return top === null ? UNTIMED : top + 1;
    }
    return allocateMillisecondSlot(
      startMs,
      (lo, hi) => this.#get("SELECT max(slot) FROM search_units WHERE slot BETWEEN ? AND ?").pluck().get(lo, hi) as number | null,
      (lo, hi) => this.#get("SELECT slot FROM search_units WHERE slot BETWEEN ? AND ?").pluck().all(lo, hi) as number[],
    );
  }

  #write(fn: () => void, told = false): void {
    const began = performance.now();
    let wrote = 0;
    const raise = told && this.building;
    if (raise) this.db.pragma("synchronous = FULL");
    try {
      this.db.transaction(() => {
        const inside = performance.now();
        fn();
        const rev = Number(this.#meta("revision") ?? "0") + 1;
        this.#setMeta("revision", String(rev));
        if (told) this.#setMeta("told", String(Number(this.#meta("told") ?? "0") + 1));
        wrote = performance.now() - inside;
      }).immediate();
    } finally {
      if (raise) this.db.pragma("synchronous = NORMAL");
      this.#spent.write_ms += wrote;
      this.#spent.commit_ms += performance.now() - began - wrote;
    }
  }

  #skeletonStore(): SkeletonStore {
    return this.#skeletons ??= openSkeletons(this.db);
  }

  #factsLayer(): FactsLayerV2 {
    return this.#facts ??= new FactsLayerV2(this.db);
  }

  #get(sql: string): Database.Statement {
    let stmt = this.#stmts.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  #meta(name: string): string | undefined {
    try {
      return this.#get("SELECT value FROM meta WHERE name = ?").pluck().get(name) as string | undefined;
    } catch (error) {
      if (isSqliteError(error) && (error.code === "SQLITE_NOTADB" || /no such table/u.test(error.message))) return undefined;
      throw error;
    }
  }

  #json<T>(name: string): T | undefined {
    const value = this.#meta(name);
    return value === undefined ? undefined : JSON.parse(value) as T;
  }

  #setMeta(name: string, value: string): void {
    this.#get("INSERT INTO meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(name, value);
  }
}

export interface SearchV2Result {
  statements: number;
  reread: number;
  put: number;
  removed: number;
  refused: number;
  days: number;
  closed_bursts: number;
  embedded: number;
  dropped: number;
  skipped: number;
  compacted: number;
  queued: number;
  waits: EmbedWaits["waits"] | null;
  more: boolean;
  held: boolean;
  refusal?: string;
  read_ms: number;
  write_ms: number;
  commit_ms: number;
}

export async function embedPassV2(
  index: IndexV2,
  embedder: Embedder,
  may: () => boolean,
  signal?: AbortSignal,
): Promise<EmbedReport> {
  return embedPass(index, embedder, may, signal);
}

interface EntryReaderV2 {
  familyOf(source: string, kind: string): Family | undefined;
  entry(record: RecordRef, head: Head, version: Version): RecordEntryV2 | null;
  moved(statements: readonly Statement[]): RecordRef[];
}

function entryReaderV2(env: Pick<HelperEnv, "blobs">, view: OpenView, families: readonly Family[], result: SearchV2Result): EntryReaderV2 {
  const rows = new Map(view.sources().map((row) => [row.id, row]));
  const chosen = new Map<string, Family | undefined>();
  const familyOf = (source: string, kind: string): Family | undefined => {
    const name = `${source}\0${kind}`;
    if (!chosen.has(name)) {
      const row = rows.get(source);
      chosen.set(name, row === undefined ? undefined : textFamilyOf(families, row, kind));
    }
    return chosen.get(name);
  };
  return {
    familyOf,
    entry(record, head, version) {
      const family = familyOf(record.source, record.kind);
      if (family === undefined) return null;
      let text;
      try {
        text = family.text!.of(record, version, env.blobs, view);
      } catch (error) {
        if (homeFault(error)) throw error;
        result.refused++;
        result.refusal ??= `${record.source} ${record.kind} ${record.key}: ${errorText(error)}`;
        return null;
      }
      if (text === null) return null;
      let bulk: boolean | undefined;
      if (family.name === "mail") {
        const utcDay = version.time?.start_ms === undefined ? null : new Date(version.time.start_ms).toISOString().slice(0, 10);
        const mailExtract = utcDay === null ? undefined : view.extract("mail", `${record.source}/${utcDay}`);
        const mailContent = mailExtract?.content as { mails?: readonly { key?: string; route?: string; invitation?: string | null }[] } | undefined;
        const mailEntry = mailContent?.mails?.find((m) => m.key === record.key);
        const mailEnrichment = view.enrichment("mail", `${record.source}/${record.key}`, "mail-tag");
        const tagFrom = (mailEnrichment?.content as { from?: string } | null | undefined)?.from;
        if (mailEntry?.route === "bulk" || mailEntry?.route === "junk" || (mailEntry?.invitation ?? null) !== null || tagFrom === "machine") {
          bulk = true;
        }
      }
      return {
        record,
        family: family.name,
        version: version.id,
        start_ms: head.start_ms,
        end_ms: head.end_ms,
        title: text.title ?? "",
        text: text.text,
        who: text.who ?? [],
        link: text.link ?? null,
        ...(bulk === true ? { bulk: true } : {}),
        ...(isDated(version.time) ? { dated: true } : {}),
      };
    },
    moved(statements) {
      const version = (id: string | undefined): Version | undefined => (id === undefined || id === GONE ? undefined : view.version(id));
      return families.flatMap((family) => family.text!.follows ?? []).flatMap((follow) => {
        const changes: Change[] = [];
        for (const statement of statements) {
          const row = rows.get(statement.source);
          if (row === undefined || !follow.kinds.includes(statement.kind) || !selects(follow.sources, row)) continue;
          const record = { source: statement.source, kind: statement.kind, key: statement.key };
          const before = version(view.history(record).filter((each) => each.seq < statement.seq).at(-1)?.version);
          const after = version(statement.version);
          changes.push({ record, ...(before === undefined ? {} : { before }), ...(after === undefined ? {} : { after }) });
        }
        return changes.length === 0 ? [] : follow.moved(changes, view);
      });
    },
  };
}

function* ingestRecordsV2(
  view: OpenView,
  index: IndexV2,
  families: readonly Family[],
  entries: EntryReaderV2,
  cursor: IndexCursor,
  result: SearchV2Result,
  late: () => boolean,
): Generator<IndexCursor> {
  const all = view.sources();
  const reads = readerOf(searchInputs(families), all);
  const sources = all.map((source) => source.id).filter((id) => reads(id));
  const kinds = [...new Set(searchInputs(families).flatMap((input) => input.kinds))];
  let at = index.position()!;
  if (at.seq !== cursor.seq || at.reread !== cursor.reread) {
    const told = index.told()!;
    yield { seq: told.seq, reread: told.reread };
  }
  let untold = false;
  const statements = view.statements(at.seq, { sources, kinds })[Symbol.iterator]();
  for (;;) {
    const named = new Map<string, RecordRef>();
    const again = new Set<string>();
    const stated = new Map<string, string | null>();
    let count = 0;
    let last: Statement | undefined;
    const slice: Statement[] = [];
    while (count < CHUNK_STATEMENTS) {
      const next = statements.next();
      if (next.done === true) break;
      const statement: Statement = next.value;
      count++;
      last = statement;
      slice.push(statement);
      if (entries.familyOf(statement.source, statement.kind) === undefined) continue;
      const name = refName(statement);
      named.set(name, statement);
      stated.set(name, stated.has(name) && stated.get(name) !== statement.version ? null : statement.version);
    }
    for (const record of entries.moved(slice)) {
      const name = refName(record);
      named.set(name, record);
      again.add(name);
    }
    const rereads = view.rereads(at.reread, CHUNK_STATEMENTS);
    for (const each of rereads) {
      if ("family" in each || entries.familyOf(each.record.source, each.record.kind) === undefined) continue;
      const name = refName(each.record);
      named.set(name, each.record);
      stated.set(name, null);
    }
    const full = count >= CHUNK_STATEMENTS;
    const through = full ? last : view.statementAt(view.through);
    const position: IndexPosition = {
      seq: full ? last!.seq : view.through,
      statement: through === undefined ? null : statementName(through),
      reread: rereads.at(-1)?.seq ?? at.reread,
    };
    if (named.size === 0 && position.seq === at.seq && position.reread === at.reread) {
      if (untold) {
        const told = index.told()!;
        yield { seq: told.seq, reread: told.reread };
      }
      return;
    }
    const indexed = index.versions([...named.values()]);
    const puts: RecordEntryV2[] = [];
    const removes: RecordRef[] = [];
    for (const [name, record] of named) {
      if (!again.has(name) && stated.get(name) != null && indexed.get(name) === stated.get(name)) continue;
      const head = view.head(record);
      if (head !== undefined && head.version !== GONE && !again.has(name) && indexed.get(name) === head.version) continue;
      const entry = head === undefined || head.version === GONE ? null : entries.entry(record, head, view.version(head.version));
      if (entry !== null) puts.push(entry);
      else if (indexed.has(name)) removes.push(record);
    }
    const final = !full && rereads.length < CHUNK_STATEMENTS;
    const ending = final || result.statements + count >= RUN_STATEMENTS || late();
    index.records(puts, removes, { position }, ending);
    result.statements += count;
    result.put += puts.length;
    result.removed += removes.length;
    at = position;
    untold = !ending;
    if (!ending) continue;
    yield { seq: position.seq, reread: position.reread };
    result.more = !final;
    return;
  }
}

function ingestDaysV2(folder: HomeFolder, index: IndexV2, result: Pick<SearchV2Result, "days">, began: number, most = RUN_DAYS): boolean | "unreadable" {
  let names: string[];
  try {
    names = folder.names(join(folder.root, "days"));
  } catch {
    return "unreadable";
  }
  const indexed = index.days();
  const files = new Map<string, number>();
  for (const name of names) {
    const day = /^(\d{4}-\d{2}-\d{2})\.day\.json$/u.exec(name)?.[1];
    if (day === undefined) continue;
    let modifiedMs: number | undefined;
    try {
      modifiedMs = dayFile(folder, day, "json").stat()?.modified_ms;
    } catch {
      return "unreadable";
    }
    if (modifiedMs !== undefined) files.set(day, Math.round(modifiedMs * 1000));
  }
  for (const [day, held] of indexed) if (!files.has(day) && held.inputs !== "") index.day(day, null);
  const moved = [...files].filter(([day, mtimeUs]) => indexed.get(day)?.mtime_us !== mtimeUs).sort(([a], [b]) => (a < b ? 1 : -1));
  let read = 0;
  const unread = new Map<string, number>();
  const skipped = new Set<string>();
  try {
    for (const [day, mtimeUs] of moved) {
      if (read >= most || performance.now() - began >= RUN_MS) return true;
      const head = readDayHead(folder, day);
      if (head === null) {
        if (indexed.get(day)?.inputs !== "") index.day(day, null);
        skipped.add(day);
        continue;
      }
      if (head.renderer !== RENDERER_VERSION) {
        unread.set(day, mtimeUs);
        continue;
      }
      const indexedDay = readDay(folder, day, head.inputs, mtimeUs);
      if (indexedDay === null) {
        if (keptOrGone(folder, day, mtimeUs)) skipped.add(day);
        continue;
      }
      if (indexed.get(day)?.inputs === head.inputs) {
        index.touchDay(day, indexedDay);
        continue;
      }
      if (!index.day(day, indexedDay)) continue;
      read++;
      result.days++;
    }
  } finally {
    if (unread.size > 0) index.unread(unread);
  }
  index.markDaysFilled([...files.keys()].filter((day) => !skipped.has(day)));
  return false;
}

function keptOrGone(folder: HomeFolder, day: string, mtimeUs: number): boolean {
  try {
    const modifiedMs = dayFile(folder, day, "json").stat()?.modified_ms;
    return modifiedMs === undefined || Math.round(modifiedMs * 1000) === mtimeUs;
  } catch {
    return false;
  }
}

async function* searchV2Run(env: HelperEnv, from: IndexCursor): AsyncGenerator<IndexCursor, SearchV2Result, undefined> {
  const result: SearchV2Result = {
    statements: 0, reread: 0, put: 0, removed: 0, refused: 0, days: 0, closed_bursts: 0,
    embedded: 0, dropped: 0, skipped: 0, compacted: 0, queued: 0, waits: null,
    more: false, held: false, read_ms: 0, write_ms: 0, commit_ms: 0,
  };
  const began = performance.now();
  const late = () => performance.now() - began >= RUN_MS;
  const chosen = meaningModel(env.settings);
  const look = env.db.view();
  let sources: SourceRow[];
  let index: IndexV2;
  try {
    sources = look.sources();
    const rereads = look.newestReread();
    const fits = (at: IndexPosition, building: boolean): boolean => {
      if (at.reread > rereads) return false;
      if (at.seq === 0) return true;
      if (!building && from.seq === 0) return false;
      const stated = look.statementAt(at.seq);
      return stated !== undefined && statementName(stated) === at.statement;
    };
    index = IndexV2.write(env.folder, searchV2FileOf(env.folder.root, env.machine), fits, rereads, {
      clock: env.settings.day,
      meaning: chosen?.file ?? false,
      settings: meaningSettingsOf(chosen),
    });
  } finally {
    look.close();
  }

  try {
    const families = textFamilies(env.registry.families).filter((family) => !BURST_FAMILIES.has(family.name));
    index.follow(textsOf(sources, families));
    const view = env.db.view();
    try {
      const entries = entryReaderV2(env, view, families, result);
      for (const told of ingestRecordsV2(view, index, families, entries, from, result, late)) {
        failpoint("search-v2.indexed");
        yield told;
      }
    } finally {
      view.close();
    }

    const publish = !result.more && index.building;
    let unlisted = false;
    if (!result.more) {
      const read = ingestDaysV2(env.folder, index, result, began, RUN_DAYS);
      if (read === "unreadable") unlisted = true;
      else result.more = read;
    }

    if (!result.more) {
      result.closed_bursts = index.closeBursts(Date.now());
      result.held = unlisted;
    }

    const publishing = performance.now();
    if (publish) {
      const embeds = index.meaning;
      index.finish();
      if (embeds) result.more = true;
    } else if (!result.more && index.meaning) {
      const model = index.vectorModel()!;
      const embedder = openEmbedder({
        meaning: () => {
          const picked = meaningModel(env.settings);
          return picked === null ? null : { unit: picked.unit, file: model };
        },
        drive: env.drive(),
      });
      const pass = await embedPassV2(index, embedder, () => !late(), env.signal);
      result.embedded = pass.embedded;
      result.dropped = pass.dropped;
      result.skipped = pass.skipped;
      result.waits = pass.waits;
      if (pass.more) result.more = true;
      result.compacted = index.compact().length;
      result.queued = index.queueLength();
    }

    const spent = index.spent();
    result.write_ms = Math.round(spent.write_ms);
    result.commit_ms = Math.round(spent.commit_ms + performance.now() - publishing);
    result.read_ms = Math.max(0, Math.round(performance.now() - began) - result.write_ms - result.commit_ms);
    return result;
  } finally {
    index.close();
  }
}

export function searchV2Queue(folder: HomeFolder, file: string): MarkQueue {
  return {
    file,
    open: (mode) => (mode === "mark" ? IndexV2.marking(folder, file) : IndexV2.read(folder, file)),
  };
}

const filledFiles = new Map<string, string>();

export function indexV2Filled(folder: HomeFolder, file: string): boolean {
  let made: string;
  try {
    const stat = statSync(file);
    made = `${stat.ino}:${stat.birthtimeMs}`;
  } catch {
    return false;
  }
  if (filledFiles.get(file) === made) return true;
  if (!IndexV2.filled(folder, file)) return false;
  filledFiles.set(file, made);
  return true;
}

export function recordV2Building(folder: HomeFolder, file: string, of: number): { done: number; of: number } | null {
  return existsSync(buildingV2FileOf(file)) ? { done: IndexV2.progress(folder, file).read, of } : null;
}

export function recordV2Hold(
  folder: HomeFolder,
  file: string,
  waitMs?: number,
): { read: IndexV2Read; end(): void } | "none" | "busy" {
  let index: IndexV2 | undefined;
  try {
    index = IndexV2.read(folder, file, waitMs);
    if (index === undefined) return "none";
    const held = index.hold();
    const open = index;
    return {
      read: held.read,
      end: () => {
        try {
          held.end();
        } finally {
          open.close();
        }
      },
    };
  } catch (error) {
    index?.close();
    if (busy(error)) return "busy";
    throw error;
  }
}

export const RECORD_INDEX_V2: Index<SearchV2Result> = {
  name: "search-v2",
  fileOf: searchV2FileOf,
  take: (env, from) => searchV2Run(env, from),
  settled(result) {
    const { more, held, refusal, ...counts } = result;
    const worked = counts.statements > 0 || counts.days > 0 || counts.reread > 0 || counts.closed_bursts > 0 || counts.embedded > 0 || counts.skipped > 0 || counts.compacted > 0;
    const againIn = !more && held
      ? HELD_WAIT_MS
      : !more && counts.waits !== null && counts.queued > 0
        ? EMBED_AGAIN_MS
        : null;
    return {
      more,
      again_in_ms: againIn,
      again_at_ms: null,
      counts: worked ? { ...counts, ...(refusal === undefined ? {} : { refusal }) } : null,
    };
  },
  unmarked: (folder, machine) => searchV2Queue(folder, searchV2FileOf(folder.root, machine)),
  state(folder, file, of): IndexState | null {
    let index: IndexV2 | undefined;
    try {
      index = IndexV2.read(folder, file);
      const seq = index?.position()?.seq ?? 0;
      return {
        seq,
        behind: Math.max(0, of - seq),
        building: recordV2Building(folder, file, of),
        bytes: index === undefined ? 0 : fileBytes(file) + fileBytes(`${file}-wal`),
      };
    } catch {
      return null;
    } finally {
      index?.close();
    }
  },
  build: (tx, now_ms) => tx.tables.cursors.reset("search-v2", null, now_ms),
  forget(on: Forgetting, records: readonly RecordRef[], daysList: readonly string[]) {
    const file = searchV2FileOf(on.folder.root, on.machine);
    const indexes = IndexV2.existing(on.folder, file);
    try {
      on.forgetMarks([...new Set(indexes.flatMap((index) => index.textsOf(records, daysList)))]);
      for (const index of indexes) index.forget(records, daysList);
      for (const index of indexes) if (!index.truncateLog(on.wait_ms)) on.kept.push(basename(index.file));
    } finally {
      for (const index of indexes) index.close();
    }
  },
};

function refName(record: RecordRef): string {
  return `${record.source}\0${record.kind}\0${record.key}`;
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
