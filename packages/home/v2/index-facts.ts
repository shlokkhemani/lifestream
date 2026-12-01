import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { accountOf, dayBounds, handleId, handleOf, type DaySettings, type RecordRef } from "@lifestreamprotocol/core";
import { digitsOf, handleOfId, minorUnitsOf, type DayFileFact } from "@lifestreamprotocol/families";
import { slotMs, tagWord } from "../search-scan.js";
import { STRUCTURE_KEYS } from "../search-words.js";
import type { Work } from "../work.js";
import { COLLECTION_CATALOG, type V2Collection } from "./contract.js";
import { allocateMillisecondSlot } from "./embed-pass.js";
import { foldText, indexCodeVariants, tokenizeWords } from "./tokens.js";

export const ALL_TAG = "zall";
export const MAX_CHAIN_ORDINAL = 999;
export const TALLY_MONTH_COLLECTIONS: ReadonlySet<string> = new Set(["messages", "mails", "plays", "screen_time"]);

const VALID_YEAR = /^\d{4}$/u;
const FACT_SQL_MEASURE_COUNT = 6;

const collectionMeasuresEntries = (Object.keys(COLLECTION_CATALOG) as V2Collection[]).map(
  (name) => [name, Object.keys(COLLECTION_CATALOG[name].measures)] as const,
);
export const COLLECTION_MEASURES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(collectionMeasuresEntries);

export function measureSlotOf(of: string, measure: string): number {
  const list = COLLECTION_MEASURES[of];
  if (list === undefined) return -1;
  return list.indexOf(measure);
}

export function isCurrencyMeasure(of: string, measure: string): boolean {
  const entry = COLLECTION_CATALOG[of as V2Collection];
  return entry?.measures[measure]?.minorUnits === true;
}

export function partitionKeyOf(of: string): "currency" | "instrument" | null {
  if (of === "payments") return "currency";
  if (of === "days") return "instrument";
  return null;
}

function sha256Hex12(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

export function canonicalHandle(raw: string): string {
  const trimmed = raw.trim();
  const parsed = handleOfId(trimmed) ?? handleOf(trimmed);
  return parsed === null ? trimmed.toLowerCase() : handleId(parsed);
}

export function familyTagV2(family: string): string {
  return `zfm${tagWord(family)}`;
}

export function collectionTagV2(of: string): string {
  return `zof${tagWord(of)}`;
}

export function sourceTagV2(source: string): string {
  return `zss${sha256Hex12(source)}`;
}

export function threadTagV2(threadKey: string): string {
  return `ztt${sha256Hex12(threadKey)}`;
}

export function handleTagV2(handle: string): string {
  return `zhh${sha256Hex12(canonicalHandle(handle))}`;
}

export function yearOfDay(day: string): string {
  const head = day.slice(0, 4);
  return VALID_YEAR.test(head) ? head : "0000";
}

export function factFtsTableName(year: string): string {
  if (!VALID_YEAR.test(year)) throw new Error(`invalid fact_fts year ${JSON.stringify(year)}`);
  return `fact_fts_${year}`;
}

export function ensureFactFtsShard(db: Database.Database, year: string): string {
  const table = factFtsTableName(year);
  const exists = db.prepare("SELECT 1 FROM fts_shards WHERE kind = 'fact' AND year = ?").pluck().get(year);
  if (exists !== undefined) return table;
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING fts5(
      body_col, tags_col,
      content='', contentless_delete=1,
      tokenize='unicode61 remove_diacritics 2',
      prefix='3'
    );
    INSERT INTO ${table}(${table}, rank) VALUES ('secure-delete', 1);
  `);
  db.prepare("INSERT OR IGNORE INTO fts_shards (kind, year) VALUES ('fact', ?)").run(year);
  return table;
}

export function factSortKey(timeMs: number, chainOrdinal = 0): number {
  const ordinal = Math.max(0, Math.min(MAX_CHAIN_ORDINAL, Math.floor(chainOrdinal)));
  return slotMs(timeMs) + ordinal;
}

export function minorUnitsBigInt(decimal: string, currency: string | undefined, factId: string): bigint {
  if (currency === undefined) throw new Error(`fact ${factId} states an amount with no currency`);
  const checked = minorUnitsOf(decimal, currency);
  if (typeof checked === "number") return BigInt(checked);
  if (!checked.includes("past what is held exactly")) throw new Error(`fact ${factId} states an amount ${checked}`);
  const digits = digitsOf(currency);
  if (digits === undefined) throw new Error(`fact ${factId} states an amount ${checked}`);
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(decimal);
  if (match === null) throw new Error(`fact ${factId} states an amount ${checked}`);
  const places = match[3] ?? "";
  const raw = BigInt(`${match[2]}${places.slice(0, digits).padEnd(digits, "0")}`);
  return match[1] === "-" ? -raw : raw;
}

function numberToDecimalString(value: number): string {
  if (!Number.isFinite(value)) throw new Error(`${value} is not a finite decimal`);
  const raw = String(value);
  if (!/[eE]/u.test(raw)) return raw;
  const match = /^(-?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/u.exec(raw);
  if (match === null) throw new Error(`${value} is not a valid decimal`);
  const sign = match[1]!;
  const whole = match[2]!;
  const frac = match[3] ?? "";
  const exp = Number(match[4]!);
  const digits = whole + frac;
  const point = whole.length + exp;
  if (point <= 0) return `${sign}0.${"0".repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${"0".repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

export function minorBound(value: string | number, currency: string, toward: "ceil" | "floor" = "floor"): bigint {
  const digits = digitsOf(currency);
  if (digits === undefined) throw new Error(`unknown currency ${JSON.stringify(currency)}`);
  const written = typeof value === "number" ? numberToDecimalString(value) : value.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/u.exec(written);
  if (match === null) throw new Error(`${JSON.stringify(written)} is not a valid decimal`);
  const negative = match[1] === "-";
  const whole = match[2]!;
  const fraction = match[3] ?? "";
  let magnitude = BigInt(`${whole}${fraction.slice(0, digits).padEnd(digits, "0")}`);
  if (/[1-9]/u.test(fraction.slice(digits)) && (toward === "ceil") !== negative) {
    magnitude += 1n;
  }
  return negative ? (magnitude === 0n ? 0n : -magnitude) : magnitude;
}

export function formatMinorUnits(minor: bigint, currency: string): string {
  const digits = digitsOf(currency) ?? 2;
  const neg = minor < 0n;
  const abs = neg ? -minor : minor;
  if (digits === 0) return `${neg ? "-" : ""}${abs.toString()}`;
  const str = abs.toString().padStart(digits + 1, "0");
  return `${neg ? "-" : ""}${str.slice(0, -digits)}.${str.slice(-digits)}`;
}

export const FACTS_V2_SCHEMA = `
CREATE TABLE IF NOT EXISTS fact (
  sort_key INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  of TEXT NOT NULL,
  combo INTEGER NOT NULL,
  crew INTEGER NOT NULL,
  day TEXT NOT NULL,
  time_ms INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  date_only INTEGER NOT NULL,
  source TEXT NOT NULL,
  record TEXT,
  unit TEXT NOT NULL,
  item TEXT,
  accounts TEXT,
  m0 ANY,
  m1 ANY,
  m2 ANY,
  m3 ANY,
  m4 ANY,
  m5 ANY
) STRICT;
CREATE INDEX IF NOT EXISTS fact_of ON fact(of, time_ms, sort_key, combo, crew, source, accounts, date_only, day, start_ms, end_ms, m0, m1, m2, m3, m4, m5);
CREATE INDEX IF NOT EXISTS fact_day ON fact(day, of);
CREATE INDEX IF NOT EXISTS fact_combo ON fact(combo, time_ms, sort_key);
CREATE INDEX IF NOT EXISTS fact_crew ON fact(crew, of, time_ms, sort_key);
CREATE INDEX IF NOT EXISTS fact_record ON fact(record) WHERE record IS NOT NULL;

CREATE TABLE IF NOT EXISTS fact_rival (
  id TEXT NOT NULL,
  day TEXT NOT NULL,
  claim TEXT NOT NULL,
  PRIMARY KEY (id, day)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS fact_rival_day ON fact_rival(day);

CREATE TABLE IF NOT EXISTS fact_kv (
  id INTEGER PRIMARY KEY,
  of TEXT NOT NULL,
  key TEXT NOT NULL,
  val TEXT NOT NULL,
  folded_val TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  detail INTEGER NOT NULL DEFAULT 0,
  UNIQUE(of, key, val)
) STRICT;
CREATE INDEX IF NOT EXISTS fact_kv_exact ON fact_kv(of, key, folded_val);

CREATE TABLE IF NOT EXISTS fact_kv_token (
  of TEXT NOT NULL,
  key TEXT NOT NULL,
  token TEXT NOT NULL,
  kv_id INTEGER NOT NULL,
  PRIMARY KEY (of, key, token, kv_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS combos (
  id INTEGER PRIMARY KEY,
  of TEXT NOT NULL,
  keys TEXT NOT NULL,
  UNIQUE(of, keys)
) STRICT;

CREATE TABLE IF NOT EXISTS combo_keys (
  of TEXT NOT NULL,
  key TEXT NOT NULL,
  kv_id INTEGER NOT NULL,
  combo INTEGER NOT NULL,
  PRIMARY KEY (of, key, kv_id, combo)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS crews (
  id INTEGER PRIMARY KEY,
  handles TEXT NOT NULL UNIQUE,
  n INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE IF NOT EXISTS crew_members (
  handle TEXT NOT NULL,
  crew INTEGER NOT NULL,
  PRIMARY KEY (handle, crew)
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS day_total (
  of TEXT NOT NULL,
  day TEXT NOT NULL,
  partition TEXT NOT NULL,
  source TEXT NOT NULL,
  accounts TEXT NOT NULL,
  n INTEGER NOT NULL,
  t INTEGER NOT NULL,
  u INTEGER NOT NULL,
  m0_n INTEGER NOT NULL DEFAULT 0, m0_sum ANY,
  m1_n INTEGER NOT NULL DEFAULT 0, m1_sum ANY,
  m2_n INTEGER NOT NULL DEFAULT 0, m2_sum ANY,
  m3_n INTEGER NOT NULL DEFAULT 0, m3_sum ANY,
  m4_n INTEGER NOT NULL DEFAULT 0, m4_sum ANY,
  m5_n INTEGER NOT NULL DEFAULT 0, m5_sum ANY,
  PRIMARY KEY (of, day, partition, source, accounts)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS day_total_day ON day_total(day);

CREATE TABLE IF NOT EXISTS tally_month (
  of TEXT NOT NULL,
  month TEXT NOT NULL,
  combo INTEGER NOT NULL,
  crew INTEGER NOT NULL,
  source TEXT NOT NULL,
  accounts TEXT NOT NULL,
  n INTEGER NOT NULL,
  t INTEGER NOT NULL,
  u INTEGER NOT NULL,
  m0_n INTEGER NOT NULL DEFAULT 0, m0_sum ANY,
  m1_n INTEGER NOT NULL DEFAULT 0, m1_sum ANY,
  PRIMARY KEY (of, month, combo, crew, source, accounts)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS tally_month_combo ON tally_month(of, combo, month, crew, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum);
CREATE INDEX IF NOT EXISTS tally_month_crew ON tally_month(of, crew, month, combo, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum);
CREATE INDEX IF NOT EXISTS tally_month_day ON tally_month(month, of);

CREATE TABLE IF NOT EXISTS unmarked_values (
  n INTEGER PRIMARY KEY AUTOINCREMENT,
  kv_id INTEGER NOT NULL UNIQUE
) STRICT;
`;

export const FACTS_V2_FORMAT = createHash("sha256").update(FACTS_V2_SCHEMA).digest("hex").slice(0, 16);

export type MeasureValue = number | bigint | null;

export interface StoredClaimV2 {
  readonly of: string;
  readonly time_ms: number;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly date_only: 0 | 1;
  readonly chain_ordinal: number;
  readonly unit: string;
  readonly record: string | null;
  readonly item: string | null;
  readonly source: string | null;
  readonly accounts: readonly string[] | null;
  readonly keys: readonly [string, string][];
  readonly who: readonly string[];
  readonly measures: readonly [string, number | string][];
  readonly text: string;
}

interface ExistingFactRow {
  sort_key: number;
  id: string;
  of: string;
  combo: number;
  crew: number;
  day: string;
  time_ms: number;
  start_ms: number;
  end_ms: number;
  date_only: number;
  source: string;
  record: string | null;
  unit: string;
  item: string | null;
  accounts: string | null;
  m0: number | bigint | null;
  m1: number | bigint | null;
  m2: number | bigint | null;
  m3: number | bigint | null;
  m4: number | bigint | null;
  m5: number | bigint | null;
}

export function comboPairs(keys: string): [string, number][] {
  if (keys === "") return [];
  return keys.split("\x1e").map((pair) => {
    const cut = pair.indexOf("\x1f");
    return [pair.slice(0, cut), Number(pair.slice(cut + 1))];
  });
}

function encodeComboPairs(pairs: readonly [string, number][]): string {
  return [...pairs]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, kvId]) => `${key}\x1f${kvId}`)
    .join("\x1e");
}

function refKey(record: RecordRef): string {
  return `${record.source}\0${record.kind}\0${record.key}`;
}

export function factAccountsOf(stated: string | null, record: string | null): string {
  if (stated !== null) return stated;
  if (record === null) return "";
  const nul = record.indexOf("\0");
  return nul < 0 ? "" : accountOf(record.slice(0, nul));
}

function claimsDay(fact: DayFileFact, window: { start_ms: number; end_ms: number }): boolean {
  return fact.date_only === true || (fact.time_ms >= window.start_ms && fact.time_ms < window.end_ms);
}

function outdates(day: string, stamp: number, held: { day: string; mtime_us: number | null }): boolean {
  return held.mtime_us === null || stamp > held.mtime_us || (stamp === held.mtime_us && day > held.day);
}

function measureSlotsFromClaim(id: string, of: string, keys: readonly [string, string][], measures: readonly [string, number | string][]): [MeasureValue, MeasureValue, MeasureValue, MeasureValue, MeasureValue, MeasureValue] {
  const slots: [MeasureValue, MeasureValue, MeasureValue, MeasureValue, MeasureValue, MeasureValue] = [null, null, null, null, null, null];
  const currency = keys.find(([key]) => key === "currency")?.[1];
  for (const [name, raw] of measures) {
    const idx = measureSlotOf(of, name);
    if (idx < 0 || idx >= FACT_SQL_MEASURE_COUNT) continue;
    if (isCurrencyMeasure(of, name)) {
      if (typeof raw === "string") slots[idx] = minorUnitsBigInt(raw, currency, id);
      else slots[idx] = BigInt(Math.trunc(raw));
    } else {
      slots[idx] = typeof raw === "string" ? Number(raw) : raw;
    }
  }
  return slots;
}

function measuresFromSlots(of: string, row: ExistingFactRow, currency?: string): [string, number | string][] {
  const names = COLLECTION_MEASURES[of] ?? [];
  const rawSlots: (number | bigint | null)[] = [row.m0, row.m1, row.m2, row.m3, row.m4, row.m5];
  const out: [string, number | string][] = [];
  for (let i = 0; i < names.length && i < FACT_SQL_MEASURE_COUNT; i++) {
    const val = rawSlots[i];
    if (val === null || val === undefined) continue;
    const name = names[i]!;
    if (isCurrencyMeasure(of, name)) {
      const minor = typeof val === "bigint" ? val : BigInt(Math.trunc(val));
      out.push([name, currency !== undefined ? formatMinorUnits(minor, currency) : minor.toString()]);
    } else {
      out.push([name, typeof val === "bigint" ? Number(val) : val]);
    }
  }
  return out;
}

function buildFactFtsRow(claim: StoredClaimV2): { body: string; tags: string } | null {
  if (claim.of === "messages") return null;
  const parts: string[] = [];
  for (const [, val] of claim.keys) {
    if (val.trim() !== "") parts.push(val);
  }
  if (claim.text.trim() !== "") parts.push(claim.text);
  const rawBody = parts.join(" ").trim();
  if (rawBody === "") return null;
  const variants = indexCodeVariants(rawBody);
  const body = variants === "" ? rawBody : `${rawBody} ${variants}`;
  const tags = new Set<string>([collectionTagV2(claim.of), ALL_TAG]);
  if (claim.source !== null && claim.source !== "") tags.add(sourceTagV2(claim.source));
  for (const handle of claim.who) {
    if (handle.trim() !== "") tags.add(handleTagV2(handle));
  }
  return { body, tags: [...tags].join(" ") };
}

function claimFromDayFact(
  fact: DayFileFact,
  day: string,
  clock: DaySettings,
  chainOrdinal: number,
  atomTexts: ReadonlyMap<number, string>,
): StoredClaimV2 {
  const dated = fact.date_only === true ? dayBounds(day, clock) : undefined;
  const lineTexts = fact.lines.map((n) => atomTexts.get(n) ?? "").filter((t) => t !== "");
  const keys = Object.entries(fact.keys).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) as [string, string][];
  const who = [...new Set(fact.who.map(({ handle }) => handle))].sort();
  const measures = Object.entries(fact.measures).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) as [string, number | string][];
  return {
    of: fact.of,
    time_ms: dated?.start_ms ?? fact.time_ms,
    start_ms: dated?.start_ms ?? fact.start_ms,
    end_ms: dated?.end_ms ?? fact.end_ms,
    date_only: fact.date_only === true ? 1 : 0,
    chain_ordinal: chainOrdinal,
    unit: fact.from.units[0] ?? "",
    record: fact.from.record === undefined ? null : refKey(fact.from.record),
    item: fact.from.item ?? null,
    source: fact.from.instrument ?? fact.from.record?.source ?? null,
    accounts: fact.from.accounts === undefined ? null : [...new Set(fact.from.accounts)].sort(),
    keys,
    who,
    measures,
    text: lineTexts.join(" "),
  };
}

function mergeClaims(first: StoredClaimV2, then: StoredClaimV2): StoredClaimV2 {
  const keys = new Map<string, string>(first.keys);
  for (const [k, v] of then.keys) if (!keys.has(k)) keys.set(k, v);
  const measures = new Map<string, number | string>(first.measures);
  for (const [m, v] of then.measures) if (!measures.has(m)) measures.set(m, v);
  const rests = (claim: StoredClaimV2): string[] => {
    if (claim.accounts !== null) return [...claim.accounts];
    return claim.record === null ? [] : [accountOf(claim.record.slice(0, claim.record.indexOf("\0")))];
  };
  const accounts = first.accounts === null && then.accounts === null && first.record === then.record
    ? null
    : [...new Set([...rests(first), ...rests(then)])].sort();
  const text = first.text === "" ? then.text : then.text === "" || first.text === then.text ? first.text : `${first.text} ${then.text}`;
  return {
    ...first,
    accounts,
    keys: [...keys.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    who: [...new Set([...first.who, ...then.who])].sort(),
    measures: [...measures.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    text,
  };
}

interface MeasureAccum {
  n: number;
  sumNum: number;
  sumBig: bigint;
  isBig: boolean;
}

function emptyAccum(): MeasureAccum {
  return { n: 0, sumNum: 0, sumBig: 0n, isBig: false };
}

function addMeasure(acc: MeasureAccum, val: number | bigint | null | undefined, currency: boolean): void {
  if (val === null || val === undefined) return;
  acc.n += 1;
  if (currency || typeof val === "bigint") {
    acc.isBig = true;
    acc.sumBig += typeof val === "bigint" ? val : BigInt(Math.trunc(val));
  } else {
    acc.sumNum += val;
  }
}

function finalSum(acc: MeasureAccum): number | bigint | null {
  if (acc.n === 0) return null;
  return acc.isBig ? acc.sumBig : acc.sumNum;
}

export class FactsLayerV2 {
  readonly #stmts = new Map<string, Database.Statement>();
  readonly #safeStmts = new Map<string, Database.Statement>();
  readonly #touchedCrews = new Set<number>();
  readonly #touchedCombos = new Set<number>();
  readonly #kvDeltas = new Map<number, number>();

  constructor(private readonly db: Database.Database) {}

  #stmt(sql: string): Database.Statement {
    let stmt = this.#stmts.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  #safeStmt(sql: string): Database.Statement {
    let stmt = this.#safeStmts.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql).safeIntegers(true);
      this.#safeStmts.set(sql, stmt);
    }
    return stmt;
  }

  applyDay(
    day: string,
    payload: { window: { start_ms: number; end_ms: number }; facts: readonly DayFileFact[] } | null,
    atomTexts: ReadonlyMap<number, string>,
    mtimeUs: number,
    clock: DaySettings,
    erased: boolean,
    touchedFactYears: Set<string>,
  ): void {
    this.#touchedCrews.clear();
    this.#touchedCombos.clear();
    this.#kvDeltas.clear();
    const loose = new Map<string, ExistingFactRow>();
    for (const row of this.#existingByDay(day)) loose.set(row.id, row);
    const prevIds = [...loose.keys()];
    this.#stmt("DELETE FROM fact_rival WHERE day = ?").run(day);

    const recountDays = new Set<string>([day]);
    const recountMonths = new Set<string>([day.slice(0, 7)]);

    if (payload !== null) {
      const claimed = new Map<string, StoredClaimV2>();
      const ordinals = new Map<string, number>();
      for (const fact of payload.facts) {
        if (!claimsDay(fact, payload.window)) continue;
        const dated = fact.date_only === true ? dayBounds(day, clock) : undefined;
        const effectiveTime = dated?.start_ms ?? fact.time_ms;
        const ordKey = `${fact.of}\0${effectiveTime}`;
        const ord = ordinals.get(ordKey) ?? 0;
        ordinals.set(ordKey, ord + 1);
        const claim = claimFromDayFact(fact, day, clock, Math.min(ord, MAX_CHAIN_ORDINAL), atomTexts);
        const prev = claimed.get(fact.id);
        claimed.set(fact.id, prev === undefined ? claim : mergeClaims(prev, claim));
      }

      const upsertRival = this.#stmt("INSERT INTO fact_rival (id, day, claim) VALUES (?, ?, ?) ON CONFLICT(id, day) DO UPDATE SET claim = excluded.claim");
      for (const [id, claim] of claimed) {
        const holder = this.#holder(id);
        if (holder !== undefined && holder.day !== day) {
          if (!outdates(day, mtimeUs, holder)) {
            upsertRival.run(id, day, JSON.stringify(claim));
            continue;
          }
          const demoted = this.#reconstructClaim(holder);
          upsertRival.run(id, holder.day, JSON.stringify(demoted));
          recountDays.add(holder.day);
          recountMonths.add(holder.day.slice(0, 7));
          loose.set(id, holder);
        }
        this.#install(id, day, claim, loose.get(id), touchedFactYears);
        loose.delete(id);
      }
    }

    if (!erased) {
      for (const id of prevIds) {
        this.#reconcile(id, day, payload === null ? undefined : mtimeUs, loose, recountDays, recountMonths, touchedFactYears);
      }
    }

    for (const row of loose.values()) {
      this.#deleteRow(row, touchedFactYears);
      recountDays.add(row.day);
      recountMonths.add(row.day.slice(0, 7));
    }
    loose.clear();

    this.#flushKvDeltas();
    for (const d of recountDays) this.#recountDayTotal(d);
    for (const m of recountMonths) this.#recountTallyMonth(m);
    this.#pruneUnused();
  }

  recordsOn(day: string): RecordRef[] {
    return (this.#stmt("SELECT DISTINCT record FROM fact WHERE day = ? AND record IS NOT NULL AND crew <> 0").pluck().all(day) as string[]).map((key) => {
      const [source = "", kind = "", ...rest] = key.split("\0");
      return { source, kind, key: rest.join("\0") };
    });
  }

  toldBy(record: RecordRef): { readonly who: readonly string[]; readonly accounts: readonly string[] } {
    const key = refKey(record);
    const rows = this.#stmt("SELECT f.accounts, c.handles FROM fact f JOIN crews c ON c.id = f.crew WHERE f.record = ?").all(key) as { accounts: string | null; handles: string }[];
    const who = new Set<string>();
    const accounts = new Set<string>();
    for (const row of rows) {
      for (const handle of row.handles.split("\x1e")) who.add(handle);
      for (const account of factAccountsOf(row.accounts, key).split("\x1e")) accounts.add(account);
    }
    return { who: [...who], accounts: [...accounts] };
  }

  forgetRecord(record: RecordRef, touchedFactYears: Set<string>): void {
    this.#touchedCrews.clear();
    this.#touchedCombos.clear();
    this.#kvDeltas.clear();
    const key = refKey(record);
    const rows = this.#safeStmt("SELECT * FROM fact WHERE record = ?").all(key) as ExistingFactRow[];
    if (rows.length === 0) return;
    const recountDays = new Set<string>();
    const recountMonths = new Set<string>();
    for (const raw of rows) {
      const row = this.#normalizeExisting(raw);
      this.#deleteRow(row, touchedFactYears);
      this.#stmt("DELETE FROM fact_rival WHERE id = ?").run(row.id);
      recountDays.add(row.day);
      recountMonths.add(row.day.slice(0, 7));
    }
    this.#flushKvDeltas();
    for (const d of recountDays) this.#recountDayTotal(d);
    for (const m of recountMonths) this.#recountTallyMonth(m);
    this.#pruneUnused();
  }

  touchDayNeedsRewrite(day: string, payload: { window: { start_ms: number; end_ms: number }; facts: readonly DayFileFact[] } | undefined, stamp: number): boolean {
    if (payload === undefined) return false;
    const holderStmt = this.#stmt("SELECT f.day, d.mtime_us FROM fact f LEFT JOIN days d ON d.day = f.day WHERE f.id = ?");
    for (const fact of payload.facts) {
      if (!claimsDay(fact, payload.window)) continue;
      const held = holderStmt.get(fact.id) as { day: string; mtime_us: number | null } | undefined;
      if (held === undefined || (held.day !== day && outdates(day, stamp, held))) return true;
    }
    const lost = this.#stmt(
      `SELECT 1 FROM fact f JOIN fact_rival r ON r.id = f.id JOIN days d ON d.day = r.day
       WHERE f.day = ? AND (d.mtime_us > ? OR (d.mtime_us = ? AND r.day > ?)) LIMIT 1`,
    ).get(day, stamp, stamp, day);
    return lost !== undefined;
  }

  erasedDetailValues(days: readonly string[], records: readonly RecordRef[]): string[] {
    const counts = new Map<number, number>();
    const byDay = this.#stmt("SELECT c.keys FROM fact f JOIN combos c ON c.id = f.combo WHERE f.day = ?").pluck();
    const byRecord = this.#stmt("SELECT c.keys FROM fact f JOIN combos c ON c.id = f.combo WHERE f.record = ?").pluck();
    const countKeys = (encoded: string): void => {
      for (const [key, kvId] of comboPairs(encoded)) {
        if (!STRUCTURE_KEYS.has(key)) counts.set(kvId, (counts.get(kvId) ?? 0) + 1);
      }
    };
    for (const day of days) for (const encoded of byDay.all(day) as string[]) countKeys(encoded);
    for (const rec of records) for (const encoded of byRecord.all(refKey(rec)) as string[]) countKeys(encoded);
    const out: string[] = [];
    const lookup = this.#stmt("SELECT val, n FROM fact_kv WHERE id = ?");
    for (const [kvId, removed] of counts) {
      const row = lookup.get(kvId) as { val: string; n: number } | undefined;
      if (row !== undefined && row.n <= removed) out.push(row.val);
    }
    return out;
  }

  #normalizeExisting(raw: ExistingFactRow): ExistingFactRow {
    const isPayment = raw.of === "payments";
    const normM = (val: number | bigint | null, idx: number): number | bigint | null => {
      if (val === null || val === undefined) return null;
      if (isPayment && idx < 2) return typeof val === "bigint" ? val : BigInt(Math.trunc(val));
      return typeof val === "bigint" ? Number(val) : val;
    };
    return {
      ...raw,
      sort_key: Number(raw.sort_key),
      combo: Number(raw.combo),
      crew: Number(raw.crew),
      time_ms: Number(raw.time_ms),
      start_ms: Number(raw.start_ms),
      end_ms: Number(raw.end_ms),
      date_only: Number(raw.date_only),
      m0: normM(raw.m0, 0),
      m1: normM(raw.m1, 1),
      m2: normM(raw.m2, 2),
      m3: normM(raw.m3, 3),
      m4: normM(raw.m4, 4),
      m5: normM(raw.m5, 5),
    };
  }

  #existingByDay(day: string): ExistingFactRow[] {
    return (this.#safeStmt("SELECT * FROM fact WHERE day = ?").all(day) as ExistingFactRow[]).map((row) => this.#normalizeExisting(row));
  }

  #holder(id: string): (ExistingFactRow & { mtime_us: number | null }) | undefined {
    const raw = this.#safeStmt("SELECT f.*, d.mtime_us FROM fact f LEFT JOIN days d ON d.day = f.day WHERE f.id = ?").get(id) as
      (ExistingFactRow & { mtime_us: number | bigint | null }) | undefined;
    if (raw === undefined) return undefined;
    return {
      ...this.#normalizeExisting(raw),
      mtime_us: raw.mtime_us === null ? null : Number(raw.mtime_us),
    };
  }

  #reconstructClaim(row: ExistingFactRow): StoredClaimV2 {
    const keysEncoded = this.#stmt("SELECT keys FROM combos WHERE id = ?").pluck().get(row.combo) as string | undefined ?? "";
    const valStmt = this.#stmt("SELECT val FROM fact_kv WHERE id = ?").pluck();
    const keys: [string, string][] = comboPairs(keysEncoded).map(([k, kvId]) => [k, (valStmt.get(kvId) as string | undefined) ?? ""]);
    const handles = row.crew === 0 ? "" : ((this.#stmt("SELECT handles FROM crews WHERE id = ?").pluck().get(row.crew) as string | undefined) ?? "");
    const base = slotMs(row.time_ms);
    const ordinal = row.sort_key >= base && row.sort_key < base + 1000 ? row.sort_key - base : 0;
    const currency = keys.find(([k]) => k === "currency")?.[1];
    return {
      of: row.of,
      time_ms: row.time_ms,
      start_ms: row.start_ms,
      end_ms: row.end_ms,
      date_only: row.date_only === 1 ? 1 : 0,
      chain_ordinal: ordinal,
      unit: row.unit,
      record: row.record,
      item: row.item,
      source: row.source === "" ? null : row.source,
      accounts: row.accounts === null ? null : row.accounts.split("\x1e"),
      keys,
      who: handles === "" ? [] : handles.split("\x1e"),
      measures: measuresFromSlots(row.of, row, currency),
      text: "",
    };
  }

  #reconcile(
    id: string,
    day: string,
    stamp: number | undefined,
    loose: Map<string, ExistingFactRow>,
    recountDays: Set<string>,
    recountMonths: Set<string>,
    touchedFactYears: Set<string>,
  ): void {
    const rivals = this.#stmt(
      "SELECT r.day, r.claim, d.mtime_us FROM fact_rival r LEFT JOIN days d ON d.day = r.day WHERE r.id = ?",
    ).all(id) as { day: string; claim: string; mtime_us: number | null }[];
    if (rivals.length === 0) return;

    const stampOf = (d: string, mtimeUs: number | null): number | null => (d === day ? (stamp ?? null) : mtimeUs);
    const holder = this.#holder(id);
    const activeHolder = holder === undefined || loose.has(id) ? undefined : holder;
    let best = activeHolder === undefined ? undefined : { day: activeHolder.day, mtime_us: stampOf(activeHolder.day, activeHolder.mtime_us) };
    let winner: (typeof rivals)[number] | undefined;
    for (const each of rivals) {
      const at = stampOf(each.day, each.mtime_us) ?? -1;
      if (best === undefined || outdates(each.day, at, best)) {
        best = { day: each.day, mtime_us: at };
        winner = each;
      }
    }
    if (winner === undefined) return;
    if (activeHolder !== undefined) {
      const demoted = this.#reconstructClaim(activeHolder);
      this.#stmt("INSERT INTO fact_rival (id, day, claim) VALUES (?, ?, ?) ON CONFLICT(id, day) DO UPDATE SET claim = excluded.claim").run(id, activeHolder.day, JSON.stringify(demoted));
      recountDays.add(activeHolder.day);
      recountMonths.add(activeHolder.day.slice(0, 7));
      loose.set(id, activeHolder);
    }
    this.#stmt("DELETE FROM fact_rival WHERE id = ? AND day = ?").run(id, winner.day);
    const winnerClaim = JSON.parse(winner.claim) as StoredClaimV2;
    this.#install(id, winner.day, winnerClaim, loose.get(id), touchedFactYears);
    loose.delete(id);
    recountDays.add(winner.day);
    recountMonths.add(winner.day.slice(0, 7));
  }

  #allocateSortKey(timeMs: number, preferredOrdinal: number, existingSortKey?: number): number {
    const base = slotMs(timeMs);
    const preferred = base + Math.max(0, Math.min(MAX_CHAIN_ORDINAL, Math.floor(preferredOrdinal)));
    if (existingSortKey === preferred) return preferred;
    if (this.#stmt("SELECT 1 FROM fact WHERE sort_key = ?").pluck().get(preferred) === undefined) return preferred;
    return allocateMillisecondSlot(
      timeMs,
      (lo, hi) => this.#stmt("SELECT max(sort_key) FROM fact WHERE sort_key BETWEEN ? AND ?").pluck().get(lo, hi) as number | null,
      (lo, hi) => {
        const rows = this.#stmt("SELECT sort_key FROM fact WHERE sort_key BETWEEN ? AND ?").pluck().all(lo, hi) as number[];
        return existingSortKey === undefined ? rows : rows.filter((row) => row !== existingSortKey);
      },
    );
  }

  #install(id: string, day: string, claim: StoredClaimV2, existing: ExistingFactRow | undefined, touchedFactYears: Set<string>): void {
    const combo = this.#internCombo(claim.of, claim.keys);
    const crew = this.#internCrew(claim.who);
    const [m0, m1, m2, m3, m4, m5] = measureSlotsFromClaim(id, claim.of, claim.keys, claim.measures);
    const accounts = claim.accounts === null ? null : claim.accounts.join("\x1e");
    const source = claim.source ?? "";

    const desiredSortKey = this.#allocateSortKey(claim.time_ms, claim.chain_ordinal, existing?.sort_key);

    if (existing !== undefined) {
      if (existing.of !== "messages") {
        this.#deleteFactFts(existing.day, existing.sort_key, touchedFactYears);
      }
      if (existing.combo !== combo) {
        this.#deltaComboKv(existing.combo, -1);
        this.#touchedCombos.add(existing.combo);
        this.#deltaComboKv(combo, 1);
      }
      if (existing.crew !== crew && existing.crew !== 0) {
        this.#touchedCrews.add(existing.crew);
      }
      if (existing.sort_key !== desiredSortKey) {
        this.#stmt("DELETE FROM fact WHERE sort_key = ?").run(existing.sort_key);
        this.#stmt(
          `INSERT INTO fact (sort_key, id, of, combo, crew, day, time_ms, start_ms, end_ms, date_only, source, record, unit, item, accounts, m0, m1, m2, m3, m4, m5)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(desiredSortKey, id, claim.of, combo, crew, day, claim.time_ms, claim.start_ms, claim.end_ms, claim.date_only, source, claim.record, claim.unit, claim.item, accounts, m0, m1, m2, m3, m4, m5);
      } else {
        this.#stmt(
          `UPDATE fact SET of = ?, combo = ?, crew = ?, day = ?, time_ms = ?, start_ms = ?, end_ms = ?, date_only = ?, source = ?, record = ?, unit = ?, item = ?, accounts = ?, m0 = ?, m1 = ?, m2 = ?, m3 = ?, m4 = ?, m5 = ?
           WHERE sort_key = ?`,
        ).run(claim.of, combo, crew, day, claim.time_ms, claim.start_ms, claim.end_ms, claim.date_only, source, claim.record, claim.unit, claim.item, accounts, m0, m1, m2, m3, m4, m5, desiredSortKey);
      }
    } else {
      this.#deltaComboKv(combo, 1);
      this.#stmt(
        `INSERT INTO fact (sort_key, id, of, combo, crew, day, time_ms, start_ms, end_ms, date_only, source, record, unit, item, accounts, m0, m1, m2, m3, m4, m5)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(desiredSortKey, id, claim.of, combo, crew, day, claim.time_ms, claim.start_ms, claim.end_ms, claim.date_only, source, claim.record, claim.unit, claim.item, accounts, m0, m1, m2, m3, m4, m5);
    }

    const fts = buildFactFtsRow(claim);
    if (fts !== null) {
      const year = yearOfDay(day);
      const table = ensureFactFtsShard(this.db, year);
      this.#stmt(`INSERT INTO ${table} (rowid, body_col, tags_col) VALUES (?, ?, ?)`).run(desiredSortKey, fts.body, fts.tags);
    }
  }

  #deleteRow(row: ExistingFactRow, touchedFactYears: Set<string>): void {
    if (row.of !== "messages") {
      this.#deleteFactFts(row.day, row.sort_key, touchedFactYears);
    }
    this.#stmt("DELETE FROM fact WHERE sort_key = ?").run(row.sort_key);
    this.#deltaComboKv(row.combo, -1);
    this.#touchedCombos.add(row.combo);
    if (row.crew !== 0) this.#touchedCrews.add(row.crew);
  }

  #deleteFactFts(day: string, sortKey: number, touchedFactYears: Set<string>): void {
    const year = yearOfDay(day);
    const exists = this.#stmt("SELECT 1 FROM fts_shards WHERE kind = 'fact' AND year = ?").pluck().get(year);
    if (exists === undefined) return;
    const table = factFtsTableName(year);
    this.#stmt(`DELETE FROM ${table} WHERE rowid = ?`).run(sortKey);
    touchedFactYears.add(year);
  }

  #internKv(of: string, key: string, val: string): number {
    const held = this.#stmt("SELECT id FROM fact_kv WHERE of = ? AND key = ? AND val = ?").pluck().get(of, key, val) as number | undefined;
    if (held !== undefined) return held;
    const folded = foldText(val);
    const detail = STRUCTURE_KEYS.has(key) ? 0 : 1;
    const id = Number(this.#stmt("INSERT INTO fact_kv (of, key, val, folded_val, n, detail) VALUES (?, ?, ?, ?, 0, ?)").run(of, key, val, folded, detail).lastInsertRowid);
    const insertToken = this.#stmt("INSERT OR IGNORE INTO fact_kv_token (of, key, token, kv_id) VALUES (?, ?, ?, ?)");
    for (const token of new Set(tokenizeWords(val))) {
      insertToken.run(of, key, token, id);
    }
    if (detail === 1) {
      this.#stmt("INSERT OR IGNORE INTO unmarked_values (kv_id) VALUES (?)").run(id);
    }
    return id;
  }

  #internCombo(of: string, pairs: readonly [string, string][]): number {
    const kvPairs: [string, number][] = pairs.map(([key, val]) => [key, this.#internKv(of, key, val)]);
    return this.#internComboIds(of, kvPairs);
  }

  #internComboIds(of: string, kvPairs: readonly [string, number][]): number {
    const encoded = encodeComboPairs(kvPairs);
    const held = this.#stmt("SELECT id FROM combos WHERE of = ? AND keys = ?").pluck().get(of, encoded) as number | undefined;
    if (held !== undefined) return held;
    const id = Number(this.#stmt("INSERT INTO combos (of, keys) VALUES (?, ?)").run(of, encoded).lastInsertRowid);
    const insertKey = this.#stmt("INSERT OR IGNORE INTO combo_keys (of, key, kv_id, combo) VALUES (?, ?, ?, ?)");
    for (const [key, kvId] of comboPairs(encoded)) {
      insertKey.run(of, key, kvId, id);
    }
    return id;
  }

  #playsRollupCombo(comboId: number): number {
    const encoded = this.#stmt("SELECT keys FROM combos WHERE id = ?").pluck().get(comboId) as string | undefined ?? "";
    const pairs = comboPairs(encoded);
    if (!pairs.some(([key]) => key === "track")) return comboId;
    const stripped = pairs.filter(([key]) => key !== "track");
    return this.#internComboIds("plays", stripped);
  }

  #internCrew(who: readonly string[]): number {
    const handles = [...new Set(who.filter((h) => h !== ""))].sort().join("\x1e");
    if (handles === "") return 0;
    const held = this.#stmt("SELECT id FROM crews WHERE handles = ?").pluck().get(handles) as number | undefined;
    if (held !== undefined) return held;
    const id = Number(this.#stmt("INSERT INTO crews (handles, n) VALUES (?, 0)").run(handles).lastInsertRowid);
    const insertMember = this.#stmt("INSERT OR IGNORE INTO crew_members (handle, crew) VALUES (?, ?)");
    for (const handle of handles.split("\x1e")) insertMember.run(handle, id);
    this.#touchedCrews.add(id);
    return id;
  }

  #deltaComboKv(comboId: number, delta: 1 | -1): void {
    const encoded = this.#stmt("SELECT keys FROM combos WHERE id = ?").pluck().get(comboId) as string | undefined;
    if (encoded === undefined || encoded === "") return;
    for (const [, kvId] of comboPairs(encoded)) {
      this.#kvDeltas.set(kvId, (this.#kvDeltas.get(kvId) ?? 0) + delta);
    }
  }

  #flushKvDeltas(): void {
    for (const [kvId, delta] of this.#kvDeltas) {
      if (delta === 0) continue;
      const row = this.#stmt("SELECT of, key, val, n FROM fact_kv WHERE id = ?").get(kvId) as { of: string; key: string; val: string; n: number } | undefined;
      if (row === undefined) continue;
      const next = row.n + delta;
      if (next <= 0) {
        this.#stmt("DELETE FROM fact_kv WHERE id = ?").run(kvId);
        this.#stmt("DELETE FROM unmarked_values WHERE kv_id = ?").run(kvId);
        for (const token of new Set(tokenizeWords(row.val))) {
          this.#stmt("DELETE FROM fact_kv_token WHERE of = ? AND key = ? AND token = ? AND kv_id = ?").run(row.of, row.key, token, kvId);
        }
      } else {
        this.#stmt("UPDATE fact_kv SET n = ? WHERE id = ?").run(next, kvId);
      }
    }
    this.#kvDeltas.clear();
  }

  #partitionValue(of: string, comboId: number, cache: Map<number, string>): string {
    const key = partitionKeyOf(of);
    if (key === null) return "";
    const cached = cache.get(comboId);
    if (cached !== undefined) return cached;
    const encoded = this.#stmt("SELECT keys FROM combos WHERE id = ?").pluck().get(comboId) as string | undefined ?? "";
    const found = comboPairs(encoded).find(([k]) => k === key);
    const value = found === undefined ? "" : ((this.#stmt("SELECT val FROM fact_kv WHERE id = ?").pluck().get(found[1]) as string | undefined) ?? "");
    cache.set(comboId, value);
    return value;
  }

  #recountDayTotal(day: string): void {
    this.#stmt("DELETE FROM day_total WHERE day = ?").run(day);
    const rows = this.#existingByDay(day);
    if (rows.length === 0) return;

    interface Bucket {
      of: string;
      partition: string;
      source: string;
      accounts: string;
      n: number;
      t: number;
      u: number;
      m: [MeasureAccum, MeasureAccum, MeasureAccum, MeasureAccum, MeasureAccum, MeasureAccum];
    }

    const buckets = new Map<string, Bucket>();
    const partCache = new Map<number, string>();
    for (const row of rows) {
      const partition = this.#partitionValue(row.of, row.combo, partCache);
      const accounts = factAccountsOf(row.accounts, row.record);
      const bucketKey = `${row.of}\0${partition}\0${row.source}\0${accounts}`;
      let bucket = buckets.get(bucketKey);
      if (bucket === undefined) {
        bucket = {
          of: row.of,
          partition,
          source: row.source,
          accounts,
          n: 0,
          t: row.time_ms,
          u: row.time_ms,
          m: [emptyAccum(), emptyAccum(), emptyAccum(), emptyAccum(), emptyAccum(), emptyAccum()],
        };
        buckets.set(bucketKey, bucket);
      }
      bucket.n += 1;
      if (row.time_ms < bucket.t) bucket.t = row.time_ms;
      if (row.time_ms > bucket.u) bucket.u = row.time_ms;
      const isPayment = row.of === "payments";
      const vals = [row.m0, row.m1, row.m2, row.m3, row.m4, row.m5] as const;
      for (let i = 0; i < FACT_SQL_MEASURE_COUNT; i++) {
        addMeasure(bucket.m[i]!, vals[i], isPayment && i < 2);
      }
    }

    const insert = this.#stmt(
      `INSERT INTO day_total (of, day, partition, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum, m2_n, m2_sum, m3_n, m3_sum, m4_n, m4_sum, m5_n, m5_sum)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const b of buckets.values()) {
      insert.run(
        b.of, day, b.partition, b.source, b.accounts, b.n, b.t, b.u,
        b.m[0].n, finalSum(b.m[0]),
        b.m[1].n, finalSum(b.m[1]),
        b.m[2].n, finalSum(b.m[2]),
        b.m[3].n, finalSum(b.m[3]),
        b.m[4].n, finalSum(b.m[4]),
        b.m[5].n, finalSum(b.m[5]),
      );
    }
  }

  #recountTallyMonth(month: string): void {
    const oldCrews = this.#stmt("SELECT crew, count(*) AS rows FROM tally_month WHERE month = ? AND crew <> 0 GROUP BY crew").all(month) as { crew: number; rows: number }[];
    for (const { crew, rows } of oldCrews) {
      this.#stmt("UPDATE crews SET n = n - ? WHERE id = ?").run(rows, crew);
      this.#touchedCrews.add(crew);
    }
    const oldPlayCombos = this.#stmt("SELECT DISTINCT combo FROM tally_month WHERE month = ? AND of = 'plays'").pluck().all(month) as number[];
    for (const combo of oldPlayCombos) this.#touchedCombos.add(combo);

    this.#stmt("DELETE FROM tally_month WHERE month = ?").run(month);

    const fromDay = `${month}-01`;
    const toDay = `${month}-31`;
    const rows = (this.#safeStmt(
      `SELECT * FROM fact WHERE day >= ? AND day <= ? AND of IN ('messages', 'mails', 'plays', 'screen_time')`,
    ).all(fromDay, toDay) as ExistingFactRow[]).map((row) => this.#normalizeExisting(row));

    if (rows.length === 0) return;

    interface MonthBucket {
      of: string;
      combo: number;
      crew: number;
      source: string;
      accounts: string;
      n: number;
      t: number;
      u: number;
      m0: MeasureAccum;
      m1: MeasureAccum;
    }

    const buckets = new Map<string, MonthBucket>();
    const playComboCache = new Map<number, number>();
    for (const row of rows) {
      if (!TALLY_MONTH_COLLECTIONS.has(row.of)) continue;
      let combo = row.combo;
      if (row.of === "plays") {
        const cached = playComboCache.get(combo);
        if (cached !== undefined) combo = cached;
        else {
          const stripped = this.#playsRollupCombo(combo);
          playComboCache.set(combo, stripped);
          combo = stripped;
        }
      }
      const accounts = factAccountsOf(row.accounts, row.record);
      const key = `${row.of}\0${combo}\0${row.crew}\0${row.source}\0${accounts}`;
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = {
          of: row.of,
          combo,
          crew: row.crew,
          source: row.source,
          accounts,
          n: 0,
          t: row.time_ms,
          u: row.time_ms,
          m0: emptyAccum(),
          m1: emptyAccum(),
        };
        buckets.set(key, bucket);
      }
      bucket.n += 1;
      if (row.time_ms < bucket.t) bucket.t = row.time_ms;
      if (row.time_ms > bucket.u) bucket.u = row.time_ms;
      addMeasure(bucket.m0, row.m0, false);
      addMeasure(bucket.m1, row.m1, false);
    }

    const insert = this.#stmt(
      `INSERT INTO tally_month (of, month, combo, crew, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const crewCounts = new Map<number, number>();
    for (const b of buckets.values()) {
      insert.run(b.of, month, b.combo, b.crew, b.source, b.accounts, b.n, b.t, b.u, b.m0.n, finalSum(b.m0), b.m1.n, finalSum(b.m1));
      if (b.crew !== 0) crewCounts.set(b.crew, (crewCounts.get(b.crew) ?? 0) + 1);
    }
    for (const [crew, count] of crewCounts) {
      this.#stmt("UPDATE crews SET n = n + ? WHERE id = ?").run(count, crew);
    }
  }

  #pruneUnused(): void {
    for (const crew of this.#touchedCrews) {
      const stillUsed = this.#stmt("SELECT 1 FROM fact WHERE crew = ? LIMIT 1").pluck().get(crew);
      if (stillUsed !== undefined) continue;
      const gone = this.#stmt("DELETE FROM crews WHERE id = ? AND n <= 0 RETURNING handles").pluck().get(crew) as string | undefined;
      if (gone !== undefined) {
        for (const handle of gone.split("\x1e")) {
          this.#stmt("DELETE FROM crew_members WHERE handle = ? AND crew = ?").run(handle, crew);
        }
      }
    }
    this.#touchedCrews.clear();

    for (const combo of this.#touchedCombos) {
      const inFact = this.#stmt("SELECT 1 FROM fact WHERE combo = ? LIMIT 1").pluck().get(combo);
      if (inFact !== undefined) continue;
      const row = this.#stmt("SELECT of, keys FROM combos WHERE id = ?").get(combo) as { of: string; keys: string } | undefined;
      if (row === undefined) continue;
      const inTally = TALLY_MONTH_COLLECTIONS.has(row.of)
        ? this.#stmt("SELECT 1 FROM tally_month WHERE of = ? AND combo = ? LIMIT 1").pluck().get(row.of, combo)
        : undefined;
      if (inTally !== undefined) continue;
      this.#stmt("DELETE FROM combos WHERE id = ?").run(combo);
      for (const [key, kvId] of comboPairs(row.keys)) {
        this.#stmt("DELETE FROM combo_keys WHERE of = ? AND key = ? AND kv_id = ? AND combo = ?").run(row.of, key, kvId, combo);
      }
    }
    this.#touchedCombos.clear();
  }
}

export interface FactCoveringRow {
  readonly of: string;
  readonly time_ms: number;
  readonly sort_key: number;
  readonly combo: number;
  readonly crew: number;
  readonly source: string;
  readonly accounts: string | null;
  readonly date_only: number;
  readonly day: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly m0: MeasureValue;
  readonly m1: MeasureValue;
  readonly m2: MeasureValue;
  readonly m3: MeasureValue;
  readonly m4: MeasureValue;
  readonly m5: MeasureValue;
}

export interface FactFullRow extends FactCoveringRow {
  readonly id: string;
  readonly record: string | null;
  readonly unit: string;
  readonly item: string | null;
}

export interface DayTotalRow {
  readonly of: string;
  readonly day: string;
  readonly partition: string;
  readonly source: string;
  readonly accounts: string;
  readonly n: number;
  readonly t: number;
  readonly u: number;
  readonly m0_n: number;
  readonly m0_sum: MeasureValue;
  readonly m1_n: number;
  readonly m1_sum: MeasureValue;
  readonly m2_n: number;
  readonly m2_sum: MeasureValue;
  readonly m3_n: number;
  readonly m3_sum: MeasureValue;
  readonly m4_n: number;
  readonly m4_sum: MeasureValue;
  readonly m5_n: number;
  readonly m5_sum: MeasureValue;
}

export interface TallyMonthRow {
  readonly of: string;
  readonly month: string;
  readonly combo: number;
  readonly crew: number;
  readonly source: string;
  readonly accounts: string;
  readonly n: number;
  readonly t: number;
  readonly u: number;
  readonly m0_n: number;
  readonly m0_sum: MeasureValue;
  readonly m1_n: number;
  readonly m1_sum: MeasureValue;
}

export interface FactFtsHit {
  readonly sort_key: number;
  readonly rank: number;
  readonly fact: FactFullRow;
}

function castFactRow(raw: Record<string, unknown>, isPayment: boolean): FactCoveringRow {
  const m = (idx: number): MeasureValue => {
    const val = raw[`m${idx}`];
    if (val === null || val === undefined) return null;
    if (isPayment && idx < 2) return typeof val === "bigint" ? val : BigInt(Math.trunc(Number(val)));
    return typeof val === "bigint" ? Number(val) : (val as number);
  };
  return {
    of: String(raw["of"]),
    time_ms: Number(raw["time_ms"]),
    sort_key: Number(raw["sort_key"]),
    combo: Number(raw["combo"]),
    crew: Number(raw["crew"]),
    source: String(raw["source"]),
    accounts: raw["accounts"] === null || raw["accounts"] === undefined ? null : String(raw["accounts"]),
    date_only: Number(raw["date_only"]),
    day: String(raw["day"]),
    start_ms: Number(raw["start_ms"]),
    end_ms: Number(raw["end_ms"]),
    m0: m(0),
    m1: m(1),
    m2: m(2),
    m3: m(3),
    m4: m(4),
    m5: m(5),
  };
}

function castFullFactRow(raw: Record<string, unknown>): FactFullRow {
  const isPayment = String(raw["of"]) === "payments";
  return {
    ...castFactRow(raw, isPayment),
    id: String(raw["id"]),
    record: raw["record"] === null || raw["record"] === undefined ? null : String(raw["record"]),
    unit: String(raw["unit"]),
    item: raw["item"] === null || raw["item"] === undefined ? null : String(raw["item"]),
  };
}

function castDayTotalRow(raw: Record<string, unknown>, isPayment: boolean): DayTotalRow {
  const sumVal = (idx: number): MeasureValue => {
    const val = raw[`m${idx}_sum`];
    if (val === null || val === undefined) return null;
    if (isPayment && idx < 2) return typeof val === "bigint" ? val : BigInt(Math.trunc(Number(val)));
    return typeof val === "bigint" ? Number(val) : (val as number);
  };
  return {
    of: String(raw["of"]),
    day: String(raw["day"]),
    partition: String(raw["partition"]),
    source: String(raw["source"]),
    accounts: String(raw["accounts"]),
    n: Number(raw["n"]),
    t: Number(raw["t"]),
    u: Number(raw["u"]),
    m0_n: Number(raw["m0_n"]),
    m0_sum: sumVal(0),
    m1_n: Number(raw["m1_n"]),
    m1_sum: sumVal(1),
    m2_n: Number(raw["m2_n"]),
    m2_sum: sumVal(2),
    m3_n: Number(raw["m3_n"]),
    m3_sum: sumVal(3),
    m4_n: Number(raw["m4_n"]),
    m4_sum: sumVal(4),
    m5_n: Number(raw["m5_n"]),
    m5_sum: sumVal(5),
  };
}

export function walkFactsV2(
  db: Database.Database,
  work: Work,
  opts: {
    readonly of: string;
    readonly fromMs?: number;
    readonly toMs?: number;
    readonly newest?: boolean;
    readonly after?: { readonly timeMs: number; readonly sortKey: number };
    readonly limit: number;
  },
): { rows: FactCoveringRow[]; more: boolean } {
  const newest = opts.newest !== false;
  const dir = newest ? "DESC" : "ASC";
  const from = opts.fromMs ?? -9_000_000_000_000;
  const to = opts.toMs ?? 9_007_199_254_739;
  const sql = opts.after === undefined
    ? `SELECT of, time_ms, sort_key, combo, crew, source, accounts, date_only, day, start_ms, end_ms, m0, m1, m2, m3, m4, m5 FROM fact INDEXED BY fact_of WHERE of = ? AND time_ms >= ? AND time_ms <= ? ORDER BY time_ms ${dir}, sort_key ${dir} LIMIT ?`
    : `SELECT of, time_ms, sort_key, combo, crew, source, accounts, date_only, day, start_ms, end_ms, m0, m1, m2, m3, m4, m5 FROM fact INDEXED BY fact_of WHERE of = ? AND time_ms >= ? AND time_ms <= ? AND (time_ms, sort_key) ${newest ? "<" : ">"} (?, ?) ORDER BY time_ms ${dir}, sort_key ${dir} LIMIT ?`;
  const params = opts.after === undefined
    ? [opts.of, from, to]
    : [opts.of, from, to, opts.after.timeMs, opts.after.sortKey];
  const isPayment = opts.of === "payments";
  const stmt = isPayment ? db.prepare(sql).safeIntegers(true) : db.prepare(sql);
  const { rows, more } = work.walk<Record<string, unknown>>(stmt, params, opts.limit);
  return { rows: rows.map((row) => castFactRow(row, isPayment)), more };
}

export function pointFactV2(db: Database.Database, work: Work, sortKey: number): FactFullRow | undefined {
  const stmt = db.prepare("SELECT * FROM fact WHERE sort_key = ?").safeIntegers(true);
  const row = work.point<Record<string, unknown>>(stmt, [sortKey]);
  return row === undefined ? undefined : castFullFactRow(row);
}

export function walkDayTotalsV2(
  db: Database.Database,
  work: Work,
  opts: {
    readonly of: string;
    readonly fromDay?: string;
    readonly toDay?: string;
    readonly newest?: boolean;
    readonly limit: number;
  },
): { rows: DayTotalRow[]; more: boolean } {
  const dir = opts.newest === false ? "ASC" : "DESC";
  const from = opts.fromDay ?? "0000-01-01";
  const to = opts.toDay ?? "9999-12-31";
  const sql = `SELECT of, day, partition, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum, m2_n, m2_sum, m3_n, m3_sum, m4_n, m4_sum, m5_n, m5_sum FROM day_total WHERE of = ? AND day >= ? AND day <= ? ORDER BY day ${dir} LIMIT ?`;
  const isPayment = opts.of === "payments";
  const stmt = isPayment ? db.prepare(sql).safeIntegers(true) : db.prepare(sql);
  const { rows, more } = work.walk<Record<string, unknown>>(stmt, [opts.of, from, to], opts.limit);
  return { rows: rows.map((row) => castDayTotalRow(row, isPayment)), more };
}

export function walkTallyMonthsV2(
  db: Database.Database,
  work: Work,
  opts: {
    readonly of: string;
    readonly combo?: number;
    readonly crew?: number;
    readonly fromMonth?: string;
    readonly toMonth?: string;
    readonly newest?: boolean;
    readonly limit: number;
  },
): { rows: TallyMonthRow[]; more: boolean } {
  const dir = opts.newest === false ? "ASC" : "DESC";
  const from = opts.fromMonth ?? "0000-01";
  const to = opts.toMonth ?? "9999-12";
  if (opts.combo !== undefined) {
    const sql = `SELECT of, month, combo, crew, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum FROM tally_month INDEXED BY tally_month_combo WHERE of = ? AND combo = ? AND month >= ? AND month <= ? ORDER BY month ${dir} LIMIT ?`;
    return work.walk<TallyMonthRow>(db.prepare(sql), [opts.of, opts.combo, from, to], opts.limit);
  }
  if (opts.crew !== undefined) {
    const sql = `SELECT of, month, combo, crew, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum FROM tally_month INDEXED BY tally_month_crew WHERE of = ? AND crew = ? AND month >= ? AND month <= ? ORDER BY month ${dir} LIMIT ?`;
    return work.walk<TallyMonthRow>(db.prepare(sql), [opts.of, opts.crew, from, to], opts.limit);
  }
  const sql = `SELECT of, month, combo, crew, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum FROM tally_month WHERE of = ? AND month >= ? AND month <= ? ORDER BY month ${dir} LIMIT ?`;
  return work.walk<TallyMonthRow>(db.prepare(sql), [opts.of, from, to], opts.limit);
}

export function lookupKvExactV2(
  db: Database.Database,
  work: Work,
  of: string,
  key: string,
  value: string,
  limit = 100,
): { id: number; val: string; n: number }[] {
  const sql = "SELECT id, val, n FROM fact_kv WHERE of = ? AND key = ? AND folded_val = ? LIMIT ?";
  return work.walk<{ id: number; val: string; n: number }>(db.prepare(sql), [of, key, foldText(value)], limit).rows;
}

export function scanFactFtsV2(
  db: Database.Database,
  work: Work,
  opts: {
    readonly match: string;
    readonly fromSortKey?: number;
    readonly toSortKey?: number;
    readonly fromYear?: string;
    readonly toYear?: string;
    readonly newest?: boolean;
    readonly limit: number;
  },
): { hits: FactFtsHit[]; capped: boolean; shardsScanned: string[] } {
  const dir = opts.newest === false ? "ASC" : "DESC";
  const allYears = db.prepare(`SELECT year FROM fts_shards WHERE kind = 'fact' ORDER BY year ${dir}`).pluck().all() as string[];
  const years = allYears.filter((year) => {
    if (opts.fromYear !== undefined && year !== "0000" && year < opts.fromYear) return false;
    if (opts.toYear !== undefined && year !== "0000" && year > opts.toYear) return false;
    return true;
  });
  const lo = opts.fromSortKey ?? -Number.MAX_SAFE_INTEGER;
  const hi = opts.toSortKey ?? Number.MAX_SAFE_INTEGER;
  const hits: FactFtsHit[] = [];
  const shardsScanned: string[] = [];
  let capped = false;
  let remaining = opts.limit;

  for (const year of years) {
    if (remaining <= 0) {
      capped = true;
      break;
    }
    const table = factFtsTableName(year);
    const sql = `SELECT f.rowid AS fts_sort_key, bm25(${table}, 1.0, 0.0) AS rank, fa.* FROM ${table} f CROSS JOIN fact fa ON fa.sort_key = f.rowid WHERE ${table} MATCH ? AND f.rowid >= ? AND f.rowid <= ? ORDER BY f.rowid ${dir} LIMIT ?`;
    const stmt = db.prepare(sql).safeIntegers(true);
    const { rows, more } = work.walk<Record<string, unknown>>(stmt, [opts.match, lo, hi], remaining);
    shardsScanned.push(year);
    for (const row of rows) {
      hits.push({
        sort_key: Number(row["fts_sort_key"]),
        rank: Number(row["rank"]),
        fact: castFullFactRow(row),
      });
    }
    remaining -= rows.length;
    if (more) capped = true;
  }

  return { hits, capped, shardsScanned };
}
