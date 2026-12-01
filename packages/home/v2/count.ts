import type Database from "better-sqlite3";
import {
  addDays,
  civilDay,
  dayBounds,
  instantIn,
  type DaySettings,
  type RecordRef,
} from "@lifestreamprotocol/core";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import {
  areasKept,
  placeStretches,
  placeTermsOf,
  placesKept,
  type Presence,
  type PresenceAreaRow,
  type TimeStretch,
} from "../presence.js";
import { Refusal } from "../refusal.js";
import { COUNT_SCAN, slotMs } from "../search-scan.js";
import type { Work } from "../work.js";
import {
  COLLECTION_CATALOG,
  TIME_GROUP_DIMS,
  PLACE_GROUP_DIMS,
  v2Error,
  type CountOp,
  type CountOrder,
  type ParsedCountRequest,
  type ParsedMeasureSpec,
  type PeopleMode,
  type PlaceGroupDim,
  type TimeGroupDim,
  type TimeWindow,
  type V2Collection,
  type WhereFilter,
} from "./contract.js";
import { accountsRestedOn, MAX_BURST_SPAN_MS, type IndexV2Read, type UnitItemSlice } from "./index-db.js";
import {
  TALLY_MONTH_COLLECTIONS,
  canonicalHandle,
  collectionTagV2,
  comboPairs,
  familyTagV2,
  formatMinorUnits,
  measureSlotOf,
  minorBound,
  partitionKeyOf,
  threadTagV2,
  type DayTotalRow,
  type FactCoveringRow,
  type FactFullRow,
  type MeasureValue,
  type TallyMonthRow,
} from "./index-facts.js";
import { openFullV2Gate, type V2Gate } from "./gate.js";
import { openV2Lookup, type V2Lookup } from "./lookup.js";
import { compileFtsQuery, foldText, matchesParsedQuery, tokenizeWords } from "./tokens.js";

export { COUNT_SCAN };

export interface CountEnv {
  readonly index: IndexV2Read;
  readonly work: Work;
  readonly clock: DaySettings;
  readonly nowMs: number;
  readonly gate?: V2Gate;
  readonly lookup?: V2Lookup;
  readonly presence?: Presence;
  readonly peopleDb?: Database.Database | null;
  readonly placesDb?: Database.Database | null;
  readonly handles?: ReadonlyMap<string, V2HandleEntry>;
  readonly sourceSlugOf?: (source: string) => string;
  readonly scanLimit?: number;
  readonly building?: readonly string[];
}

interface CountCtx {
  readonly env: CountEnv;
  readonly gate: V2Gate;
  readonly lookup: V2Lookup;
  readonly slugOf: (source: string) => string;
}

function openCountCtx(env: CountEnv): CountCtx {
  const gate = env.gate ?? openFullV2Gate();
  const lookup = env.lookup ?? openV2Lookup({
    peopleDb: env.peopleDb ?? null,
    placesDb: env.placesDb ?? null,
    index: env.index,
    presence: env.presence ?? null,
    ...(env.handles === undefined ? {} : { handles: env.handles }),
    gate,
    work: env.work,
    clock: env.clock,
    nowMs: env.nowMs,
    ...(env.sourceSlugOf === undefined ? {} : { sourceSlugOf: env.sourceSlugOf }),
    ...(env.building === undefined ? {} : { building: env.building }),
  });
  return { env, gate, lookup, slugOf: (s) => lookup.sourceSlugOf(s) };
}

export interface V2GroupDescriptor {
  readonly version: 2;
  readonly collection: V2Collection;
  readonly time: TimeWindow;
  readonly where?: Readonly<Record<string, WhereFilter>>;
  readonly extraWhere?: Readonly<Record<string, string>>;
  readonly groupTime?: readonly { readonly dim: TimeGroupDim; readonly value: string }[];
  readonly groupPersonId?: string;
  readonly groupPersonHandles?: readonly string[];
  readonly groupThreadKey?: string;
  readonly groupPlace?: readonly { readonly level: PlaceGroupDim; readonly key: string; readonly label: string }[];
  readonly streakRange?: { readonly from_day: string; readonly to_day: string };
  readonly partition?: { readonly key: "currency" | "instrument"; readonly value: string };
  readonly sources?: readonly string[];
  readonly people?: readonly string[];
  readonly peopleHandles?: readonly (readonly string[])[];
  readonly people_mode?: PeopleMode;
  readonly thread?: string;
  readonly place?: string;
  readonly placeEntityId?: string;
  readonly placeAreaIds?: readonly number[];
  readonly query?: string;
  readonly measure?: string;
  readonly min_value?: number;
  readonly max_value?: number;
}

export type CountMetricValue =
  | { readonly kind: "number"; readonly value: number | null }
  | { readonly kind: "minor"; readonly value: bigint | null; readonly currency: string; readonly formatted: string | null }
  | { readonly kind: "time"; readonly ms: number | null; readonly day: string | null; readonly sort_key: number | null };

export interface CountTotalPartition {
  readonly partitionKey?: "currency" | "instrument";
  readonly partitionValue?: string;
  readonly n: number;
  readonly valued: number;
  readonly missing: number;
  readonly measures: Readonly<Record<string, CountMetricValue>>;
  readonly first_ms: number | null;
  readonly last_ms: number | null;
  readonly descriptor: V2GroupDescriptor;
}

export interface CountGroupKeyCell {
  readonly dim: string;
  readonly key: string;
  readonly label: string;
  readonly entityKind?: "person" | "thread" | "place";
  readonly entityId?: string;
  readonly subtitle?: string;
}

export interface CountGroupRow {
  readonly keys: readonly CountGroupKeyCell[];
  readonly partitionValue?: string;
  readonly n: number;
  readonly valued: number;
  readonly measures: Readonly<Record<string, CountMetricValue>>;
  readonly first_ms: number | null;
  readonly last_ms: number | null;
  readonly descriptor: V2GroupDescriptor;
}

export interface CountStreakRow {
  readonly from_day: string;
  readonly to_day: string;
  readonly days: number;
  readonly facts: number;
  readonly top_place: string | null;
  readonly descriptor: V2GroupDescriptor;
}

export interface CountItemRow {
  readonly sort_key: number;
  readonly fact_id: string;
  readonly day: string;
  readonly time_ms: number;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly date_only: boolean;
  readonly source: string;
  readonly source_slug: string;
  readonly record: RecordRef | null;
  readonly unit: string;
  readonly item: string | null;
  readonly keys: Readonly<Record<string, string>>;
  readonly who: readonly string[];
  readonly measures: Readonly<Record<string, CountMetricValue>>;
}

export type CountCursorState =
  | { readonly kind: "count_offset"; readonly offset: number }
  | { readonly kind: "count_item"; readonly afterSortKey: number; readonly afterTimeMs: number; readonly order: CountOrder };

export type CountExecutionPath = "day_total" | "tally_month" | "fact_of" | "fact_fts" | "messages_fts";

export interface CountResult {
  readonly collection: V2Collection;
  readonly op: CountOp;
  readonly measures: readonly ParsedMeasureSpec[];
  readonly group_by: readonly string[];
  readonly mode: "total" | "grouped" | "streak" | "item";
  readonly executionPath: CountExecutionPath;
  readonly time: TimeWindow;
  readonly matchedFacts: number;
  readonly valuedFacts: number;
  readonly missingFacts: number;
  readonly totals: readonly CountTotalPartition[];
  readonly rows: readonly CountGroupRow[];
  readonly streaks?: readonly CountStreakRow[];
  readonly items?: readonly CountItemRow[];
  readonly totalGroups: number;
  readonly remainingGroups: number;
  readonly hasMore?: boolean;
  readonly nextCursorState?: CountCursorState;
  readonly outsideAccess: boolean;
}

export interface StreamGroupOptions {
  readonly order?: "chronological" | "newest" | "oldest";
  readonly limit: number;
  readonly cursor?: { readonly afterSortKey: number; readonly afterTimeMs: number };
}

export interface StreamGroupResult {
  readonly items: readonly CountItemRow[];
  readonly more: boolean;
  readonly nextCursor?: { readonly afterSortKey: number; readonly afterTimeMs: number };
  readonly outsideAccess: boolean;
}

export const COUNT_COMBO_POINT_SQL = "SELECT keys FROM combos WHERE id = ?";
export const COUNT_KV_POINT_SQL = "SELECT val FROM fact_kv WHERE id = ?";
export const COUNT_CREW_POINT_SQL = "SELECT handles FROM crews WHERE id = ?";
export const COUNT_COMBO_KEYS_WALK_SQL = "SELECT combo FROM combo_keys WHERE of = ? AND key = ? AND kv_id = ? LIMIT ?";
export const COUNT_CREW_MEMBERS_WALK_SQL = "SELECT crew FROM crew_members WHERE handle = ? LIMIT ?";

const TIME_DIM_SET: ReadonlySet<string> = new Set(TIME_GROUP_DIMS);
const PLACE_DIM_SET: ReadonlySet<string> = new Set(PLACE_GROUP_DIMS);
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const ROLLUP_DAY_TOTAL_LIMIT = 60_000;
const ROLLUP_TALLY_MONTH_LIMIT = 100_000;

export function defaultSourceSlug(source: string): string {
  const colon = source.indexOf(":");
  return colon < 0 ? source : source.slice(0, colon);
}

function parseRecordKey(raw: string | null): RecordRef | null {
  if (raw === null || raw === "") return null;
  const first = raw.indexOf("\0");
  if (first < 0) return null;
  const second = raw.indexOf("\0", first + 1);
  if (second < 0) return null;
  return {
    source: raw.slice(0, first),
    kind: raw.slice(first + 1, second),
    key: raw.slice(second + 1),
  };
}

function isoWeekOfDay(day: string): string {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const d = Number(day.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  const weekday = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - weekday);
  const isoYear = dt.getUTCFullYear();
  const yearStart = Date.UTC(isoYear, 0, 1);
  const weekNo = Math.ceil(((dt.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

function weekdayOfDay(day: string): string {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const d = Number(day.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return WEEKDAY_NAMES[dt.getUTCDay()]!;
}

function hourOfMs(ms: number, dateOnly: boolean, presence: Presence | undefined, clock: DaySettings): string {
  if (dateOnly) return "all-day";
  const zone = presence?.zoneAt(ms) ?? clock.zone;
  const formatted = instantIn(ms, zone);
  const tIdx = formatted.indexOf("T");
  return tIdx >= 0 ? formatted.slice(tIdx + 1, tIdx + 3) : "00";
}

function lastDayOfMonth(month: string): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, "0")}`;
}

function nextMonth(month: string): string {
  let y = Number(month.slice(0, 4));
  let m = Number(month.slice(5, 7)) + 1;
  if (m > 12) {
    y += 1;
    m = 1;
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
}

function prevMonth(month: string): string {
  let y = Number(month.slice(0, 4));
  let m = Number(month.slice(5, 7)) - 1;
  if (m < 1) {
    y -= 1;
    m = 12;
  }
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`;
}

function measureSlotVal(row: FactCoveringRow, slot: number): MeasureValue {
  if (slot === 0) return row.m0;
  if (slot === 1) return row.m1;
  if (slot === 2) return row.m2;
  if (slot === 3) return row.m3;
  if (slot === 4) return row.m4;
  if (slot === 5) return row.m5;
  return null;
}

function dayTotalSlot(row: DayTotalRow, slot: number): { n: number; sum: MeasureValue } {
  if (slot === 0) return { n: row.m0_n, sum: row.m0_sum };
  if (slot === 1) return { n: row.m1_n, sum: row.m1_sum };
  if (slot === 2) return { n: row.m2_n, sum: row.m2_sum };
  if (slot === 3) return { n: row.m3_n, sum: row.m3_sum };
  if (slot === 4) return { n: row.m4_n, sum: row.m4_sum };
  if (slot === 5) return { n: row.m5_n, sum: row.m5_sum };
  return { n: 0, sum: null };
}

function tallyMonthSlot(row: TallyMonthRow, slot: number): { n: number; sum: MeasureValue } {
  if (slot === 0) return { n: row.m0_n, sum: row.m0_sum };
  if (slot === 1) return { n: row.m1_n, sum: row.m1_sum };
  return { n: 0, sum: null };
}

function roundBigIntDiv(sum: bigint, count: number): bigint {
  const denom = BigInt(count);
  if (sum >= 0n) return (sum + denom / 2n) / denom;
  return -((-sum + denom / 2n) / denom);
}

interface MeasureState {
  n: number;
  sumNum: number;
  sumBig: bigint;
  minNum: number | null;
  maxNum: number | null;
  minBig: bigint | null;
  maxBig: bigint | null;
  firstSortKey: number;
  firstNum: number | null;
  firstBig: bigint | null;
  lastSortKey: number;
  lastNum: number | null;
  lastBig: bigint | null;
}

function emptyMeasureState(): MeasureState {
  return {
    n: 0,
    sumNum: 0,
    sumBig: 0n,
    minNum: null,
    maxNum: null,
    minBig: null,
    maxBig: null,
    firstSortKey: Number.POSITIVE_INFINITY,
    firstNum: null,
    firstBig: null,
    lastSortKey: Number.NEGATIVE_INFINITY,
    lastNum: null,
    lastBig: null,
  };
}

function addFactMeasure(state: MeasureState, raw: MeasureValue, sortKey: number, isMinor: boolean): boolean {
  if (raw === null || raw === undefined) return false;
  state.n += 1;
  if (isMinor) {
    const val = typeof raw === "bigint" ? raw : BigInt(Math.trunc(raw));
    state.sumBig += val;
    if (state.minBig === null || val < state.minBig) state.minBig = val;
    if (state.maxBig === null || val > state.maxBig) state.maxBig = val;
    if (sortKey < state.firstSortKey) {
      state.firstSortKey = sortKey;
      state.firstBig = val;
    }
    if (sortKey > state.lastSortKey) {
      state.lastSortKey = sortKey;
      state.lastBig = val;
    }
  } else {
    const val = typeof raw === "bigint" ? Number(raw) : raw;
    state.sumNum += val;
    if (state.minNum === null || val < state.minNum) state.minNum = val;
    if (state.maxNum === null || val > state.maxNum) state.maxNum = val;
    if (sortKey < state.firstSortKey) {
      state.firstSortKey = sortKey;
      state.firstNum = val;
    }
    if (sortKey > state.lastSortKey) {
      state.lastSortKey = sortKey;
      state.lastNum = val;
    }
  }
  return true;
}

function addRollupMeasure(state: MeasureState, n: number, sum: MeasureValue, isMinor: boolean): void {
  if (n <= 0 || sum === null || sum === undefined) return;
  state.n += n;
  if (isMinor) {
    state.sumBig += typeof sum === "bigint" ? sum : BigInt(Math.trunc(sum));
  } else {
    state.sumNum += typeof sum === "bigint" ? Number(sum) : sum;
  }
}

function finalizeMeasure(state: MeasureState, spec: ParsedMeasureSpec, currency: string): CountMetricValue {
  const isMinor = spec.spec.minorUnits === true;
  if (state.n === 0) {
    return isMinor
      ? { kind: "minor", value: null, currency, formatted: null }
      : { kind: "number", value: null };
  }
  if (isMinor) {
    let val: bigint | null = null;
    if (spec.op === "sum") val = state.sumBig;
    else if (spec.op === "avg") val = roundBigIntDiv(state.sumBig, state.n);
    else if (spec.op === "min") val = state.minBig;
    else if (spec.op === "max") val = state.maxBig;
    else if (spec.op === "first") val = state.firstBig;
    else if (spec.op === "last") val = state.lastBig;
    return {
      kind: "minor",
      value: val,
      currency,
      formatted: val === null ? null : formatMinorUnits(val, currency),
    };
  }
  let val: number | null = null;
  if (spec.op === "sum") val = state.sumNum;
  else if (spec.op === "avg") val = state.sumNum / state.n;
  else if (spec.op === "min") val = state.minNum;
  else if (spec.op === "max") val = state.maxNum;
  else if (spec.op === "first") val = state.firstNum;
  else if (spec.op === "last") val = state.lastNum;
  return { kind: "number", value: val };
}

interface BucketAccum {
  readonly keys: readonly CountGroupKeyCell[];
  readonly partitionValue: string;
  n: number;
  firstMs: number | null;
  firstDay: string | null;
  firstSortKey: number | null;
  lastMs: number | null;
  lastDay: string | null;
  lastSortKey: number | null;
  readonly measures: MeasureState[];
  readonly descriptor: V2GroupDescriptor;
}

function addTiming(acc: BucketAccum, firstMs: number, lastMs: number, firstDay: string, lastDay: string, sortKey: number | null): void {
  if (acc.firstMs === null || firstMs < acc.firstMs || (firstMs === acc.firstMs && sortKey !== null && (acc.firstSortKey === null || sortKey < acc.firstSortKey))) {
    acc.firstMs = firstMs;
    acc.firstDay = firstDay;
    acc.firstSortKey = sortKey;
  }
  if (acc.lastMs === null || lastMs > acc.lastMs || (lastMs === acc.lastMs && sortKey !== null && (acc.lastSortKey === null || sortKey > acc.lastSortKey))) {
    acc.lastMs = lastMs;
    acc.lastDay = lastDay;
    acc.lastSortKey = sortKey;
  }
}

function metricOrderValue(acc: BucketAccum, op: CountOp, measures: readonly ParsedMeasureSpec[]): number | bigint {
  if (measures.length === 0) {
    if (op === "first") return acc.firstMs ?? Number.NEGATIVE_INFINITY;
    if (op === "last") return acc.lastMs ?? Number.NEGATIVE_INFINITY;
    return acc.n;
  }
  const primary = measures[0]!;
  const state = acc.measures[0]!;
  if (state.n === 0) return Number.NEGATIVE_INFINITY;
  if (primary.spec.minorUnits === true) {
    if (primary.op === "sum") return state.sumBig;
    if (primary.op === "avg") return roundBigIntDiv(state.sumBig, state.n);
    if (primary.op === "min") return state.minBig ?? 0n;
    if (primary.op === "max") return state.maxBig ?? 0n;
    if (primary.op === "first") return state.firstBig ?? 0n;
    return state.lastBig ?? 0n;
  }
  if (primary.op === "sum") return state.sumNum;
  if (primary.op === "avg") return state.sumNum / state.n;
  if (primary.op === "min") return state.minNum ?? Number.NEGATIVE_INFINITY;
  if (primary.op === "max") return state.maxNum ?? Number.NEGATIVE_INFINITY;
  if (primary.op === "first") return state.firstNum ?? Number.NEGATIVE_INFINITY;
  return state.lastNum ?? Number.NEGATIVE_INFINITY;
}

function compareOrderVal(a: number | bigint, b: number | bigint): number {
  if (typeof a === "bigint" && typeof b === "bigint") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const na = Number(a);
  const nb = Number(b);
  return na < nb ? -1 : na > nb ? 1 : 0;
}

function compareBuckets(a: BucketAccum, b: BucketAccum, order: CountOrder, op: CountOp, measures: readonly ParsedMeasureSpec[]): number {
  const keyStr = (acc: BucketAccum): string => `${acc.keys.map((k) => k.key).join("\0")}\0${acc.partitionValue}`;
  if (order === "time_asc" || order === "time_desc") {
    const ka = a.keys[0]?.key ?? (a.firstMs === null ? "" : String(a.firstMs));
    const kb = b.keys[0]?.key ?? (b.firstMs === null ? "" : String(b.firstMs));
    const cmp = ka < kb ? -1 : ka > kb ? 1 : 0;
    if (cmp !== 0) return order === "time_asc" ? cmp : -cmp;
    const sa = keyStr(a);
    const sb = keyStr(b);
    return sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  const va = metricOrderValue(a, op, measures);
  const vb = metricOrderValue(b, op, measures);
  const cmp = compareOrderVal(va, vb);
  if (cmp !== 0) return order === "value_desc" ? -cmp : cmp;
  if (a.n !== b.n) return order === "value_desc" ? b.n - a.n : a.n - b.n;
  const sa = keyStr(a);
  const sb = keyStr(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

class IndexCache {
  readonly #combos = new Map<number, ReadonlyMap<string, string>>();
  readonly #kvVals = new Map<number, string>();
  readonly #crews = new Map<number, readonly string[]>();
  readonly #comboStmt;
  readonly #kvStmt;
  readonly #crewStmt;

  constructor(private readonly index: IndexV2Read, private readonly work: Work) {
    this.#comboStmt = index.db.prepare(COUNT_COMBO_POINT_SQL);
    this.#kvStmt = index.db.prepare(COUNT_KV_POINT_SQL);
    this.#crewStmt = index.db.prepare(COUNT_CREW_POINT_SQL);
  }

  kvVal(kvId: number): string {
    const cached = this.#kvVals.get(kvId);
    if (cached !== undefined) return cached;
    const row = this.work.point<{ val: string }>(this.#kvStmt, [kvId]);
    const val = row?.val ?? "";
    this.#kvVals.set(kvId, val);
    return val;
  }

  comboKeys(comboId: number): ReadonlyMap<string, string> {
    const cached = this.#combos.get(comboId);
    if (cached !== undefined) return cached;
    const row = this.work.point<{ keys: string }>(this.#comboStmt, [comboId]);
    const map = new Map<string, string>();
    if (row !== undefined && row.keys !== "") {
      for (const [k, kvId] of comboPairs(row.keys)) {
        map.set(k, this.kvVal(kvId));
      }
    }
    this.#combos.set(comboId, map);
    return map;
  }

  crewHandles(crewId: number): readonly string[] {
    if (crewId === 0) return [];
    const cached = this.#crews.get(crewId);
    if (cached !== undefined) return cached;
    const row = this.work.point<{ handles: string }>(this.#crewStmt, [crewId]);
    const list = row === undefined || row.handles === "" ? [] : row.handles.split("\x1e");
    this.#crews.set(crewId, list);
    return list;
  }
}

export function matchesWhereFilter(val: string | undefined, filter: WhereFilter): boolean {
  if (filter.kind === "enum") {
    if (filter.include.length > 0 && (val === undefined || !filter.include.includes(val))) return false;
    if (filter.exclude.length > 0 && val !== undefined && filter.exclude.includes(val)) return false;
    return true;
  }
  if (filter.kind === "exact") {
    const want = foldText(filter.value);
    return want === "" ? (val === undefined || foldText(val) === "") : (val !== undefined && foldText(val) === want);
  }
  const words = val === undefined ? [] : tokenizeWords(val);
  const foldedVal = val === undefined ? "" : foldText(val);
  const matchesTerm = (term: { readonly text: string; readonly prefix: boolean }): boolean => {
    if (val === undefined) return false;
    const termWords = tokenizeWords(term.text);
    if (termWords.length === 0) return foldedVal === foldText(term.text);
    if (termWords.length === 1) {
      const target = termWords[0]!;
      return term.prefix ? words.some((w) => w.startsWith(target)) : words.includes(target);
    }
    for (let i = 0; i <= words.length - termWords.length; i++) {
      let ok = true;
      for (let j = 0; j < termWords.length; j++) {
        const w = words[i + j]!;
        const tw = termWords[j]!;
        const match = j === termWords.length - 1 && term.prefix ? w.startsWith(tw) : w === tw;
        if (!match) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  };
  for (const group of filter.groups) {
    if (!group.some(matchesTerm)) return false;
  }
  for (const ex of filter.exclude) {
    if (matchesTerm(ex)) return false;
  }
  return true;
}

function inStretches(stretches: readonly TimeStretch[], startMs: number, endMs: number): boolean {
  for (const [from, to] of stretches) {
    const loOk = from === null || endMs >= from;
    const hiOk = to === null || startMs < to;
    if (loOk && hiOk) return true;
  }
  return false;
}

function placeKeyAndLabel(area: PresenceAreaRow, level: PlaceGroupDim): { key: string; label: string; entityId?: string } | null {
  if (level === "place") {
    if (area.place === null) return null;
    return { key: `${area.place}\0${area.city_id ?? ""}\0${area.country}`, label: area.place };
  }
  if (level === "city") {
    if (area.city === null) return null;
    return { key: `${area.city_id ?? area.city}\0${area.country}`, label: `${area.city}, ${area.country}` };
  }
  if (level === "region") {
    if (area.region === null) return null;
    return { key: `${area.region}\0${area.country}`, label: `${area.region}, ${area.country}` };
  }
  return { key: `${area.country_code ?? ""}\0${area.country}`, label: area.country };
}

function areaForFact(
  presence: Presence | undefined,
  row: Pick<FactCoveringRow, "time_ms" | "day" | "date_only">,
): readonly PresenceAreaRow[] {
  if (presence === undefined) return [];
  if (row.date_only === 1) {
    return presence.placedOn(row.day).map((p) => p.area);
  }
  const piece = presence.pieceAt(row.time_ms);
  if (piece === undefined) return [];
  const id = piece.known ?? piece.guessed;
  const area = id === null ? undefined : presence.area(id);
  return area === undefined ? [] : [area];
}

function topPlaceForDays(presence: Presence | undefined, fromDay: string, toDay: string): string | null {
  if (presence === undefined) return null;
  const counts = new Map<string, number>();
  for (let d = fromDay; d <= toDay; d = addDays(d, 1)) {
    const seen = new Set<string>();
    for (const { area } of presence.placedOn(d)) {
      const label = area.place ?? (area.city !== null ? `${area.city}, ${area.country}` : area.country);
      if (label === "" || seen.has(label)) continue;
      seen.add(label);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
  }
  let best: string | null = null;
  let bestN = 0;
  for (const [label, n] of counts) {
    if (n > bestN || (n === bestN && best !== null && label < best)) {
      best = label;
      bestN = n;
    }
  }
  return best;
}

interface ResolvedFilters {
  readonly sourceSet: ReadonlySet<string> | null;
  readonly threadKey: string | null;
  readonly peopleHandleSets: readonly ReadonlySet<string>[] | null;
  readonly peopleIds: readonly string[] | null;
  readonly peopleHandlesRaw: readonly (readonly string[])[] | null;
  readonly peopleMode: PeopleMode;
  readonly placeStretches: { readonly clock: readonly TimeStretch[]; readonly date: readonly TimeStretch[] } | null;
  readonly placeFallbackTerms: readonly string[] | null;
  readonly resolvedPlaceName: string | null;
  readonly resolvedPlaceEntityId: string | null;
  readonly resolvedPlaceAreaIds: readonly number[] | null;
  readonly where: Readonly<Record<string, WhereFilter>> | null;
  readonly extraWhere: Readonly<Record<string, string>> | null;
  readonly groupTime: readonly { readonly dim: TimeGroupDim; readonly value: string }[] | null;
  readonly groupPlace: readonly { readonly level: PlaceGroupDim; readonly key: string; readonly label: string }[] | null;
  readonly partitionFilter: { readonly key: "currency" | "instrument"; readonly value: string } | null;
}

function resolveFilters(
  ctx: CountCtx,
  params: {
    readonly collection: V2Collection;
    readonly sources?: readonly string[];
    readonly thread?: string;
    readonly people?: readonly string[];
    readonly peopleHandles?: readonly (readonly string[])[];
    readonly people_mode: PeopleMode;
    readonly place?: string;
    readonly placeEntityId?: string;
    readonly placeAreaIds?: readonly number[];
    readonly where?: Readonly<Record<string, WhereFilter>>;
    readonly extraWhere?: Readonly<Record<string, string>>;
    readonly groupTime?: readonly { readonly dim: TimeGroupDim; readonly value: string }[];
    readonly groupPlace?: readonly { readonly level: PlaceGroupDim; readonly key: string; readonly label: string }[];
    readonly groupPersonHandles?: readonly string[];
    readonly groupPersonId?: string;
    readonly groupThreadKey?: string;
    readonly partition?: { readonly key: "currency" | "instrument"; readonly value: string };
  },
  fromDescriptor = false,
): ResolvedFilters {
  const { env, gate, lookup } = ctx;
  const sourceSet = params.sources === undefined ? null : new Set(params.sources.map((s) => s.toLowerCase()));
  let threadKey: string | null = params.groupThreadKey ?? null;
  if (params.thread !== undefined) {
    if (fromDescriptor) {
      if (gate.isThreadSealed(params.thread)) {
        v2Error("ENTITY_NOT_FOUND", `thread ${JSON.stringify(params.thread)} was not found`, { field: "thread" });
      }
      threadKey = params.thread;
    } else {
      const resolved = lookup.thread(params.thread, "thread", { allowPerson1on1: true });
      if (resolved.kind === "screen") {
        v2Error("INVALID_ARGUMENT", `${JSON.stringify(params.thread)} is a screen episode, not a thread`, { field: "thread" });
      }
      threadKey = resolved.threadKey;
    }
  }

  let peopleHandleSets: ReadonlySet<string>[] | null = null;
  let peopleIds: string[] | null = null;
  let peopleHandlesRaw: (readonly string[])[] | null = null;
  if (params.people !== undefined && params.people.length > 0) {
    peopleHandleSets = [];
    peopleIds = [];
    peopleHandlesRaw = [];
    for (let i = 0; i < params.people.length; i++) {
      const raw = params.people[i]!;
      const presetHandles = params.peopleHandles?.[i];
      if (fromDescriptor && presetHandles !== undefined && presetHandles.length > 0) {
        if (gate.isPersonSealed(raw)) {
          v2Error("ENTITY_NOT_FOUND", `unknown person ${JSON.stringify(raw)}; call resolve first`, { field: "people" });
        }
        peopleIds.push(raw);
        peopleHandlesRaw.push(presetHandles);
        peopleHandleSets.push(new Set(presetHandles.map(canonicalHandle)));
      } else {
        const res = lookup.person(raw, "people");
        const handles = res.entity.handles.map((h) => (h.id !== "" ? h.id : h.value)).filter((v) => v !== "");
        peopleIds.push(res.entity.entity_id);
        peopleHandlesRaw.push(handles);
        peopleHandleSets.push(res.canonicalHandles);
      }
    }
  }
  if (params.groupPersonHandles !== undefined && params.groupPersonHandles.length > 0) {
    peopleHandleSets = [...(peopleHandleSets ?? []), new Set(params.groupPersonHandles.map(canonicalHandle))];
  }
  if (params.groupPersonId !== undefined) {
    peopleIds = [...(peopleIds ?? []), params.groupPersonId];
  }

  let stretches: { readonly clock: readonly TimeStretch[]; readonly date: readonly TimeStretch[] } | null = null;
  let placeFallbackTerms: string[] | null = null;
  let resolvedPlaceName: string | null = null;
  let resolvedPlaceEntityId: string | null = params.placeEntityId ?? null;
  let resolvedPlaceAreaIds: readonly number[] | null = params.placeAreaIds ?? null;
  if (params.place !== undefined) {
    if (fromDescriptor && params.placeAreaIds !== undefined && params.placeAreaIds.length > 0) {
      resolvedPlaceName = params.place;
    } else {
      const res = lookup.place(params.place, "place");
      if (res.kind === "entity") {
        resolvedPlaceName = res.entity.name;
        resolvedPlaceEntityId = res.entity.entity_id;
        resolvedPlaceAreaIds = res.areaIds ?? resolvedPlaceAreaIds;
      } else {
        resolvedPlaceName = res.query;
        resolvedPlaceAreaIds = res.areaIds ?? resolvedPlaceAreaIds;
      }
    }

    if (env.presence !== undefined) {
      if (resolvedPlaceAreaIds !== null && resolvedPlaceAreaIds.length > 0) {
        stretches = placeStretches(env.presence, { in: resolvedPlaceAreaIds, out: [] }, env.clock);
      } else {
        const terms = placeTermsOf(resolvedPlaceName ?? params.place);
        const kept = placesKept(env.presence.areas, terms);
        const areaSet = areasKept(env.presence.areas, kept);
        stretches = placeStretches(env.presence, areaSet, env.clock);
      }
    } else {
      placeFallbackTerms = [foldText(resolvedPlaceName ?? params.place)];
    }
  }

  return {
    sourceSet,
    threadKey,
    peopleHandleSets,
    peopleIds,
    peopleHandlesRaw,
    peopleMode: params.people_mode,
    placeStretches: stretches,
    placeFallbackTerms,
    resolvedPlaceName,
    resolvedPlaceEntityId,
    resolvedPlaceAreaIds,
    where: params.where ?? null,
    extraWhere: params.extraWhere ?? null,
    groupTime: params.groupTime ?? null,
    groupPlace: params.groupPlace ?? null,
    partitionFilter: params.partition ?? null,
  };
}

function sourceMatches(source: string, slugOf: (s: string) => string, set: ReadonlySet<string>): boolean {
  const lower = source.toLowerCase();
  if (set.has(lower)) return true;
  return set.has(slugOf(source).toLowerCase());
}

function crewMatchesPeople(
  handles: readonly string[],
  filters: ResolvedFilters,
  lookup: V2Lookup,
): boolean {
  if (filters.peopleHandleSets === null && filters.peopleIds === null) return true;
  const canonicalCrew = new Set(handles.map(canonicalHandle));
  const crewPersonIds = new Set<string>();
  for (const h of handles) {
    const p = lookup.personByContact(h);
    if (p !== undefined) crewPersonIds.add(p.entityId);
  }
  const sets = filters.peopleHandleSets ?? [];
  const ids = filters.peopleIds ?? [];
  const count = Math.max(sets.length, ids.length);
  const matchesIndex = (idx: number): boolean => {
    const hSet = sets[idx];
    if (hSet !== undefined) {
      for (const h of hSet) if (canonicalCrew.has(h)) return true;
    }
    const pid = ids[idx];
    if (pid !== undefined && crewPersonIds.has(pid)) return true;
    return false;
  };
  if (filters.peopleMode === "all") {
    for (let i = 0; i < count; i++) if (!matchesIndex(i)) return false;
    return true;
  }
  for (let i = 0; i < count; i++) if (matchesIndex(i)) return true;
  return false;
}

function isFactSealed(
  handles: readonly string[],
  chatKey: string | undefined,
  gate: V2Gate,
): boolean {
  if (!gate.hasSeal) return false;
  if (chatKey !== undefined && chatKey !== "" && gate.isThreadSealed(chatKey)) return true;
  return !gate.allowsHandles(handles);
}

function passesMeasureBounds(
  row: FactCoveringRow,
  measures: readonly ParsedMeasureSpec[],
  minValue: number | undefined,
  maxValue: number | undefined,
  currency: string | undefined,
): boolean {
  if (minValue === undefined && maxValue === undefined) return true;
  const primary = measures[0];
  if (primary === undefined) return true;
  const slot = measureSlotOf(row.of, primary.name);
  const raw = measureSlotVal(row, slot);
  if (raw === null || raw === undefined) return false;
  if (primary.spec.minorUnits === true) {
    if (currency === undefined || currency === "") return false;
    const val = typeof raw === "bigint" ? raw : BigInt(Math.trunc(raw));
    if (minValue !== undefined && val < minorBound(minValue, currency, "ceil")) return false;
    if (maxValue !== undefined && val > minorBound(maxValue, currency, "floor")) return false;
    return true;
  }
  const num = typeof raw === "bigint" ? Number(raw) : raw;
  if (minValue !== undefined && num < minValue) return false;
  if (maxValue !== undefined && num > maxValue) return false;
  return true;
}

function needsPartition(collection: V2Collection, measures: readonly ParsedMeasureSpec[]): "currency" | "instrument" | null {
  if (collection === "payments") return "currency";
  if (collection === "days" && measures.some((m) => m.spec.partitionBy === "instrument")) return "instrument";
  return null;
}

function allOpsRollupCompatible(op: CountOp, measures: readonly ParsedMeasureSpec[]): boolean {
  if (measures.length === 0) return op === "count";
  return measures.every((m) => m.op === "sum" || m.op === "avg");
}

function splitDayTotalRanges(
  time: TimeWindow,
  clock: DaySettings,
): {
  readonly interior: { readonly fromDay?: string; readonly toDay?: string } | null;
  readonly edges: readonly { readonly fromMs: number; readonly toMs: number }[];
} {
  if (time.from_ms === null && time.to_ms === null) {
    return { interior: {}, edges: [] };
  }
  const edges: { fromMs: number; toMs: number }[] = [];
  let interiorFrom: string | undefined;
  let interiorTo: string | undefined;

  const fromDay = time.from_day ?? (time.from_ms === null ? undefined : civilDay(time.from_ms, clock));
  const toDay = time.to_day ?? (time.to_ms === null ? undefined : civilDay(time.to_ms, clock));

  if (fromDay !== undefined && toDay !== undefined && fromDay === toDay) {
    const b = dayBounds(fromDay, clock);
    const wholeFrom = time.from_ms === null || time.from_ms <= b.start_ms;
    const wholeTo = time.to_ms === null || time.to_ms >= b.end_ms - 1;
    if (wholeFrom && wholeTo) {
      return { interior: { fromDay, toDay }, edges: [] };
    }
    return { interior: null, edges: [{ fromMs: time.from_ms ?? b.start_ms, toMs: time.to_ms ?? b.end_ms - 1 }] };
  }

  if (fromDay !== undefined) {
    const b = dayBounds(fromDay, clock);
    if (time.from_ms !== null && time.from_ms > b.start_ms) {
      edges.push({ fromMs: time.from_ms, toMs: b.end_ms - 1 });
      interiorFrom = addDays(fromDay, 1);
    } else {
      interiorFrom = fromDay;
    }
  }

  if (toDay !== undefined) {
    const b = dayBounds(toDay, clock);
    if (time.to_ms !== null && time.to_ms < b.end_ms - 1) {
      edges.push({ fromMs: b.start_ms, toMs: time.to_ms });
      interiorTo = addDays(toDay, -1);
    } else {
      interiorTo = toDay;
    }
  }

  if (interiorFrom !== undefined && interiorTo !== undefined && interiorFrom > interiorTo) {
    return { interior: null, edges };
  }
  return {
    interior: {
      ...(interiorFrom === undefined ? {} : { fromDay: interiorFrom }),
      ...(interiorTo === undefined ? {} : { toDay: interiorTo }),
    },
    edges,
  };
}

function splitTallyMonthRanges(
  time: TimeWindow,
  clock: DaySettings,
): {
  readonly interior: { readonly fromMonth?: string; readonly toMonth?: string } | null;
  readonly edges: readonly { readonly fromMs: number; readonly toMs: number }[];
} {
  if (time.from_ms === null && time.to_ms === null) {
    return { interior: {}, edges: [] };
  }
  const fromDay = time.from_day ?? (time.from_ms === null ? undefined : civilDay(time.from_ms, clock));
  const toDay = time.to_day ?? (time.to_ms === null ? undefined : civilDay(time.to_ms, clock));

  let interiorFromMonth: string | undefined;
  let interiorToMonth: string | undefined;
  const edges: { fromMs: number; toMs: number }[] = [];

  if (fromDay !== undefined) {
    const m = fromDay.slice(0, 7);
    const firstOfM = `${m}-01`;
    const b = dayBounds(firstOfM, clock);
    if (fromDay === firstOfM && (time.from_ms === null || time.from_ms <= b.start_ms)) {
      interiorFromMonth = m;
    } else {
      const endOfM = dayBounds(lastDayOfMonth(m), clock).end_ms - 1;
      const edgeTo = time.to_ms === null ? endOfM : Math.min(time.to_ms, endOfM);
      edges.push({ fromMs: time.from_ms ?? dayBounds(fromDay, clock).start_ms, toMs: edgeTo });
      interiorFromMonth = nextMonth(m);
    }
  }

  if (toDay !== undefined) {
    const m = toDay.slice(0, 7);
    const lastOfM = lastDayOfMonth(m);
    const b = dayBounds(lastOfM, clock);
    if (toDay === lastOfM && (time.to_ms === null || time.to_ms >= b.end_ms - 1)) {
      interiorToMonth = m;
    } else {
      const startOfM = dayBounds(`${m}-01`, clock).start_ms;
      const edgeFrom = time.from_ms === null ? startOfM : Math.max(time.from_ms, startOfM);
      const alreadyCovered = edges.some((e) => e.fromMs <= edgeFrom && e.toMs >= (time.to_ms ?? b.end_ms - 1));
      if (!alreadyCovered) {
        edges.push({ fromMs: edgeFrom, toMs: time.to_ms ?? b.end_ms - 1 });
      }
      interiorToMonth = prevMonth(m);
    }
  }

  if (interiorFromMonth !== undefined && interiorToMonth !== undefined && interiorFromMonth > interiorToMonth) {
    return {
      interior: null,
      edges: [{ fromMs: time.from_ms ?? -9_000_000_000_000, toMs: time.to_ms ?? 9_007_199_254_739 }],
    };
  }
  return {
    interior: {
      ...(interiorFromMonth === undefined ? {} : { fromMonth: interiorFromMonth }),
      ...(interiorToMonth === undefined ? {} : { toMonth: interiorToMonth }),
    },
    edges,
  };
}

function canUseDayTotal(req: ParsedCountRequest, gate: V2Gate): boolean {
  if (!gate.open) return false;
  if (req.query !== undefined || req.where !== undefined || req.sources !== undefined) return false;
  if (req.people !== undefined || req.thread !== undefined || req.place !== undefined) return false;
  if (req.min_value !== undefined || req.max_value !== undefined) return false;
  if (!allOpsRollupCompatible(req.op, req.measures)) return false;
  const dims = req.group_by ?? [];
  if (dims.length === 0) return true;
  const collection = req.collection!;
  if (collection === "days" && dims.includes("instrument")) {
    if (req.measures.length === 0 || req.measures.some((m) => m.name === "steps") || !req.measures.some((m) => m.spec.partitionBy === "instrument")) {
      return false;
    }
  }
  const partKey = needsPartition(collection, req.measures) ?? partitionKeyOf(collection);
  const allowed = new Set<string>(["day", "week", "month", "year", "weekday", "streak"]);
  if (partKey !== null) allowed.add(partKey);
  return dims.every((d) => allowed.has(d));
}

function canUseTallyMonth(req: ParsedCountRequest, gate: V2Gate): boolean {
  const collection = req.collection!;
  if (!TALLY_MONTH_COLLECTIONS.has(collection)) return false;
  if (!gate.open) return false;
  if (req.query !== undefined || req.place !== undefined || req.min_value !== undefined || req.max_value !== undefined) return false;
  if (req.op === "first" || req.op === "last") return false;
  if (!allOpsRollupCompatible(req.op, req.measures)) return false;
  const dims = req.group_by ?? [];
  if (collection === "plays") {
    if (dims.includes("track")) return false;
    if (req.where !== undefined && Object.hasOwn(req.where, "track")) return false;
  }
  const forbidden = new Set(["day", "week", "weekday", "hour", "streak", "item", "place", "city", "region", "country"]);
  if (dims.some((d) => forbidden.has(d))) return false;
  return true;
}

function timeBucketForDim(dim: TimeGroupDim, day: string, timeMs: number, dateOnly: boolean, env: CountEnv): string {
  if (dim === "day") return day;
  if (dim === "month") return day.slice(0, 7);
  if (dim === "year") return day.slice(0, 4);
  if (dim === "week") return isoWeekOfDay(day);
  if (dim === "weekday") return weekdayOfDay(day);
  return hourOfMs(timeMs, dateOnly, env.presence, env.clock);
}

function buildBaseDescriptor(req: ParsedCountRequest, filters?: ResolvedFilters): V2GroupDescriptor {
  const canonicalPeople = filters?.peopleIds !== null && filters?.peopleIds !== undefined && filters.peopleIds.length > 0
    ? filters.peopleIds
    : req.people;
  const canonicalPeopleHandles = filters?.peopleHandlesRaw !== null && filters?.peopleHandlesRaw !== undefined && filters.peopleHandlesRaw.length > 0
    ? filters.peopleHandlesRaw
    : undefined;
  const canonicalThread = filters?.threadKey ?? req.thread;
  const canonicalPlace = filters?.resolvedPlaceName ?? req.place;
  const placeEntityId = filters?.resolvedPlaceEntityId ?? undefined;
  const placeAreaIds = filters?.resolvedPlaceAreaIds ?? undefined;

  return {
    version: 2,
    collection: req.collection!,
    time: req.time,
    ...(req.where === undefined ? {} : { where: req.where }),
    ...(req.sources === undefined ? {} : { sources: req.sources }),
    ...(canonicalPeople === undefined ? {} : { people: canonicalPeople, people_mode: req.people_mode }),
    ...(canonicalPeopleHandles === undefined ? {} : { peopleHandles: canonicalPeopleHandles }),
    ...(canonicalThread === undefined ? {} : { thread: canonicalThread }),
    ...(canonicalPlace === undefined ? {} : { place: canonicalPlace }),
    ...(placeEntityId === undefined ? {} : { placeEntityId }),
    ...(placeAreaIds === undefined ? {} : { placeAreaIds }),
    ...(req.query === undefined ? {} : { query: req.query }),
    ...(req.measures.length === 1 ? { measure: req.measures[0]!.name } : {}),
    ...(req.min_value === undefined ? {} : { min_value: req.min_value }),
    ...(req.max_value === undefined ? {} : { max_value: req.max_value }),
  };
}

function buildRowDescriptor(
  base: V2GroupDescriptor,
  cells: readonly CountGroupKeyCell[],
  partKey: "currency" | "instrument" | null,
  partVal: string,
  personHandles?: readonly string[],
): V2GroupDescriptor {
  const extraWhere: Record<string, string> = {};
  const groupTime: { dim: TimeGroupDim; value: string }[] = [];
  const groupPlace: { level: PlaceGroupDim; key: string; label: string }[] = [];
  let groupPersonId: string | undefined;
  let groupThreadKey: string | undefined;

  for (const cell of cells) {
    if (TIME_DIM_SET.has(cell.dim)) {
      groupTime.push({ dim: cell.dim as TimeGroupDim, value: cell.key });
    } else if (PLACE_DIM_SET.has(cell.dim)) {
      groupPlace.push({ level: cell.dim as PlaceGroupDim, key: cell.key, label: cell.label });
    } else if (cell.dim === "person") {
      groupPersonId = cell.entityId;
    } else if (cell.dim === "chat") {
      groupThreadKey = cell.entityId ?? cell.key;
    } else {
      extraWhere[cell.dim] = cell.key;
    }
  }

  return {
    ...base,
    ...(Object.keys(extraWhere).length > 0 ? { extraWhere } : {}),
    ...(groupTime.length > 0 ? { groupTime } : {}),
    ...(groupPlace.length > 0 ? { groupPlace } : {}),
    ...(groupPersonId !== undefined ? { groupPersonId } : {}),
    ...(personHandles !== undefined && personHandles.length > 0 ? { groupPersonHandles: personHandles } : {}),
    ...(groupThreadKey !== undefined ? { groupThreadKey } : {}),
    ...(partKey !== null && partVal !== "" ? { partition: { key: partKey, value: partVal } } : {}),
  };
}

function personCellsForHandles(handles: readonly string[], lookup: V2Lookup): { readonly cell: CountGroupKeyCell; readonly handles: readonly string[] }[] {
  const byKey = new Map<string, { readonly cell: CountGroupKeyCell; readonly isSelf: boolean; readonly handles: string[] }>();
  for (const h of handles) {
    const info = lookup.personByContact(h);
    const key = info?.entityId ?? canonicalHandle(h);
    const held = byKey.get(key);
    if (held !== undefined) {
      if (!held.handles.includes(h)) held.handles.push(h);
      continue;
    }
    byKey.set(key, info === undefined
      ? { cell: { dim: "person", key, label: h }, isSelf: false, handles: [h] }
      : {
          cell: { dim: "person", key, label: info.name, entityKind: "person", entityId: info.entityId },
          isSelf: info.isSelf,
          handles: info.handles.length > 0 ? [...info.handles] : [h],
        });
  }
  const resolved = [...byKey.values()];
  const nonSelf = resolved.filter((each) => !each.isSelf);
  return (nonSelf.length > 0 ? nonSelf : resolved).map(({ cell, handles: held }) => ({ cell, handles: held }));
}

function dimValuesForFact(
  dim: string,
  row: { readonly day: string; readonly time_ms: number; readonly date_only: number },
  keys: ReadonlyMap<string, string>,
  crewHandles: readonly string[],
  collection: V2Collection,
  ctx: CountCtx,
): { readonly cell: CountGroupKeyCell; readonly personHandles?: readonly string[] }[] {
  if (TIME_DIM_SET.has(dim)) {
    const val = timeBucketForDim(dim as TimeGroupDim, row.day, row.time_ms, row.date_only === 1, ctx.env);
    return [{ cell: { dim, key: val, label: val } }];
  }
  if (dim === "person") {
    return personCellsForHandles(crewHandles, ctx.lookup);
  }
  if (dim === "chat") {
    const rawChat = keys.get("chat");
    if (rawChat === undefined || rawChat === "") return [];
    const info = ctx.lookup.threadByKey(rawChat);
    return [{
      cell: {
        dim: "chat",
        key: rawChat,
        label: info?.title ?? rawChat,
        entityKind: "thread",
        entityId: rawChat,
        ...(info?.source_slug === undefined ? {} : { subtitle: info.source_slug }),
      },
    }];
  }
  if (PLACE_DIM_SET.has(dim)) {
    if (collection === "stays") {
      const stayVal = keys.get(dim);
      if (stayVal !== undefined && stayVal !== "") {
        return [{ cell: { dim, key: stayVal, label: stayVal, entityKind: "place" } }];
      }
    }
    const areas = areaForFact(ctx.env.presence, row);
    const seen = new Set<string>();
    const out: { cell: CountGroupKeyCell }[] = [];
    for (const area of areas) {
      const pk = placeKeyAndLabel(area, dim as PlaceGroupDim);
      if (pk === null || seen.has(pk.key)) continue;
      seen.add(pk.key);
      out.push({ cell: { dim, key: pk.key, label: pk.label, entityKind: "place" } });
    }
    return out;
  }
  const raw = keys.get(dim);
  if (raw === undefined || raw === "") return [];
  return [{ cell: { dim, key: raw, label: raw } }];
}

function cartesianCells(
  lists: readonly (readonly { readonly cell: CountGroupKeyCell; readonly personHandles?: readonly string[] }[])[],
): { readonly cells: readonly CountGroupKeyCell[]; readonly personHandles?: readonly string[] }[] {
  if (lists.length === 0) return [{ cells: [] }];
  if (lists.length === 1) {
    return lists[0]!.map((item) => ({
      cells: [item.cell],
      ...(item.personHandles === undefined ? {} : { personHandles: item.personHandles }),
    }));
  }
  const out: { readonly cells: readonly CountGroupKeyCell[]; readonly personHandles?: readonly string[] }[] = [];
  for (const a of lists[0]!) {
    for (const b of lists[1]!) {
      const handles = a.personHandles ?? b.personHandles;
      out.push({
        cells: [a.cell, b.cell],
        ...(handles === undefined ? {} : { personHandles: handles }),
      });
    }
  }
  return out;
}

interface ScannedBounds {
  count: number;
  minDay: string;
  maxDay: string;
  minTimeMs: number;
  maxTimeMs: number;
}

function emptyScannedBounds(): ScannedBounds {
  return {
    count: 0,
    minDay: "",
    maxDay: "",
    minTimeMs: Number.POSITIVE_INFINITY,
    maxTimeMs: Number.NEGATIVE_INFINITY,
  };
}

function recordScannedRow(bounds: ScannedBounds, day: string, timeMs: number | null): void {
  bounds.count += 1;
  if (day !== "") {
    if (bounds.minDay === "" || day < bounds.minDay) bounds.minDay = day;
    if (bounds.maxDay === "" || day > bounds.maxDay) bounds.maxDay = day;
  }
  if (timeMs !== null && Number.isFinite(timeMs)) {
    if (timeMs < bounds.minTimeMs) bounds.minTimeMs = timeMs;
    if (timeMs > bounds.maxTimeMs) bounds.maxTimeMs = timeMs;
  }
}

function boundsFromRows(rows: readonly { readonly day: string; readonly time_ms?: number | null; readonly start_ms?: number | null }[]): ScannedBounds {
  const b = emptyScannedBounds();
  for (const r of rows) {
    const t = r.time_ms !== undefined ? r.time_ms : (r.start_ms ?? null);
    recordScannedRow(b, r.day, t);
  }
  return b;
}

function formatUtcIsoSecond(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

function throwScanLimit(bounds: ScannedBounds, scanLimit: number, ascending = false): never {
  if (bounds.count === 0 || bounds.minDay === "" || bounds.maxDay === "") {
    v2Error(
      "SCAN_LIMIT_REACHED",
      `count exceeded the ${scanLimit.toLocaleString("en-US")}-row scan limit; narrow from/to or add a filter`,
    );
  }
  let fitFrom: string;
  let fitTo: string;
  if (bounds.minDay < bounds.maxDay) {
    if (ascending) {
      fitFrom = bounds.minDay;
      fitTo = addDays(bounds.maxDay, -1);
    } else {
      fitFrom = addDays(bounds.minDay, 1);
      fitTo = bounds.maxDay;
    }
  } else if (Number.isFinite(bounds.minTimeMs) && Number.isFinite(bounds.maxTimeMs)) {
    let loSec = Math.floor(bounds.minTimeMs / 1000) * 1000;
    let hiSec = Math.ceil(bounds.maxTimeMs / 1000) * 1000;
    if (ascending) {
      const narrowedHi = hiSec - 1000;
      if (narrowedHi >= loSec) hiSec = narrowedHi;
    } else {
      const narrowedLo = loSec + 1000;
      if (narrowedLo <= hiSec) loSec = narrowedLo;
    }
    fitFrom = formatUtcIsoSecond(loSec);
    fitTo = formatUtcIsoSecond(hiSec);
  } else {
    fitFrom = bounds.minDay;
    fitTo = bounds.maxDay;
  }
  v2Error(
    "SCAN_LIMIT_REACHED",
    `count exceeded the ${scanLimit.toLocaleString("en-US")}-row scan limit; narrow from/to to ${fitFrom}..${fitTo} or add a filter`,
    { fits: { from: fitFrom, to: fitTo } },
  );
}

function isWorkBudgetError(error: unknown): boolean {
  if (error instanceof Refusal && error.code === "TOO_BROAD") return true;
  if (error instanceof Error && error.message.includes("no row left of a budget")) return true;
  return false;
}

function evaluateFactAgainstFilters(
  row: FactCoveringRow,
  keys: ReadonlyMap<string, string>,
  crewHandles: readonly string[],
  filters: ResolvedFilters,
  measures: readonly ParsedMeasureSpec[],
  minValue: number | undefined,
  maxValue: number | undefined,
  ctx: CountCtx,
): boolean {
  const { env, lookup, slugOf } = ctx;
  if (filters.sourceSet !== null && !sourceMatches(row.source, slugOf, filters.sourceSet)) return false;
  if (filters.threadKey !== null && keys.get("chat") !== filters.threadKey) return false;
  if (filters.where !== null) {
    for (const [k, wf] of Object.entries(filters.where)) {
      if (!matchesWhereFilter(keys.get(k), wf)) return false;
    }
  }
  if (filters.extraWhere !== null) {
    for (const [k, expected] of Object.entries(filters.extraWhere)) {
      if (keys.get(k) !== expected) return false;
    }
  }
  if (filters.partitionFilter !== null) {
    if ((keys.get(filters.partitionFilter.key) ?? "") !== filters.partitionFilter.value) return false;
  }
  if (!crewMatchesPeople(crewHandles, filters, lookup)) return false;
  if (filters.placeStretches !== null) {
    const ok = row.date_only === 1
      ? inStretches(filters.placeStretches.date, row.start_ms, row.end_ms)
      : inStretches(filters.placeStretches.clock, row.time_ms, Math.max(row.time_ms + 1, row.end_ms));
    if (!ok) return false;
  } else if (filters.placeFallbackTerms !== null) {
    const candidate = [keys.get("place"), keys.get("city"), keys.get("country")]
      .filter((v): v is string => v !== undefined && v !== "")
      .map(foldText)
      .join(" ");
    if (!filters.placeFallbackTerms.some((term) => candidate.includes(term))) return false;
  }
  if (filters.groupTime !== null) {
    for (const gt of filters.groupTime) {
      const actual = timeBucketForDim(gt.dim, row.day, row.time_ms, row.date_only === 1, env);
      if (actual !== gt.value) return false;
    }
  }
  if (filters.groupPlace !== null) {
    const areas = areaForFact(env.presence, row);
    for (const gp of filters.groupPlace) {
      let matched = false;
      if (row.of === "stays" && keys.get(gp.level) === gp.key) matched = true;
      if (!matched) {
        for (const area of areas) {
          const pk = placeKeyAndLabel(area, gp.level);
          if (pk !== null && pk.key === gp.key) {
            matched = true;
            break;
          }
        }
      }
      if (!matched) return false;
    }
  }
  const currency = keys.get("currency");
  if (!passesMeasureBounds(row, measures, minValue, maxValue, currency)) return false;
  return true;
}

function factAllowed(row: FactCoveringRow, gate: V2Gate): boolean {
  return !gate.isNarrowed || gate.allowsAccounts(accountsRestedOn({ accounts: row.accounts ?? "", source: row.source }), row.time_ms, true);
}

function buildItemRow(
  full: FactFullRow,
  cache: IndexCache,
  measures: readonly ParsedMeasureSpec[],
  slugOf: (s: string) => string,
): CountItemRow {
  const keysMap = cache.comboKeys(full.combo);
  const keysObj: Record<string, string> = {};
  for (const [k, v] of keysMap) keysObj[k] = v;
  const currency = keysObj["currency"] ?? "";
  const catalogEntry = COLLECTION_CATALOG[full.of as V2Collection];
  const measureList = measures.length > 0
    ? measures
    : Object.entries(catalogEntry.measures).map(([name, spec]) => ({ name, op: spec.defaultOp, spec }));
  const renderedMeasures: Record<string, CountMetricValue> = {};
  for (const m of measureList) {
    const slot = measureSlotOf(full.of, m.name);
    const val = measureSlotVal(full, slot);
    if (m.spec.minorUnits === true) {
      const big = val === null ? null : (typeof val === "bigint" ? val : BigInt(Math.trunc(val)));
      renderedMeasures[m.name] = {
        kind: "minor",
        value: big,
        currency,
        formatted: big === null ? null : formatMinorUnits(big, currency),
      };
    } else {
      renderedMeasures[m.name] = {
        kind: "number",
        value: val === null ? null : (typeof val === "bigint" ? Number(val) : val),
      };
    }
  }
  return {
    sort_key: full.sort_key,
    fact_id: full.id,
    day: full.day,
    time_ms: full.time_ms,
    start_ms: full.start_ms,
    end_ms: full.end_ms,
    date_only: full.date_only === 1,
    source: full.source,
    source_slug: slugOf(full.source),
    record: parseRecordKey(full.record),
    unit: full.unit,
    item: full.item,
    keys: keysObj,
    who: cache.crewHandles(full.crew),
    measures: renderedMeasures,
  };
}

function finalizeBuckets(
  req: ParsedCountRequest,
  totalsMap: Map<string, BucketAccum>,
  groupsMap: Map<string, BucketAccum>,
  partKey: "currency" | "instrument" | null,
  executionPath: CountExecutionPath,
  matchedFacts: number,
  valuedFacts: number,
  outsideAccess: boolean,
  offset: number,
): CountResult {
  const collection = req.collection!;
  const groupBy = req.group_by ?? [];
  const totalsSorted = [...totalsMap.values()].sort((a, b) => compareBuckets(a, b, "value_desc", req.op, req.measures));
  const totals: CountTotalPartition[] = totalsSorted.map((acc) => {
    const measuresOut: Record<string, CountMetricValue> = {};
    if (req.measures.length === 0 && (req.op === "first" || req.op === "last")) {
      measuresOut[req.op] = req.op === "first"
        ? { kind: "time", ms: acc.firstMs, day: acc.firstDay, sort_key: acc.firstSortKey }
        : { kind: "time", ms: acc.lastMs, day: acc.lastDay, sort_key: acc.lastSortKey };
    } else {
      for (let i = 0; i < req.measures.length; i++) {
        const m = req.measures[i]!;
        measuresOut[m.name] = finalizeMeasure(acc.measures[i]!, m, acc.partitionValue);
      }
    }
    const valued = req.measures.length === 0 ? acc.n : acc.measures[0]!.n;
    return {
      ...(partKey === null ? {} : { partitionKey: partKey, partitionValue: acc.partitionValue }),
      n: acc.n,
      valued,
      missing: Math.max(0, acc.n - valued),
      measures: measuresOut,
      first_ms: acc.firstMs,
      last_ms: acc.lastMs,
      descriptor: acc.descriptor,
    };
  });

  const sortedGroups = [...groupsMap.values()].sort((a, b) => compareBuckets(a, b, req.order, req.op, req.measures));
  const totalGroups = sortedGroups.length;
  const page = sortedGroups.slice(offset, offset + req.limit);
  const remainingGroups = Math.max(0, totalGroups - (offset + page.length));
  const rows: CountGroupRow[] = page.map((acc) => {
    const measuresOut: Record<string, CountMetricValue> = {};
    if (req.measures.length === 0 && (req.op === "first" || req.op === "last")) {
      measuresOut[req.op] = req.op === "first"
        ? { kind: "time", ms: acc.firstMs, day: acc.firstDay, sort_key: acc.firstSortKey }
        : { kind: "time", ms: acc.lastMs, day: acc.lastDay, sort_key: acc.lastSortKey };
    } else {
      for (let i = 0; i < req.measures.length; i++) {
        const m = req.measures[i]!;
        measuresOut[m.name] = finalizeMeasure(acc.measures[i]!, m, acc.partitionValue);
      }
    }
    return {
      keys: acc.keys,
      ...(partKey !== null && acc.partitionValue !== "" ? { partitionValue: acc.partitionValue } : {}),
      n: acc.n,
      valued: req.measures.length === 0 ? acc.n : acc.measures[0]!.n,
      measures: measuresOut,
      first_ms: acc.firstMs,
      last_ms: acc.lastMs,
      descriptor: acc.descriptor,
    };
  });

  return {
    collection,
    op: req.op,
    measures: req.measures,
    group_by: groupBy,
    mode: groupBy.length === 0 ? "total" : "grouped",
    executionPath,
    time: req.time,
    matchedFacts,
    valuedFacts,
    missingFacts: Math.max(0, matchedFacts - valuedFacts),
    totals,
    rows,
    totalGroups,
    remainingGroups,
    hasMore: remainingGroups > 0,
    ...(remainingGroups > 0 ? { nextCursorState: { kind: "count_offset", offset: offset + page.length } } : {}),
    outsideAccess,
  };
}

function finalizeStreaks(
  req: ParsedCountRequest,
  dayCounts: ReadonlyMap<string, number>,
  totalsMap: Map<string, BucketAccum>,
  partKey: "currency" | "instrument" | null,
  executionPath: CountExecutionPath,
  matchedFacts: number,
  valuedFacts: number,
  outsideAccess: boolean,
  offset: number,
  env: CountEnv,
  baseDesc?: V2GroupDescriptor,
): CountResult {
  const base = baseDesc ?? buildBaseDescriptor(req);
  const daysSorted = [...dayCounts.keys()].sort();
  const streaksAll: CountStreakRow[] = [];
  let runStart = "";
  let runEnd = "";
  let runDays = 0;
  let runFacts = 0;

  const flush = (): void => {
    if (runDays <= 0) return;
    streaksAll.push({
      from_day: runStart,
      to_day: runEnd,
      days: runDays,
      facts: runFacts,
      top_place: topPlaceForDays(env.presence, runStart, runEnd),
      descriptor: {
        ...base,
        streakRange: { from_day: runStart, to_day: runEnd },
      },
    });
  };

  for (const d of daysSorted) {
    const count = dayCounts.get(d) ?? 0;
    if (count <= 0) continue;
    if (runDays === 0) {
      runStart = d;
      runEnd = d;
      runDays = 1;
      runFacts = count;
    } else if (addDays(runEnd, 1) === d) {
      runEnd = d;
      runDays += 1;
      runFacts += count;
    } else {
      flush();
      runStart = d;
      runEnd = d;
      runDays = 1;
      runFacts = count;
    }
  }
  flush();

  streaksAll.sort((a, b) => {
    if (req.order === "time_asc") return a.from_day.localeCompare(b.from_day);
    if (req.order === "time_desc") return b.to_day.localeCompare(a.to_day);
    if (req.order === "value_asc") return a.days - b.days || a.to_day.localeCompare(b.to_day);
    return b.days - a.days || b.to_day.localeCompare(a.to_day);
  });

  const page = streaksAll.slice(offset, offset + req.limit);
  const remaining = Math.max(0, streaksAll.length - (offset + page.length));
  const baseResult = finalizeBuckets(req, totalsMap, new Map(), partKey, executionPath, matchedFacts, valuedFacts, outsideAccess, 0);

  return {
    ...baseResult,
    mode: "streak",
    rows: [],
    streaks: page,
    totalGroups: streaksAll.length,
    remainingGroups: remaining,
    hasMore: remaining > 0,
    ...(remaining > 0 ? { nextCursorState: { kind: "count_offset", offset: offset + page.length } } : {}),
  };
}

export function executeCount(
  req: ParsedCountRequest,
  env: CountEnv,
  cursorState?: CountCursorState,
): CountResult {
  const collection = req.collection;
  if (collection === undefined) {
    v2Error("INVALID_ARGUMENT", "`collection` is required on `count`", { field: "collection" });
  }
  const scanLimit = env.scanLimit ?? COUNT_SCAN;
  const scannedBounds = emptyScannedBounds();
  let scanAscending = false;
  try {
    return executeCountInner(req, collection, env, cursorState, scanLimit, scannedBounds, (asc) => {
      scanAscending = asc;
    });
  } catch (error) {
    if (isWorkBudgetError(error)) {
      throwScanLimit(scannedBounds, scanLimit, scanAscending);
    }
    throw error;
  }
}

function executeCountInner(
  req: ParsedCountRequest,
  collection: V2Collection,
  env: CountEnv,
  cursorState: CountCursorState | undefined,
  scanLimit: number,
  scannedBounds: ScannedBounds,
  setScanAscending: (asc: boolean) => void,
): CountResult {
  const ctx = openCountCtx(env);
  const { gate, lookup, slugOf } = ctx;
  const groupBy = req.group_by ?? [];
  const isStreak = groupBy.length === 1 && groupBy[0] === "streak";
  const isItem = groupBy.length === 1 && groupBy[0] === "item";
  const offset = cursorState?.kind === "count_offset" ? cursorState.offset : 0;
  const partKey = needsPartition(collection, req.measures);
  const collectionPartKey = partitionKeyOf(collection);
  let baseDesc = buildBaseDescriptor(req);
  const measureSlots = req.measures.map((m) => measureSlotOf(collection, m.name));

  const totalsMap = new Map<string, BucketAccum>();
  const groupsMap = new Map<string, BucketAccum>();
  const streakDayCounts = new Map<string, number>();

  const getTotalBucket = (partVal: string): BucketAccum => {
    const key = partKey === null ? "" : partVal;
    let bucket = totalsMap.get(key);
    if (bucket === undefined) {
      bucket = {
        keys: [],
        partitionValue: key,
        n: 0,
        firstMs: null,
        firstDay: null,
        firstSortKey: null,
        lastMs: null,
        lastDay: null,
        lastSortKey: null,
        measures: req.measures.map(() => emptyMeasureState()),
        descriptor: partKey === null || key === "" ? baseDesc : { ...baseDesc, partition: { key: partKey, value: key } },
      };
      totalsMap.set(key, bucket);
    }
    return bucket;
  };

  const getGroupBucket = (
    cells: readonly CountGroupKeyCell[],
    partVal: string,
    personHandles?: readonly string[],
  ): BucketAccum => {
    const effPart = partKey === null ? "" : partVal;
    const key = `${cells.map((c) => `${c.dim}=${c.key}`).join("\x1e")}\x1d${effPart}`;
    let bucket = groupsMap.get(key);
    if (bucket === undefined) {
      bucket = {
        keys: cells,
        partitionValue: effPart,
        n: 0,
        firstMs: null,
        firstDay: null,
        firstSortKey: null,
        lastMs: null,
        lastDay: null,
        lastSortKey: null,
        measures: req.measures.map(() => emptyMeasureState()),
        descriptor: buildRowDescriptor(baseDesc, cells, partKey, effPart, personHandles),
      };
      groupsMap.set(key, bucket);
    }
    return bucket;
  };

  let matchedFacts = 0;
  let valuedFacts = 0;
  let outsideAccess = false;

  const accumulateFact = (
    row: FactCoveringRow,
    keys: ReadonlyMap<string, string>,
    crewHandles: readonly string[],
  ): void => {
    const partVal = partKey === null ? "" : (keys.get(partKey) ?? "");
    const total = getTotalBucket(partVal);
    total.n += 1;
    matchedFacts += 1;
    addTiming(total, row.time_ms, row.time_ms, row.day, row.day, row.sort_key);
    let primaryValued = req.measures.length === 0;
    for (let i = 0; i < req.measures.length; i++) {
      const m = req.measures[i]!;
      const added = addFactMeasure(total.measures[i]!, measureSlotVal(row, measureSlots[i]!), row.sort_key, m.spec.minorUnits === true);
      if (i === 0 && added) primaryValued = true;
    }
    if (primaryValued) valuedFacts += 1;

    if (isStreak) {
      streakDayCounts.set(row.day, (streakDayCounts.get(row.day) ?? 0) + 1);
      return;
    }
    if (groupBy.length === 0) return;

    const dimLists = groupBy.map((dim) => dimValuesForFact(dim, row, keys, crewHandles, collection, ctx));
    if (dimLists.some((list) => list.length === 0)) return;
    for (const combo of cartesianCells(dimLists)) {
      const bucket = getGroupBucket(combo.cells, partVal, combo.personHandles);
      bucket.n += 1;
      addTiming(bucket, row.time_ms, row.time_ms, row.day, row.day, row.sort_key);
      for (let i = 0; i < req.measures.length; i++) {
        const m = req.measures[i]!;
        addFactMeasure(bucket.measures[i]!, measureSlotVal(row, measureSlots[i]!), row.sort_key, m.spec.minorUnits === true);
      }
    }
  };

  if (!isItem && canUseDayTotal(req, gate)) {
    const { interior, edges } = splitDayTotalRanges(req.time, env.clock);
    if (interior !== null) {
      const { rows, more } = env.index.walkDayTotals(
        {
          of: collection,
          ...(interior.fromDay === undefined ? {} : { fromDay: interior.fromDay }),
          ...(interior.toDay === undefined ? {} : { toDay: interior.toDay }),
          newest: false,
          limit: ROLLUP_DAY_TOTAL_LIMIT,
        },
        env.work,
      );
      for (const dt of rows) recordScannedRow(scannedBounds, dt.day, dt.t);
      if (more || env.work.out) throwScanLimit(scannedBounds, scanLimit, true);
      for (const dt of rows) {
        const partVal = partKey === null ? "" : dt.partition;
        const total = getTotalBucket(partVal);
        total.n += dt.n;
        matchedFacts += dt.n;
        addTiming(total, dt.t, dt.u, dt.day, dt.day, null);
        if (req.measures.length === 0) {
          valuedFacts += dt.n;
        } else {
          for (let i = 0; i < req.measures.length; i++) {
            const m = req.measures[i]!;
            const s = dayTotalSlot(dt, measureSlots[i]!);
            addRollupMeasure(total.measures[i]!, s.n, s.sum, m.spec.minorUnits === true);
            if (i === 0) valuedFacts += s.n;
          }
        }
        if (isStreak) {
          if (dt.n > 0) streakDayCounts.set(dt.day, (streakDayCounts.get(dt.day) ?? 0) + dt.n);
          continue;
        }
        if (groupBy.length === 0) continue;
        const cells: CountGroupKeyCell[] = [];
        for (const dim of groupBy) {
          if (dim === partKey || (collectionPartKey !== null && dim === collectionPartKey)) {
            if (dt.partition === "") {
              cells.length = 0;
              break;
            }
            cells.push({ dim, key: dt.partition, label: dt.partition });
          } else {
            const val = timeBucketForDim(dim as TimeGroupDim, dt.day, dt.t, false, env);
            cells.push({ dim, key: val, label: val });
          }
        }
        if (cells.length !== groupBy.length) continue;
        const bucket = getGroupBucket(cells, partVal);
        bucket.n += dt.n;
        addTiming(bucket, dt.t, dt.u, dt.day, dt.day, null);
        for (let i = 0; i < req.measures.length; i++) {
          const m = req.measures[i]!;
          const s = dayTotalSlot(dt, measureSlots[i]!);
          addRollupMeasure(bucket.measures[i]!, s.n, s.sum, m.spec.minorUnits === true);
        }
      }
    }
    if (edges.length > 0) {
      const cache = new IndexCache(env.index, env.work);
      for (const edge of edges) {
        const { rows, more } = env.index.walkFacts(
          { of: collection, fromMs: edge.fromMs, toMs: edge.toMs, newest: true, limit: scanLimit },
          env.work,
        );
        for (const r of rows) recordScannedRow(scannedBounds, r.day, r.time_ms);
        if (more || env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
        for (const row of rows) {
          if (env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
          accumulateFact(row, cache.comboKeys(row.combo), cache.crewHandles(row.crew));
        }
      }
    }
    return isStreak
      ? finalizeStreaks(req, streakDayCounts, totalsMap, partKey, "day_total", matchedFacts, valuedFacts, outsideAccess, offset, env, baseDesc)
      : finalizeBuckets(req, totalsMap, groupsMap, partKey, "day_total", matchedFacts, valuedFacts, outsideAccess, offset);
  }

  const filters = resolveFilters(ctx, {
    collection,
    ...(req.sources === undefined ? {} : { sources: req.sources }),
    ...(req.thread === undefined ? {} : { thread: req.thread }),
    ...(req.people === undefined ? {} : { people: req.people }),
    people_mode: req.people_mode,
    ...(req.place === undefined ? {} : { place: req.place }),
    ...(req.where === undefined ? {} : { where: req.where }),
  });
  baseDesc = buildBaseDescriptor(req, filters);

  if (!isItem && canUseTallyMonth(req, gate)) {
    const { interior, edges } = splitTallyMonthRanges(req.time, env.clock);
    if (interior !== null) {
      const cache = new IndexCache(env.index, env.work);
      const { rows, more } = env.index.walkTallyMonths(
        {
          of: collection,
          ...(interior.fromMonth === undefined ? {} : { fromMonth: interior.fromMonth }),
          ...(interior.toMonth === undefined ? {} : { toMonth: interior.toMonth }),
          newest: false,
          limit: ROLLUP_TALLY_MONTH_LIMIT,
        },
        env.work,
      );
      for (const tm of rows) recordScannedRow(scannedBounds, `${tm.month}-01`, tm.t);
      if (more || env.work.out) throwScanLimit(scannedBounds, scanLimit, true);
      for (const tm of rows) {
        if (env.work.out) throwScanLimit(scannedBounds, scanLimit, true);
        if (filters.sourceSet !== null && !sourceMatches(tm.source, slugOf, filters.sourceSet)) continue;
        const keys = cache.comboKeys(tm.combo);
        if (filters.threadKey !== null && keys.get("chat") !== filters.threadKey) continue;
        if (filters.where !== null) {
          let ok = true;
          for (const [k, wf] of Object.entries(filters.where)) {
            if (!matchesWhereFilter(keys.get(k), wf)) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
        }
        const crewHandles = cache.crewHandles(tm.crew);
        if (!crewMatchesPeople(crewHandles, filters, lookup)) continue;

        const firstDay = civilDay(tm.t, env.clock);
        const lastDay = civilDay(tm.u, env.clock);
        const total = getTotalBucket("");
        total.n += tm.n;
        matchedFacts += tm.n;
        addTiming(total, tm.t, tm.u, firstDay, lastDay, null);
        if (req.measures.length === 0) {
          valuedFacts += tm.n;
        } else {
          for (let i = 0; i < req.measures.length; i++) {
            const m = req.measures[i]!;
            const s = tallyMonthSlot(tm, measureSlots[i]!);
            addRollupMeasure(total.measures[i]!, s.n, s.sum, m.spec.minorUnits === true);
            if (i === 0) valuedFacts += s.n;
          }
        }
        if (groupBy.length === 0) continue;
        const fakeRow = { day: `${tm.month}-01`, time_ms: tm.t, date_only: 0 };
        const dimLists = groupBy.map((dim) => dimValuesForFact(dim, fakeRow, keys, crewHandles, collection, ctx));
        if (dimLists.some((list) => list.length === 0)) continue;
        for (const combo of cartesianCells(dimLists)) {
          const bucket = getGroupBucket(combo.cells, "", combo.personHandles);
          bucket.n += tm.n;
          addTiming(bucket, tm.t, tm.u, firstDay, lastDay, null);
          for (let i = 0; i < req.measures.length; i++) {
            const m = req.measures[i]!;
            const s = tallyMonthSlot(tm, measureSlots[i]!);
            addRollupMeasure(bucket.measures[i]!, s.n, s.sum, m.spec.minorUnits === true);
          }
        }
      }
      for (const edge of edges) {
        const { rows: edgeRows, more: edgeMore } = env.index.walkFacts(
          { of: collection, fromMs: edge.fromMs, toMs: edge.toMs, newest: true, limit: scanLimit },
          env.work,
        );
        for (const r of edgeRows) recordScannedRow(scannedBounds, r.day, r.time_ms);
        if (edgeMore || env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
        for (const row of edgeRows) {
          if (env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
          const keys = cache.comboKeys(row.combo);
          const crewHandles = cache.crewHandles(row.crew);
          if (!evaluateFactAgainstFilters(row, keys, crewHandles, filters, req.measures, req.min_value, req.max_value, ctx)) continue;
          accumulateFact(row, keys, crewHandles);
        }
      }
      return finalizeBuckets(req, totalsMap, groupsMap, partKey, "tally_month", matchedFacts, valuedFacts, outsideAccess, offset);
    }
  }

  const cache = new IndexCache(env.index, env.work);
  const fullRowCache = new Map<number, FactFullRow | undefined>();
  const matchedItemRows: FactCoveringRow[] = [];
  let executionPath: CountExecutionPath = "fact_of";

  if (req.query !== undefined && collection !== "messages") {
    executionPath = "fact_fts";
    const compiled = compileFtsQuery(req.query, {
      columns: ["body_col"],
      tagsFilter: collectionTagV2(collection),
    });
    if (compiled.match !== null) {
      const fromSortKey = req.time.from_ms === null ? undefined : slotMs(req.time.from_ms);
      const toSortKey = req.time.to_ms === null ? undefined : slotMs(req.time.to_ms) + 999;
      const fromYear = req.time.from_day?.slice(0, 4) ?? (req.time.from_ms === null ? undefined : civilDay(req.time.from_ms, env.clock).slice(0, 4));
      const toYear = req.time.to_day?.slice(0, 4) ?? (req.time.to_ms === null ? undefined : civilDay(req.time.to_ms, env.clock).slice(0, 4));
      const { hits, capped } = env.index.scanFactFts(
        {
          match: compiled.match,
          ...(fromSortKey === undefined ? {} : { fromSortKey }),
          ...(toSortKey === undefined ? {} : { toSortKey }),
          ...(fromYear === undefined ? {} : { fromYear }),
          ...(toYear === undefined ? {} : { toYear }),
          newest: true,
          limit: scanLimit,
        },
        env.work,
      );
      for (const h of hits) recordScannedRow(scannedBounds, h.fact.day, h.fact.time_ms);
      if (capped || env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
      for (const hit of hits) {
        if (env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
        const fact = hit.fact;
        if (fact.of !== collection) continue;
        if (req.time.from_ms !== null && fact.time_ms < req.time.from_ms) continue;
        if (req.time.to_ms !== null && fact.time_ms > req.time.to_ms) continue;
        fullRowCache.set(fact.sort_key, fact);
        if (!factAllowed(fact, gate)) {
          outsideAccess = true;
          continue;
        }
        const keys = cache.comboKeys(fact.combo);
        const crewHandles = cache.crewHandles(fact.crew);
        if (isFactSealed(crewHandles, keys.get("chat"), gate)) continue;
        if (!evaluateFactAgainstFilters(fact, keys, crewHandles, filters, req.measures, req.min_value, req.max_value, ctx)) continue;
        if (isItem) matchedItemRows.push(fact);
        accumulateFact(fact, keys, crewHandles);
      }
    }
  } else if (req.query !== undefined && collection === "messages") {
    executionPath = "messages_fts";
    const tagsParts = [familyTagV2("messages")];
    if (filters.threadKey !== null) tagsParts.push(threadTagV2(filters.threadKey));
    const compiled = compileFtsQuery(req.query, { tagsFilter: tagsParts.join(" AND ") });
    if (compiled.match !== null) {
      const fromSlot = req.time.from_ms === null ? undefined : slotMs(req.time.from_ms - MAX_BURST_SPAN_MS);
      const toSlot = req.time.to_ms === null ? undefined : slotMs(req.time.to_ms) + 999;
      const fromYear = req.time.from_day?.slice(0, 4) ?? (req.time.from_ms === null ? undefined : civilDay(req.time.from_ms, env.clock).slice(0, 4));
      const toYear = req.time.to_day?.slice(0, 4) ?? (req.time.to_ms === null ? undefined : civilDay(req.time.to_ms, env.clock).slice(0, 4));
      const scanned = env.index.scanUnits(
        {
          match: compiled.match,
          ...(fromSlot === undefined ? {} : { fromSlot }),
          ...(toSlot === undefined ? {} : { toSlot }),
          ...(fromYear === undefined ? {} : { fromYear }),
          ...(toYear === undefined ? {} : { toYear }),
          newest: true,
          budget: scanLimit,
          newestYearBudget: Math.max(1, Math.floor(scanLimit * 0.5)),
        },
        env.work,
      );
      for (const h of scanned.hits) recordScannedRow(scannedBounds, h.unit.day, h.unit.start_ms);
      if (scanned.capped || env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
      const matchedRecordKeys = new Set<string>();
      const matchedThreadTimes = new Set<string>();
      const matchedTimeMs = new Set<number>();
      let minMatchedSliceMs = Number.POSITIVE_INFINITY;
      let maxMatchedSliceMs = Number.NEGATIVE_INFINITY;

      for (const hit of scanned.hits) {
        if (hit.unit.family !== "messages") continue;
        let slices: UnitItemSlice[] = [];
        try {
          slices = JSON.parse(hit.unit.items_json) as UnitItemSlice[];
        } catch {
          continue;
        }
        for (const slice of slices) {
          const combined = slice.title !== undefined && slice.title !== "" ? `${slice.title}\n${slice.text}` : slice.text;
          if (!matchesParsedQuery(combined, compiled.parsed)) continue;
          const sliceMs = slice.start_ms ?? hit.unit.start_ms;
          if (sliceMs !== null) {
            if (req.time.from_ms !== null && sliceMs < req.time.from_ms) continue;
            if (req.time.to_ms !== null && sliceMs > req.time.to_ms) continue;
            if (sliceMs < minMatchedSliceMs) minMatchedSliceMs = sliceMs;
            if (sliceMs > maxMatchedSliceMs) maxMatchedSliceMs = sliceMs;
          }
          if (slice.record !== undefined) {
            matchedRecordKeys.add(`${slice.record.source}\0${slice.record.kind}\0${slice.record.key}`);
          }
          if (slice.start_ms !== null) {
            matchedTimeMs.add(slice.start_ms);
            if (hit.unit.thread_key !== null) {
              matchedThreadTimes.add(`${hit.unit.thread_key}\0${slice.start_ms}`);
            }
          }
        }
      }

      if (matchedTimeMs.size > 0 || matchedRecordKeys.size > 0) {
        const clampedFromMs = Number.isFinite(minMatchedSliceMs)
          ? (req.time.from_ms === null ? minMatchedSliceMs : Math.max(req.time.from_ms, minMatchedSliceMs))
          : req.time.from_ms;
        const clampedToMs = Number.isFinite(maxMatchedSliceMs)
          ? (req.time.to_ms === null ? maxMatchedSliceMs + 1 : Math.min(req.time.to_ms, maxMatchedSliceMs + 1))
          : req.time.to_ms;
        const { rows, more } = env.index.walkFacts(
          {
            of: "messages",
            ...(clampedFromMs === null ? {} : { fromMs: clampedFromMs }),
            ...(clampedToMs === null ? {} : { toMs: clampedToMs }),
            newest: true,
            limit: scanLimit,
          },
          env.work,
        );
        const walkBounds = boundsFromRows(rows);
        if (more || env.work.out) throwScanLimit(walkBounds.count > 0 ? walkBounds : scannedBounds, scanLimit, false);
        for (const row of rows) {
          if (env.work.out) throwScanLimit(walkBounds, scanLimit, false);
          if (!matchedTimeMs.has(row.time_ms)) continue;
          const keys = cache.comboKeys(row.combo);
          const chat = keys.get("chat") ?? "";
          let sliceHit = chat !== "" && matchedThreadTimes.has(`${chat}\0${row.time_ms}`);
          if (!sliceHit && matchedRecordKeys.size > 0) {
            const full = env.index.pointFact(row.sort_key, env.work);
            fullRowCache.set(row.sort_key, full);
            if (full?.record !== null && full?.record !== undefined && matchedRecordKeys.has(full.record)) {
              sliceHit = true;
            }
          }
          if (!sliceHit) continue;
          if (!factAllowed(row, gate)) {
            outsideAccess = true;
            continue;
          }
          const crewHandles = cache.crewHandles(row.crew);
          if (isFactSealed(crewHandles, chat, gate)) continue;
          if (!evaluateFactAgainstFilters(row, keys, crewHandles, filters, req.measures, req.min_value, req.max_value, ctx)) continue;
          if (isItem) matchedItemRows.push(row);
          accumulateFact(row, keys, crewHandles);
        }
      }
    }
  } else {
    const canStreamItems = isItem && (req.order === "time_asc" || req.order === "time_desc" || req.measures.length === 0);
    if (canStreamItems) {
      const ascending = req.order === "time_asc";
      setScanAscending(ascending);
      const pageCursor = cursorState?.kind === "count_item" ? cursorState : undefined;
      const streamed = streamMatchingFacts(
        ctx,
        collection,
        req.time,
        filters,
        req.measures,
        req.min_value,
        req.max_value,
        {
          ascending,
          limit: req.limit,
          ...(pageCursor === undefined ? {} : { cursor: { afterSortKey: pageCursor.afterSortKey, afterTimeMs: pageCursor.afterTimeMs } }),
        },
        scanLimit,
        scannedBounds,
      );
      const items = streamed.rows.map((full) => buildItemRow(full, cache, req.measures, slugOf));
      const last = streamed.rows.at(-1);
      return {
        collection,
        op: req.op,
        measures: req.measures,
        group_by: groupBy,
        mode: "item",
        executionPath: "fact_of",
        time: req.time,
        matchedFacts: streamed.more ? 0 : items.length,
        valuedFacts: streamed.more ? 0 : items.length,
        missingFacts: 0,
        totals: [],
        rows: [],
        items,
        totalGroups: streamed.more ? 0 : items.length,
        remainingGroups: 0,
        hasMore: streamed.more,
        ...(streamed.more && last !== undefined
          ? { nextCursorState: { kind: "count_item", afterSortKey: last.sort_key, afterTimeMs: last.time_ms, order: req.order } }
          : {}),
        outsideAccess: streamed.outsideAccess,
      };
    }

    const canSeekExtreme = !isItem
      && !isStreak
      && groupBy.length === 0
      && partKey === null
      && req.measures.length === 0
      && (req.op === "first" || req.op === "last");
    if (canSeekExtreme) {
      const ascending = req.op === "first";
      setScanAscending(ascending);
      const streamed = streamMatchingFacts(
        ctx,
        collection,
        req.time,
        filters,
        req.measures,
        req.min_value,
        req.max_value,
        { ascending, limit: 1 },
        scanLimit,
        scannedBounds,
      );
      if (streamed.outsideAccess) outsideAccess = true;
      for (const full of streamed.rows) {
        accumulateFact(full, cache.comboKeys(full.combo), cache.crewHandles(full.crew));
      }
      return finalizeBuckets(req, totalsMap, groupsMap, partKey, "fact_of", matchedFacts, valuedFacts, outsideAccess, offset);
    }

    const { rows, more } = env.index.walkFacts(
      {
        of: collection,
        ...(req.time.from_ms === null ? {} : { fromMs: req.time.from_ms }),
        ...(req.time.to_ms === null ? {} : { toMs: req.time.to_ms }),
        newest: true,
        limit: scanLimit,
      },
      env.work,
    );
    for (const r of rows) recordScannedRow(scannedBounds, r.day, r.time_ms);
    if (more || env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
    for (const row of rows) {
      if (env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
      if (!factAllowed(row, gate)) {
        outsideAccess = true;
        continue;
      }
      const keys = cache.comboKeys(row.combo);
      const crewHandles = cache.crewHandles(row.crew);
      if (isFactSealed(crewHandles, keys.get("chat"), gate)) continue;
      if (!evaluateFactAgainstFilters(row, keys, crewHandles, filters, req.measures, req.min_value, req.max_value, ctx)) continue;
      if (isItem) matchedItemRows.push(row);
      accumulateFact(row, keys, crewHandles);
    }
  }

  if (isStreak) {
    return finalizeStreaks(req, streakDayCounts, totalsMap, partKey, executionPath, matchedFacts, valuedFacts, outsideAccess, offset, env, baseDesc);
  }

  if (isItem) {
    const primary = req.measures[0];
    const primarySlot = primary === undefined ? -1 : measureSlotOf(collection, primary.name);
    matchedItemRows.sort((a, b) => {
      if (req.order === "time_asc") return a.time_ms - b.time_ms || a.sort_key - b.sort_key;
      if (req.order === "time_desc" || primary === undefined) return b.time_ms - a.time_ms || b.sort_key - a.sort_key;
      const va = measureSlotVal(a, primarySlot);
      const vb = measureSlotVal(b, primarySlot);
      if (va === null && vb === null) return b.sort_key - a.sort_key;
      if (va === null) return 1;
      if (vb === null) return -1;
      const cmp = compareOrderVal(va, vb);
      return req.order === "value_desc" ? -cmp || b.sort_key - a.sort_key : cmp || a.sort_key - b.sort_key;
    });
    const page = matchedItemRows.slice(offset, offset + req.limit);
    const remaining = Math.max(0, matchedItemRows.length - (offset + page.length));
    const items: CountItemRow[] = [];
    for (const row of page) {
      if (env.work.out) throwScanLimit(scannedBounds, scanLimit, false);
      let full = fullRowCache.get(row.sort_key);
      if (full === undefined) {
        full = env.index.pointFact(row.sort_key, env.work);
        fullRowCache.set(row.sort_key, full);
      }
      if (full !== undefined) items.push(buildItemRow(full, cache, req.measures, slugOf));
    }
    const baseResult = finalizeBuckets(req, totalsMap, new Map(), partKey, executionPath, matchedFacts, valuedFacts, outsideAccess, 0);
    return {
      ...baseResult,
      mode: "item",
      rows: [],
      items,
      totalGroups: matchedItemRows.length,
      remainingGroups: remaining,
      hasMore: remaining > 0,
      ...(remaining > 0 ? { nextCursorState: { kind: "count_offset", offset: offset + page.length } } : {}),
    };
  }

  return finalizeBuckets(req, totalsMap, groupsMap, partKey, executionPath, matchedFacts, valuedFacts, outsideAccess, offset);
}

function streamMatchingFacts(
  ctx: CountCtx,
  collection: V2Collection,
  time: TimeWindow,
  filters: ResolvedFilters,
  measures: readonly ParsedMeasureSpec[],
  minValue: number | undefined,
  maxValue: number | undefined,
  opts: { readonly ascending: boolean; readonly limit: number; readonly cursor?: { readonly afterSortKey: number; readonly afterTimeMs: number } },
  scanLimit: number,
  bounds: ScannedBounds = emptyScannedBounds(),
): { readonly rows: FactFullRow[]; readonly more: boolean; readonly nextSortKey?: number; readonly outsideAccess: boolean } {
  const { env, gate } = ctx;
  const cache = new IndexCache(env.index, env.work);
  const fullRowCache = new Map<number, FactFullRow | undefined>();
  const batchSize = Math.max(64, Math.min(512, opts.limit * 4));

  let after: { readonly timeMs: number; readonly sortKey: number } | undefined = opts.cursor === undefined
    ? undefined
    : { timeMs: opts.cursor.afterTimeMs, sortKey: opts.cursor.afterSortKey };
  let scannedFacts = 0;
  let outsideAccess = false;
  const collected: FactFullRow[] = [];
  let hasMore = false;

  while (!hasMore) {
    if (collected.length < opts.limit) {
      if (scannedFacts >= scanLimit || env.work.out) {
        throwScanLimit(bounds, scanLimit, opts.ascending);
      }
    } else if (scannedFacts >= scanLimit || env.work.out) {
      hasMore = true;
      break;
    }

    const remainingScan = scanLimit - scannedFacts;
    const take = Math.min(batchSize, Math.max(1, remainingScan));
    const { rows: batchRows, more } = env.index.walkFacts(
      {
        of: collection,
        ...(time.from_ms === null ? {} : { fromMs: time.from_ms }),
        ...(time.to_ms === null ? {} : { toMs: time.to_ms }),
        newest: !opts.ascending,
        ...(after === undefined ? {} : { after }),
        limit: take,
      },
      env.work,
    );
    if (batchRows.length === 0) {
      if (more || env.work.out) {
        if (collected.length >= opts.limit) {
          hasMore = true;
        } else {
          throwScanLimit(bounds, scanLimit, opts.ascending);
        }
      }
      break;
    }

    for (const row of batchRows) {
      scannedFacts += 1;
      recordScannedRow(bounds, row.day, row.time_ms);
      after = { timeMs: row.time_ms, sortKey: row.sort_key };
      if (env.work.out) {
        if (collected.length >= opts.limit) {
          hasMore = true;
          break;
        }
        throwScanLimit(bounds, scanLimit, opts.ascending);
      }
      if (!factAllowed(row, gate)) {
        outsideAccess = true;
        continue;
      }
      const keys = cache.comboKeys(row.combo);
      const crewHandles = cache.crewHandles(row.crew);
      if (isFactSealed(crewHandles, keys.get("chat"), gate)) continue;
      if (!evaluateFactAgainstFilters(row, keys, crewHandles, filters, measures, minValue, maxValue, ctx)) continue;
      if (collected.length < opts.limit) {
        if (env.work.out || env.work.left < 1) {
          throwScanLimit(bounds, scanLimit, opts.ascending);
        }
        let full = fullRowCache.get(row.sort_key);
        if (full === undefined) {
          full = env.index.pointFact(row.sort_key, env.work);
          fullRowCache.set(row.sort_key, full);
        }
        if (full === undefined) continue;
        collected.push(full);
      } else {
        hasMore = true;
        break;
      }
    }

    if (hasMore || !more) break;
  }

  const lastRow = collected.at(-1);
  return {
    rows: collected,
    more: hasMore,
    ...(hasMore && lastRow !== undefined ? { nextSortKey: lastRow.sort_key } : {}),
    outsideAccess,
  };
}

function prepareGroupDescriptor(
  env: CountEnv,
  descriptor: V2GroupDescriptor,
): {
  readonly ctx: CountCtx;
  readonly effectiveTime: TimeWindow;
  readonly filters: ResolvedFilters;
  readonly measures: ParsedMeasureSpec[];
} {
  const ctx = openCountCtx(env);
  const catalogEntry = COLLECTION_CATALOG[descriptor.collection];
  const measures: ParsedMeasureSpec[] = descriptor.measure !== undefined && Object.hasOwn(catalogEntry.measures, descriptor.measure)
    ? [{ name: descriptor.measure, op: catalogEntry.measures[descriptor.measure]!.defaultOp, spec: catalogEntry.measures[descriptor.measure]! }]
    : [];

  let effectiveTime = descriptor.time;
  if (descriptor.streakRange !== undefined) {
    const start = dayBounds(descriptor.streakRange.from_day, env.clock).start_ms;
    const end = dayBounds(descriptor.streakRange.to_day, env.clock).end_ms;
    effectiveTime = {
      source: "range",
      from_ms: start,
      to_ms: end - 1,
      to_exclusive_ms: end,
      from_day: descriptor.streakRange.from_day,
      to_day: descriptor.streakRange.to_day,
      from_kind: "day",
      to_kind: "day",
      anchored_now: false,
    };
  }

  const filters = resolveFilters(ctx, {
    collection: descriptor.collection,
    ...(descriptor.sources === undefined ? {} : { sources: descriptor.sources }),
    ...(descriptor.thread === undefined ? {} : { thread: descriptor.thread }),
    ...(descriptor.people === undefined ? {} : { people: descriptor.people }),
    ...(descriptor.peopleHandles === undefined ? {} : { peopleHandles: descriptor.peopleHandles }),
    people_mode: descriptor.people_mode ?? "any",
    ...(descriptor.place === undefined ? {} : { place: descriptor.place }),
    ...(descriptor.placeEntityId === undefined ? {} : { placeEntityId: descriptor.placeEntityId }),
    ...(descriptor.placeAreaIds === undefined ? {} : { placeAreaIds: descriptor.placeAreaIds }),
    ...(descriptor.where === undefined ? {} : { where: descriptor.where }),
    ...(descriptor.extraWhere === undefined ? {} : { extraWhere: descriptor.extraWhere }),
    ...(descriptor.groupTime === undefined ? {} : { groupTime: descriptor.groupTime }),
    ...(descriptor.groupPlace === undefined ? {} : { groupPlace: descriptor.groupPlace }),
    ...(descriptor.groupPersonHandles === undefined ? {} : { groupPersonHandles: descriptor.groupPersonHandles }),
    ...(descriptor.groupPersonId === undefined ? {} : { groupPersonId: descriptor.groupPersonId }),
    ...(descriptor.groupThreadKey === undefined ? {} : { groupThreadKey: descriptor.groupThreadKey }),
    ...(descriptor.partition === undefined ? {} : { partition: descriptor.partition }),
  }, true);

  return { ctx, effectiveTime, filters, measures };
}

export function countGroupFacts(
  env: CountEnv,
  descriptor: V2GroupDescriptor,
  unitFilter?: { readonly unit: string; readonly factId: string | null },
): number {
  const { ctx, effectiveTime, filters, measures } = prepareGroupDescriptor(env, descriptor);
  const { gate } = ctx;
  const cache = new IndexCache(env.index, env.work);
  const fullRowCache = new Map<number, FactFullRow | undefined>();
  const scanLimit = env.scanLimit ?? COUNT_SCAN;
  const bounds = emptyScannedBounds();
  let after: { readonly timeMs: number; readonly sortKey: number } | undefined;
  let scannedFacts = 0;
  let total = 0;

  try {
    for (;;) {
      if (scannedFacts >= scanLimit || env.work.out) {
        throwScanLimit(bounds, scanLimit, false);
      }
      const take = Math.min(512, Math.max(1, scanLimit - scannedFacts));
      const { rows: batchRows, more } = env.index.walkFacts(
        {
          of: descriptor.collection,
          ...(effectiveTime.from_ms === null ? {} : { fromMs: effectiveTime.from_ms }),
          ...(effectiveTime.to_ms === null ? {} : { toMs: effectiveTime.to_ms }),
          newest: true,
          ...(after === undefined ? {} : { after }),
          limit: take,
        },
        env.work,
      );
      if (batchRows.length === 0) {
        if (more || env.work.out) throwScanLimit(bounds, scanLimit, false);
        break;
      }

      for (const row of batchRows) {
        scannedFacts += 1;
        recordScannedRow(bounds, row.day, row.time_ms);
        after = { timeMs: row.time_ms, sortKey: row.sort_key };
        if (env.work.out) throwScanLimit(bounds, scanLimit, false);
        if (!factAllowed(row, gate)) continue;
        const keys = cache.comboKeys(row.combo);
        const crewHandles = cache.crewHandles(row.crew);
        if (isFactSealed(crewHandles, keys.get("chat"), gate)) continue;
        if (!evaluateFactAgainstFilters(row, keys, crewHandles, filters, measures, descriptor.min_value, descriptor.max_value, ctx)) continue;
        if (unitFilter !== undefined) {
          let full = fullRowCache.get(row.sort_key);
          if (full === undefined) {
            full = env.index.pointFact(row.sort_key, env.work);
            fullRowCache.set(row.sort_key, full);
          }
          if (full === undefined || full.unit !== unitFilter.unit) continue;
          if (unitFilter.factId !== null && full.id !== unitFilter.factId) continue;
        }
        total += 1;
      }

      if (!more) break;
    }
  } catch (error) {
    if (isWorkBudgetError(error)) {
      throwScanLimit(bounds, scanLimit, false);
    }
    throw error;
  }

  return total;
}

export function streamGroupFacts(
  env: CountEnv,
  descriptor: V2GroupDescriptor,
  opts: StreamGroupOptions,
): StreamGroupResult {
  const { ctx, effectiveTime, filters, measures } = prepareGroupDescriptor(env, descriptor);
  const { slugOf } = ctx;
  const cache = new IndexCache(env.index, env.work);

  const ascending = opts.order === "chronological" || opts.order === "oldest";
  const scanLimit = env.scanLimit ?? COUNT_SCAN;
  const bounds = emptyScannedBounds();
  let streamed: { readonly rows: FactFullRow[]; readonly more: boolean; readonly nextSortKey?: number; readonly outsideAccess: boolean };
  try {
    streamed = streamMatchingFacts(
      ctx,
      descriptor.collection,
      effectiveTime,
      filters,
      measures,
      descriptor.min_value,
      descriptor.max_value,
      {
        ascending,
        limit: Math.max(1, opts.limit),
        ...(opts.cursor === undefined ? {} : { cursor: opts.cursor }),
      },
      scanLimit,
      bounds,
    );
  } catch (error) {
    if (isWorkBudgetError(error)) {
      throwScanLimit(bounds, scanLimit, ascending);
    }
    throw error;
  }
  const items = streamed.rows.map((full) => buildItemRow(full, cache, measures, slugOf));
  const last = streamed.rows.at(-1);
  return {
    items,
    more: streamed.more,
    ...(streamed.more && last !== undefined ? { nextCursor: { afterSortKey: last.sort_key, afterTimeMs: last.time_ms } } : {}),
    outsideAccess: streamed.outsideAccess,
  };
}
