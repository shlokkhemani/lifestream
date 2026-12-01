import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type Database from "better-sqlite3";
import { civilDay, dayBounds, GONE, isSqliteError, openHome, type DaySettings, type HomeFolder, type OpenView, type Statement, type StoreKind } from "@lifestreamprotocol/core";
import { openEmbedder, type Embedder } from "../embedder.js";
import { failpoint } from "../failpoint.js";
import type { Index, IndexCursor, IndexState } from "../index-file.js";
import type { HelperEnv } from "../jobs.js";
import type { MarkQueue, QueueFile } from "../marking.js";
import {
  FRAME_CAP_MS,
  machineDays,
  meaningSettingsOf,
  metaOf,
  SEGMENT_MS,
  type Applied,
  type EmbedWaits,
  type ScreenFrame,
  type ScreenOptions,
  type ScreenSegment,
  type ScreenSource,
  type ScreenStanding,
} from "../screen-index.js";
import { closesAt, SCREEN_KINDS, type Embedded } from "../screen-job.js";
import { keyOf, plainLine } from "../screen-keys.js";
import { bucketOf, erasedStretches, erasedTexts, frameSources, screenRoles, ViewScreenSource, withoutRecords } from "../screen-source.js";
import {
  changeVectorModel,
  compactVectors,
  createVectorTables,
  landVectors,
  purgeVectors,
  quarterShardOf,
  sliceAndNormalize,
  sweepVectorFiles,
  type VectorAsked,
  type VectorConfig,
  type VectorReply,
} from "../screen-vectors.js";
import { searchFileOf, statementName, type Against, type Unmarked } from "../search-index.js";
import { meaningModel } from "../search-route.js";
import { slotMs } from "../search-scan.js";
import type { Work } from "../work.js";
import { allocateMillisecondSlot, embedPass, removeDbFiles, sweepGenerations } from "./embed-pass.js";
import {
  compileFtsQuery,
  foldText,
  matchesTermInText,
  openSkeletons,
  SKELETONS_SCHEMA,
  tokenizeForIndex,
  tokenizeWords,
  vocabularyWordsOf,
  type ParsedQuery,
  type SkeletonStore,
} from "./tokens.js";

export const SCREEN_V2_FORMAT = "screen-v2-2";
export const SCREEN_V2_READS = "v2-1";
export const SCREEN_V2_STORE: StoreKind = { role: "screen", remade: true };
export const SCREEN_V2_VECTOR_DIM = 384;
export const MAX_EPISODE_SPAN_MS = 30 * 60_000;
export const MAX_EPISODE_CHARS = 4_000;
export const EPISODE_GAP_MS = 5 * 60_000;
export const PREFIX_RUN_MS = 15_000;
export const AX_PROSE_FALLBACK_LINES = 3;
export const DEFAULT_CONTEXT_WINDOW_MS = 10 * 60_000;
export const SCREEN_FAMILY_TAG = "zfmscreen";
export const SCREEN_ALL_TAG = "zall";

export const LINE_FLAG_AX = 1 << 0;
export const LINE_FLAG_OCR = 1 << 1;
export const LINE_FLAG_HEADING = 1 << 2;
export const LINE_FLAG_CELL = 1 << 3;
export const LINE_FLAG_LINK = 1 << 4;
export const LINE_FLAG_TEXT_FIELD = 1 << 5;
export const LINE_FLAG_SEARCH_FIELD = 1 << 6;
export const LINE_FLAG_TYPING = LINE_FLAG_TEXT_FIELD | LINE_FLAG_SEARCH_FIELD;

const RETIRED = "retired";
const UNCHANGED_MS = 300_000;
const ZSTD_LEVEL = 9;
const BUSY_MS = 5_000;
const OPEN_TRIES = 3;
const MARK_WAIT_MS = 100;
const CHUNK_STATEMENTS = 2_000;
const RUN_STATEMENTS = 50_000;
const RUN_MS = 60_000;
const GRACE_MS = 10 * 60_000;
const EMBED_AGAIN_MS = 60_000;
const FRAME_KINDS = ["frame", "ax"];
const MAX_SHARDS = 128;
const MAX_WATERMARKS = 128;

const CURSOR_PREFIX = /^▶ cursor here:\s*/u;
const ROLE_PREFIX = /^\[(\w+)\]\s+/u;
const EMPTY_CONTROL = /^empty\s+(?:TextField|TextArea|ComboBox|SearchField)\b/iu;
const CHROME_LINE_ROLES = new Set([
  "Button",
  "MenuItem",
  "MenuButton",
  "Tab",
  "Toolbar",
  "ScrollBar",
  "Image",
  "CheckBox",
  "RadioButton",
  "PopUpButton",
  "DisclosureTriangle",
  "MenuBarItem",
  "CloseButton",
  "MinimizeButton",
  "ZoomButton",
]);
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const QUARTER_RE = /^(\d{4})-q([1-4])$/u;

const SCHEMA = `
CREATE TABLE meta(name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE screen_key(
  id INTEGER PRIMARY KEY,
  machine TEXT NOT NULL,
  app TEXT NOT NULL,
  site TEXT NOT NULL,
  name TEXT NOT NULL,
  UNIQUE(machine, app, site, name)
) STRICT;
CREATE TABLE screen_segment(
  id INTEGER PRIMARY KEY,
  machine TEXT NOT NULL,
  day TEXT NOT NULL,
  version TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  UNIQUE(machine, start_ms)
) STRICT;
CREATE INDEX screen_segment_day ON screen_segment(machine, day, start_ms);
CREATE TABLE screen_tail(
  machine TEXT NOT NULL,
  day TEXT NOT NULL,
  frame TEXT NOT NULL,
  since_ms INTEGER NOT NULL,
  PRIMARY KEY(machine, day)
) STRICT, WITHOUT ROWID;
CREATE TABLE screen_watermark(
  machine TEXT PRIMARY KEY,
  indexed_through_ms INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE screen_episode(
  episode_id INTEGER PRIMARY KEY,
  machine TEXT NOT NULL,
  day TEXT NOT NULL,
  quarter TEXT NOT NULL,
  key_id INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  run_start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  active_tenths INTEGER NOT NULL,
  char_len INTEGER NOT NULL,
  closed INTEGER NOT NULL DEFAULT 0,
  text_hash TEXT NOT NULL,
  vshard TEXT,
  vrow INTEGER
) STRICT;
CREATE INDEX screen_episode_machine_day ON screen_episode(machine, day, episode_id);
CREATE INDEX screen_episode_machine_id ON screen_episode(machine, episode_id);
CREATE INDEX screen_episode_key_open ON screen_episode(key_id, day, closed, episode_id);
CREATE INDEX screen_episode_day_id ON screen_episode(day, episode_id);
CREATE INDEX screen_episode_machine_open ON screen_episode(machine, closed, end_ms);
CREATE INDEX screen_episode_hash ON screen_episode(text_hash, episode_id);
CREATE INDEX screen_episode_day_vec ON screen_episode(day, vshard, vrow);
CREATE TABLE screen_episode_body(
  episode_id INTEGER PRIMARY KEY,
  titles_json TEXT NOT NULL,
  lines_blob BLOB NOT NULL
) STRICT;
CREATE TABLE screen_fts_shards(
  quarter TEXT PRIMARY KEY,
  table_name TEXT NOT NULL UNIQUE
) STRICT, WITHOUT ROWID;
CREATE TABLE unmarked(
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  episode_id INTEGER NOT NULL UNIQUE
) STRICT;
${SKELETONS_SCHEMA}
`;

const MEANING_SCHEMA = `
CREATE TABLE IF NOT EXISTS screen_v2_embed_queue(
  text_hash TEXT PRIMARY KEY,
  day TEXT NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS screen_v2_embed_queue_day ON screen_v2_embed_queue(day);
CREATE TABLE IF NOT EXISTS screen_v2_embed_skipped(
  text_hash TEXT PRIMARY KEY
) STRICT, WITHOUT ROWID;
`;

export function quarterOfDay(day: string): string {
  const match = DAY_RE.exec(day);
  if (match === null) throw new Error(`invalid civil day ${JSON.stringify(day)}`);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`invalid civil day ${JSON.stringify(day)}`);
  const q = Math.floor((month - 1) / 3) + 1;
  return `${match[1]}-q${q}`;
}

export function quarterTableOf(quarter: string): string {
  const match = QUARTER_RE.exec(quarter);
  if (match === null) throw new Error(`invalid quarter shard ${JSON.stringify(quarter)}`);
  return `screen_fts_${match[1]}q${match[2]}`;
}

export const SCREEN_V2_VECTOR_CONFIG: VectorConfig = {
  dim: SCREEN_V2_VECTOR_DIM,
  sketch: true,
  shardOf: (ms) => quarterShardOf(ms, "UTC"),
  shardOfDay: quarterOfDay,
  tables: {
    meta: "meta",
    files: "screen_v2_vector_file",
    vectors: "screen_v2_vector",
    queue: "screen_v2_embed_queue",
    units: "screen_episode",
    shardColumn: "quarter",
    unitShardColumn: "vshard",
    unitRowColumn: "vrow",
    unitDayColumn: "day",
    hashColumn: "text_hash",
  },
};

export function screenV2FileOf(root: string, machine: string): string {
  return join(dirname(searchFileOf(root, machine)), "screen-v2.db");
}

export function screenV2BuildingFile(file: string): string {
  return join(dirname(file), "screen-v2.building.db");
}

export function screenV2VectorsRootOf(file: string): string {
  return join(dirname(file), "v2-screen-vectors");
}

export function screenV2VectorsDirOf(file: string, generation: string): string {
  return join(screenV2VectorsRootOf(file), generation);
}

export function machineTag(machine: string): string {
  return `zss${hashTag(machine)}`;
}

export function appTag(app: string): string {
  return `zaa${hashTag(app.toLowerCase())}`;
}

export function siteTag(site: string): string {
  return `zsite${hashTag(site.toLowerCase())}`;
}

function hashTag(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export interface EpisodeLine {
  readonly text: string;
  readonly first_seen_ms: number;
  readonly last_seen_ms: number;
  readonly flags: number;
}

export interface ScreenEpisodeRow {
  readonly episode_id: number;
  readonly machine: string;
  readonly day: string;
  readonly quarter: string;
  readonly key_id: number;
  readonly app: string;
  readonly site: string;
  readonly name: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly active_tenths: number;
  readonly char_len: number;
  readonly closed: boolean;
}

export interface ScreenEpisodeDetail extends ScreenEpisodeRow {
  readonly text_hash: string;
  readonly vshard: string | null;
  readonly vrow: number | null;
  readonly titles: readonly string[];
  readonly lines: readonly EpisodeLine[];
}

export interface ScreenV2SearchAsk {
  readonly query: string;
  readonly machine?: string;
  readonly machines?: ReadonlySet<string>;
  readonly app?: string;
  readonly site?: string;
  readonly from_ms?: number;
  readonly to_ms?: number;
  readonly from_day?: string;
  readonly to_day?: string;
  readonly order?: "newest" | "oldest";
  readonly limit?: number;
  readonly per_shard_limit?: number;
  readonly snippet_lines?: number;
  readonly variants?: Readonly<Record<string, readonly string[]>>;
}

export interface ScreenV2SearchHit extends ScreenEpisodeRow {
  readonly bm25_score: number;
  readonly matched_at_ms: number;
  readonly snippet_lines: readonly EpisodeLine[];
}

export interface ScreenV2SearchResult {
  readonly hits: readonly ScreenV2SearchHit[];
  readonly shards_walked: readonly string[];
  readonly capped: boolean;
}

export interface ScreenV2Watermark {
  readonly machine: string;
  readonly indexed_through_ms: number;
}

export interface ScreenV2Position {
  readonly seq: number;
  readonly statement: string | null;
  readonly reread: number;
  readonly reads: string;
}

export interface ScreenV2Result extends Embedded {
  walked: number;
  statements: number;
  appended: number;
  rebuilt: number;
  held: number;
  open: number;
  closes_ms: number | null;
  queued: number;
  compacted: number;
}

type PackedLine = [text: string, first_seen_ms: number, last_seen_ms: number, flags: number];

export function packEpisodeLines(lines: readonly EpisodeLine[]): Buffer {
  const payload: PackedLine[] = lines.map((line) => [line.text, line.first_seen_ms, line.last_seen_ms, line.flags]);
  return zstdCompressSync(Buffer.from(JSON.stringify(payload), "utf8"), {
    params: { [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL },
  });
}

export function unpackEpisodeLines(blob: Buffer): EpisodeLine[] {
  const raw = JSON.parse(zstdDecompressSync(blob).toString("utf8")) as PackedLine[];
  return raw.map(([text, first_seen_ms, last_seen_ms, flags]) => ({ text, first_seen_ms, last_seen_ms, flags }));
}

export function normalizeLineKey(text: string): string {
  return foldText(text).replace(/\s+/gu, " ").trim();
}

interface ParsedFrameLine {
  readonly text: string;
  readonly norm: string;
  readonly flags: number;
  readonly role: string | null;
}

function parseRawLine(raw: string, isAx: boolean): ParsedFrameLine | null {
  const withoutCursor = raw.replace(CURSOR_PREFIX, "");
  const roleMatch = ROLE_PREFIX.exec(withoutCursor);
  const role = roleMatch === null ? null : roleMatch[1]!;
  const text = plainLine(raw);
  if (text === "") return null;
  const norm = normalizeLineKey(text);
  if (norm === "") return null;
  let flags = isAx ? LINE_FLAG_AX : LINE_FLAG_OCR;
  if (role === "Heading") flags |= LINE_FLAG_HEADING;
  else if (role === "Cell") flags |= LINE_FLAG_CELL;
  else if (role === "Link") flags |= LINE_FLAG_LINK;
  else if (role === "TextField" || role === "TextArea" || role === "ComboBox") flags |= LINE_FLAG_TEXT_FIELD;
  else if (role === "SearchField") flags |= LINE_FLAG_SEARCH_FIELD;
  return { text, norm, flags, role };
}

function isAxProseLine(parsed: ParsedFrameLine): boolean {
  if (parsed.role !== null && CHROME_LINE_ROLES.has(parsed.role)) return false;
  if (EMPTY_CONTROL.test(parsed.text)) return false;
  const words = tokenizeWords(parsed.text);
  return words.length >= 3 || (words.length >= 2 && parsed.text.length >= 16);
}

export function extractFrameLines(frame: Pick<ScreenFrame, "lines" | "ocr">): readonly { readonly text: string; readonly norm: string; readonly flags: number }[] {
  const out: { text: string; norm: string; flags: number }[] = [];
  const byNorm = new Map<string, number>();
  let axProseCount = 0;

  for (const raw of frame.lines) {
    const parsed = parseRawLine(raw, true);
    if (parsed === null) continue;
    if (isAxProseLine(parsed)) axProseCount++;
    const existing = byNorm.get(parsed.norm);
    if (existing !== undefined) {
      out[existing]!.flags |= parsed.flags;
    } else {
      byNorm.set(parsed.norm, out.length);
      out.push({ text: parsed.text, norm: parsed.norm, flags: parsed.flags });
    }
  }

  const ocrLines = frame.ocr ?? [];
  if (axProseCount < AX_PROSE_FALLBACK_LINES && ocrLines.length > 0) {
    for (const raw of ocrLines) {
      const parsed = parseRawLine(raw, false);
      if (parsed === null) continue;
      const existing = byNorm.get(parsed.norm);
      if (existing !== undefined) {
        out[existing]!.flags |= parsed.flags;
      } else {
        byNorm.set(parsed.norm, out.length);
        out.push({ text: parsed.text, norm: parsed.norm, flags: parsed.flags });
      }
    }
  }

  return out;
}

interface MutableLine {
  text: string;
  norm: string;
  first_seen_ms: number;
  last_seen_ms: number;
  flags: number;
}

interface EpisodeRun {
  readonly startMs: number;
  readonly byNorm: Map<string, { piece: OpenEpisode; line: MutableLine }>;
}

interface OpenEpisode {
  episodeId: number | null;
  machine: string;
  day: string;
  quarter: string;
  keyId: number;
  app: string;
  site: string;
  name: string;
  startMs: number;
  endMs: number;
  activeMs: number;
  titles: Set<string>;
  lines: MutableLine[];
  run: EpisodeRun;
  charLen: number;
  closed: boolean;
  oldTitleCol: string;
  oldBodyCol: string;
  oldTextHash: string;
  dirty: boolean;
  wasClosed: boolean;
}

interface StoredPiece {
  episode_id: number;
  quarter: string;
  start_ms: number;
  end_ms: number;
  active_tenths: number;
  text_hash: string;
  titles_json: string;
  lines_blob: Buffer;
}

function pieceOf(
  row: StoredPiece,
  run: EpisodeRun,
  of: { readonly keyId: number; readonly day: string; readonly machine: string; readonly app: string; readonly site: string; readonly name: string },
  closed: boolean,
): OpenEpisode {
  const titles = new Set(JSON.parse(row.titles_json) as string[]);
  const lines: MutableLine[] = unpackEpisodeLines(row.lines_blob).map((each) => ({
    text: each.text,
    norm: normalizeLineKey(each.text),
    first_seen_ms: each.first_seen_ms,
    last_seen_ms: each.last_seen_ms,
    flags: each.flags,
  }));
  const piece: OpenEpisode = {
    episodeId: row.episode_id,
    machine: of.machine,
    day: of.day,
    quarter: row.quarter,
    keyId: of.keyId,
    app: of.app,
    site: of.site,
    name: of.name,
    startMs: row.start_ms,
    endMs: row.end_ms,
    activeMs: row.active_tenths * 100,
    titles,
    lines,
    run,
    charLen: bodyCharLen(lines),
    closed,
    oldTitleCol: titleColOf(of.app, of.site, of.name, titles),
    oldBodyCol: lines.map((line) => line.text).join("\n"),
    oldTextHash: row.text_hash,
    dirty: false,
    wasClosed: closed,
  };
  for (const line of lines) {
    if (!run.byNorm.has(line.norm)) run.byNorm.set(line.norm, { piece, line });
  }
  return piece;
}

function bodyCharLen(lines: readonly { readonly text: string }[]): number {
  if (lines.length === 0) return 0;
  let total = lines.length - 1;
  for (const line of lines) total += line.text.length;
  return total;
}

function titleColOf(app: string, site: string, name: string, titles: Iterable<string>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of [...titles, name, app, site]) {
    if (value !== "" && !seen.has(value)) {
      seen.add(value);
      out.push(value);
    }
  }
  return out.join("\n");
}

function metaColOf(titleCol: string, bodyCol: string): string {
  const combined = titleCol === "" ? bodyCol : bodyCol === "" ? titleCol : `${titleCol}\n${bodyCol}`;
  if (combined === "") return "";
  const { codeVariants, phones, emails } = tokenizeForIndex(combined);
  const parts: string[] = [];
  if (codeVariants !== "") parts.push(codeVariants);
  for (const phone of phones) parts.push(phone);
  for (const email of emails) parts.push(email);
  return parts.join(" ");
}

function tagsColOf(machine: string, app: string, site: string): string {
  const parts = [SCREEN_FAMILY_TAG, machineTag(machine), appTag(app)];
  if (site !== "") parts.push(siteTag(site));
  parts.push(SCREEN_ALL_TAG);
  return parts.join(" ");
}

function episodeEmbedText(app: string, site: string, name: string, titles: readonly string[], lines: readonly { readonly text: string }[]): string {
  const head = [app, site, name].filter((part) => part !== "").join(" · ");
  const extraTitles = titles.filter((t) => t !== "" && t !== name && t !== app);
  const header = [head, ...extraTitles].filter((part) => part !== "").join(" — ");
  const body = lines.map((line) => line.text).join("\n");
  if (header === "" && body === "") return "";
  if (body === "") return header;
  if (header === "") return body;
  return `${header}\n${body}`;
}

export const SHARDS_WALK_DESC_SQL = "SELECT quarter, table_name FROM screen_fts_shards WHERE quarter >= ? AND quarter <= ? ORDER BY quarter DESC LIMIT ?";
export const SHARDS_WALK_ASC_SQL = "SELECT quarter, table_name FROM screen_fts_shards WHERE quarter >= ? AND quarter <= ? ORDER BY quarter ASC LIMIT ?";
export const EPISODE_POINT_SQL = `SELECT e.episode_id, e.machine, e.day, e.quarter, e.key_id, e.start_ms, e.end_ms, e.active_tenths, e.char_len, e.closed, e.text_hash, e.vshard, e.vrow,
  k.app, k.site, k.name, b.titles_json, b.lines_blob
  FROM screen_episode e
  JOIN screen_key k ON k.id = e.key_id
  JOIN screen_episode_body b ON b.episode_id = e.episode_id
  WHERE e.episode_id = ?`;
export const EPISODE_BODY_POINT_SQL = "SELECT titles_json, lines_blob FROM screen_episode_body WHERE episode_id = ?";
export const EPISODES_BY_RANGE_DESC_SQL = `SELECT e.episode_id, e.machine, e.day, e.quarter, e.key_id, e.start_ms, e.end_ms, e.active_tenths, e.char_len, e.closed,
  k.app, k.site, k.name
  FROM screen_episode e
  CROSS JOIN screen_key k ON k.id = e.key_id
  WHERE e.episode_id >= ? AND e.episode_id <= ?
  ORDER BY e.episode_id DESC
  LIMIT ?`;
export const EPISODES_BY_RANGE_ASC_SQL = `SELECT e.episode_id, e.machine, e.day, e.quarter, e.key_id, e.start_ms, e.end_ms, e.active_tenths, e.char_len, e.closed,
  k.app, k.site, k.name
  FROM screen_episode e
  CROSS JOIN screen_key k ON k.id = e.key_id
  WHERE e.episode_id >= ? AND e.episode_id <= ?
  ORDER BY e.episode_id ASC
  LIMIT ?`;
export const EPISODES_BY_MACHINE_DAY_SQL = `SELECT e.episode_id, e.machine, e.day, e.quarter, e.key_id, e.start_ms, e.end_ms, e.active_tenths, e.char_len, e.closed,
  k.app, k.site, k.name
  FROM screen_episode e
  CROSS JOIN screen_key k ON k.id = e.key_id
  WHERE e.machine = ? AND e.day = ?
  ORDER BY e.episode_id ASC
  LIMIT ?`;
export const EPISODES_BY_HASH_SQL = `SELECT e.episode_id, e.machine, e.day, e.quarter, e.key_id, e.start_ms, e.end_ms, e.active_tenths, e.char_len, e.closed,
  k.app, k.site, k.name
  FROM screen_episode e
  CROSS JOIN screen_key k ON k.id = e.key_id
  WHERE e.text_hash = ?
  ORDER BY e.episode_id DESC
  LIMIT ?`;
export const EPISODE_RUNS_BY_DAY_SQL = `SELECT e.episode_id, e.machine, e.day, e.key_id, e.start_ms, e.run_start_ms, e.end_ms, e.active_tenths, e.closed,
  k.app, k.site, k.name
  FROM screen_episode e
  CROSS JOIN screen_key k ON k.id = e.key_id
  WHERE e.day = ? AND e.episode_id >= ? AND e.episode_id <= ?
  ORDER BY e.episode_id ASC
  LIMIT ?`;
export const EPISODE_RUN_OF_SQL = "SELECT machine, day, key_id, run_start_ms FROM screen_episode WHERE episode_id = ?";
export const EPISODES_NEAR_RUN_SQL = `SELECT e.episode_id, e.machine, e.day, e.key_id, e.start_ms, e.run_start_ms, e.end_ms, e.active_tenths, e.closed,
  k.app, k.site, k.name
  FROM screen_episode e
  CROSS JOIN screen_key k ON k.id = e.key_id
  WHERE e.machine = ? AND e.day = ? AND e.episode_id >= ? AND e.episode_id <= ?
  ORDER BY e.episode_id ASC
  LIMIT ?`;
export const WATERMARK_POINT_SQL = "SELECT machine, indexed_through_ms FROM screen_watermark WHERE machine = ?";
export const WATERMARKS_WALK_SQL = "SELECT machine, indexed_through_ms FROM screen_watermark WHERE machine >= ? ORDER BY machine ASC LIMIT ?";

export function ftsWalkSql(table: string, order: "newest" | "oldest" = "newest"): string {
  if (!/^screen_fts_\d{4}q[1-4]$/u.test(table)) throw new Error(`invalid screen_fts table ${JSON.stringify(table)}`);
  const dir = order === "oldest" ? "ASC" : "DESC";
  return `SELECT f.rowid AS episode_id, f.rank AS bm25_score,
    e.machine, e.day, e.quarter, e.key_id, e.start_ms, e.end_ms, e.active_tenths, e.char_len, e.closed,
    k.app, k.site, k.name
    FROM ${table} f
    CROSS JOIN screen_episode e ON e.episode_id = f.rowid
    CROSS JOIN screen_key k ON k.id = e.key_id
    WHERE ${table} MATCH ? AND f.rowid >= ? AND f.rowid <= ?
    ORDER BY f.rowid ${dir}
    LIMIT ?`;
}

export function readScreenV2(folder: HomeFolder, file: string, waitMs = BUSY_MS): Database.Database | undefined {
  for (let tries = 0; tries < OPEN_TRIES; tries++) {
    let db: Database.Database;
    try {
      db = folder.store(SCREEN_V2_STORE, file, { mode: "read", mustExist: true, timeout: waitMs });
    } catch (error) {
      if (absent(error)) return undefined;
      throw error;
    }
    let format: string | undefined;
    try {
      format = metaOf(db, "format");
    } catch (error) {
      db.close();
      throw error;
    }
    if (format === SCREEN_V2_FORMAT) return db;
    db.close();
    if (format !== RETIRED) return undefined;
  }
  return undefined;
}

export function screenV2PositionOf(db: Database.Database): ScreenV2Position | null {
  return JSON.parse(metaOf(db, "position") ?? "null") as ScreenV2Position | null;
}

export function screenV2Generation(db: Database.Database): string {
  return metaOf(db, "generation") ?? "";
}

export function screenV2DaySpan(db: Database.Database, work?: Work): { readonly first: string; readonly last: string } | undefined {
  const firstStmt = db.prepare("SELECT day FROM screen_episode INDEXED BY screen_episode_day_id WHERE day >= ? ORDER BY day ASC LIMIT ?");
  const lastStmt = db.prepare("SELECT day FROM screen_episode INDEXED BY screen_episode_day_id WHERE day <= ? ORDER BY day DESC LIMIT ?");
  const first = work !== undefined
    ? work.walk<{ day: string }>(firstStmt, ["0000-01-01"], 1).rows[0]?.day
    : (firstStmt.get("0000-01-01", 1) as { day: string } | undefined)?.day;
  if (first === undefined) return undefined;
  const last = work !== undefined
    ? work.walk<{ day: string }>(lastStmt, ["9999-12-31"], 1).rows[0]?.day
    : (lastStmt.get("9999-12-31", 1) as { day: string } | undefined)?.day;
  return last === undefined ? undefined : { first, last };
}

export function screenV2DaysOf(db: Database.Database): DaySettings {
  return JSON.parse(metaOf(db, "days") ?? "null") as DaySettings;
}

export function screenV2Bytes(file: string): { bytes: number; vectors_bytes: number } {
  return { bytes: fileBytes(file) + fileBytes(`${file}-wal`), vectors_bytes: treeBytes(screenV2VectorsRootOf(file)) };
}

export function screenV2WordsThrough(db: Database.Database): number | null {
  return db.prepare("SELECT max(end_ms) FROM screen_episode").pluck().get() as number | null;
}

export function screenV2StandingOf(db: Database.Database, file: string): ScreenStanding {
  return {
    position: screenV2PositionOf(db),
    indexed_through: screenV2WordsThrough(db),
    ...screenV2Bytes(file),
  };
}

export function screenV2Standing(folder: HomeFolder, file: string): ScreenStanding | undefined {
  const db = readScreenV2(folder, file);
  if (db === undefined) return undefined;
  try {
    return screenV2StandingOf(db, file);
  } finally {
    db.close();
  }
}

export function screenV2Progress(folder: HomeFolder, file: string, waitMs?: number): { read: number } | undefined {
  const db = readScreenV2(folder, screenV2BuildingFile(file), waitMs);
  if (db === undefined) return undefined;
  try {
    return { read: screenV2PositionOf(db)?.seq ?? 0 };
  } finally {
    db.close();
  }
}

export function screenV2MeaningCounts(db: Database.Database): { embedded: number; queued: number; named: number; skipped: number } {
  if (metaOf(db, "meaning") !== "true") return { embedded: 0, queued: 0, named: 0, skipped: 0 };
  const embedded = db.prepare("SELECT coalesce(sum(named), 0) FROM screen_v2_vector_file").pluck().get() as number;
  const queued = db.prepare("SELECT count(*) FROM screen_v2_embed_queue").pluck().get() as number;
  const skipped = db.prepare("SELECT count(*) FROM screen_v2_embed_skipped").pluck().get() as number;
  return { embedded, queued, named: embedded + queued + skipped, skipped };
}

export function listQuarterShards(
  db: Database.Database,
  opts: { readonly from_quarter?: string; readonly to_quarter?: string; readonly order?: "newest" | "oldest"; readonly work?: Work } = {},
): { readonly quarter: string; readonly table_name: string }[] {
  const from = opts.from_quarter ?? "0000-q1";
  const to = opts.to_quarter ?? "9999-q4";
  const stmt = db.prepare(opts.order === "oldest" ? SHARDS_WALK_ASC_SQL : SHARDS_WALK_DESC_SQL);
  if (opts.work !== undefined) {
    return opts.work.walk<{ quarter: string; table_name: string }>(stmt, [from, to], MAX_SHARDS).rows;
  }
  return stmt.all(from, to, MAX_SHARDS) as { quarter: string; table_name: string }[];
}

export function watermarkOf(db: Database.Database, machine: string, work?: Work): number | null {
  const stmt = db.prepare(WATERMARK_POINT_SQL);
  const row = work !== undefined
    ? work.point<ScreenV2Watermark>(stmt, [machine])
    : (stmt.get(machine) as ScreenV2Watermark | undefined);
  return row?.indexed_through_ms ?? null;
}

export function watermarks(db: Database.Database, work?: Work): ScreenV2Watermark[] {
  const stmt = db.prepare(WATERMARKS_WALK_SQL);
  if (work !== undefined) {
    return work.walk<ScreenV2Watermark>(stmt, [""], MAX_WATERMARKS).rows;
  }
  return stmt.all("", MAX_WATERMARKS) as ScreenV2Watermark[];
}

interface RawEpisodePoint {
  episode_id: number;
  machine: string;
  day: string;
  quarter: string;
  key_id: number;
  app: string;
  site: string;
  name: string;
  start_ms: number;
  end_ms: number;
  active_tenths: number;
  char_len: number;
  closed: number;
  text_hash: string;
  vshard: string | null;
  vrow: number | null;
  titles_json: string;
  lines_blob: Buffer;
}

export function getEpisode(db: Database.Database, episodeId: number, work?: Work): ScreenEpisodeDetail | undefined {
  const stmt = db.prepare(EPISODE_POINT_SQL);
  const row = work !== undefined
    ? work.point<RawEpisodePoint>(stmt, [episodeId])
    : (stmt.get(episodeId) as RawEpisodePoint | undefined);
  if (row === undefined) return undefined;
  return {
    episode_id: row.episode_id,
    machine: row.machine,
    day: row.day,
    quarter: row.quarter,
    key_id: row.key_id,
    app: row.app,
    site: row.site,
    name: row.name,
    start_ms: row.start_ms,
    end_ms: row.end_ms,
    active_tenths: row.active_tenths,
    char_len: row.char_len,
    closed: row.closed !== 0,
    text_hash: row.text_hash,
    vshard: row.vshard,
    vrow: row.vrow,
    titles: JSON.parse(row.titles_json) as string[],
    lines: unpackEpisodeLines(row.lines_blob),
  };
}

export function readEpisodeLines(
  db: Database.Database,
  episodeId: number,
  opts: { readonly anchor_ms?: number; readonly before_ms?: number; readonly after_ms?: number; readonly work?: Work } = {},
): { readonly episode: ScreenEpisodeDetail; readonly lines: readonly EpisodeLine[]; readonly total_lines: number } | undefined {
  const episode = getEpisode(db, episodeId, opts.work);
  if (episode === undefined) return undefined;
  if (opts.anchor_ms === undefined) {
    return { episode, lines: episode.lines, total_lines: episode.lines.length };
  }
  const before = opts.before_ms ?? DEFAULT_CONTEXT_WINDOW_MS;
  const after = opts.after_ms ?? DEFAULT_CONTEXT_WINDOW_MS;
  const minMs = opts.anchor_ms - before;
  const maxMs = opts.anchor_ms + after;
  const lines = episode.lines.filter((line) => line.last_seen_ms >= minMs && line.first_seen_ms <= maxMs);
  return { episode, lines, total_lines: episode.lines.length };
}

interface RawEpisodeWalk {
  episode_id: number;
  machine: string;
  day: string;
  quarter: string;
  key_id: number;
  app: string;
  site: string;
  name: string;
  start_ms: number;
  end_ms: number;
  active_tenths: number;
  char_len: number;
  closed: number;
}

function toEpisodeRow(row: RawEpisodeWalk): ScreenEpisodeRow {
  return {
    episode_id: row.episode_id,
    machine: row.machine,
    day: row.day,
    quarter: row.quarter,
    key_id: row.key_id,
    app: row.app,
    site: row.site,
    name: row.name,
    start_ms: row.start_ms,
    end_ms: row.end_ms,
    active_tenths: row.active_tenths,
    char_len: row.char_len,
    closed: row.closed !== 0,
  };
}

export function listEpisodes(
  db: Database.Database,
  opts: {
    readonly machine?: string;
    readonly day?: string;
    readonly from_ms?: number;
    readonly to_ms?: number;
    readonly order?: "newest" | "oldest";
    readonly limit?: number;
    readonly work?: Work;
  } = {},
): { readonly episodes: readonly ScreenEpisodeRow[]; readonly more: boolean } {
  const limit = Math.max(1, opts.limit ?? 100);
  const dir = opts.order === "oldest" ? "ASC" : "DESC";
  if (opts.machine !== undefined && opts.day !== undefined && opts.from_ms === undefined && opts.to_ms === undefined) {
    const sql = opts.order === "newest"
      ? EPISODES_BY_MACHINE_DAY_SQL.replace("ORDER BY e.episode_id ASC", "ORDER BY e.episode_id DESC")
      : EPISODES_BY_MACHINE_DAY_SQL;
    const stmt = db.prepare(sql);
    const walked = opts.work !== undefined
      ? opts.work.walk<RawEpisodeWalk>(stmt, [opts.machine, opts.day], limit)
      : walkPlain<RawEpisodeWalk>(stmt, [opts.machine, opts.day], limit);
    return { episodes: walked.rows.map(toEpisodeRow), more: walked.more };
  }
  const days = opts.day !== undefined ? screenV2DaysOf(db) : undefined;
  const dayWindow = opts.day !== undefined && days !== undefined ? dayBounds(opts.day, days) : undefined;
  const effFrom = opts.from_ms ?? dayWindow?.start_ms;
  const effTo = opts.to_ms ?? (dayWindow === undefined ? undefined : dayWindow.end_ms - 1);
  const minRow = effFrom === undefined ? 0 : Math.max(0, slotMs(effFrom - MAX_EPISODE_SPAN_MS));
  const maxRow = effTo === undefined ? Number.MAX_SAFE_INTEGER : slotMs(effTo) + 999;
  const selectHead = `SELECT e.episode_id, e.machine, e.day, e.quarter, e.key_id, e.start_ms, e.end_ms, e.active_tenths, e.char_len, e.closed, k.app, k.site, k.name FROM screen_episode e CROSS JOIN screen_key k ON k.id = e.key_id`;
  let stmt: Database.Statement;
  let params: unknown[];
  if (opts.machine !== undefined && opts.day !== undefined) {
    stmt = db.prepare(`${selectHead} WHERE e.machine = ? AND e.day = ? AND e.episode_id >= ? AND e.episode_id <= ? ORDER BY e.episode_id ${dir} LIMIT ?`);
    params = [opts.machine, opts.day, minRow, maxRow];
  } else if (opts.machine !== undefined) {
    stmt = db.prepare(`${selectHead} WHERE e.machine = ? AND e.episode_id >= ? AND e.episode_id <= ? ORDER BY e.episode_id ${dir} LIMIT ?`);
    params = [opts.machine, minRow, maxRow];
  } else if (opts.day !== undefined) {
    stmt = db.prepare(`${selectHead} WHERE e.day = ? AND e.episode_id >= ? AND e.episode_id <= ? ORDER BY e.episode_id ${dir} LIMIT ?`);
    params = [opts.day, minRow, maxRow];
  } else {
    stmt = db.prepare(opts.order === "oldest" ? EPISODES_BY_RANGE_ASC_SQL : EPISODES_BY_RANGE_DESC_SQL);
    params = [minRow, maxRow];
  }
  const walked = opts.work !== undefined
    ? opts.work.walk<RawEpisodeWalk>(stmt, params, limit)
    : walkPlain<RawEpisodeWalk>(stmt, params, limit);
  const episodes = walked.rows
    .filter((row) => {
      if (opts.from_ms !== undefined && row.end_ms < opts.from_ms) return false;
      if (opts.to_ms !== undefined && row.start_ms > opts.to_ms) return false;
      return true;
    })
    .map(toEpisodeRow);
  return { episodes, more: walked.more };
}

export interface ScreenEpisodeRun {
  readonly episode_id: number;
  readonly machine: string;
  readonly day: string;
  readonly key_id: number;
  readonly app: string;
  readonly site: string;
  readonly name: string;
  readonly run_start_ms: number;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly active_tenths: number;
}

interface RawRunPiece {
  episode_id: number;
  machine: string;
  day: string;
  key_id: number;
  app: string;
  site: string;
  name: string;
  start_ms: number;
  run_start_ms: number;
  end_ms: number;
  active_tenths: number;
  closed: number;
}

function joinPieces(pieces: readonly RawRunPiece[]): ScreenEpisodeRun[] {
  const runs = new Map<string, { -readonly [K in keyof ScreenEpisodeRun]: ScreenEpisodeRun[K] }>();
  for (const piece of pieces) {
    const key = `${piece.key_id}\u0000${piece.run_start_ms}`;
    const run = runs.get(key);
    if (run === undefined) {
      runs.set(key, {
        episode_id: piece.episode_id,
        machine: piece.machine,
        day: piece.day,
        key_id: piece.key_id,
        app: piece.app,
        site: piece.site,
        name: piece.name,
        run_start_ms: piece.run_start_ms,
        start_ms: piece.start_ms,
        end_ms: piece.end_ms,
        active_tenths: piece.active_tenths,
      });
      continue;
    }
    run.start_ms = Math.min(run.start_ms, piece.start_ms);
    run.end_ms = Math.max(run.end_ms, piece.end_ms);
    run.active_tenths += piece.active_tenths;
  }
  return [...runs.values()];
}

export function listEpisodeRuns(
  db: Database.Database,
  opts: { readonly day: string; readonly from_ms?: number; readonly to_ms?: number; readonly limit: number; readonly work: Work },
): { readonly runs: readonly ScreenEpisodeRun[]; readonly more: boolean } {
  const dayWindow = dayBounds(opts.day, screenV2DaysOf(db));
  const effFrom = opts.from_ms ?? dayWindow.start_ms;
  const effTo = opts.to_ms ?? dayWindow.end_ms - 1;
  const { rows, more } = opts.work.walk<RawRunPiece>(
    db.prepare(EPISODE_RUNS_BY_DAY_SQL),
    [opts.day, Math.max(0, slotMs(effFrom - MAX_EPISODE_SPAN_MS)), slotMs(effTo) + 999],
    Math.max(1, opts.limit),
  );
  return { runs: joinPieces(rows.filter((row) => row.end_ms >= effFrom && row.start_ms <= effTo)), more };
}

export function readEpisodeRun(db: Database.Database, episodeId: number, work: Work): ScreenEpisodeDetail | undefined {
  const of = work.point<{ machine: string; day: string; key_id: number; run_start_ms: number }>(db.prepare(EPISODE_RUN_OF_SQL), [episodeId]);
  if (of === undefined) return undefined;
  const { rows } = work.walk<RawRunPiece>(
    db.prepare(EPISODES_NEAR_RUN_SQL),
    [of.machine, of.day, slotMs(of.run_start_ms), slotMs(of.run_start_ms + MAX_EPISODE_SPAN_MS) + 999],
    10_000,
  );
  const pieces = rows.filter((row) => row.key_id === of.key_id && row.run_start_ms === of.run_start_ms);
  const [run] = joinPieces(pieces);
  if (run === undefined) return undefined;
  const bodyStmt = db.prepare(EPISODE_BODY_POINT_SQL);
  const titles = new Set<string>();
  const lines: EpisodeLine[] = [];
  let charLen = 0;
  for (const piece of pieces) {
    const body = work.point<{ titles_json: string; lines_blob: Buffer }>(bodyStmt, [piece.episode_id]);
    if (body === undefined) continue;
    for (const title of JSON.parse(body.titles_json) as string[]) titles.add(title);
    for (const line of unpackEpisodeLines(body.lines_blob)) {
      charLen += lines.length === 0 ? line.text.length : line.text.length + 1;
      lines.push(line);
    }
  }
  return {
    episode_id: run.episode_id,
    machine: run.machine,
    day: run.day,
    quarter: quarterOfDay(run.day),
    key_id: run.key_id,
    app: run.app,
    site: run.site,
    name: run.name,
    start_ms: run.start_ms,
    end_ms: run.end_ms,
    active_tenths: run.active_tenths,
    char_len: charLen,
    closed: pieces.every((piece) => piece.closed !== 0),
    text_hash: "",
    vshard: null,
    vrow: null,
    titles: [...titles],
    lines,
  };
}

function walkPlain<T>(stmt: Database.Statement, params: readonly unknown[], limit: number): { rows: T[]; more: boolean } {
  const rows = stmt.all(...params, limit + 1) as T[];
  return rows.length > limit ? { rows: rows.slice(0, limit), more: true } : { rows, more: false };
}

function buildTagsFilter(ask: Pick<ScreenV2SearchAsk, "machine" | "machines" | "app" | "site">): string {
  const tags: string[] = [SCREEN_FAMILY_TAG];
  if (ask.machine !== undefined) {
    tags.push(machineTag(ask.machine));
  } else if (ask.machines !== undefined && ask.machines.size === 1) {
    tags.push(machineTag([...ask.machines][0]!));
  }
  if (ask.app !== undefined) tags.push(appTag(ask.app));
  if (ask.site !== undefined) tags.push(siteTag(ask.site));
  return tags.join(" AND ");
}

function matchEpisodeLines(
  lines: readonly EpisodeLine[],
  parsed: ParsedQuery,
  startMs: number,
  maxSnippets: number,
  variants?: Readonly<Record<string, readonly string[]>>,
): { readonly matched_at_ms: number; readonly snippet_lines: readonly EpisodeLine[] } {
  if (lines.length === 0) return { matched_at_ms: startMs, snippet_lines: [] };
  if (parsed.positiveGroups.length === 0) {
    return { matched_at_ms: lines[0]!.first_seen_ms, snippet_lines: lines.slice(0, Math.min(2, maxSnippets)) };
  }
  const scored: { readonly index: number; readonly line: EpisodeLine; readonly score: number }[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const foldedLine = foldText(line.text);
    const baseWords = tokenizeWords(foldedLine);
    let groupsMatched = 0;
    let termsMatched = 0;
    for (const group of parsed.positiveGroups) {
      let groupHit = false;
      for (const term of group) {
        if (matchesTermInText(foldedLine, baseWords, term, variants)) {
          groupHit = true;
          termsMatched++;
        }
      }
      if (groupHit) groupsMatched++;
    }
    if (groupsMatched > 0) {
      scored.push({ index, line, score: groupsMatched * 10 + termsMatched });
    }
  }
  if (scored.length === 0) {
    return { matched_at_ms: startMs, snippet_lines: lines.slice(0, Math.min(2, maxSnippets)) };
  }
  scored.sort((a, b) => b.score - a.score || a.line.first_seen_ms - b.line.first_seen_ms || a.index - b.index);
  const best = scored[0]!;
  const chosen = scored.slice(0, Math.max(1, maxSnippets)).sort((a, b) => a.line.first_seen_ms - b.line.first_seen_ms || a.index - b.index);
  return { matched_at_ms: best.line.first_seen_ms, snippet_lines: chosen.map((each) => each.line) };
}

interface RawFtsHit extends RawEpisodeWalk {
  bm25_score: number;
}

export function searchEpisodes(db: Database.Database, ask: ScreenV2SearchAsk, work?: Work): ScreenV2SearchResult {
  if (ask.machines !== undefined && ask.machines.size === 0) {
    return { hits: [], shards_walked: [], capped: false };
  }
  const tagsFilter = buildTagsFilter(ask);
  const compiled = compileFtsQuery(ask.query, {
    tagsFilter,
    ...(ask.variants === undefined ? {} : { variants: ask.variants }),
  });
  if (compiled.match === null) return { hits: [], shards_walked: [], capped: false };

  const days = screenV2DaysOf(db);
  const fromDay = ask.from_day ?? (ask.from_ms === undefined ? undefined : civilDay(ask.from_ms - MAX_EPISODE_SPAN_MS, days));
  const toDay = ask.to_day ?? (ask.to_ms === undefined ? undefined : civilDay(ask.to_ms, days));
  const order = ask.order ?? "newest";
  const shards = listQuarterShards(db, {
    ...(fromDay === undefined ? {} : { from_quarter: quarterOfDay(fromDay) }),
    ...(toDay === undefined ? {} : { to_quarter: quarterOfDay(toDay) }),
    order,
    ...(work === undefined ? {} : { work }),
  });
  if (shards.length === 0) return { hits: [], shards_walked: [], capped: false };

  const effFromMs = ask.from_ms ?? (fromDay === undefined ? undefined : dayBounds(fromDay, days).start_ms);
  const effToMs = ask.to_ms ?? (toDay === undefined ? undefined : dayBounds(toDay, days).end_ms - 1);
  const minRow = effFromMs === undefined ? 0 : Math.max(0, slotMs(effFromMs - MAX_EPISODE_SPAN_MS));
  const maxRow = effToMs === undefined ? Number.MAX_SAFE_INTEGER : slotMs(effToMs) + 999;
  const limit = Math.max(1, ask.limit ?? 50);
  const perShard = Math.max(1, ask.per_shard_limit ?? limit);
  const maxSnippets = Math.max(1, ask.snippet_lines ?? 3);

  const bodyStmt = db.prepare(EPISODE_BODY_POINT_SQL);
  const rawHits: RawFtsHit[] = [];
  const shardsWalked: string[] = [];
  let capped = false;

  for (const shard of shards) {
    if (work?.out === true) {
      capped = true;
      break;
    }
    const stmt = db.prepare(ftsWalkSql(shard.table_name, order));
    const walked = work !== undefined
      ? work.walk<RawFtsHit>(stmt, [compiled.match, minRow, maxRow], perShard)
      : walkPlain<RawFtsHit>(stmt, [compiled.match, minRow, maxRow], perShard);
    shardsWalked.push(shard.quarter);
    if (walked.more) capped = true;
    for (const row of walked.rows) {
      if (ask.machine !== undefined && row.machine !== ask.machine) continue;
      if (ask.machines !== undefined && !ask.machines.has(row.machine)) continue;
      if (ask.app !== undefined && row.app.toLowerCase() !== ask.app.toLowerCase()) continue;
      if (ask.site !== undefined && row.site.toLowerCase() !== ask.site.toLowerCase()) continue;
      if (ask.from_day !== undefined && row.day < ask.from_day) continue;
      if (ask.to_day !== undefined && row.day > ask.to_day) continue;
      if (ask.from_ms !== undefined && row.end_ms < ask.from_ms) continue;
      if (ask.to_ms !== undefined && row.start_ms > ask.to_ms) continue;
      rawHits.push(row);
    }
  }

  rawHits.sort((a, b) => a.bm25_score - b.bm25_score || b.episode_id - a.episode_id);
  const chosen = rawHits.slice(0, limit);
  const hits: ScreenV2SearchHit[] = [];
  for (const row of chosen) {
    if (work !== undefined && !work.reserve(1)) {
      capped = true;
      break;
    }
    const body = work !== undefined
      ? work.point<{ titles_json: string; lines_blob: Buffer }>(bodyStmt, [row.episode_id])
      : (bodyStmt.get(row.episode_id) as { titles_json: string; lines_blob: Buffer } | undefined);
    const lines = body === undefined ? [] : unpackEpisodeLines(body.lines_blob);
    const { matched_at_ms, snippet_lines } = matchEpisodeLines(lines, compiled.parsed, row.start_ms, maxSnippets, ask.variants);
    hits.push({
      ...toEpisodeRow(row),
      bm25_score: row.bm25_score,
      matched_at_ms,
      snippet_lines,
    });
  }

  return { hits, shards_walked: shardsWalked, capped };
}

export class ScreenV2Index implements QueueFile {
  readonly #statements = new Map<string, Database.Statement>();
  readonly #shards = new Set<string>();
  #shardsLoaded = false;
  #erasing = false;
  #settings: string | undefined;
  #meaning: boolean;
  readonly #days: DaySettings;
  readonly #skeletons: SkeletonStore;

  private constructor(
    private readonly folder: HomeFolder,
    private readonly db: Database.Database,
    private readonly path: string,
    private readonly whole?: string,
  ) {
    this.#meaning = metaOf(db, "meaning") === "true";
    this.#days = JSON.parse(metaOf(db, "days") ?? "null") as DaySettings;
    this.#skeletons = openSkeletons(db);
  }

  static write(folder: HomeFolder, file: string, options: ScreenOptions, fits: (position: unknown, building: boolean) => boolean): ScreenV2Index {
    mkdirSync(dirname(file), { recursive: true });
    const building = screenV2BuildingFile(file);
    for (const [path, whole] of [[file, undefined], [building, file]] as const) ScreenV2Index.#finishPurge(folder, path, whole);
    const resumed = ScreenV2Index.#fitting(folder, building, options, fits, file);
    if (resumed !== undefined) {
      resumed.#settings = options.settings;
      if (options.meaning === false) ScreenV2Index.#withoutMeaning(folder, file);
      resumed.#meaningAs(options.meaning);
      sweepGenerations(screenV2VectorsRootOf(file), [...resumed.#kept(), ...(meaningGeneration(folder, file) ?? [])]);
      return resumed;
    }
    const whole = ScreenV2Index.#fitting(folder, file, options, fits);
    removeDbFiles(building);
    if (whole !== undefined) {
      whole.#settings = options.settings;
      whole.#meaningAs(options.meaning);
      sweepGenerations(screenV2VectorsRootOf(file), whole.#kept());
      return whole;
    }
    const db = folder.store(SCREEN_V2_STORE, building, { timeout: BUSY_MS });
    db.exec(SCHEMA);
    const set = db.prepare("INSERT INTO meta(name, value) VALUES (?, ?)");
    const generation = randomUUID();
    db.transaction(() => {
      set.run("format", SCREEN_V2_FORMAT);
      set.run("generation", generation);
      set.run("meaning", "false");
      set.run("days", JSON.stringify({ zone: options.days.zone, day_start_hour: options.days.day_start_hour }));
      set.run("position", "null");
    })();
    const index = new ScreenV2Index(folder, db, building, file);
    index.#settings = options.settings;
    index.#meaningAs(options.meaning);
    if (options.meaning === false) ScreenV2Index.#withoutMeaning(folder, file);
    sweepGenerations(screenV2VectorsRootOf(file), [...index.#kept(), ...(meaningGeneration(folder, file) ?? [])]);
    return index;
  }

  static #finishPurge(folder: HomeFolder, path: string, whole?: string): void {
    const index = ScreenV2Index.#open(folder, path, whole);
    if (index === undefined) return;
    try {
      if (metaOf(index.db, "purge_pending") !== undefined) index.#purge();
    } finally {
      index.close();
    }
  }

  #purge(): void {
    const model = this.vectorModel();
    if (model !== null) purgeVectors(this.db, this.folder, this.vectors, model, SCREEN_V2_VECTOR_CONFIG);
    this.#run("DELETE FROM meta WHERE name = 'purge_pending'");
  }

  #owePurge(): void {
    if (this.#get("SELECT 1 FROM screen_v2_vector_file WHERE rows > named LIMIT 1") !== undefined) {
      this.#run("INSERT OR REPLACE INTO meta(name, value) VALUES ('purge_pending', 'true')");
    }
  }

  static #fitting(
    folder: HomeFolder,
    path: string,
    options: ScreenOptions,
    fits: (position: unknown, building: boolean) => boolean,
    whole?: string,
  ): ScreenV2Index | undefined {
    const index = ScreenV2Index.#open(folder, path, whole);
    if (index === undefined) return undefined;
    const days = index.#days;
    if (days.zone === options.days.zone && days.day_start_hour === options.days.day_start_hour && fits(index.position(), whole !== undefined)) {
      return index;
    }
    index.close();
    return undefined;
  }

  static existing(folder: HomeFolder, file: string): ScreenV2Index[] {
    return ([[file, undefined], [screenV2BuildingFile(file), file]] as const).flatMap(([path, whole]) => {
      const index = ScreenV2Index.#open(folder, path, whole);
      if (index !== undefined) return [index];
      removeDbFiles(path);
      return [];
    });
  }

  static marking(folder: HomeFolder, file: string): ScreenV2Index | undefined {
    return ScreenV2Index.#open(folder, file, undefined, MARK_WAIT_MS);
  }

  static stateMeaning(folder: HomeFolder, file: string, settings: string, waitMs: number): boolean {
    let took = true;
    for (const [path, whole] of [[file, undefined], [screenV2BuildingFile(file), file]] as const) {
      const index = ScreenV2Index.#open(folder, path, whole, waitMs);
      if (index === undefined) continue;
      try {
        if (metaOf(index.db, "meaning_settings") !== settings) index.#run("INSERT OR REPLACE INTO meta(name, value) VALUES ('meaning_settings', ?)", settings);
      } catch (error) {
        if (!(isSqliteError(error) && error.code === "SQLITE_BUSY")) throw error;
        took = false;
      } finally {
        index.close();
      }
    }
    return took;
  }

  static read(folder: HomeFolder, file: string, waitMs?: number): ScreenV2Index | undefined {
    const db = readScreenV2(folder, file, waitMs);
    return db === undefined ? undefined : new ScreenV2Index(folder, db, file);
  }

  static #open(folder: HomeFolder, path: string, whole?: string, waitMs = BUSY_MS): ScreenV2Index | undefined {
    const db = openWriter(folder, path, waitMs);
    if (db === undefined) return undefined;
    let format: string | undefined;
    try {
      format = metaOf(db, "format");
    } catch (error) {
      db.close();
      throw error;
    }
    if (format === SCREEN_V2_FORMAT) return new ScreenV2Index(folder, db, path, whole);
    db.close();
    return undefined;
  }

  static #withoutMeaning(folder: HomeFolder, path: string): void {
    const index = ScreenV2Index.#open(folder, path);
    if (index === undefined) return;
    try {
      if (index.#meaning) index.#dropMeaning();
    } finally {
      index.close();
    }
  }

  static erase(
    folder: HomeFolder,
    file: string,
    ranges: readonly { machine: string; from_ms: number; to_ms: number }[],
    source: ScreenSource,
    forget: (texts: string[]) => void = () => {},
    logWaitMs = 0,
  ): string[] {
    const indexes = ScreenV2Index.existing(folder, file);
    const kept: string[] = [];
    try {
      forget([...new Set(indexes.flatMap((index) => index.textsOf(ranges)))]);
      for (const index of indexes) {
        const touched = new Set<string>();
        const touchedQuarters = new Set<string>();
        for (const range of ranges) {
          for (const { machine, day } of machineDays(range.machine, range.from_ms, range.to_ms, index.#days)) {
            touched.add(`${machine}\0${day}`);
            touchedQuarters.add(quarterOfDay(day));
          }
        }
        index.db.pragma("secure_delete = ON");
        try {
          index.#erasing = true;
          for (const both of [...touched].sort()) {
            const [machine, day] = both.split("\0") as [string, string];
            index.rebuild(machine, day, source);
          }
          index.#optimizeQuarters(touchedQuarters);
          index.#erasing = false;
          index.#purge();
        } finally {
          index.#erasing = false;
          index.db.pragma("secure_delete = FAST");
        }
      }
      sweepGenerations(screenV2VectorsRootOf(file), indexes.flatMap((index) => index.#kept()));
      for (const index of indexes) {
        if (!index.truncateLog(logWaitMs)) kept.push(index.building ? "screen-v2.building.db" : "screen-v2.db");
      }
    } finally {
      for (const index of indexes) index.close();
    }
    return kept;
  }

  #optimizeQuarters(quarters: Iterable<string>): void {
    this.#loadShards();
    this.#write(() => {
      for (const quarter of [...quarters].sort()) {
        if (!this.#shards.has(quarter)) continue;
        const table = quarterTableOf(quarter);
        this.db.exec(`INSERT INTO ${table}(${table}) VALUES ('optimize')`);
      }
    });
  }

  #meaningAs(meaning: false | string): void {
    if (meaning === false) {
      if (this.#meaning) this.#dropMeaning();
    } else if (!this.#meaning) {
      this.#addMeaning(meaning);
    } else if (this.vectorModel() !== meaning) {
      this.#changeModel(meaning);
    }
  }

  #kept(): string[] {
    return this.#meaning ? [this.generation()] : [];
  }

  #addMeaning(model: string): void {
    rmSync(this.vectors, { recursive: true, force: true });
    this.#write(() => {
      this.db.exec(MEANING_SCHEMA);
      createVectorTables(this.db, SCREEN_V2_VECTOR_CONFIG);
      this.#run("UPDATE meta SET value = 'true' WHERE name = 'meaning'");
      this.#run("INSERT OR REPLACE INTO meta(name, value) VALUES ('vector_model', ?)", model);
      this.#run("DELETE FROM meta WHERE name = 'embed_waits'");
      this.#run("INSERT OR IGNORE INTO screen_v2_embed_queue(text_hash, day) SELECT text_hash, max(day) FROM screen_episode WHERE closed = 1 AND text_hash <> '' GROUP BY text_hash");
    });
    this.#statements.clear();
    this.#meaning = true;
  }

  #changeModel(model: string): void {
    changeVectorModel(this.db, this.vectors, model, () => {
      this.#run("UPDATE screen_episode SET vshard = NULL, vrow = NULL WHERE vrow IS NOT NULL");
      this.#run("DELETE FROM screen_v2_embed_queue");
      this.#run("DELETE FROM screen_v2_embed_skipped");
      this.#run("DELETE FROM meta WHERE name = 'embed_waits'");
      this.#run("INSERT OR IGNORE INTO screen_v2_embed_queue(text_hash, day) SELECT text_hash, max(day) FROM screen_episode WHERE closed = 1 AND text_hash <> '' GROUP BY text_hash");
    }, SCREEN_V2_VECTOR_CONFIG);
  }

  #dropMeaning(): void {
    const vectors = this.vectors;
    this.#write(() => {
      for (const table of ["screen_v2_embed_queue", "screen_v2_embed_skipped", "screen_v2_vector", "screen_v2_vector_file"]) {
        this.#run(`DROP TABLE IF EXISTS ${table}`);
      }
      this.#run("UPDATE screen_episode SET vshard = NULL, vrow = NULL WHERE vrow IS NOT NULL OR vshard IS NOT NULL");
      this.#run("UPDATE meta SET value = 'false' WHERE name = 'meaning'");
      this.#run("DELETE FROM meta WHERE name IN ('vector_model', 'embed_waits', 'purge_pending')");
    });
    this.#statements.clear();
    this.#meaning = false;
    rmSync(vectors, { recursive: true, force: true });
  }

  get building(): boolean {
    return this.whole !== undefined;
  }

  get meaning(): boolean {
    return this.#meaning;
  }

  get vectors(): string {
    return screenV2VectorsDirOf(this.whole ?? this.path, this.generation());
  }

  vectorModel(): string | null {
    return this.#meaning ? metaOf(this.db, "vector_model") ?? null : null;
  }

  generation(): string {
    return metaOf(this.db, "generation")!;
  }

  position(): unknown {
    return screenV2PositionOf(this.db);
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

  close(): void {
    if (this.db.open) this.db.close();
  }

  queued(limit: number): { textHash: string; text: string }[] {
    if (!this.#meaning) return [];
    return this.db.transaction(() => {
      const rows = this.#all<{
        text_hash: string;
        app: string;
        site: string;
        name: string;
        titles_json: string;
        lines_blob: Buffer;
      }>(
        `SELECT q.text_hash, k.app, k.site, k.name, b.titles_json, b.lines_blob
          FROM screen_v2_embed_queue q
          JOIN screen_episode e ON e.episode_id = (
            SELECT min(episode_id) FROM screen_episode WHERE text_hash = q.text_hash AND closed = 1
          )
          JOIN screen_key k ON k.id = e.key_id
          JOIN screen_episode_body b ON b.episode_id = e.episode_id
          ORDER BY q.day DESC, q.text_hash
          LIMIT ?`,
        limit,
      );
      return rows.map((row) => ({
        textHash: row.text_hash,
        text: episodeEmbedText(row.app, row.site, row.name, JSON.parse(row.titles_json) as string[], unpackEpisodeLines(row.lines_blob)),
      }));
    })();
  }

  queueLength(): number {
    return this.#meaning ? this.#get<{ n: number }>("SELECT count(*) AS n FROM screen_v2_embed_queue")!.n : 0;
  }

  land(asked: VectorAsked, replies: readonly VectorReply[]): { landed: number; dropped: number } {
    if (!this.#meaning) return { landed: 0, dropped: replies.length };
    const normalized: VectorReply[] = replies.map((reply) => ({
      ...reply,
      vector: sliceAndNormalize(reply.vector, SCREEN_V2_VECTOR_DIM),
    }));
    return landVectors(this.db, this.folder, this.vectors, asked, normalized, this.#settings, SCREEN_V2_VECTOR_CONFIG);
  }

  skip(textHashes: readonly string[]): void {
    if (!this.#meaning || textHashes.length === 0) return;
    this.#write(() => {
      for (const hash of textHashes) {
        this.#run("DELETE FROM screen_v2_embed_queue WHERE text_hash = ?", hash);
        this.#run("INSERT OR IGNORE INTO screen_v2_embed_skipped(text_hash) VALUES (?)", hash);
      }
    });
  }

  setWaits(waits: EmbedWaits | null): void {
    if (!this.#meaning) return;
    const value = waits === null ? undefined : JSON.stringify(waits);
    if (metaOf(this.db, "embed_waits") === value) return;
    this.#write(() => {
      if (value === undefined) this.#run("DELETE FROM meta WHERE name = 'embed_waits'");
      else this.#run("INSERT OR REPLACE INTO meta(name, value) VALUES ('embed_waits', ?)", value);
    });
  }

  compact(): string[] {
    const model = this.vectorModel();
    if (model === null) return [];
    const compacted = compactVectors(this.db, this.folder, this.vectors, model, undefined, SCREEN_V2_VECTOR_CONFIG);
    sweepVectorFiles(this.db, this.folder, this.vectors, SCREEN_V2_VECTOR_CONFIG);
    return compacted;
  }

  unmarked(against: Against & { model: string }, most: number): Unmarked[] {
    if (!sameAgainst(metaOf(this.db, "marks"), against)) {
      this.db.transaction(() => {
        this.#run("INSERT INTO unmarked(episode_id) SELECT episode_id FROM screen_episode WHERE episode_id NOT IN (SELECT episode_id FROM unmarked) ORDER BY episode_id");
        this.#run("INSERT OR REPLACE INTO meta(name, value) VALUES ('marks', ?)", JSON.stringify(against));
      }).immediate();
    }
    return this.db.transaction(() =>
      this.#all<{ n: number; episode_id: number }>("SELECT n, episode_id FROM unmarked ORDER BY episode_id DESC LIMIT ?", most)
        .map(({ n, episode_id }): Unmarked => ({ of: "entry", n, texts: this.#textsOfEpisode(episode_id) })),
    )();
  }

  marked(rows: readonly Pick<Unmarked, "of" | "n">[]): void {
    if (rows.length > 0) {
      this.#run("DELETE FROM unmarked WHERE n IN (SELECT value FROM json_each(?))", JSON.stringify(rows.map((row) => row.n)));
    }
  }

  markCounts(against: Against): { entries: number; unmarked: number } {
    return this.db.transaction(() => {
      const entries = this.#get<{ n: number }>("SELECT count(*) AS n FROM screen_episode")!.n;
      if (!sameAgainst(metaOf(this.db, "marks"), against)) return { entries, unmarked: entries };
      return { entries, unmarked: this.#get<{ n: number }>("SELECT count(*) AS n FROM unmarked")!.n };
    })();
  }

  textsOf(ranges: readonly { machine: string; from_ms: number; to_ms: number }[]): string[] {
    return this.db.transaction(() => {
      const texts = new Set<string>();
      for (const range of ranges) {
        const minId = Math.max(0, slotMs(range.from_ms - MAX_EPISODE_SPAN_MS));
        const maxId = slotMs(range.to_ms) + 999;
        const rows = this.#all<{ episode_id: number }>(
          "SELECT episode_id FROM screen_episode WHERE episode_id BETWEEN ? AND ? AND machine = ? AND end_ms > ? AND start_ms < ?",
          minId,
          maxId,
          range.machine,
          range.from_ms,
          range.to_ms,
        );
        for (const { episode_id } of rows) {
          for (const text of this.#textsOfEpisode(episode_id)) texts.add(text);
        }
      }
      return [...texts];
    })();
  }

  #textsOfEpisode(episodeId: number): string[] {
    const row = this.#get<{ name: string; titles_json: string; lines_blob: Buffer }>(
      "SELECT k.name, b.titles_json, b.lines_blob FROM screen_episode e JOIN screen_key k ON k.id = e.key_id JOIN screen_episode_body b ON b.episode_id = e.episode_id WHERE e.episode_id = ?",
      episodeId,
    );
    if (row === undefined) return [];
    const titles = JSON.parse(row.titles_json) as string[];
    const lines = unpackEpisodeLines(row.lines_blob).map((line) => line.text);
    return [...new Set([row.name, ...titles, ...lines])].filter((text) => text.trim() !== "");
  }

  finish(): void {
    if (this.whole === undefined) return;
    const built = screenV2BuildingFile(this.whole);
    let old: Database.Database | undefined;
    try {
      outOfLog(this.db, built, false);
      try {
        old = this.folder.store(SCREEN_V2_STORE, this.whole, { mustExist: true, timeout: BUSY_MS, keepJournal: true });
        outOfLog(old, this.whole, true);
      } catch (error) {
        old?.close();
        old = undefined;
        if (!absent(error)) throw error;
        removeDbFiles(this.whole);
      }
      failpoint("screen-v2.retired");
      renameSync(built, this.whole);
      flushFolder(dirname(this.whole));
    } finally {
      old?.close();
      this.close();
    }
  }

  closeStaleEpisodes(machine: string, throughMs?: number): number {
    let closed = 0;
    this.#write(() => {
      if (throughMs !== undefined) this.#raiseWatermark(machine, throughMs);
      closed = this.#closeStaleForMachine(machine);
    });
    return closed;
  }

  closeIdle(cutoffMs: number, openMachines: ReadonlySet<string> = new Set()): number {
    let closed = 0;
    this.#write(() => {
      const open = this.#all<{ episode_id: number; machine: string; day: string; end_ms: number; text_hash: string }>(
        "SELECT episode_id, machine, day, end_ms, text_hash FROM screen_episode WHERE closed = 0 AND end_ms <= ?",
        cutoffMs,
      );
      for (const ep of open) {
        if (openMachines.has(ep.machine)) continue;
        const [vshard, vrow] = this.#meaning && ep.text_hash !== "" ? this.#placeClosed(ep.text_hash, ep.day) : [null, null];
        this.#run("UPDATE screen_episode SET closed = 1, vshard = ?, vrow = ? WHERE episode_id = ?", vshard, vrow, ep.episode_id);
        closed++;
      }
    });
    return closed;
  }

  apply(segments: Iterable<ScreenSegment>, source: ScreenSource, position?: unknown, emptied: Iterable<string> = []): Applied {
    const applied: Applied = { appended: 0, rebuilt: [], held: 0 };
    const ordered = [...segments].sort((left, right) => compare(left.machine, right.machine) || left.start_ms - right.start_ms);
    const days = [...new Set(emptied)].sort();
    const writes = ordered.length + days.length;
    let done = 0;
    for (const segment of ordered) {
      const last = ++done === writes ? position : undefined;
      const day = civilDay(segment.start_ms, this.#days);
      const held = this.#get<{ version: string }>("SELECT version FROM screen_segment WHERE machine = ? AND start_ms = ?", segment.machine, segment.start_ms);
      if (held?.version === segment.version) {
        applied.held++;
        if (last !== undefined) this.#setPosition(last);
        continue;
      }
      const newest = this.#get<{ newest: number | null }>("SELECT max(start_ms) AS newest FROM screen_segment WHERE machine = ? AND day = ?", segment.machine, day)!.newest;
      if (held === undefined && (newest === null || segment.start_ms > newest)) {
        this.#write(() => {
          this.#append(segment, day);
          if (last !== undefined) this.#setPosition(last);
        });
        applied.appended++;
      } else {
        this.rebuild(segment.machine, day, source, last);
        applied.rebuilt.push(`${segment.machine}\0${day}`);
      }
    }
    for (const both of days) {
      const last = ++done === writes ? position : undefined;
      if (applied.rebuilt.includes(both)) {
        if (last !== undefined) this.#write(() => this.#setPosition(last));
        continue;
      }
      const [machine, day] = both.split("\0") as [string, string];
      this.rebuild(machine, day, source, last);
      applied.rebuilt.push(both);
    }
    if (writes === 0 && position !== undefined) this.#write(() => this.#setPosition(position));
    return applied;
  }

  rebuild(machine: string, day: string, source: ScreenSource, position?: unknown): void {
    const segments = [...source.segments(machine, day)]
      .filter((segment) => segment.machine === machine && civilDay(segment.start_ms, this.#days) === day)
      .sort((left, right) => left.start_ms - right.start_ms);
    this.#write(() => {
      const gone = this.#meaning
        ? this.#all<{ text_hash: string }>(
            "SELECT text_hash FROM screen_episode WHERE machine = ? AND day = ? AND closed = 1 AND text_hash <> ''",
            machine,
            day,
          ).map((row) => row.text_hash)
        : [];
      this.#deleteDay(machine, day);
      for (const segment of segments) this.#append(segment, day, true);
      this.#recomputeWatermark(machine);
      this.#closeStaleForMachine(machine);
      this.#run("DELETE FROM screen_key WHERE machine = ? AND NOT EXISTS (SELECT 1 FROM screen_episode WHERE screen_episode.key_id = screen_key.id)", machine);
      if (this.#meaning) this.#prune(gone);
      if (this.#erasing && this.#meaning) this.#owePurge();
      if (position !== undefined) this.#setPosition(position);
    });
  }

  #deleteDay(machine: string, day: string): void {
    this.#loadShards();
    const episodes = this.#all<{
      episode_id: number;
      quarter: string;
      app: string;
      site: string;
      name: string;
      titles_json: string;
      lines_blob: Buffer;
    }>(
      `SELECT e.episode_id, e.quarter, k.app, k.site, k.name, b.titles_json, b.lines_blob
        FROM screen_episode e
        JOIN screen_key k ON k.id = e.key_id
        JOIN screen_episode_body b ON b.episode_id = e.episode_id
        WHERE e.machine = ? AND e.day = ?`,
      machine,
      day,
    );
    for (const ep of episodes) {
      if (this.#shards.has(ep.quarter)) {
        const table = quarterTableOf(ep.quarter);
        this.#run(`DELETE FROM ${table} WHERE rowid = ?`, ep.episode_id);
      }
      const titles = JSON.parse(ep.titles_json) as string[];
      const lines = unpackEpisodeLines(ep.lines_blob);
      const titleCol = titleColOf(ep.app, ep.site, ep.name, titles);
      const bodyCol = lines.map((line) => line.text).join("\n");
      this.#skeletons.decrement(vocabularyWordsOf(`${titleCol}\n${bodyCol}`));
    }
    const ids = "SELECT episode_id FROM screen_episode WHERE machine = ? AND day = ?";
    this.#run(`DELETE FROM unmarked WHERE episode_id IN (${ids})`, machine, day);
    this.#run(`DELETE FROM screen_episode_body WHERE episode_id IN (${ids})`, machine, day);
    this.#run("DELETE FROM screen_episode WHERE machine = ? AND day = ?", machine, day);
    this.#run("DELETE FROM screen_tail WHERE machine = ? AND day = ?", machine, day);
    this.#run("DELETE FROM screen_segment WHERE machine = ? AND day = ?", machine, day);
  }

  #prune(hashes: readonly string[]): void {
    if (hashes.length === 0) return;
    const list = JSON.stringify([...new Set(hashes)]);
    const unnamed = "text_hash IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM screen_episode e WHERE e.text_hash = %t.text_hash AND e.closed = 1)";
    this.#run(`DELETE FROM screen_v2_embed_queue WHERE ${unnamed.replace("%t", "screen_v2_embed_queue")}`, list);
    this.#run(`DELETE FROM screen_v2_embed_skipped WHERE ${unnamed.replace("%t", "screen_v2_embed_skipped")}`, list);
    const left = new Map<string, number>();
    for (const { model, quarter } of this.#all<{ model: string; quarter: string }>(
      `DELETE FROM screen_v2_vector WHERE ${unnamed.replace("%t", "screen_v2_vector")} RETURNING model, quarter`,
      list,
    )) {
      left.set(`${model}\0${quarter}`, (left.get(`${model}\0${quarter}`) ?? 0) + 1);
    }
    for (const [both, n] of left) {
      const [model, quarter] = both.split("\0") as [string, string];
      this.#run("UPDATE screen_v2_vector_file SET named = named - ? WHERE model = ? AND quarter = ?", n, model, quarter);
    }
    this.#run(
      `UPDATE screen_v2_embed_queue SET day = (SELECT max(day) FROM screen_episode e WHERE e.text_hash = screen_v2_embed_queue.text_hash AND e.closed = 1)
        WHERE text_hash IN (SELECT value FROM json_each(?))`,
      list,
    );
  }

  #append(segment: ScreenSegment, day: string, rebuilding = false): void {
    const frames = [...segment.frames].sort((left, right) => left.t - right.t);
    const segEnd = frames.length === 0
      ? (segment.end_ms ?? segment.start_ms + SEGMENT_MS)
      : Math.max(segment.end_ms ?? segment.start_ms + SEGMENT_MS, frames.at(-1)!.t);
    this.#run(
      "INSERT INTO screen_segment(machine, day, version, start_ms, end_ms) VALUES (?, ?, ?, ?, ?)",
      segment.machine,
      day,
      segment.version,
      segment.start_ms,
      segEnd,
    );
    if (frames.length === 0) {
      if (!rebuilding) {
        this.#raiseWatermark(segment.machine, segEnd);
        this.#closeStaleForMachine(segment.machine);
      }
      return;
    }

    const tail = this.#get<{ frame: string; since_ms: number }>("SELECT frame, since_ms FROM screen_tail WHERE machine = ? AND day = ?", segment.machine, day);
    let previous = tail?.frame ?? null;
    let since = tail?.since_ms ?? 0;

    const activeOpen = new Map<string, OpenEpisode>();
    const toPersist: OpenEpisode[] = [];

    const openEpisodeFor = (keyId: number, frameDay: string, app: string, site: string, name: string, frameT: number, frameEnd: number): OpenEpisode => {
      const mapKey = `${keyId}\0${frameDay}`;
      let ep = activeOpen.get(mapKey);
      let loaded = false;
      if (ep === undefined) {
        ep = this.#loadOpenEpisode(keyId, frameDay, segment.machine, app, site, name);
        if (ep !== undefined) {
          activeOpen.set(mapKey, ep);
          loaded = true;
        }
      }
      if (ep !== undefined) {
        const gap = frameT - ep.endMs;
        const nextEnd = Math.max(ep.endMs, frameEnd);
        if (gap > EPISODE_GAP_MS || nextEnd - ep.run.startMs > MAX_EPISODE_SPAN_MS) {
          ep.closed = true;
          ep.dirty = true;
          toPersist.push(ep);
          ep = undefined;
        } else if (loaded) {
          toPersist.push(...this.#loadEarlierPieces(ep));
        }
      }
      if (ep === undefined) {
        ep = {
          episodeId: null,
          machine: segment.machine,
          day: frameDay,
          quarter: quarterOfDay(frameDay),
          keyId,
          app,
          site,
          name,
          startMs: frameT,
          endMs: frameEnd,
          activeMs: 0,
          titles: new Set(),
          lines: [],
          run: { startMs: frameT, byNorm: new Map() },
          charLen: 0,
          closed: false,
          oldTitleCol: "",
          oldBodyCol: "",
          oldTextHash: "",
          dirty: true,
          wasClosed: false,
        };
        activeOpen.set(mapKey, ep);
      }
      return ep;
    };

    const splitForChars = (ep: OpenEpisode, frameT: number, frameEnd: number, title: string | null): OpenEpisode => {
      ep.closed = true;
      ep.dirty = true;
      toPersist.push(ep);
      const fresh: OpenEpisode = {
        episodeId: null,
        machine: ep.machine,
        day: ep.day,
        quarter: ep.quarter,
        keyId: ep.keyId,
        app: ep.app,
        site: ep.site,
        name: ep.name,
        startMs: frameT,
        endMs: frameEnd,
        activeMs: 0,
        titles: new Set(title !== null && title !== "" ? [title] : []),
        lines: [],
        run: ep.run,
        charLen: 0,
        closed: false,
        oldTitleCol: "",
        oldBodyCol: "",
        oldTextHash: "",
        dirty: true,
        wasClosed: false,
      };
      activeOpen.set(`${ep.keyId}\0${ep.day}`, fresh);
      return fresh;
    };

    const addLine = (ep: OpenEpisode, item: { readonly text: string; readonly norm: string; readonly flags: number }, t: number): void => {
      const line: MutableLine = { text: item.text, norm: item.norm, first_seen_ms: t, last_seen_ms: t, flags: item.flags };
      ep.charLen += ep.lines.length === 0 ? item.text.length : item.text.length + 1;
      ep.lines.push(line);
      ep.run.byNorm.set(item.norm, { piece: ep, line });
    };

    for (const [i, frame] of frames.entries()) {
      const display = frame.display ?? "";
      const next = frames[i + 1]?.t ?? segEnd;
      const dur = Math.max(0, Math.min(next - frame.t, FRAME_CAP_MS));
      const frameEnd = frame.t + dur;
      const frameDay = civilDay(frame.t, this.#days);
      const key = keyOf(frame.app, frame.site, frame.title, frame.lines);
      const identity = `${key.app}\0${key.site}\0${key.name}`;
      const extracted = extractFrameLines(frame);
      const fingerprint = digest(`${display}\0${identity}\0${extracted.map((line) => line.norm).join("\n")}`);
      if (fingerprint !== previous) {
        previous = fingerprint;
        since = frame.t;
      }
      const counted = Math.max(0, Math.min(frameEnd, since + UNCHANGED_MS) - frame.t);
      const keyId = this.#key(segment.machine, key.app, key.site, key.name);
      let ep = openEpisodeFor(keyId, frameDay, key.app, key.site, key.name, frame.t, frameEnd);

      if (frame.title !== null && frame.title !== "" && !ep.titles.has(frame.title)) {
        ep.titles.add(frame.title);
        ep.dirty = true;
      }
      ep.endMs = Math.max(ep.endMs, frameEnd);
      ep.activeMs += counted;
      ep.dirty = true;

      for (const item of extracted) {
        const seen = ep.run.byNorm.get(item.norm);
        if (seen !== undefined) {
          const { piece, line } = seen;
          if (frame.t > line.last_seen_ms || frame.t < line.first_seen_ms || (line.flags | item.flags) !== line.flags) {
            line.first_seen_ms = Math.min(line.first_seen_ms, frame.t);
            line.last_seen_ms = Math.max(line.last_seen_ms, frame.t);
            line.flags |= item.flags;
            piece.endMs = Math.max(piece.endMs, frameEnd);
            piece.dirty = true;
          }
          continue;
        }
        const prefixIdx = findPrefixRun(ep.lines, item.norm, item.flags, frame.t);
        if (prefixIdx !== -1) {
          const prev = ep.lines[prefixIdx]!;
          const delta = item.text.length - prev.text.length;
          if (ep.lines.length > 1 && ep.charLen + delta > MAX_EPISODE_CHARS) {
            ep = splitForChars(ep, frame.t, frameEnd, frame.title);
            addLine(ep, item, frame.t);
          } else {
            ep.run.byNorm.delete(prev.norm);
            prev.text = item.text;
            prev.norm = item.norm;
            prev.last_seen_ms = Math.max(prev.last_seen_ms, frame.t);
            prev.flags |= item.flags;
            ep.run.byNorm.set(item.norm, { piece: ep, line: prev });
            ep.charLen += delta;
          }
          continue;
        }
        const addedLen = ep.lines.length === 0 ? item.text.length : item.text.length + 1;
        if (ep.lines.length > 0 && ep.charLen + addedLen > MAX_EPISODE_CHARS) {
          ep = splitForChars(ep, frame.t, frameEnd, frame.title);
        }
        addLine(ep, item, frame.t);
      }
    }

    this.#run("INSERT OR REPLACE INTO screen_tail(machine, day, frame, since_ms) VALUES (?, ?, ?, ?)", segment.machine, day, previous!, since);

    for (const ep of activeOpen.values()) toPersist.push(ep);
    toPersist.sort((left, right) => left.startMs - right.startMs || left.keyId - right.keyId);
    for (const ep of toPersist) {
      if (ep.dirty) this.#persistEpisode(ep);
    }

    if (!rebuilding) {
      this.#raiseWatermark(segment.machine, segEnd);
      this.#closeStaleForMachine(segment.machine);
    }
  }

  #loadOpenEpisode(keyId: number, day: string, machine: string, app: string, site: string, name: string): OpenEpisode | undefined {
    const row = this.#get<StoredPiece & { run_start_ms: number }>(
      `SELECT e.episode_id, e.quarter, e.start_ms, e.run_start_ms, e.end_ms, e.active_tenths, e.text_hash, b.titles_json, b.lines_blob
        FROM screen_episode e
        JOIN screen_episode_body b ON b.episode_id = e.episode_id
        WHERE e.key_id = ? AND e.day = ? AND e.closed = 0
        ORDER BY e.episode_id DESC
        LIMIT 1`,
      keyId,
      day,
    );
    if (row === undefined) return undefined;
    const run: EpisodeRun = { startMs: row.run_start_ms, byNorm: new Map() };
    return pieceOf(row, run, { keyId, day, machine, app, site, name }, false);
  }

  #loadEarlierPieces(open: OpenEpisode): OpenEpisode[] {
    const rows = this.#all<StoredPiece>(
      `SELECT e.episode_id, e.quarter, e.start_ms, e.end_ms, e.active_tenths, e.text_hash, b.titles_json, b.lines_blob
        FROM screen_episode e
        JOIN screen_episode_body b ON b.episode_id = e.episode_id
        WHERE e.key_id = ? AND e.day = ? AND e.closed = 1 AND e.episode_id >= ? AND e.episode_id < ? AND e.run_start_ms = ?
        ORDER BY e.episode_id`,
      open.keyId,
      open.day,
      slotMs(open.run.startMs),
      open.episodeId,
      open.run.startMs,
    );
    return rows.map((row) => pieceOf(row, open.run, open, true));
  }

  #persistEpisode(ep: OpenEpisode): void {
    const table = this.#ensureQuarterShard(ep.quarter);
    const titles = [...ep.titles];
    const titleCol = titleColOf(ep.app, ep.site, ep.name, titles);
    const bodyCol = ep.lines.map((line) => line.text).join("\n");
    const metaCol = metaColOf(titleCol, bodyCol);
    const tagsCol = tagsColOf(ep.machine, ep.app, ep.site);
    const embedText = episodeEmbedText(ep.app, ep.site, ep.name, titles, ep.lines);
    const textHash = embedText === "" ? "" : digest(embedText);
    const activeTenths = Math.round(ep.activeMs / 100);
    const charLen = bodyCharLen(ep.lines);
    const blob = packEpisodeLines(ep.lines);
    const titlesJson = JSON.stringify(titles);

    if (ep.episodeId === null) {
      const episodeId = this.#allocateEpisodeId(ep.startMs);
      ep.episodeId = episodeId;
      const [vshard, vrow] = ep.closed && this.#meaning && textHash !== "" ? this.#placeClosed(textHash, ep.day) : [null, null];
      this.#run(
        `INSERT INTO screen_episode(episode_id, machine, day, quarter, key_id, start_ms, run_start_ms, end_ms, active_tenths, char_len, closed, text_hash, vshard, vrow)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        episodeId,
        ep.machine,
        ep.day,
        ep.quarter,
        ep.keyId,
        ep.startMs,
        ep.run.startMs,
        ep.endMs,
        activeTenths,
        charLen,
        ep.closed ? 1 : 0,
        textHash,
        vshard,
        vrow,
      );
      this.#run("INSERT INTO screen_episode_body(episode_id, titles_json, lines_blob) VALUES (?, ?, ?)", episodeId, titlesJson, blob);
      this.#run(`INSERT INTO ${table}(rowid, title_col, meta_col, body_col, tags_col) VALUES (?, ?, ?, ?, ?)`, episodeId, titleCol, metaCol, bodyCol, tagsCol);
      this.#skeletons.increment(vocabularyWordsOf(`${titleCol}\n${bodyCol}`));
      this.#run("INSERT OR IGNORE INTO unmarked(episode_id) VALUES (?)", episodeId);
    } else {
      const episodeId = ep.episodeId;
      const textChanged = titleCol !== ep.oldTitleCol || bodyCol !== ep.oldBodyCol;
      if (textChanged) {
        this.#run(`DELETE FROM ${table} WHERE rowid = ?`, episodeId);
        this.#skeletons.decrement(vocabularyWordsOf(`${ep.oldTitleCol}\n${ep.oldBodyCol}`));
        this.#run(`INSERT INTO ${table}(rowid, title_col, meta_col, body_col, tags_col) VALUES (?, ?, ?, ?, ?)`, episodeId, titleCol, metaCol, bodyCol, tagsCol);
        this.#skeletons.increment(vocabularyWordsOf(`${titleCol}\n${bodyCol}`));
        this.#run("INSERT OR IGNORE INTO unmarked(episode_id) VALUES (?)", episodeId);
      }
      if (ep.wasClosed) {
        this.#run("UPDATE screen_episode SET end_ms = ?, active_tenths = ? WHERE episode_id = ?", ep.endMs, activeTenths, episodeId);
        this.#run("UPDATE screen_episode_body SET lines_blob = ? WHERE episode_id = ?", blob, episodeId);
        return;
      }
      let vshard: string | null = null;
      let vrow: number | null = null;
      if (ep.closed && this.#meaning && textHash !== "") {
        [vshard, vrow] = this.#placeClosed(textHash, ep.day);
      }
      this.#run(
        `UPDATE screen_episode
          SET end_ms = ?, active_tenths = ?, char_len = ?, closed = ?, text_hash = ?, vshard = ?, vrow = ?
          WHERE episode_id = ?`,
        ep.endMs,
        activeTenths,
        charLen,
        ep.closed ? 1 : 0,
        textHash,
        vshard,
        vrow,
        episodeId,
      );
      this.#run("UPDATE screen_episode_body SET titles_json = ?, lines_blob = ? WHERE episode_id = ?", titlesJson, blob, episodeId);
    }
  }

  #placeClosed(hash: string, day: string): [string | null, number | null] {
    const vector = this.#get<{ quarter: string; row: number }>(
      "SELECT quarter, row FROM screen_v2_vector WHERE model = (SELECT value FROM meta WHERE name = 'vector_model') AND text_hash = ?",
      hash,
    );
    if (vector !== undefined) return [vector.quarter, vector.row];
    if (this.#get("SELECT 1 FROM screen_v2_embed_skipped WHERE text_hash = ?", hash) === undefined) {
      this.#run("INSERT INTO screen_v2_embed_queue(text_hash, day) VALUES (?, ?) ON CONFLICT(text_hash) DO UPDATE SET day = max(day, excluded.day)", hash, day);
    }
    return [null, null];
  }

  #raiseWatermark(machine: string, throughMs: number): void {
    this.#run(
      "INSERT INTO screen_watermark(machine, indexed_through_ms) VALUES (?, ?) ON CONFLICT(machine) DO UPDATE SET indexed_through_ms = max(indexed_through_ms, excluded.indexed_through_ms)",
      machine,
      throughMs,
    );
  }

  #recomputeWatermark(machine: string): void {
    const newest = this.#get<{ newest: number | null }>("SELECT max(end_ms) AS newest FROM screen_segment WHERE machine = ?", machine)!.newest;
    if (newest === null) {
      this.#run("DELETE FROM screen_watermark WHERE machine = ?", machine);
    } else {
      this.#run("INSERT OR REPLACE INTO screen_watermark(machine, indexed_through_ms) VALUES (?, ?)", machine, newest);
    }
  }

  #closeStaleForMachine(machine: string): number {
    const row = this.#get<{ indexed_through_ms: number }>("SELECT indexed_through_ms FROM screen_watermark WHERE machine = ?", machine);
    if (row === undefined) return 0;
    const throughMs = row.indexed_through_ms;
    const currentDay = civilDay(throughMs, this.#days);
    const open = this.#all<{ episode_id: number; day: string; end_ms: number; text_hash: string }>(
      "SELECT episode_id, day, end_ms, text_hash FROM screen_episode WHERE machine = ? AND closed = 0",
      machine,
    );
    let closedCount = 0;
    for (const ep of open) {
      const dayEnded = ep.day < currentDay || throughMs >= dayBounds(ep.day, this.#days).end_ms;
      if (!dayEnded && throughMs - ep.end_ms <= EPISODE_GAP_MS) continue;
      const [vshard, vrow] = this.#meaning && ep.text_hash !== "" ? this.#placeClosed(ep.text_hash, ep.day) : [null, null];
      this.#run("UPDATE screen_episode SET closed = 1, vshard = ?, vrow = ? WHERE episode_id = ?", vshard, vrow, ep.episode_id);
      closedCount++;
    }
    return closedCount;
  }

  #loadShards(): void {
    if (this.#shardsLoaded) return;
    for (const row of this.#all<{ quarter: string }>("SELECT quarter FROM screen_fts_shards")) {
      this.#shards.add(row.quarter);
    }
    this.#shardsLoaded = true;
  }

  #ensureQuarterShard(quarter: string): string {
    this.#loadShards();
    const table = quarterTableOf(quarter);
    if (this.#shards.has(quarter)) return table;
    this.db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
        title_col, meta_col, body_col, tags_col,
        content='', contentless_delete=1,
        tokenize='unicode61 remove_diacritics 2',
        prefix='3'
      );
      INSERT INTO ${table}(${table}, rank) VALUES ('rank', 'bm25(8.0, 5.0, 1.0, 0.0)');
      INSERT INTO ${table}(${table}, rank) VALUES ('secure-delete', 1);
    `);
    this.#run("INSERT OR IGNORE INTO screen_fts_shards(quarter, table_name) VALUES (?, ?)", quarter, table);
    this.#shards.add(quarter);
    return table;
  }

  #allocateEpisodeId(startMs: number): number {
    return allocateMillisecondSlot(
      startMs,
      (lo, hi) => this.#get<{ top: number | null }>("SELECT max(episode_id) AS top FROM screen_episode WHERE episode_id BETWEEN ? AND ?", lo, hi)!.top,
      (lo, hi) => this.#all<{ episode_id: number }>("SELECT episode_id FROM screen_episode WHERE episode_id BETWEEN ? AND ?", lo, hi).map((row) => row.episode_id),
    );
  }

  #key(machine: string, app: string, site: string, name: string): number {
    this.#run("INSERT OR IGNORE INTO screen_key(machine, app, site, name) VALUES (?, ?, ?, ?)", machine, app, site, name);
    return this.#get<{ id: number }>("SELECT id FROM screen_key WHERE machine = ? AND app = ? AND site = ? AND name = ?", machine, app, site, name)!.id;
  }

  #setPosition(position: unknown): void {
    this.#run("INSERT OR REPLACE INTO meta(name, value) VALUES ('position', ?)", JSON.stringify(position));
  }

  #write(body: () => void): void {
    try {
      this.db.transaction(body)();
    } catch (error) {
      this.#shards.clear();
      this.#shardsLoaded = false;
      throw error;
    }
  }

  #statement(sql: string): Database.Statement {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #run(sql: string, ...values: unknown[]): Database.RunResult {
    return this.#statement(sql).run(...values);
  }

  #get<T>(sql: string, ...values: unknown[]): T | undefined {
    return this.#statement(sql).get(...values) as T | undefined;
  }

  #all<T>(sql: string, ...values: unknown[]): T[] {
    return this.#statement(sql).all(...values) as T[];
  }
}

function findPrefixRun(lines: readonly MutableLine[], norm: string, flags: number, t: number): number {
  const typingBits = flags & LINE_FLAG_TYPING;
  if (typingBits === 0) return -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const prev = lines[i]!;
    if ((prev.flags & LINE_FLAG_TYPING) !== typingBits) continue;
    if (t < prev.first_seen_ms || t - prev.last_seen_ms > PREFIX_RUN_MS) continue;
    if (norm.length > prev.norm.length && norm.startsWith(prev.norm)) return i;
  }
  return -1;
}

export function screenV2Queue(folder: HomeFolder, file: string, waitMs?: number): MarkQueue {
  return {
    file,
    yields: true,
    rests: true,
    open: (mode) => (mode === "mark" ? ScreenV2Index.marking(folder, file) : ScreenV2Index.read(folder, file, waitMs)),
  };
}

export async function embedPassV2(index: ScreenV2Index, embedder: Embedder, may: () => boolean, signal?: AbortSignal): Promise<Embedded> {
  return embedPass(index, embedder, may, signal);
}

interface TouchedBucket {
  machine: string;
  day: string;
  bucket: number;
  first?: number;
  emptied: boolean;
}

async function* screenV2Run(env: HelperEnv, from: IndexCursor): AsyncGenerator<IndexCursor, ScreenV2Result, undefined> {
  const result: ScreenV2Result = {
    walked: 0,
    statements: 0,
    appended: 0,
    rebuilt: 0,
    held: 0,
    open: 0,
    closes_ms: null,
    queued: 0,
    compacted: 0,
    embedded: 0,
    dropped: 0,
    skipped: 0,
    waits: null,
    more: false,
  };
  const roles = screenRoles(env.registry.families);
  if (roles === undefined) return result;
  const began = performance.now();
  const late = () => performance.now() - began >= RUN_MS;
  const nowOf = (): number => (env as HelperEnv & { readonly now?: () => number }).now?.() ?? Date.now();
  const reads = `${SCREEN_V2_READS}/${env.settings.screen_cutover_ms}`;
  const days = env.settings.day;
  const look = env.db.view();
  let index: ScreenV2Index;
  let rereads: number;
  try {
    rereads = look.newestReread();
    const fits = (position: unknown, building: boolean): boolean => {
      const at = position as ScreenV2Position | null;
      if (at === null) return building;
      if (at.reads !== reads || at.reread > rereads) return false;
      if (at.seq === 0) return true;
      if (!building && from.seq === 0) return false;
      if (at.statement === null) return at.seq <= look.through;
      const stated = look.statementAt(at.seq);
      return stated !== undefined && statementName(stated) === at.statement;
    };
    const chosen = meaningModel(env.settings);
    index = ScreenV2Index.write(
      env.folder,
      screenV2FileOf(env.folder.root, env.machine),
      { days, meaning: chosen?.file ?? false, settings: meaningSettingsOf(chosen) },
      fits,
    );
  } finally {
    look.close();
  }
  try {
    const view = env.db.view();
    try {
      const source = new ViewScreenSource(view, roles, env.blobs, env.settings.screen_cutover_ms, days);
      const machines = frameSources(view, roles);
      const held = index.position() as ScreenV2Position | null;
      let at: ScreenV2Position = held ?? { seq: 0, statement: null, reread: rereads, reads };
      if (at.seq !== from.seq || at.reread !== from.reread) yield { seq: at.seq, reread: at.reread };
      const pending = new Map<string, TouchedBucket>();
      const touch = (machine: string, t: number, first: number | undefined, emptied: boolean) => {
        const day = civilDay(t, days);
        const bucket = bucketOf(t);
        const name = `${machine}\0${day}\0${bucket}`;
        const known = pending.get(name);
        if (known === undefined) {
          pending.set(name, { machine, day, bucket, ...(first === undefined ? {} : { first }), emptied });
        } else {
          if (first !== undefined && (known.first === undefined || first < known.first)) known.first = first;
          known.emptied ||= emptied;
        }
      };
      const statements = machines.size === 0 ? [][Symbol.iterator]() : view.statements(at.seq, { sources: [...machines.keys()], kinds: SCREEN_KINDS })[Symbol.iterator]();
      let scanned = at.seq;
      let rereadAt = at.reread;
      for (;;) {
        let count = 0;
        let last: Statement | undefined;
        while (count < CHUNK_STATEMENTS) {
          const next = statements.next();
          if (next.done === true) break;
          const statement: Statement = next.value;
          count++;
          last = statement;
          if (!FRAME_KINDS.includes(statement.kind)) continue;
          const t = frameStart(view, statement.source, statement.key);
          if (t !== undefined) touch(machines.get(statement.source)!, t, statement.seq, statement.version === GONE);
        }
        const again = view.rereads(rereadAt, CHUNK_STATEMENTS);
        for (const each of again) {
          if (!("record" in each)) continue;
          const machine = machines.get(each.record.source);
          if (machine === undefined || !FRAME_KINDS.includes(each.record.kind)) continue;
          const t = frameStart(view, each.record.source, each.record.key);
          if (t !== undefined) touch(machine, t, undefined, true);
        }
        const full = count >= CHUNK_STATEMENTS;
        scanned = full ? last!.seq : view.through;
        rereadAt = again.at(-1)?.seq ?? rereadAt;
        const now = nowOf();
        const segments: ScreenSegment[] = [];
        const emptied = new Set<string>();
        let hold = Number.POSITIVE_INFINITY;
        for (const [name, bucket] of pending) {
          const end = bucket.bucket + SEGMENT_MS;
          if (end + GRACE_MS > now && !frameAfter(view, machines, bucket.machine, end)) {
            if (bucket.first !== undefined) hold = Math.min(hold, bucket.first - 1);
            continue;
          }
          pending.delete(name);
          const segment = source.segment(bucket.machine, bucket.bucket, bucket.day);
          if (segment !== undefined) segments.push(segment);
          else if (bucket.emptied) emptied.add(`${bucket.machine}\0${bucket.day}`);
        }
        const seq = Math.min(scanned, hold);
        const stated = seq === 0 ? undefined : view.statementAt(seq);
        const position: ScreenV2Position = { seq, statement: stated === undefined ? null : statementName(stated), reread: rereadAt, reads };
        const moved = position.seq !== at.seq || position.reread !== at.reread;
        if (segments.length > 0 || emptied.size > 0 || moved) {
          const applied = index.apply(segments, source, position, emptied);
          result.appended += applied.appended;
          result.rebuilt += applied.rebuilt.length;
          result.held += applied.held;
          failpoint("screen-v2.indexed");
        }
        result.statements += count;
        result.open = pending.size;
        result.closes_ms = closesAt(pending.values(), now);
        if (moved) {
          at = position;
          yield { seq: position.seq, reread: position.reread };
        }
        if (!full && again.length < CHUNK_STATEMENTS) break;
        if (result.statements >= RUN_STATEMENTS || late()) {
          result.more = true;
          break;
        }
      }
      if (!result.more) {
        const openMachines = new Set([...pending.values()].map((bucket) => bucket.machine));
        index.closeIdle(nowOf() - EPISODE_GAP_MS, openMachines);
      }
    } finally {
      view.close();
    }
    if (!result.more && index.building) {
      const embeds = index.meaning;
      index.finish();
      result.more = embeds;
    } else if (!result.more && index.meaning) {
      const model = index.vectorModel()!;
      const embedder = openEmbedder({
        meaning: () => {
          const chosen = meaningModel(env.settings);
          return chosen === null ? null : { unit: chosen.unit, file: model };
        },
        drive: env.drive(),
      });
      Object.assign(result, await embedPassV2(index, embedder, () => !late(), env.signal));
      result.compacted = index.compact().length;
      result.queued = index.queueLength();
    }
    return result;
  } finally {
    index.close();
  }
}

export function screenV2State(folder: HomeFolder, standing: ScreenStanding | undefined, file: string, of: number): IndexState {
  const at = (standing?.position ?? null) as ScreenV2Position | null;
  const seq = at?.seq ?? 0;
  return { seq, behind: Math.max(0, of - seq), building: screenV2Building(folder, file, of), bytes: standing?.bytes ?? 0 };
}

export function screenV2Building(folder: HomeFolder, file: string, of: number, waitMs?: number): IndexState["building"] {
  const build = screenV2Progress(folder, file, waitMs);
  return build === undefined ? null : { done: build.read, of };
}

export const SCREEN_INDEX_V2: Index<ScreenV2Result> = {
  name: "screen-v2",
  fileOf: screenV2FileOf,
  take: screenV2Run,
  settled(result) {
    const { more, closes_ms, ...counts } = result;
    const worked = counts.walked > 0 || counts.statements > 0 || counts.appended > 0 || counts.rebuilt > 0 || counts.embedded > 0 || counts.skipped > 0 || counts.compacted > 0;
    return {
      more,
      again_in_ms: !more && counts.waits !== null && counts.queued > 0 ? EMBED_AGAIN_MS : null,
      again_at_ms: more ? null : closes_ms,
      counts: worked ? { ...counts } : null,
    };
  },
  unmarked: (folder, machine) => screenV2Queue(folder, screenV2FileOf(folder.root, machine)),
  state(folder, file, of) {
    try {
      return screenV2State(folder, screenV2Standing(folder, file), file, of);
    } catch {
      return null;
    }
  },
  build: (tx, now_ms) => tx.tables.cursors.reset("screen-v2", null, now_ms),
  forget(on, records) {
    const roles = screenRoles(on.families);
    if (roles === undefined) return;
    const db = openHome(on.folder, "read");
    try {
      const view = db.view();
      try {
        const stretches = erasedStretches(view, roles, records);
        if (stretches.length === 0) return;
        on.forgetMarks(erasedTexts(view, roles, on.blobs, on.settings.screen_cutover_ms, stretches, records));
        const source = new ViewScreenSource(withoutRecords(view, records), roles, on.blobs, on.settings.screen_cutover_ms, on.settings.day);
        on.kept.push(...ScreenV2Index.erase(on.folder, screenV2FileOf(on.folder.root, on.machine), stretches, source, on.forgetMarks, on.wait_ms));
      } finally {
        view.close();
      }
    } finally {
      db.close();
    }
  },
};

function frameStart(view: OpenView, source: string, key: string): number | undefined {
  const ref = { source, kind: "frame", key };
  const start = view.head(ref)?.start_ms;
  if (start !== undefined && start !== null) return start;
  for (const statement of view.history(ref).reverse()) {
    if (statement.version !== GONE) return view.version(statement.version).time?.start_ms ?? undefined;
  }
  return undefined;
}

function frameAfter(view: OpenView, machines: ReadonlyMap<string, string>, machine: string, endMs: number): boolean {
  for (const [source, copy] of machines) {
    if (copy !== machine) continue;
    for (const head of view.heads(source, "frame", { start_ms: endMs })) {
      if (head.start_ms !== null && head.start_ms >= endMs) return true;
    }
    for (const head of view.heads(source, "recorder", { start_ms: endMs })) {
      if ((head.end_ms ?? head.start_ms ?? Number.NEGATIVE_INFINITY) >= endMs) return true;
    }
  }
  return false;
}

function absent(error: unknown): boolean {
  if (isSqliteError(error) && (error.code === "SQLITE_CANTOPEN" || error.code === "SQLITE_NOTADB")) return true;
  return error instanceof TypeError && error.message.includes("directory does not exist");
}

function inodeOf(path: string): number | undefined {
  try {
    return statSync(path).ino;
  } catch {
    return undefined;
  }
}

function openWriter(folder: HomeFolder, path: string, waitMs: number): Database.Database | undefined {
  for (let tries = 0; tries < OPEN_TRIES; tries++) {
    const before = inodeOf(path);
    if (before === undefined) return undefined;
    let db: Database.Database;
    let format: string | undefined;
    try {
      db = folder.store(SCREEN_V2_STORE, path, { mustExist: true, timeout: waitMs, keepJournal: true });
    } catch (error) {
      if (absent(error)) return undefined;
      throw error;
    }
    try {
      format = db.transaction(() => (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meta'").get() === undefined ? undefined : metaOf(db, "format")))();
    } catch (error) {
      db.close();
      if (absent(error)) return undefined;
      throw error;
    }
    if (format === RETIRED || inodeOf(path) !== before) {
      db.close();
      continue;
    }
    try {
      db.pragma("journal_mode = WAL");
    } catch (error) {
      db.close();
      if (absent(error)) return undefined;
      throw error;
    }
    return db;
  }
  return undefined;
}

function outOfLog(db: Database.Database, path: string, retire: boolean): void {
  db.pragma("locking_mode = EXCLUSIVE");
  const until = Date.now() + BUSY_MS;
  for (;;) {
    try {
      if (db.pragma("journal_mode = MEMORY", { simple: true }) === "memory") break;
    } catch (error) {
      if (!(isSqliteError(error) && error.code === "SQLITE_BUSY") || Date.now() > until) throw error;
    }
    if (Date.now() > until) throw new Error(`${path} stayed in its log: another connection holds it`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  if (retire) {
    db.exec(`CREATE TABLE IF NOT EXISTS meta(name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID; INSERT OR REPLACE INTO meta(name, value) VALUES ('format', '${RETIRED}')`);
  } else {
    db.exec("UPDATE meta SET value = value WHERE name = 'format'");
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) rmSync(`${path}${suffix}`, { force: true });
}

function flushFolder(folder: string): void {
  const directory = openSync(folder, "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function fileBytes(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function treeBytes(folder: string): number {
  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true, recursive: true });
  } catch {
    return 0;
  }
  return entries.reduce((sum, entry) => sum + (entry.isFile() ? fileBytes(join(entry.parentPath, entry.name)) : 0), 0);
}

function sameAgainst(held: string | undefined, asked: Against): boolean {
  if (held === undefined) return false;
  const against = JSON.parse(held) as Against;
  return against.store === asked.store && (asked.model === null || against.model === asked.model);
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function meaningGeneration(folder: HomeFolder, path: string): string[] | undefined {
  const db = readScreenV2(folder, path);
  if (db === undefined) return undefined;
  try {
    const generation = metaOf(db, "generation");
    return generation === undefined || metaOf(db, "meaning") !== "true" ? [] : [generation];
  } finally {
    db.close();
  }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
