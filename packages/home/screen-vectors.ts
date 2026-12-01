import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import type Database from "better-sqlite3";
import { flush, offsetMinutes, VECTOR_SEGMENT, type GrowingKind, type HandedFolder, type HomeFolder, type OpenedFile } from "@lifestreamprotocol/core";
import { threadProgram } from "./programs.js";
import { checkDim, DIM, rowBytesOf, sketchBytesOf, sketchRowBytesOf } from "./screen-scan-wasm.js";

export const VECTOR_FILE: GrowingKind = { role: "vectors", segment: VECTOR_SEGMENT, grows: true };

export const CHUNK_ROWS = 16384;
export const DEFAULT_STAGE1_K = 1_000;

export interface VectorTables {
  readonly meta?: string;
  readonly files?: string;
  readonly vectors?: string;
  readonly queue?: string;
  readonly units?: string;
  readonly shardColumn?: string;
  readonly unitShardColumn?: string;
  readonly unitRowColumn?: string;
  readonly unitDayColumn?: string;
  readonly unitMsColumn?: string;
  readonly hashColumn?: string;
}

export interface VectorConfig {
  readonly dim?: number;
  readonly sketch?: boolean;
  readonly shardOf?: (ms: number) => string;
  readonly shardOfDay?: (day: string) => string;
  readonly tables?: VectorTables;
}

interface ResolvedTables {
  readonly meta: string;
  readonly files: string;
  readonly vectors: string;
  readonly queue: string;
  readonly units: string;
  readonly shardColumn: string;
  readonly unitShardColumn: string;
  readonly unitRowColumn: string;
  readonly unitDayColumn: string;
  readonly unitMsColumn: string | undefined;
  readonly hashColumn: string;
}

interface ResolvedConfig {
  readonly dim: number;
  readonly sketch: boolean;
  readonly shardOf: ((ms: number) => string) | undefined;
  readonly shardOfDay: ((day: string) => string) | undefined;
  readonly tables: ResolvedTables;
}

const IDENT = /^[a-zA-Z_][a-zA-Z0-9_]*$/u;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`invalid SQL identifier ${JSON.stringify(name)}`);
  return name;
}

function resolveConfig(config?: VectorConfig): ResolvedConfig {
  const dim = config?.dim ?? DIM;
  checkDim(dim);
  const t = config?.tables;
  return {
    dim,
    sketch: config?.sketch === true,
    shardOf: config?.shardOf,
    shardOfDay: config?.shardOfDay,
    tables: {
      meta: ident(t?.meta ?? "meta"),
      files: ident(t?.files ?? "screen_vector_file"),
      vectors: ident(t?.vectors ?? "screen_vector"),
      queue: ident(t?.queue ?? "screen_embed_queue"),
      units: ident(t?.units ?? "screen_unit"),
      shardColumn: ident(t?.shardColumn ?? "month"),
      unitShardColumn: ident(t?.unitShardColumn ?? "vmonth"),
      unitRowColumn: ident(t?.unitRowColumn ?? "vrow"),
      unitDayColumn: ident(t?.unitDayColumn ?? "day"),
      unitMsColumn: t?.unitMsColumn === undefined ? undefined : ident(t.unitMsColumn),
      hashColumn: ident(t?.hashColumn ?? "text_hash"),
    },
  };
}

function wallDateOf(ms: number, zone = "UTC"): Date {
  return new Date(ms + offsetMinutes(ms, zone) * 60_000);
}

export function yearShardOf(ms: number, zone = "UTC"): string {
  return String(wallDateOf(ms, zone).getUTCFullYear()).padStart(4, "0");
}

export function quarterShardOf(ms: number, zone = "UTC"): string {
  const date = wallDateOf(ms, zone);
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const quarter = Math.floor(date.getUTCMonth() / 3) + 1;
  return `${year}-q${quarter}`;
}

function dayToMs(day: string): number {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(day);
  if (parts === null) throw new Error(`invalid civil day ${JSON.stringify(day)}`);
  return Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
}

export function createVectorTables(db: Database.Database, config?: VectorConfig): void {
  const t = resolveConfig(config).tables;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${t.meta}(name TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${t.files}(model TEXT NOT NULL, ${t.shardColumn} TEXT NOT NULL, rows INTEGER NOT NULL, file INTEGER NOT NULL DEFAULT 0, named INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(model, ${t.shardColumn})) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS ${t.vectors}(id INTEGER PRIMARY KEY, model TEXT NOT NULL, ${t.shardColumn} TEXT NOT NULL, row INTEGER NOT NULL, ${t.hashColumn} TEXT NOT NULL, UNIQUE(model, ${t.hashColumn}), UNIQUE(model, ${t.shardColumn}, row));
  `);
}

export function vectorFileOf(vectors: string, model: string, month: string, file = 0, ext: "q8" | "b1" = "q8"): string {
  return join(vectors, model, file === 0 ? `${month}.${ext}` : `${month}.${file}.${ext}`);
}

export function sketchFileOf(vectors: string, model: string, month: string, file = 0): string {
  return vectorFileOf(vectors, model, month, file, "b1");
}

export const DEAD_SHARE = 0.25;

export function sliceAndNormalize(vector: Float32Array | readonly number[], dim: number): Float32Array {
  if (!Number.isInteger(dim) || dim <= 0 || dim > vector.length) {
    throw new Error(`cannot slice ${dim} dimensions from a vector of length ${vector.length}`);
  }
  const out = new Float32Array(dim);
  let squares = 0;
  for (let at = 0; at < dim; at++) {
    const value = vector[at]!;
    out[at] = value;
    squares += value * value;
  }
  if (squares === 0) return new Float32Array(dim);
  const inv = 1 / Math.sqrt(squares);
  for (let at = 0; at < dim; at++) out[at] = out[at]! * inv;
  return out;
}

export function packSketch(vector: Float32Array): Uint8Array {
  const out = new Uint8Array(sketchBytesOf(vector.length));
  for (let at = 0; at < vector.length; at++) {
    if (vector[at]! >= 0) out[at >> 3]! |= 1 << (at & 7);
  }
  return out;
}

function sketchRowOf(rowId: number, sketch: Uint8Array): Buffer {
  const row = Buffer.alloc(4 + sketch.length);
  row.writeUInt32LE(rowId >>> 0, 0);
  row.set(sketch, 4);
  return row;
}

export function quantize(vector: Float32Array): Buffer {
  const dim = vector.length;
  const rowBytes = rowBytesOf(dim);
  const row = Buffer.alloc(rowBytes);
  let largest = 0;
  for (const value of vector) largest = Math.max(largest, Math.abs(value));
  let squares = 0;
  for (let at = 0; at < dim; at++) {
    const value = largest === 0 ? 0 : Math.max(-127, Math.min(127, Math.round((vector[at]! / largest) * 127)));
    row.writeInt8(value, at);
    squares += value * value;
  }
  row.writeFloatLE(squares === 0 ? 0 : 1 / Math.sqrt(squares), dim);
  return row;
}

function flushDirectory(directory: string): void {
  try {
    flush(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export interface VectorAsked {
  readonly model: string;
  readonly generation: string;
}

export interface VectorReply {
  readonly textHash: string;
  readonly vector: Float32Array;
  readonly shard?: string;
  readonly atMs?: number;
}

export function landVectors(
  db: Database.Database,
  folder: HomeFolder,
  vectors: string,
  asked: VectorAsked,
  replies: readonly VectorReply[],
  settings?: string,
  config?: VectorConfig,
): { landed: number; dropped: number } {
  const cfg = resolveConfig(config);
  for (const reply of replies) {
    if (reply.vector.length !== cfg.dim) {
      throw new RangeError(`expected ${cfg.dim} vector dimensions, got ${reply.vector.length}`);
    }
  }
  const t = cfg.tables;
  const rowBytes = rowBytesOf(cfg.dim);
  const sketchRowBytes = sketchRowBytesOf(cfg.dim);
  const meta = db.prepare<[string], { value: string }>(`SELECT value FROM ${t.meta} WHERE name = ?`);
  const queued = db.prepare<[string], { one: number }>(`SELECT 1 AS one FROM ${t.queue} WHERE ${t.hashColumn} = ?`);
  const latestDay = t.unitMsColumn === undefined
    ? db.prepare<[string], { day: string | null }>(`SELECT max(${t.unitDayColumn}) AS day FROM ${t.units} WHERE ${t.hashColumn} = ?`)
    : undefined;
  const latestMs = t.unitMsColumn === undefined
    ? undefined
    : db.prepare<[string], { at: number | null }>(`SELECT max(${t.unitMsColumn}) AS at FROM ${t.units} WHERE ${t.hashColumn} = ?`);
  const fileRows = db.prepare<[string, string], { rows: number; file: number }>(
    `SELECT rows, file FROM ${t.files} WHERE model = ? AND ${t.shardColumn} = ?`,
  );
  const named = db.prepare(`INSERT INTO ${t.vectors}(model, ${t.shardColumn}, row, ${t.hashColumn}) VALUES (?, ?, ?, ?)`);
  const raised = db.prepare(
    `INSERT INTO ${t.files}(model, ${t.shardColumn}, rows, named) VALUES (?, ?, ?, ?) ON CONFLICT(model, ${t.shardColumn}) DO UPDATE SET rows = excluded.rows, named = named + excluded.named`,
  );
  const unqueued = db.prepare(`DELETE FROM ${t.queue} WHERE ${t.hashColumn} = ?`);
  const placed = db.prepare(`UPDATE ${t.units} SET ${t.unitShardColumn} = ?, ${t.unitRowColumn} = ? WHERE ${t.hashColumn} = ?`);
  const shardFor = (reply: VectorReply): string | undefined => {
    if (reply.shard !== undefined) return reply.shard;
    if (reply.atMs !== undefined && cfg.shardOf !== undefined) return cfg.shardOf(reply.atMs);
    if (latestMs !== undefined) {
      const at = latestMs.get(reply.textHash)?.at;
      if (at === null || at === undefined) return undefined;
      return cfg.shardOf === undefined ? yearShardOf(at) : cfg.shardOf(at);
    }
    const day = latestDay!.get(reply.textHash)?.day;
    if (day === null || day === undefined) return undefined;
    if (cfg.shardOfDay !== undefined) return cfg.shardOfDay(day);
    if (cfg.shardOf !== undefined) return cfg.shardOf(dayToMs(day));
    return day.slice(0, 7);
  };
  return db.transaction(() => {
    if (meta.get("vector_model")?.value !== asked.model || meta.get("generation")?.value !== asked.generation) return { landed: 0, dropped: replies.length };
    const stands = meta.get("meaning_settings")?.value;
    if (settings !== undefined && stands !== undefined && stands !== settings) return { landed: 0, dropped: replies.length };
    const shards = new Map<string, { textHash: string; row: Buffer; sketch?: Uint8Array }[]>();
    const seen = new Set<string>();
    for (const reply of replies) {
      if (seen.has(reply.textHash) || queued.get(reply.textHash) === undefined) continue;
      const shard = shardFor(reply);
      if (shard === undefined) continue;
      seen.add(reply.textHash);
      const rows = shards.get(shard) ?? [];
      rows.push({
        textHash: reply.textHash,
        row: quantize(reply.vector),
        ...(cfg.sketch ? { sketch: packSketch(reply.vector) } : {}),
      });
      shards.set(shard, rows);
    }
    for (const [shard, rows] of [...shards].sort(([a], [b]) => a.localeCompare(b))) {
      const held = fileRows.get(asked.model, shard);
      const from = held?.rows ?? 0;
      const fileNum = held?.file ?? 0;
      folder.file(VECTOR_FILE, vectorFileOf(vectors, asked.model, shard, fileNum, "q8")).append(
        Buffer.concat(rows.map((each) => each.row)),
        from * rowBytes,
      );
      if (cfg.sketch) {
        folder.file(VECTOR_FILE, vectorFileOf(vectors, asked.model, shard, fileNum, "b1")).append(
          Buffer.concat(rows.map((each, at) => sketchRowOf(from + at, each.sketch!))),
          from * sketchRowBytes,
        );
      }
      rows.forEach((each, at) => {
        named.run(asked.model, shard, from + at, each.textHash);
        placed.run(shard, from + at, each.textHash);
        unqueued.run(each.textHash);
      });
      raised.run(asked.model, shard, from + rows.length, rows.length);
    }
    return { landed: seen.size, dropped: replies.length - seen.size };
  }).immediate();
}

export function changeVectorModel(db: Database.Database, vectors: string, model: string | null, also: () => void = () => {}, config?: VectorConfig): void {
  const t = resolveConfig(config).tables;
  const current = db.prepare<[], { value: string }>(`SELECT value FROM ${t.meta} WHERE name = 'vector_model'`).get()?.value ?? null;
  if (current === model) return;
  const held = db.transaction(() => {
    const models = db.prepare<[], { model: string }>(`SELECT DISTINCT model FROM ${t.files}`).all().map((each) => each.model);
    db.prepare(`DELETE FROM ${t.vectors}`).run();
    db.prepare(`DELETE FROM ${t.files}`).run();
    if (model === null) db.prepare(`DELETE FROM ${t.meta} WHERE name = 'vector_model'`).run();
    else db.prepare(`INSERT INTO ${t.meta}(name, value) VALUES ('vector_model', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value`).run(model);
    also();
    return models;
  }).immediate();
  for (const each of new Set([...held, ...(current === null ? [] : [current])])) rmSync(join(vectors, each), { recursive: true, force: true });
}

export interface VectorFile {
  readonly month: string;
  readonly file: number;
  readonly path: string;
  readonly sketchPath?: string;
  readonly rows: number;
  readonly dead: number;
}

export function vectorFiles(db: Database.Database, vectors: string, model: string, config?: VectorConfig): VectorFile[] {
  const cfg = resolveConfig(config);
  const t = cfg.tables;
  return db.prepare<[string], { shard: string; rows: number; file: number; named: number }>(
    `SELECT ${t.shardColumn} AS shard, rows, file, named FROM ${t.files} WHERE model = ? AND rows > 0 ORDER BY ${t.shardColumn}`,
  ).all(model)
    .map((each) => ({
      month: each.shard,
      file: each.file,
      path: vectorFileOf(vectors, model, each.shard, each.file, "q8"),
      ...(cfg.sketch ? { sketchPath: vectorFileOf(vectors, model, each.shard, each.file, "b1") } : {}),
      rows: each.rows,
      dead: each.rows - each.named,
    }));
}

export interface VectorHit {
  readonly month: string;
  readonly file: number;
  readonly row: number;
  readonly score: number;
}

export function textsOf(db: Database.Database, model: string, hits: readonly VectorHit[], config?: VectorConfig): (VectorHit & { textHash: string })[] {
  const t = resolveConfig(config).tables;
  const at = db.prepare<[string, string, number, number], { text_hash: string }>(
    `SELECT v.${t.hashColumn} AS text_hash FROM ${t.vectors} v JOIN ${t.files} f ON f.model = v.model AND f.${t.shardColumn} = v.${t.shardColumn} WHERE v.model = ? AND v.${t.shardColumn} = ? AND v.row = ? AND f.file = ?`,
  );
  return hits.flatMap((hit) => {
    const text = at.get(model, hit.month, hit.row, hit.file);
    return text === undefined ? [] : [{ ...hit, textHash: text.text_hash }];
  });
}

export interface VectorScope {
  readonly files: readonly VectorFile[];
  readonly only?: readonly Uint8Array[];
  readonly extra: number;
}

export function scopeOf(db: Database.Database, vectors: string, model: string, days?: { from: string; to: string }, config?: VectorConfig): VectorScope {
  const cfg = resolveConfig(config);
  const t = cfg.tables;
  const files = vectorFiles(db, vectors, model, config);
  const span = db.prepare<[], { first: string | null; last: string | null }>(
    `SELECT (SELECT min(${t.unitDayColumn}) FROM ${t.units}) AS first, (SELECT max(${t.unitDayColumn}) FROM ${t.units}) AS last`,
  ).get();
  if (days === undefined || span?.first == null || (days.from <= span.first && days.to >= span.last!)) {
    return { files, extra: files.reduce((sum, each) => sum + each.dead, 0) };
  }
  const rowsOf = new Map(files.map((each) => [each.month, each.rows]));
  const eligible = new Map<string, Uint8Array>();
  const rows = db.prepare<[string, string], [string, number]>(
    `SELECT ${t.unitShardColumn}, ${t.unitRowColumn} FROM ${t.units} WHERE ${t.unitDayColumn} BETWEEN ? AND ? AND ${t.unitRowColumn} IS NOT NULL`,
  ).raw().iterate(days.from, days.to) as IterableIterator<[string, number]>;
  for (const [month, row] of rows) {
    const size = rowsOf.get(month);
    if (size === undefined || row >= size) continue;
    let bits = eligible.get(month);
    if (bits === undefined) eligible.set(month, bits = new Uint8Array(Math.ceil(size / 8)));
    bits[row >> 3]! |= 1 << (row & 7);
  }
  const kept = files.filter((each) => eligible.has(each.month));
  return { files: kept, only: kept.map((each) => eligible.get(each.month)!), extra: 0 };
}

export interface ScanOptions {
  readonly only?: readonly Uint8Array[];
  readonly sketch?: boolean;
  readonly stage1K?: number;
  readonly maxRows?: number;
  readonly minScore?: number;
}

export interface ScanResult {
  readonly hits: VectorHit[];
  readonly scannedRows: number;
  readonly capped: boolean;
  readonly oldestShard?: string;
}

export interface NearestResult {
  readonly hits: (VectorHit & { textHash: string })[];
  readonly scannedRows: number;
  readonly capped: boolean;
  readonly oldestShard?: string;
}

export interface VectorScanner {
  scan(files: readonly VectorFile[], ask: Float32Array, k: number, only?: readonly Uint8Array[]): Promise<VectorHit[]>;
  search(files: readonly VectorFile[], ask: Float32Array, k: number, options?: ScanOptions): Promise<ScanResult>;
  close(): Promise<void> | void;
}

export async function nearestSearch(
  db: Database.Database,
  scan: VectorScanner,
  model: string,
  scope: VectorScope,
  ask: Float32Array,
  k: number,
  config?: VectorConfig,
  options?: Omit<ScanOptions, "only">,
): Promise<NearestResult> {
  const result = await scan.search(scope.files, ask, k + scope.extra, {
    ...(scope.only === undefined ? {} : { only: scope.only }),
    ...(config?.sketch === true ? { sketch: true } : {}),
    ...options,
  });
  return {
    hits: textsOf(db, model, result.hits, config).slice(0, k),
    scannedRows: result.scannedRows,
    capped: result.capped,
    ...(result.oldestShard === undefined ? {} : { oldestShard: result.oldestShard }),
  };
}

export async function nearest(
  db: Database.Database,
  scan: VectorScanner,
  model: string,
  scope: VectorScope,
  ask: Float32Array,
  k: number,
  config?: VectorConfig,
  options?: Omit<ScanOptions, "only">,
): Promise<(VectorHit & { textHash: string })[]> {
  if (config?.sketch === true || options !== undefined) {
    return (await nearestSearch(db, scan, model, scope, ask, k, config, options)).hits;
  }
  return textsOf(db, model, await scan.scan(scope.files, ask, k + scope.extra, scope.only), config).slice(0, k);
}

export function compactVectors(db: Database.Database, folder: HomeFolder, vectors: string, model: string, share = DEAD_SHARE, config?: VectorConfig): string[] {
  const cfg = resolveConfig(config);
  const compacted: string[] = [];
  for (const each of vectorFiles(db, vectors, model, config)) {
    if (each.dead === 0 || each.dead <= each.rows * share) continue;
    compactMonth(db, folder, vectors, model, each, cfg);
    folder.file(VECTOR_FILE, each.path).remove();
    if (cfg.sketch) folder.file(VECTOR_FILE, each.sketchPath ?? vectorFileOf(vectors, model, each.month, each.file, "b1")).remove();
    compacted.push(each.month);
  }
  if (compacted.length > 0) flushDirectory(join(vectors, model));
  return compacted;
}

export function purgeVectors(db: Database.Database, folder: HomeFolder, vectors: string, model: string, config?: VectorConfig): string[] {
  const cfg = resolveConfig(config);
  const old: string[] = [];
  const purged = db.transaction(() => vectorFiles(db, vectors, model, config).filter((each) => each.dead > 0).map((each) => {
    compactMonth(db, folder, vectors, model, each, cfg);
    old.push(each.path);
    if (cfg.sketch) old.push(each.sketchPath ?? vectorFileOf(vectors, model, each.month, each.file, "b1"));
    return each.month;
  })).immediate();
  for (const path of old) folder.file(VECTOR_FILE, path).remove();
  if (old.length > 0) flushDirectory(join(vectors, model));
  sweepVectorFiles(db, folder, vectors, config);
  return purged;
}

function compactMonth(db: Database.Database, folder: HomeFolder, vectors: string, model: string, from: VectorFile, cfg: ResolvedConfig): void {
  const t = cfg.tables;
  const kept = db.prepare<[string, string], { id: number; row: number; text_hash: string }>(
    `SELECT id, row, ${t.hashColumn} AS text_hash FROM ${t.vectors} WHERE model = ? AND ${t.shardColumn} = ? ORDER BY row`,
  ).all(model, from.month);
  const next = from.file + 1;
  const rowBytes = rowBytesOf(cfg.dim);
  if (!cfg.sketch || kept.length > 0) {
    const source = openedVectors(folder, from.path);
    try {
      folder.file(VECTOR_FILE, vectorFileOf(vectors, model, from.month, next, "q8")).write(keptRows(source, from, kept, rowBytes));
    } finally {
      source.close();
    }
    if (cfg.sketch) {
      const sketchFrom = from.sketchPath ?? vectorFileOf(vectors, model, from.month, from.file, "b1");
      const sketchSource = openedVectors(folder, sketchFrom);
      try {
        folder.file(VECTOR_FILE, vectorFileOf(vectors, model, from.month, next, "b1")).write(
          keptSketchRows(sketchSource, sketchFrom, from.rows, kept, sketchRowBytesOf(cfg.dim)),
        );
      } finally {
        sketchSource.close();
      }
    }
  }
  const renumber = db.prepare(`UPDATE ${t.vectors} SET row = ? WHERE id = ?`);
  const replaced = db.prepare(`UPDATE ${t.units} SET ${t.unitRowColumn} = ? WHERE ${t.hashColumn} = ?`);
  db.transaction(() => {
    const now = db.prepare<[string, string], { rows: number; file: number }>(
      `SELECT rows, file FROM ${t.files} WHERE model = ? AND ${t.shardColumn} = ?`,
    ).get(model, from.month);
    if (now?.file !== from.file || now.rows !== from.rows) throw new Error(`the vectors of ${from.month} moved while they were compacted`);
    kept.forEach((each, at) => {
      renumber.run(at, each.id);
      replaced.run(at, each.text_hash);
    });
    db.prepare(`UPDATE ${t.files} SET file = ?, rows = ?, named = ? WHERE model = ? AND ${t.shardColumn} = ?`).run(next, kept.length, kept.length, model, from.month);
  }).immediate();
}

function* keptRows(source: OpenedFile, from: VectorFile, kept: readonly { row: number }[], rowBytes: number): Generator<Buffer> {
  const chunk = Buffer.alloc(CHUNK_ROWS * rowBytes);
  const out = Buffer.alloc(CHUNK_ROWS * rowBytes);
  let at = 0;
  for (let first = 0; first < from.rows && at < kept.length; first += CHUNK_ROWS) {
    const want = Math.min(CHUNK_ROWS, from.rows - first) * rowBytes;
    readRows(source, chunk.subarray(0, want), first * rowBytes, from.path, from.rows);
    let filled = 0;
    for (; at < kept.length && kept[at]!.row < first + CHUNK_ROWS; at++) {
      const offset = (kept[at]!.row - first) * rowBytes;
      chunk.copy(out, filled, offset, offset + rowBytes);
      filled += rowBytes;
    }
    yield out.subarray(0, filled);
  }
}

function* keptSketchRows(source: OpenedFile, path: string, totalRows: number, kept: readonly { row: number }[], rowBytes: number): Generator<Buffer> {
  const chunk = Buffer.alloc(CHUNK_ROWS * rowBytes);
  const out = Buffer.alloc(CHUNK_ROWS * rowBytes);
  let at = 0;
  for (let first = 0; first < totalRows && at < kept.length; first += CHUNK_ROWS) {
    const want = Math.min(CHUNK_ROWS, totalRows - first) * rowBytes;
    readRows(source, chunk.subarray(0, want), first * rowBytes, path, totalRows);
    let filled = 0;
    for (; at < kept.length && kept[at]!.row < first + CHUNK_ROWS; at++) {
      const offset = (kept[at]!.row - first) * rowBytes;
      chunk.copy(out, filled, offset, offset + rowBytes);
      out.writeUInt32LE(at >>> 0, filled);
      filled += rowBytes;
    }
    yield out.subarray(0, filled);
  }
}

export function openedVectors(folder: HomeFolder, path: string): OpenedFile {
  const opened = folder.file(VECTOR_FILE, path).opened();
  if (opened === undefined) throw Object.assign(new Error(`${path} is gone`), { code: "ENOENT" });
  return opened;
}

export function readRows(opened: OpenedFile, into: Buffer, at: number, path: string, rows: number): void {
  for (let got = 0; got < into.length;) {
    const read = opened.read(into.subarray(got), at + got);
    if (read === 0) throw Object.assign(new Error(`${path} ends before its row ${rows}`), { code: "ESHORT" });
    got += read;
  }
}

export function sweepVectorFiles(db: Database.Database, folder: HomeFolder, vectors: string, config?: VectorConfig): void {
  const cfg = resolveConfig(config);
  const t = cfg.tables;
  const rows = db.prepare<[], { model: string; shard: string; file: number; rows: number }>(
    `SELECT model, ${t.shardColumn} AS shard, file, rows FROM ${t.files}`,
  ).all();
  const read = new Set<string>();
  for (const each of rows) {
    if (cfg.sketch && each.rows <= 0) continue;
    read.add(vectorFileOf(vectors, each.model, each.shard, each.file, "q8"));
    if (cfg.sketch) read.add(vectorFileOf(vectors, each.model, each.shard, each.file, "b1"));
  }
  const current = db.prepare<[], { value: string }>(`SELECT value FROM ${t.meta} WHERE name = 'vector_model'`).get()?.value;
  let models;
  try {
    models = readdirSync(vectors, { withFileTypes: true });
  } catch {
    return;
  }
  let removedModel = false;
  for (const model of models) {
    const kept = join(vectors, model.name);
    if (!model.isDirectory() || model.name !== current) {
      rmSync(kept, { recursive: true, force: true });
      removedModel = true;
      continue;
    }
    let removed = false;
    for (const name of folder.names(kept)) {
      if (!read.has(join(kept, name))) {
        folder.file(VECTOR_FILE, join(kept, name)).remove();
        removed = true;
      }
    }
    if (removed) flushDirectory(kept);
  }
  if (removedModel) flushDirectory(vectors);
}

export interface Span {
  readonly file: number;
  readonly path: string;
  readonly sketchPath?: string;
  readonly from: number;
  readonly to: number;
  readonly only?: Uint8Array;
}

export interface RescoreTarget {
  readonly file: number;
  readonly path: string;
  readonly rows: Uint32Array;
}

export type ScanAsk =
  | {
    readonly id: number;
    readonly mode: "q8";
    readonly dim: number;
    readonly spans: readonly Span[];
    readonly query: Float32Array;
    readonly k: number;
    readonly minScore?: number;
  }
  | {
    readonly id: number;
    readonly mode: "b1";
    readonly dim: number;
    readonly spans: readonly Span[];
    readonly sketchQuery: Uint8Array;
    readonly k: number;
  }
  | {
    readonly id: number;
    readonly mode: "rescore";
    readonly dim: number;
    readonly targets: readonly RescoreTarget[];
    readonly query: Float32Array;
    readonly k: number;
    readonly minScore?: number;
  };

export interface Scanning {
  readonly chunk: number;
  readonly folder: HandedFolder;
}

export interface Answer {
  readonly id: number;
  readonly hits?: [number, number, number][];
  readonly error?: string;
  readonly code?: string;
}

export interface VectorPortRequest {
  readonly id: number;
  readonly files: readonly VectorFile[];
  readonly query: Float32Array;
  readonly k: number;
  readonly options?: ScanOptions;
}

export interface VectorPortReply {
  readonly id: number;
  readonly result?: ScanResult;
  readonly error?: string;
  readonly moved?: boolean;
}

export class ScanError extends Error {
  override name = "ScanError";

  constructor(message: string, readonly moved: boolean) {
    super(message);
  }
}

type Workers = { worker: Worker; waiting: Map<number, (answer: Answer) => void> }[];

const POPCNT = Uint8Array.from({ length: 256 }, (_, byte) => {
  let n = byte;
  let count = 0;
  while (n !== 0) {
    count += n & 1;
    n >>>= 1;
  }
  return count;
});

function anyBitIn(only: Uint8Array, from: number, to: number): boolean {
  for (let row = from; row < to;) {
    if ((row & 7) === 0 && to - row >= 8) {
      if (only[row >> 3] !== 0) return true;
      row += 8;
    } else {
      if ((only[row >> 3]! & (1 << (row & 7))) !== 0) return true;
      row++;
    }
  }
  return false;
}

function budgetSpans(
  files: readonly VectorFile[],
  only?: readonly Uint8Array[],
  maxRows?: number,
): { spans: Span[]; scannedRows: number; capped: boolean; oldestShard?: string } {
  const limit = maxRows === undefined ? Infinity : Math.max(0, Math.floor(maxRows));
  const order = files.map((_, at) => at).sort((a, b) => files[b]!.month.localeCompare(files[a]!.month) || b - a);
  const spans: Span[] = [];
  let scannedRows = 0;
  let capped = false;
  let oldestShard: string | undefined;
  for (const file of order) {
    const each = files[file]!;
    if (each.rows <= 0) continue;
    const sketch = each.sketchPath === undefined ? {} : { sketchPath: each.sketchPath };
    if (only === undefined) {
      if (scannedRows >= limit) {
        capped = true;
        break;
      }
      const take = Math.min(each.rows, limit - scannedRows);
      if (take > 0) {
        spans.push({ file, path: each.path, ...sketch, from: each.rows - take, to: each.rows });
        oldestShard = oldestShard === undefined || each.month < oldestShard ? each.month : oldestShard;
        scannedRows += take;
      }
      if (take < each.rows) {
        capped = true;
        break;
      }
      continue;
    }
    const bits = only[file]!;
    if (scannedRows >= limit) {
      if (anyBitIn(bits, 0, each.rows)) {
        capped = true;
        break;
      }
      continue;
    }
    let firstTaken = each.rows;
    for (let row = each.rows - 1; row >= 0;) {
      if ((row & 7) === 7 && row >= 7) {
        const byte = bits[row >> 3]!;
        const count = POPCNT[byte]!;
        if (count === 0) {
          row -= 8;
          continue;
        }
        if (scannedRows + count <= limit) {
          scannedRows += count;
          firstTaken = row - 7;
          row -= 8;
          continue;
        }
      }
      if ((bits[row >> 3]! & (1 << (row & 7))) !== 0) {
        if (scannedRows === limit) {
          capped = true;
          break;
        }
        scannedRows++;
        firstTaken = row;
      }
      row--;
    }
    if (firstTaken < each.rows) {
      spans.push({ file, path: each.path, ...sketch, from: firstTaken, to: each.rows, only: bits });
      oldestShard = oldestShard === undefined || each.month < oldestShard ? each.month : oldestShard;
    }
    if (capped) break;
  }
  return { spans, scannedRows, capped, ...(oldestShard === undefined ? {} : { oldestShard }) };
}

function splitSpans(spans: readonly Span[], parts: number): Span[][] {
  const total = spans.reduce((sum, each) => sum + (each.to - each.from), 0);
  const out: Span[][] = Array.from({ length: parts }, () => []);
  if (total === 0) return out;
  let part = 0;
  let left = Math.ceil(total / parts);
  for (const span of spans) {
    let from = span.from;
    while (from < span.to) {
      const to = Math.min(span.to, from + left);
      out[part]!.push({
        file: span.file,
        path: span.path,
        ...(span.sketchPath === undefined ? {} : { sketchPath: span.sketchPath }),
        from,
        to,
        ...(span.only === undefined ? {} : { only: span.only }),
      });
      left -= to - from;
      from = to;
      if (left === 0 && part < parts - 1) {
        part++;
        left = part === parts - 1 ? Infinity : Math.ceil(total / parts);
      }
    }
  }
  return out;
}

function splitTargets(files: readonly VectorFile[], candidates: readonly [number, number, number][], parts: number): RescoreTarget[][] {
  const byFile = new Map<number, number[]>();
  for (const [, file, row] of candidates) {
    const list = byFile.get(file);
    if (list === undefined) byFile.set(file, [row]);
    else list.push(row);
  }
  const ordered = [...byFile.entries()].sort(([a], [b]) => a - b).map(([file, list]) => {
    list.sort((a, b) => a - b);
    return { file, path: files[file]!.path, rows: Uint32Array.from(list) };
  });
  const total = candidates.length;
  const out: RescoreTarget[][] = Array.from({ length: parts }, () => []);
  if (total === 0) return out;
  let part = 0;
  let left = Math.ceil(total / parts);
  for (const target of ordered) {
    let offset = 0;
    while (offset < target.rows.length) {
      const take = Math.min(target.rows.length - offset, left);
      out[part]!.push({ file: target.file, path: target.path, rows: target.rows.subarray(offset, offset + take) });
      left -= take;
      offset += take;
      if (left === 0 && part < parts - 1) {
        part++;
        left = part === parts - 1 ? Infinity : Math.ceil(total / parts);
      }
    }
  }
  return out;
}

export class VectorScan implements VectorScanner {
  #workers: Workers | null = null;
  #ports = new Set<MessagePort>();
  #next = 0;

  constructor(private readonly folder: HomeFolder) {}

  get root(): string {
    return this.folder.root;
  }

  async scan(files: readonly VectorFile[], ask: Float32Array, k: number, only?: readonly Uint8Array[]): Promise<VectorHit[]> {
    return (await this.search(files, ask, k, only === undefined ? undefined : { only })).hits;
  }

  async search(files: readonly VectorFile[], ask: Float32Array, k: number, options?: ScanOptions): Promise<ScanResult> {
    const dim = ask.length;
    checkDim(dim);
    if (k < 1 || files.length === 0) return { hits: [], scannedRows: 0, capped: false };
    const { spans, scannedRows, capped, oldestShard } = budgetSpans(files, options?.only, options?.maxRows);
    const shardMeta = oldestShard === undefined ? {} : { oldestShard };
    if (spans.length === 0) return { hits: [], scannedRows, capped, ...shardMeta };
    const workers = this.#start();
    const useSketch = options?.sketch === true && spans.every((each) => each.sketchPath !== undefined);
    const halves = splitSpans(spans, workers.length);
    if (!useSketch) {
      const answers = await this.#ask(workers, (at) => ({
        id: this.#next++,
        mode: "q8",
        dim,
        spans: halves[at]!,
        query: ask,
        k,
        ...(options?.minScore === undefined ? {} : { minScore: options.minScore }),
      }));
      return { hits: this.#finish(files, answers, k), scannedRows, capped, ...shardMeta };
    }
    const stage1K = Math.max(k, options?.stage1K ?? DEFAULT_STAGE1_K);
    const sketchQuery = packSketch(ask);
    const stage1 = await this.#ask(workers, (at) => ({
      id: this.#next++,
      mode: "b1",
      dim,
      spans: halves[at]!,
      sketchQuery,
      k: stage1K,
    }));
    const candidates = stage1.flatMap((each) => each.hits!)
      .sort((a, b) => b[0] - a[0] || a[1] - b[1] || a[2] - b[2])
      .slice(0, stage1K);
    if (candidates.length === 0) return { hits: [], scannedRows, capped, ...shardMeta };
    const groups = splitTargets(files, candidates, workers.length);
    const stage2 = await this.#ask(workers, (at) => ({
      id: this.#next++,
      mode: "rescore",
      dim,
      targets: groups[at]!,
      query: ask,
      k,
      ...(options?.minScore === undefined ? {} : { minScore: options.minScore }),
    }));
    return { hits: this.#finish(files, stage2, k), scannedRows, capped, ...shardMeta };
  }

  port(): MessagePort {
    const { port1, port2 } = new MessageChannel();
    this.#ports.add(port1);
    port1.on("message", (request: VectorPortRequest) => {
      void this.search(request.files, request.query, request.k, request.options).then(
        (result) => {
          if (this.#ports.has(port1)) port1.postMessage({ id: request.id, result } satisfies VectorPortReply);
        },
        (error: unknown) => {
          if (this.#ports.has(port1)) {
            port1.postMessage({
              id: request.id,
              error: (error as Error).message,
              moved: error instanceof ScanError ? error.moved : false,
            } satisfies VectorPortReply);
          }
        },
      );
    });
    port1.on("close", () => this.#ports.delete(port1));
    port1.unref();
    return port2;
  }

  async close(): Promise<void> {
    for (const port of this.#ports) port.close();
    this.#ports.clear();
    const workers = this.#workers ?? [];
    this.#workers = null;
    await Promise.all(workers.map((each) => each.worker.terminate()));
  }

  async #ask(workers: Workers, make: (at: number) => ScanAsk): Promise<Answer[]> {
    if (this.#workers !== workers) {
      throw new ScanError("the meaning scan failed: its worker ended", false);
    }
    const answers = await Promise.all(workers.map((each, at) => {
      const request = make(at);
      return new Promise<Answer>((resolve) => {
        each.waiting.set(request.id, resolve);
        each.worker.postMessage(request);
      });
    }));
    const failed = answers.find((each) => each.error !== undefined);
    if (failed !== undefined) throw new ScanError(`the meaning scan failed: ${failed.error}`, failed.code === "ENOENT" || failed.code === "ESHORT");
    return answers;
  }

  #finish(files: readonly VectorFile[], answers: readonly Answer[], k: number): VectorHit[] {
    return answers.flatMap((each) => each.hits!)
      .map(([score, file, row]) => ({ month: files[file]!.month, file: files[file]!.file, row, score }))
      .sort((a, b) => b.score - a.score || a.month.localeCompare(b.month) || a.row - b.row)
      .slice(0, k);
  }

  #start(): Workers {
    if (this.#workers !== null) return this.#workers;
    const scanning: Scanning = { chunk: CHUNK_ROWS, folder: this.folder.handOver(["files"]) };
    const program = threadProgram("scanner");
    const workers = [0, 1].map(() => {
      const worker = new Worker(program.url, { workerData: scanning, ...(program.execArgv === undefined ? {} : { execArgv: program.execArgv }) });
      worker.unref();
      const waiting = new Map<number, (answer: Answer) => void>();
      worker.on("message", (answer: Answer) => {
        waiting.get(answer.id)?.(answer);
        waiting.delete(answer.id);
      });
      const fail = (message: string) => {
        if (this.#workers === workers) this.#workers = null;
        for (const [id, resolve] of waiting) resolve({ id, error: message });
        waiting.clear();
      };
      worker.on("error", (error) => fail(error.message));
      worker.on("exit", () => fail("its worker ended"));
      return { worker, waiting };
    });
    this.#workers = workers;
    return workers;
  }
}

export function openVectorPort(port: MessagePort): VectorScanner {
  let next = 0;
  let closed = false;
  const waiting = new Map<number, { resolve(result: ScanResult): void; reject(error: Error): void }>();
  const failAll = (message: string) => {
    closed = true;
    for (const pending of waiting.values()) pending.reject(new ScanError(message, false));
    waiting.clear();
  };
  port.on("message", (reply: VectorPortReply) => {
    const pending = waiting.get(reply.id);
    if (pending === undefined) return;
    waiting.delete(reply.id);
    if (waiting.size === 0) port.unref();
    if (reply.error !== undefined) pending.reject(new ScanError(reply.error, reply.moved === true));
    else pending.resolve(reply.result!);
  });
  port.on("close", () => failAll("the vector scan port closed"));
  port.unref();
  const search = (files: readonly VectorFile[], ask: Float32Array, k: number, options?: ScanOptions): Promise<ScanResult> => {
    if (closed) return Promise.reject(new ScanError("the vector scan port closed", false));
    const id = next++;
    return new Promise<ScanResult>((resolve, reject) => {
      if (waiting.size === 0) port.ref();
      waiting.set(id, { resolve, reject });
      port.postMessage({ id, files, query: ask, k, ...(options === undefined ? {} : { options }) } satisfies VectorPortRequest);
    });
  };
  return {
    scan: async (files, ask, k, only) => (await search(files, ask, k, only === undefined ? undefined : { only })).hits,
    search,
    close() {
      failAll("the vector scan port closed");
      port.close();
    },
  };
}
