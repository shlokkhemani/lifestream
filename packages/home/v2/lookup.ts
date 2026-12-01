import type Database from "better-sqlite3";
import { civilDay, dayBounds, offsetMinutes, type DaySettings } from "@lifestreamprotocol/core";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import {
  compareMatches,
  exactEntityMatches,
  NAME_TIER,
  personEntityId,
  placeEntityId,
  readEntitiesById,
  readPersonThreads,
  readSelfEntity,
  readThreadByKey,
  searchEntityDir,
  threadEntityId,
  type DirectoryThreadInfo,
  type EntityHandle,
  type EntityReach,
  type EntityRecord,
  type EntityThread,
  type EntityType,
  type ThreadKind,
} from "../directory.js";
import {
  areasKept,
  placesKept,
  placeTermsOf,
  type PlaceTerm,
  type Presence,
  type PresenceAreaRow,
} from "../presence.js";
import { preparedValue } from "../prepared.js";
import type { Work } from "../work.js";
import {
  COLLECTION_FAMILY,
  coerceSelfHandle,
  parseHandle,
  v2Error,
  type ResolveType,
  type V2AmbiguousCandidate,
  type V2Collection,
} from "./contract.js";
import type { V2Gate } from "./gate.js";
import {
  accountsRestedOn,
  canonicalHandle,
  comboPairs,
  factAccountsOf,
  TALLY_MONTH_COLLECTIONS,
  type IndexV2Read,
  type SearchUnitRow,
  type TallyMonthRow,
} from "./index-db.js";

const THREADS_PER_KIND = 5;
const MAX_CREWS_PER_HANDLE = 32;
const MAX_CREWS_PER_PERSON = 32;
const MAX_COMBOS_PER_KV = 64;
const MAX_TALLY_ROWS = 240;
const MAX_FACT_ROWS = 200;
const MAX_UNIT_ROWS = 200;
const MAX_AMBIGUOUS_CANDIDATES = 5;
const MAX_AREA_ROWS = 2_000;
export const CLEAR_WINNER_RATIO = 10;

const PERSON_TALLY_COLLECTIONS: readonly V2Collection[] = ["messages", "mails"];
const PERSON_FACT_COLLECTIONS: readonly V2Collection[] = ["calls", "callaudio", "events", "meetings"];

export const LOOKUP_SQL = {
  crewsByHandle: "SELECT crew FROM crew_members WHERE handle = ? LIMIT ?",
  combosByKv: "SELECT combo FROM combo_keys WHERE of = ? AND key = ? AND kv_id = ? LIMIT ?",
  factsByCrewOf: "SELECT of, combo, crew, time_ms, sort_key, source, day, accounts, record FROM fact INDEXED BY fact_crew WHERE crew = ? AND of = ? ORDER BY time_ms DESC, sort_key DESC LIMIT ?",
  factsByCrewOfMonth: "SELECT of, combo, crew, time_ms, sort_key, source, day, accounts, record FROM fact INDEXED BY fact_crew WHERE crew = ? AND of = ? AND time_ms >= ? AND time_ms <= ? ORDER BY time_ms DESC, sort_key DESC LIMIT ?",
  factsByCombo: "SELECT of, combo, crew, time_ms, sort_key, source, day, accounts, record FROM fact INDEXED BY fact_combo WHERE combo = ? ORDER BY time_ms DESC, sort_key DESC LIMIT ?",
  factsByComboMonth: "SELECT of, combo, crew, time_ms, sort_key, source, day, accounts, record FROM fact INDEXED BY fact_combo WHERE combo = ? AND time_ms >= ? AND time_ms <= ? ORDER BY time_ms DESC, sort_key DESC LIMIT ?",
  unitsByThread: "SELECT slot, family, source, accounts, day, start_ms, end_ms, item_count FROM search_units INDEXED BY search_units_thread WHERE thread_key = ? ORDER BY day DESC, slot DESC LIMIT ?",
  unitsByThreadDays: "SELECT slot, family, source, accounts, day, start_ms, end_ms, item_count FROM search_units INDEXED BY search_units_thread WHERE thread_key = ? AND day >= ? AND day <= ? ORDER BY day DESC, slot DESC LIMIT ?",
} as const;

export const LOOKUP_PLACES_SQL = {
  areasById: "SELECT id, place, city, city_id, region, country, country_code, zone FROM area WHERE id >= ? ORDER BY id ASC LIMIT ?",
} as const;

export interface V2LookupStores {
  readonly peopleDb?: Database.Database | null;
  readonly placesDb?: Database.Database | null;
  readonly index?: IndexV2Read | null;
  readonly presence?: Presence | null;
  readonly handles?: ReadonlyMap<string, V2HandleEntry>;
  readonly gate: V2Gate;
  readonly work: Work;
  readonly clock: DaySettings;
  readonly nowMs: number;
  readonly caller?: "chat" | "mcp" | "cli" | "internal";
  readonly placesConfigured?: boolean;
  readonly building?: readonly string[];
  readonly sourceSlugOf?: (source: string) => string;
}

export interface LoadedVisiblePerson {
  readonly entity: EntityRecord;
  readonly threads: readonly EntityThread[];
  readonly canonicalHandle?: "p0";
  readonly withheld: boolean;
  readonly budgetExhausted: boolean;
}

export interface LoadedVisiblePlace {
  readonly entity: EntityRecord;
  readonly withheld: boolean;
  readonly budgetExhausted: boolean;
}

export interface LoadedVisibleThread {
  readonly entity: EntityRecord;
  readonly withheld: boolean;
  readonly budgetExhausted: boolean;
}

export type VisibleEntityOutcome<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "not_found" }
  | { readonly status: "sealed" }
  | { readonly status: "outside_access" };

export interface ResolvedPersonFilter {
  readonly entity: EntityRecord;
  readonly threads: readonly EntityThread[];
  readonly canonicalHandle?: "p0";
  readonly canonicalHandles: ReadonlySet<string>;
  readonly dmThreadKeys: ReadonlySet<string>;
}

export type ResolvedPlaceFilter =
  | {
      readonly kind: "entity";
      readonly entity: EntityRecord;
      readonly areaIds?: readonly number[];
    }
  | {
      readonly kind: "geography";
      readonly query: string;
      readonly terms: readonly PlaceTerm[];
      readonly areaIds?: readonly number[];
    };

export type ResolvedThreadFilter =
  | {
      readonly kind: "thread";
      readonly threadKey: string;
      readonly title: string;
      readonly family?: ThreadKind;
      readonly sourceSlug?: string;
      readonly isGroup?: boolean;
      readonly counterpartyPersonId?: string;
    }
  | {
      readonly kind: "screen";
      readonly episodeId: number;
    };

export interface AmbiguousCandidate extends V2AmbiguousCandidate {
  readonly entity_id: string;
  readonly source?: string;
  readonly family?: string;
  readonly is_group?: boolean;
}

export interface V2Lookup {
  entry(handle: string): V2HandleEntry | undefined;
  self(): LoadedVisiblePerson | undefined;
  person(input: string, field?: string): ResolvedPersonFilter;
  personByContact(rawHandle: string): {
    readonly entityId: string;
    readonly name: string;
    readonly isSelf: boolean;
    readonly handles: readonly string[];
  } | undefined;
  place(input: string, field?: string): ResolvedPlaceFilter;
  thread(input: string, field?: string, opts?: { readonly allowPerson1on1?: boolean }): ResolvedThreadFilter;
  threadByKey(threadKey: string): DirectoryThreadInfo | undefined;
  speakerLabel(rawSpeaker: string): string | undefined;
  offsetAndPlaceAt(timeMs: number, day?: string): { readonly offset: string; readonly place?: string };
  sourceSlugOf(source: string): string;
}

interface ReachAcc {
  count: number;
  firstDay: string;
  lastDay: string;
}

interface FactMonthRow {
  of: string;
  combo: number;
  crew: number;
  time_ms: number;
  sort_key: number;
  source: string;
  day: string;
  accounts: string | null;
  record: string | null;
}

export const FACT_KEYS_SQL = {
  combo: "SELECT keys FROM combos WHERE id = ?",
  kv: "SELECT val FROM fact_kv WHERE id = ?",
  crew: "SELECT handles FROM crews WHERE id = ?",
} as const;

const SEAL_LOOKUP_ROWS = 3;

export class FactKeys {
  readonly #combos = new Map<number, ReadonlyMap<string, string>>();
  readonly #chats = new Map<number, string | undefined>();
  readonly #kvVals = new Map<number, string>();
  readonly #crews = new Map<number, readonly string[]>();
  readonly #comboStmt;
  readonly #kvStmt;
  readonly #crewStmt;

  constructor(index: IndexV2Read, private readonly work: Work) {
    this.#comboStmt = index.db.prepare(FACT_KEYS_SQL.combo);
    this.#kvStmt = index.db.prepare(FACT_KEYS_SQL.kv);
    this.#crewStmt = index.db.prepare(FACT_KEYS_SQL.crew);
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

  chatOf(comboId: number): string | undefined {
    const known = this.#combos.get(comboId);
    if (known !== undefined) return known.get("chat");
    if (this.#chats.has(comboId)) return this.#chats.get(comboId);
    const row = this.work.point<{ keys: string }>(this.#comboStmt, [comboId]);
    const kvId = row === undefined || row.keys === "" ? undefined : comboPairs(row.keys).find(([key]) => key === "chat")?.[1];
    const chat = kvId === undefined ? undefined : this.kvVal(kvId);
    this.#chats.set(comboId, chat);
    return chat;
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

export function isFactSealed(
  handles: readonly string[],
  chatKey: string | undefined,
  gate: V2Gate,
): boolean {
  if (!gate.hasSeal) return false;
  if (chatKey !== undefined && chatKey !== "" && gate.isThreadSealed(chatKey)) return true;
  return !gate.allowsHandles(handles);
}

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function isPersonEntityType(type: EntityType): boolean {
  return type === "person" || type === "bot" || type === "business";
}

function resolveTypeOf(type: EntityType): ResolveType {
  if (type === "thread") return "thread";
  if (type === "place") return "place";
  return "person";
}

function defaultSlugOf(source: string): string {
  const cut = source.indexOf(":");
  return (cut < 0 ? source : source.slice(0, cut)).toLowerCase();
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

function accountsAllowedAt(gate: V2Gate, accounts: string, source: string, atMs: number | null): boolean {
  const parts = accountsRestedOn({ accounts, source });
  if (parts.length === 0) return true;
  return gate.allowsAccounts(parts, atMs, false);
}

function monthBoundsMs(month: string, clock: DaySettings): { readonly startMs: number; readonly endMs: number } | null {
  const match = /^(\d{4})-(\d{2})$/u.exec(month);
  if (match === null) return null;
  const year = Number(match[1]);
  const monthNum = Number(match[2]);
  if (monthNum < 1 || monthNum > 12) return null;
  const lastDayNum = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const startDay = `${month}-01`;
  const endDay = `${month}-${String(lastDayNum).padStart(2, "0")}`;
  return {
    startMs: dayBounds(startDay, clock).start_ms,
    endMs: dayBounds(endDay, clock).end_ms - 1,
  };
}

function classifyTallyMonthRow(
  gate: V2Gate,
  row: Pick<TallyMonthRow, "accounts" | "source" | "t" | "u">,
  bounds: { readonly startMs: number; readonly endMs: number },
): "allowed" | "denied" | "boundary" {
  if (!gate.isNarrowed) return "allowed";
  const parts = accountsRestedOn(row);
  if (parts.length === 0) return "allowed";
  let anyPotentiallyAllowed = false;
  for (const account of parts) {
    const startOk = gate.allowsAccounts([account], bounds.startMs, false);
    const endOk = gate.allowsAccounts([account], bounds.endMs, false);
    const tOk = gate.allowsAccounts([account], row.t, false);
    const uOk = gate.allowsAccounts([account], row.u, false);
    if (startOk && endOk && tOk && uOk) return "allowed";
    if (startOk || endOk || tOk || uOk || gate.allowsAccounts([account], null, false)) {
      anyPotentiallyAllowed = true;
    }
  }
  return anyPotentiallyAllowed ? "boundary" : "denied";
}

function addReachAcc(map: Map<string, ReachAcc>, key: string, count: number, firstDay: string, lastDay: string): void {
  if (count <= 0) return;
  const held = map.get(key);
  if (held === undefined) {
    map.set(key, { count, firstDay, lastDay });
    return;
  }
  held.count += count;
  if (firstDay < held.firstDay) held.firstDay = firstDay;
  if (lastDay > held.lastDay) held.lastDay = lastDay;
}

function reachFromAccMap(map: ReadonlyMap<string, ReachAcc>): EntityReach {
  const out: Record<string, readonly [number, string, string]> = {};
  for (const [key, acc] of [...map.entries()].sort(([a], [b]) => compareStr(a, b))) {
    out[key] = [acc.count, acc.firstDay, acc.lastDay];
  }
  return out;
}

function crewIdsForHandles(indexV2: IndexV2Read, handles: readonly EntityHandle[], work: Work): { readonly crews: number[]; readonly more: boolean } {
  const crews = new Set<number>();
  let more = false;
  const stmt = indexV2.db.prepare(LOOKUP_SQL.crewsByHandle);
  const canonicals = new Set<string>();
  for (const handle of handles) {
    if (handle.id.trim() !== "") canonicals.add(canonicalHandle(handle.id));
    if (handle.value.trim() !== "") canonicals.add(canonicalHandle(handle.value));
  }
  for (const h of canonicals) {
    if (work.out || crews.size >= MAX_CREWS_PER_PERSON) {
      more = true;
      break;
    }
    const walked = work.walk<{ crew: number }>(stmt, [h], MAX_CREWS_PER_HANDLE);
    if (walked.more) more = true;
    for (const row of walked.rows) {
      if (crews.size >= MAX_CREWS_PER_PERSON) {
        more = true;
        break;
      }
      crews.add(row.crew);
    }
  }
  return { crews: [...crews], more };
}

interface Activity {
  count: number;
  firstDay: string | null;
  lastDay: string | null;
  lastMs: number;
  withheld: boolean;
  more: boolean;
}

type ActivityKey = { readonly crew: number } | { readonly combo: number };

function activityIn(
  indexV2: IndexV2Read,
  of: V2Collection,
  key: ActivityKey,
  gate: V2Gate,
  keys: FactKeys,
  clock: DaySettings,
  work: Work,
  window?: ActivityWindow,
): Activity {
  const out: Activity = { count: 0, firstDay: null, lastDay: null, lastMs: 0, withheld: false, more: false };
  const add = (n: number, firstDay: string, lastDay: string, lastMs: number): void => {
    if (n <= 0) return;
    out.count += n;
    if (out.firstDay === null || firstDay < out.firstDay) out.firstDay = firstDay;
    if (out.lastDay === null || lastDay > out.lastDay) out.lastDay = lastDay;
    if (lastMs > out.lastMs) out.lastMs = lastMs;
  };
  const sealed = (row: { readonly combo: number; readonly crew: number }): boolean | undefined => {
    if (!gate.hasSeal) return false;
    if (!work.reserve(SEAL_LOOKUP_ROWS)) return undefined;
    return isFactSealed(keys.crewHandles(row.crew), keys.chatOf(row.combo), gate);
  };
  const walkFacts = (fromMs: number | undefined, toMs: number | undefined, limit: number): { rows: FactMonthRow[]; more: boolean } => {
    if ("crew" in key) {
      return fromMs === undefined || toMs === undefined
        ? work.walk<FactMonthRow>(indexV2.db.prepare(LOOKUP_SQL.factsByCrewOf), [key.crew, of], limit)
        : work.walk<FactMonthRow>(indexV2.db.prepare(LOOKUP_SQL.factsByCrewOfMonth), [key.crew, of, fromMs, toMs], limit);
    }
    return work.walk<FactMonthRow>(indexV2.db.prepare(LOOKUP_SQL.factsByComboMonth), [key.combo, fromMs ?? Number.MIN_SAFE_INTEGER, toMs ?? Number.MAX_SAFE_INTEGER], limit);
  };
  const countFacts = (fromMs: number | undefined, toMs: number | undefined): boolean => {
    const walked = walkFacts(fromMs, toMs, MAX_FACT_ROWS);
    if (walked.more) out.more = true;
    for (const row of walked.rows) {
      if (row.of !== of) continue;
      const seal = sealed(row);
      if (seal === undefined) {
        out.more = true;
        return false;
      }
      if (seal) continue;
      if (!accountsAllowedAt(gate, factAccountsOf(row.accounts, row.record), row.source, row.time_ms)) {
        out.withheld = true;
        continue;
      }
      add(1, row.day, row.day, row.time_ms);
    }
    return true;
  };

  const tallied = TALLY_MONTH_COLLECTIONS.has(of);
  if (!gate.allowsFamily(COLLECTION_FAMILY[of])) {
    if (window === undefined) {
      out.withheld = tallied
        ? indexV2.walkTallyMonths({ of, ...key, limit: 1 }, work).rows.length > 0
        : walkFacts(undefined, undefined, 1).rows.length > 0;
    }
    return out;
  }
  if (!tallied) {
    countFacts(window?.fromMs, window?.toMs);
    return out;
  }

  const walked = indexV2.walkTallyMonths({
    of,
    ...key,
    ...(window === undefined ? {} : { fromMonth: civilDay(window.fromMs, clock).slice(0, 7), toMonth: civilDay(window.toMs, clock).slice(0, 7) }),
    limit: MAX_TALLY_ROWS,
  }, work);
  if (walked.more) out.more = true;
  const byMonth = new Map<string, TallyMonthRow[]>();
  for (const row of walked.rows) {
    const list = byMonth.get(row.month) ?? [];
    list.push(row);
    byMonth.set(row.month, list);
  }
  for (const [month, monthRows] of byMonth) {
    const rows: TallyMonthRow[] = [];
    for (const row of monthRows) {
      const seal = sealed(row);
      if (seal === undefined) {
        out.more = true;
        return out;
      }
      if (!seal) rows.push(row);
    }
    if (rows.length === 0) continue;
    const bounds = monthBoundsMs(month, clock);
    if (bounds === null) {
      if (window !== undefined) continue;
      for (const row of rows) {
        if (!accountsAllowedAt(gate, row.accounts, row.source, row.u)) {
          out.withheld = true;
          continue;
        }
        add(row.n, civilDay(row.t, clock), civilDay(row.u, clock), row.u);
      }
      continue;
    }
    const verdicts = rows.map((row) => classifyTallyMonthRow(gate, row, bounds));
    const whole = window === undefined || (bounds.startMs >= window.fromMs && bounds.endMs <= window.toMs);
    if (whole && !verdicts.includes("boundary")) {
      rows.forEach((row, at) => {
        if (verdicts[at] === "denied") out.withheld = true;
        else add(row.n, civilDay(row.t, clock), civilDay(row.u, clock), row.u);
      });
      continue;
    }
    if (verdicts.every((verdict) => verdict === "denied")) {
      out.withheld = true;
      continue;
    }
    if (work.out) {
      out.more = true;
      break;
    }
    const fromMs = window === undefined ? bounds.startMs : Math.max(bounds.startMs, window.fromMs);
    const toMs = window === undefined ? bounds.endMs : Math.min(bounds.endMs, window.toMs);
    if (!countFacts(fromMs, toMs)) break;
  }
  return out;
}

function comboIdsForKv(indexV2: IndexV2Read, of: string, key: string, value: string, work: Work): number[] {
  if (work.out) return [];
  const kvRows = indexV2.lookupKvExact(of, key, value, work, 16);
  if (kvRows.length === 0) return [];
  const stmt = indexV2.db.prepare(LOOKUP_SQL.combosByKv);
  const combos = new Set<number>();
  for (const kv of kvRows) {
    if (work.out) break;
    const { rows } = work.walk<{ combo: number }>(stmt, [of, key, kv.id], MAX_COMBOS_PER_KV);
    for (const row of rows) combos.add(row.combo);
  }
  return [...combos];
}

export function readAllPersonThreads(db: Database.Database, personId: string, work: Work): EntityThread[] {
  const kinds: readonly ThreadKind[] = ["messages", "callaudio", "ai"];
  const all: EntityThread[] = [];
  for (const kind of kinds) {
    all.push(...readPersonThreads(db, personId, { kind, limit: THREADS_PER_KIND }, work));
  }
  return all;
}

export function recomputeThreadActivity(
  indexV2: IndexV2Read,
  threadKey: string,
  kind: ThreadKind,
  gate: V2Gate,
  clock: DaySettings,
  work: Work,
): { count: number; firstDay: string | null; lastDay: string | null; lastMs: number; withheld: boolean; budgetExhausted: boolean } {
  let count = 0;
  let firstDay: string | null = null;
  let lastDay: string | null = null;
  let lastMs = 0;
  let withheld = false;
  let budgetExhausted = false;

  if (kind === "messages") {
    const combos = comboIdsForKv(indexV2, "messages", "chat", threadKey, work);
    if (work.out) budgetExhausted = true;
    const keys = new FactKeys(indexV2, work);
    for (const combo of combos) {
      if (work.out) {
        budgetExhausted = true;
        break;
      }
      const seen = activityIn(indexV2, "messages", { combo }, gate, keys, clock, work);
      if (work.out) budgetExhausted = true;
      if (seen.withheld) {
        withheld = true;
        gate.noteWithheld("grant");
      }
      count += seen.count;
      if (seen.firstDay !== null && (firstDay === null || seen.firstDay < firstDay)) firstDay = seen.firstDay;
      if (seen.lastDay !== null && (lastDay === null || seen.lastDay > lastDay)) lastDay = seen.lastDay;
      if (seen.lastMs > lastMs) lastMs = seen.lastMs;
    }
    if (count > 0 || withheld || budgetExhausted) {
      return { count, firstDay, lastDay, lastMs, withheld, budgetExhausted };
    }
  }

  if (work.out) {
    return { count, firstDay, lastDay, lastMs, withheld, budgetExhausted: true };
  }

  const unitStmt = indexV2.db.prepare(LOOKUP_SQL.unitsByThread);
  const { rows } = work.walk<Pick<SearchUnitRow, "slot" | "family" | "source" | "accounts" | "day" | "start_ms" | "end_ms" | "item_count">>(
    unitStmt,
    [threadKey],
    MAX_UNIT_ROWS,
  );
  if (work.out) budgetExhausted = true;
  for (const row of rows) {
    if (!gate.allowsFamily(row.family)) {
      withheld = true;
      gate.noteWithheld("grant");
      continue;
    }
    const atMs = row.end_ms ?? row.start_ms;
    if (!gate.allowsAccounts(accountsRestedOn(row), atMs, false)) {
      withheld = true;
      gate.noteWithheld("grant");
      continue;
    }
    count += row.item_count;
    if (firstDay === null || row.day < firstDay) firstDay = row.day;
    if (lastDay === null || row.day > lastDay) lastDay = row.day;
    if (atMs !== null && atMs > lastMs) lastMs = atMs;
  }

  return { count, firstDay, lastDay, lastMs, withheld, budgetExhausted };
}

export interface ActivityWindow {
  readonly fromMs: number;
  readonly toMs: number;
}

export interface WindowCount {
  readonly label: string;
  readonly count: number;
  readonly more: boolean;
}

export interface WindowActivity {
  readonly counts: readonly WindowCount[];
  readonly total: number;
  readonly partial: boolean;
}

class WindowTally {
  readonly #counts = new Map<string, { count: number; more: boolean }>();

  add(label: string, count: number, more = false): void {
    if (count <= 0 && !more) return;
    const held = this.#counts.get(label) ?? { count: 0, more: false };
    held.count += count;
    held.more ||= more;
    this.#counts.set(label, held);
  }

  has(label: string): boolean {
    return this.#counts.has(label);
  }

  done(partial: boolean): WindowActivity {
    const counts = [...this.#counts.entries()]
      .sort(([a], [b]) => compareStr(a, b))
      .map(([label, { count, more }]) => ({ label, count, more }));
    return { counts, total: counts.reduce((sum, each) => sum + each.count, 0), partial };
  }
}

export function windowActivityOf(
  entity: EntityRecord,
  threads: readonly EntityThread[],
  indexV2: IndexV2Read,
  gate: V2Gate,
  clock: DaySettings,
  work: Work,
  window: ActivityWindow,
): WindowActivity {
  const tally = new WindowTally();
  const keys = new FactKeys(indexV2, work);
  if (entity.type === "thread") {
    const threadKey = entity.entity_id.startsWith("thread:") ? entity.entity_id.slice("thread:".length) : entity.entity_id;
    const kind = entity.thread?.kind ?? "messages";
    const combos = kind === "messages" ? comboIdsForKv(indexV2, "messages", "chat", threadKey, work) : [];
    for (const combo of combos) {
      if (work.out) break;
      const seen = activityIn(indexV2, "messages", { combo }, gate, keys, clock, work, window);
      tally.add(kind, seen.count, seen.more);
    }
    const unitsHideNoMember = combos.length === 0 && !gate.hasSeal;
    if (unitsHideNoMember) countThreadUnits(indexV2, threadKey, kind, gate, clock, work, window, tally);
    return tally.done(work.out || (combos.length === 0 && gate.hasSeal));
  }
  if (!isPersonEntityType(entity.type)) return tally.done(false);
  const { crews, more: moreCrews } = crewIdsForHandles(indexV2, entity.handles, work);
  const byFacts: readonly string[] = crews.length === 0 ? [] : [...PERSON_TALLY_COLLECTIONS, ...PERSON_FACT_COLLECTIONS];
  for (const col of [...PERSON_TALLY_COLLECTIONS, ...PERSON_FACT_COLLECTIONS]) {
    if (!gate.allowsFamily(COLLECTION_FAMILY[col])) continue;
    for (const crew of crews) {
      if (work.out) break;
      const seen = activityIn(indexV2, col, { crew }, gate, keys, clock, work, window);
      tally.add(col, seen.count, seen.more);
    }
  }
  const counted = new Set<string>([...byFacts, ...threads.map((thread) => thread.kind).filter((kind) => tally.has(kind))]);
  for (const thread of threads) {
    if (work.out) break;
    if (counted.has(thread.kind)) continue;
    countThreadUnits(indexV2, thread.thread_key, thread.kind, gate, clock, work, window, tally);
  }
  return tally.done(work.out || moreCrews);
}

function countThreadUnits(
  indexV2: IndexV2Read,
  threadKey: string,
  label: string,
  gate: V2Gate,
  clock: DaySettings,
  work: Work,
  window: ActivityWindow,
  tally: WindowTally,
): void {
  const stmt = indexV2.db.prepare(LOOKUP_SQL.unitsByThreadDays);
  const walked = work.walk<Pick<SearchUnitRow, "slot" | "family" | "source" | "accounts" | "day" | "start_ms" | "end_ms" | "item_count">>(
    stmt,
    [threadKey, civilDay(window.fromMs, clock), civilDay(window.toMs, clock)],
    MAX_UNIT_ROWS,
  );
  let n = 0;
  for (const row of walked.rows) {
    if (!gate.allowsFamily(row.family)) continue;
    const atMs = row.end_ms ?? row.start_ms;
    if (atMs !== null && (atMs < window.fromMs || atMs > window.toMs)) continue;
    if (!gate.allowsAccounts(accountsRestedOn(row), atMs, false)) continue;
    n += row.item_count;
  }
  tally.add(label, n, walked.more);
}

export function recomputeEntityUnderNarrowAccess(
  entity: EntityRecord,
  threads: readonly EntityThread[],
  indexV2: IndexV2Read | null | undefined,
  gate: V2Gate,
  clock: DaySettings,
  work: Work,
  building?: readonly string[],
): { entity: EntityRecord; threads: EntityThread[]; withheld: boolean; visible: boolean; budgetExhausted: boolean } {
  if (indexV2 === null || indexV2 === undefined) {
    const missing = [...new Set(["index-v2", ...(building ?? [])])];
    v2Error(
      "INDEX_BUILDING",
      "index-v2 is still building and is required to filter entity activity under narrow access.",
      { building: missing, retry_after: 5 },
    );
  }

  let withheld = false;
  let budgetExhausted = false;

  const visibleHandles: EntityHandle[] = [];
  for (const handle of entity.handles) {
    if (handle.account != null && handle.account !== "" && !gate.allowsAccounts([handle.account], null, false)) {
      withheld = true;
      gate.noteWithheld("grant");
      continue;
    }
    visibleHandles.push(handle);
  }

  const allowedThreads = threads.filter((thread) => {
    const decision = gate.threadDecision({
      thread_key: thread.thread_key,
      source_slug: thread.source_slug,
      is_group: thread.is_group,
      last_ms: thread.last_ms,
      kind: thread.kind,
    });
    if (decision === "seal") return false;
    if (decision === "grant") {
      withheld = true;
      return false;
    }
    return true;
  });

  const reachAcc = new Map<string, ReachAcc>();
  let visibleLastMs = 0;

  if (isPersonEntityType(entity.type)) {
    const { crews, more: moreCrews } = crewIdsForHandles(indexV2, entity.handles, work);
    if (work.out || moreCrews) budgetExhausted = true;
    const keys = new FactKeys(indexV2, work);
    for (const col of [...PERSON_TALLY_COLLECTIONS, ...PERSON_FACT_COLLECTIONS]) {
      if (work.out) {
        budgetExhausted = true;
        break;
      }
      for (const crew of crews) {
        if (work.out) {
          budgetExhausted = true;
          break;
        }
        const seen = activityIn(indexV2, col, { crew }, gate, keys, clock, work);
        if (work.out) budgetExhausted = true;
        if (seen.withheld) {
          withheld = true;
          gate.noteWithheld("grant");
        }
        if (seen.firstDay !== null && seen.lastDay !== null) addReachAcc(reachAcc, col, seen.count, seen.firstDay, seen.lastDay);
        if (seen.lastMs > visibleLastMs) visibleLastMs = seen.lastMs;
      }
    }

    const recomputedThreads: EntityThread[] = [];
    for (const thread of allowedThreads) {
      if (work.out) {
        budgetExhausted = true;
        break;
      }
      const stats = recomputeThreadActivity(indexV2, thread.thread_key, thread.kind, gate, clock, work);
      if (stats.budgetExhausted) budgetExhausted = true;
      if (stats.withheld) withheld = true;
      if (stats.count > 0) {
        recomputedThreads.push({
          ...thread,
          msg_count: stats.count,
          last_ms: stats.lastMs > 0 ? stats.lastMs : thread.last_ms,
        });
        if (!reachAcc.has(thread.kind) && stats.firstDay !== null && stats.lastDay !== null) {
          addReachAcc(reachAcc, thread.kind, stats.count, stats.firstDay, stats.lastDay);
        }
        if (stats.lastMs > visibleLastMs) visibleLastMs = stats.lastMs;
      } else if (!stats.budgetExhausted) {
        withheld = true;
        gate.noteWithheld("grant");
      }
    }

    const reach = reachFromAccMap(reachAcc);
    const hadOriginalReach = Object.keys(entity.reach).length > 0;
    const hasVisibleReach = Object.keys(reach).length > 0;
    if (hadOriginalReach && !hasVisibleReach && !budgetExhausted) {
      withheld = true;
      gate.noteWithheld("grant");
    }
    const visible = entity.is_self
      || hasVisibleReach
      || recomputedThreads.length > 0
      || (visibleHandles.length > 0 && (!hadOriginalReach || budgetExhausted))
      || (budgetExhausted && allowedThreads.length > 0);

    return {
      entity: {
        ...entity,
        handles: visibleHandles,
        reach,
        thread_count: recomputedThreads.length,
        last_ms: visibleLastMs,
      },
      threads: recomputedThreads,
      withheld,
      visible,
      budgetExhausted,
    };
  }

  if (entity.type === "thread") {
    const threadKey = entity.entity_id.startsWith("thread:") ? entity.entity_id.slice("thread:".length) : entity.entity_id;
    const kind: ThreadKind = entity.thread?.kind
      ?? (entity.reach.callaudio !== undefined
        ? "callaudio"
        : entity.reach.ai !== undefined
          ? "ai"
          : "messages");
    const stats = recomputeThreadActivity(indexV2, threadKey, kind, gate, clock, work);
    if (stats.budgetExhausted) budgetExhausted = true;
    if (stats.withheld) withheld = true;
    if (stats.count > 0 && stats.firstDay !== null && stats.lastDay !== null) {
      addReachAcc(reachAcc, kind, stats.count, stats.firstDay, stats.lastDay);
      visibleLastMs = stats.lastMs;
    }
    const reach = reachFromAccMap(reachAcc);
    const visible = stats.count > 0 || (budgetExhausted && gate.allowsFamily(kind));
    if (!visible && !budgetExhausted && Object.keys(entity.reach).length > 0) {
      withheld = true;
      gate.noteWithheld("grant");
    }
    return {
      entity: {
        ...entity,
        handles: visibleHandles,
        reach,
        last_ms: visibleLastMs,
      },
      threads: [],
      withheld,
      visible,
      budgetExhausted,
    };
  }

  const combos = comboIdsForKv(indexV2, "stays", "place", entity.name, work);
  if (work.out) budgetExhausted = true;
  const comboStmt = indexV2.db.prepare(LOOKUP_SQL.factsByCombo);
  const staysAllowed = gate.allowsFamily("physical");
  for (const combo of combos) {
    if (work.out) {
      budgetExhausted = true;
      break;
    }
    const { rows } = work.walk<FactMonthRow>(comboStmt, [combo], MAX_FACT_ROWS);
    if (work.out) budgetExhausted = true;
    for (const row of rows) {
      if (row.of !== "stays") continue;
      const accs = factAccountsOf(row.accounts, row.record);
      if (!staysAllowed || !accountsAllowedAt(gate, accs, row.source, row.time_ms)) {
        withheld = true;
        gate.noteWithheld("grant");
        continue;
      }
      addReachAcc(reachAcc, "stays", 1, row.day, row.day);
      if (row.time_ms > visibleLastMs) visibleLastMs = row.time_ms;
    }
  }
  const reach = reachFromAccMap(reachAcc);
  const hadOriginalReach = Object.keys(entity.reach).length > 0;
  const visible = Object.keys(reach).length > 0 || !hadOriginalReach || (budgetExhausted && staysAllowed);
  if (hadOriginalReach && Object.keys(reach).length === 0 && !budgetExhausted) {
    withheld = true;
    gate.noteWithheld("grant");
  }
  return {
    entity: {
      ...entity,
      handles: visibleHandles,
      reach,
      last_ms: visibleLastMs,
    },
    threads: [],
    withheld,
    visible,
    budgetExhausted,
  };
}

export function resolveVisiblePersonOutcome(
  idOrSelf: string | "self",
  ctx: V2LookupStores,
): VisibleEntityOutcome<LoadedVisiblePerson> {
  const peopleDb = ctx.peopleDb;
  if (peopleDb === null || peopleDb === undefined) return { status: "not_found" };
  const found = idOrSelf === "self"
    ? readSelfEntity(peopleDb, ctx.work)
    : readEntitiesById(peopleDb, [personEntityId(idOrSelf)], ctx.work).get(personEntityId(idOrSelf));
  if (found === undefined || !isPersonEntityType(found.type)) {
    return { status: "not_found" };
  }
  const decision = ctx.gate.personDecision(found);
  if (decision === "seal") return { status: "sealed" };
  if (decision === "grant") return { status: "outside_access" };

  const rawThreads = readAllPersonThreads(peopleDb, found.entity_id, ctx.work);
  if (ctx.gate.isNarrowed) {
    const res = recomputeEntityUnderNarrowAccess(found, rawThreads, ctx.index, ctx.gate, ctx.clock, ctx.work, ctx.building);
    if (!res.visible && !res.budgetExhausted) return { status: "outside_access" };
    return {
      status: "ok",
      value: {
        entity: res.entity,
        threads: res.threads,
        ...(res.entity.is_self ? { canonicalHandle: "p0" as const } : {}),
        withheld: res.withheld,
        budgetExhausted: res.budgetExhausted,
      },
    };
  }

  let withheld = false;
  const threads = rawThreads.filter((t) => {
    const td = ctx.gate.threadDecision({
      thread_key: t.thread_key,
      source_slug: t.source_slug,
      is_group: t.is_group,
      last_ms: t.last_ms,
      kind: t.kind,
    });
    if (td === "grant") withheld = true;
    return td === "allow";
  });

  return {
    status: "ok",
    value: {
      entity: found,
      threads,
      ...(found.is_self ? { canonicalHandle: "p0" as const } : {}),
      withheld,
      budgetExhausted: false,
    },
  };
}

export function loadVisiblePerson(idOrSelf: string | "self", ctx: V2LookupStores): LoadedVisiblePerson | null {
  const outcome = resolveVisiblePersonOutcome(idOrSelf, ctx);
  return outcome.status === "ok" ? outcome.value : null;
}

export function resolveVisiblePlaceOutcome(
  entityId: string,
  ctx: V2LookupStores,
): VisibleEntityOutcome<LoadedVisiblePlace> {
  const placesDb = ctx.placesDb;
  if (placesDb === null || placesDb === undefined) return { status: "not_found" };
  const pid = placeEntityId(entityId);
  const found = readEntitiesById(placesDb, [pid], ctx.work).get(pid);
  if (found === undefined || found.type !== "place") return { status: "not_found" };
  if (ctx.gate.isNarrowed) {
    if (!ctx.gate.allowsFamily("physical")) {
      ctx.gate.noteWithheld("grant");
      return { status: "outside_access" };
    }
    const res = recomputeEntityUnderNarrowAccess(found, [], ctx.index, ctx.gate, ctx.clock, ctx.work, ctx.building);
    if (!res.visible && !res.budgetExhausted) return { status: "outside_access" };
    return {
      status: "ok",
      value: {
        entity: res.entity,
        withheld: res.withheld,
        budgetExhausted: res.budgetExhausted,
      },
    };
  }
  return {
    status: "ok",
    value: {
      entity: found,
      withheld: false,
      budgetExhausted: false,
    },
  };
}

export function loadVisiblePlace(entityId: string, ctx: V2LookupStores): LoadedVisiblePlace | null {
  const outcome = resolveVisiblePlaceOutcome(entityId, ctx);
  return outcome.status === "ok" ? outcome.value : null;
}

export function resolveVisibleThreadOutcome(
  threadKey: string,
  ctx: V2LookupStores,
  opts?: { readonly isGroup?: boolean; readonly counterpartyPersonId?: string },
): VisibleEntityOutcome<LoadedVisibleThread> {
  const peopleDb = ctx.peopleDb;
  if (peopleDb === null || peopleDb === undefined) return { status: "not_found" };
  const rawKey = threadKey.startsWith("thread:") ? threadKey.slice("thread:".length) : threadKey;
  const tid = threadEntityId(rawKey);
  const found = readEntitiesById(peopleDb, [tid], ctx.work).get(tid);
  if (found === undefined || found.type !== "thread") return { status: "not_found" };
  if (opts?.counterpartyPersonId !== undefined && ctx.gate.isPersonSealed(opts.counterpartyPersonId)) {
    ctx.gate.noteWithheld("seal");
    return { status: "sealed" };
  }
  const info = readThreadByKey(peopleDb, rawKey, ctx.work);
  const isGroup = opts?.isGroup
    ?? found.thread?.is_group
    ?? info?.is_group
    ?? (found.subtitle != null && /\bgroup\b/iu.test(found.subtitle));
  const decision = ctx.gate.threadDecision({
    thread_key: rawKey,
    source_slug: found.thread?.source_slug ?? info?.source_slug ?? "",
    is_group: isGroup,
    last_ms: found.last_ms,
    ...(info?.members === undefined ? {} : { members: info.members }),
    ...(found.thread?.kind === undefined ? {} : { kind: found.thread.kind }),
    entity: found,
  });
  if (decision === "seal") return { status: "sealed" };
  if (decision === "grant") return { status: "outside_access" };
  if (ctx.gate.isNarrowed) {
    const res = recomputeEntityUnderNarrowAccess(found, [], ctx.index, ctx.gate, ctx.clock, ctx.work, ctx.building);
    if (!res.visible && !res.budgetExhausted) return { status: "outside_access" };
    return {
      status: "ok",
      value: {
        entity: res.entity,
        withheld: res.withheld,
        budgetExhausted: res.budgetExhausted,
      },
    };
  }
  return {
    status: "ok",
    value: {
      entity: found,
      withheld: false,
      budgetExhausted: false,
    },
  };
}

export function spanOfReach(reach: EntityReach): string | undefined {
  let first: string | null = null;
  let last: string | null = null;
  for (const [, f, l] of Object.values(reach)) {
    if (f !== "" && (first === null || f < first)) first = f;
    if (l !== "" && (last === null || l > last)) last = l;
  }
  if (first === null || last === null) return undefined;
  return first === last ? first : `${first}..${last}`;
}

export function clearWinner<T extends { readonly entity: EntityRecord; readonly tier: number }>(matches: readonly T[]): T | null {
  const named = matches.filter((match) => match.tier === NAME_TIER);
  const rivals = named.length > 0 ? named : matches;
  const winner = rivals.reduce<T | null>((best, match) => best === null || match.entity.score > best.entity.score ? match : best, null);
  if (winner === null) return null;
  return rivals.every((other) => other === winner || (winner.entity.score > 0 && winner.entity.score >= CLEAR_WINNER_RATIO * other.entity.score)) ? winner : null;
}

export function buildAmbiguousCandidates(
  matches: readonly { readonly entity: EntityRecord; readonly canonicalHandle?: "p0" }[],
): AmbiguousCandidate[] {
  return matches.slice(0, MAX_AMBIGUOUS_CANDIDATES).map((match) => {
    const type = resolveTypeOf(match.entity.type);
    const handle = match.canonicalHandle ?? match.entity.entity_id;
    const span = spanOfReach(match.entity.reach);
    const threadInfo = match.entity.thread;
    return {
      handle,
      entity_id: match.entity.entity_id,
      type,
      name: match.entity.name,
      ...(match.entity.subtitle === null ? {} : { subtitle: match.entity.subtitle }),
      ...(span === undefined ? {} : { span }),
      ...(type === "thread" && threadInfo !== undefined
        ? {
            source: threadInfo.source_slug,
            family: threadInfo.kind,
            is_group: threadInfo.is_group,
          }
        : {}),
    };
  });
}

function toPersonFilter(loaded: LoadedVisiblePerson): ResolvedPersonFilter {
  const canonicalHandles = new Set<string>();
  for (const h of loaded.entity.handles) {
    if (h.id.trim() !== "") canonicalHandles.add(canonicalHandle(h.id));
    if (h.value.trim() !== "") canonicalHandles.add(canonicalHandle(h.value));
  }
  const dmThreadKeys = new Set<string>();
  for (const t of loaded.threads) {
    if (!t.is_group) dmThreadKeys.add(t.thread_key);
  }
  return {
    entity: loaded.entity,
    threads: loaded.threads,
    ...(loaded.canonicalHandle === undefined ? {} : { canonicalHandle: loaded.canonicalHandle }),
    canonicalHandles,
    dmThreadKeys,
  };
}

function assertPeopleStore(stores: V2LookupStores): Database.Database {
  if (stores.peopleDb !== null && stores.peopleDb !== undefined) return stores.peopleDb;
  const building = [...new Set(["people", ...(stores.building ?? [])])];
  v2Error(
    "INDEX_BUILDING",
    `entity directory is still building (${building.join(", ")}); retry shortly`,
    { building, retry_after: 5 },
  );
}

function assertPlacesStore(stores: V2LookupStores): Database.Database | null {
  if (stores.placesDb !== null && stores.placesDb !== undefined) return stores.placesDb;
  if (stores.placesConfigured === false) return null;
  const building = [...new Set(["places", ...(stores.building ?? [])])];
  v2Error(
    "INDEX_BUILDING",
    `entity directory is still building (${building.join(", ")}); retry shortly`,
    { building, retry_after: 5 },
  );
}

function assertNarrowIndex(stores: V2LookupStores): void {
  if (!stores.gate.isNarrowed) return;
  if (stores.index !== null && stores.index !== undefined) return;
  const building = [...new Set(["index-v2", ...(stores.building ?? [])])];
  v2Error(
    "INDEX_BUILDING",
    "index-v2 is still building and is required to filter entity activity under narrow access.",
    { building, retry_after: 5 },
  );
}

function loadPlacesDbAreas(placesDb: Database.Database | null | undefined, work: Work): readonly PresenceAreaRow[] | undefined {
  if (placesDb === null || placesDb === undefined) return undefined;
  const hasArea = placesDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'area'").get();
  if (hasArea === undefined) return undefined;
  const { rows } = work.walk<PresenceAreaRow>(placesDb.prepare(LOOKUP_PLACES_SQL.areasById), [Number.MIN_SAFE_INTEGER], MAX_AREA_ROWS);
  return rows;
}

export function openV2Lookup(stores: V2LookupStores): V2Lookup {
  const slugOf = stores.sourceSlugOf ?? defaultSlugOf;
  let selfLoaded = false;
  let selfCache: LoadedVisiblePerson | undefined;
  const personCache = new Map<string, ResolvedPersonFilter>();
  const contactCache = new Map<string, {
    readonly entityId: string;
    readonly name: string;
    readonly isSelf: boolean;
    readonly handles: readonly string[];
  } | null>();
  const placeCache = new Map<string, ResolvedPlaceFilter>();
  const threadCache = new Map<string, ResolvedThreadFilter>();
  const threadByKeyCache = new Map<string, DirectoryThreadInfo | null>();
  let areasLoaded = false;
  let areasCache: readonly PresenceAreaRow[] | undefined;

  const availableAreas = (): readonly PresenceAreaRow[] | undefined => {
    if (stores.presence !== null && stores.presence !== undefined) return stores.presence.areas;
    if (!areasLoaded) {
      areasLoaded = true;
      areasCache = loadPlacesDbAreas(stores.placesDb, stores.work);
    }
    return areasCache;
  };

  const resolveAreaIdsForTerms = (terms: readonly PlaceTerm[]): readonly number[] | undefined => {
    const areas = availableAreas();
    if (areas === undefined || areas.length === 0) return undefined;
    const kept = placesKept(areas, terms);
    const resolved = areasKept(areas, kept);
    if (resolved.in !== undefined) return resolved.in;
    if (resolved.out.length > 0) {
      const excluded = new Set(resolved.out);
      return areas.map((a) => a.id).filter((id) => !excluded.has(id));
    }
    return undefined;
  };

  const entry = (handle: string): V2HandleEntry | undefined => stores.handles?.get(handle);

  const self = (): LoadedVisiblePerson | undefined => {
    if (!selfLoaded) {
      selfLoaded = true;
      selfCache = loadVisiblePerson("self", stores) ?? undefined;
    }
    return selfCache;
  };

  const rawSelfEntityId = (): string | undefined => {
    if (stores.peopleDb === null || stores.peopleDb === undefined) return undefined;
    return readSelfEntity(stores.peopleDb, stores.work)?.entity_id;
  };

  const threadByKey = (threadKey: string): DirectoryThreadInfo | undefined => {
    const rawKey = threadKey.startsWith("thread:") ? threadKey.slice("thread:".length) : threadKey;
    if (rawKey === "") return undefined;
    if (threadByKeyCache.has(rawKey)) return threadByKeyCache.get(rawKey) ?? undefined;
    if (stores.peopleDb === null || stores.peopleDb === undefined) return undefined;
    const info = readThreadByKey(stores.peopleDb, rawKey, stores.work) ?? null;
    if (info !== null && stores.gate.isThreadSealed(rawKey, { isGroup: info.is_group, members: info.members })) {
      stores.gate.noteWithheld("seal");
      threadByKeyCache.set(rawKey, null);
      return undefined;
    }
    threadByKeyCache.set(rawKey, info);
    return info ?? undefined;
  };

  const counterpartyOfThread = (threadKey: string): string | undefined => {
    if (stores.peopleDb === null || stores.peopleDb === undefined) return undefined;
    const info = readThreadByKey(stores.peopleDb, threadKey, stores.work);
    if (info === undefined || info.is_group) return undefined;
    const selfId = rawSelfEntityId();
    const others = info.members.filter((m) => selfId === undefined || personEntityId(m) !== personEntityId(selfId));
    return others.length === 1 ? others[0] : undefined;
  };

  const person = (input: string, field = "people"): ResolvedPersonFilter => {
    const trimmed = input.trim();
    const cacheKey = `${field}\0${trimmed}`;
    const cached = personCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const coerced = coerceSelfHandle(trimmed);
    const peopleDb = assertPeopleStore(stores);
    assertNarrowIndex(stores);

    if (coerced === "p0") {
      const outcome = resolveVisiblePersonOutcome("self", stores);
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `person ${JSON.stringify(input)} was not found`, { field });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `person ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const res = toPersonFilter(outcome.value);
      personCache.set(cacheKey, res);
      return res;
    }

    const parsed = parseHandle(coerced);
    if (parsed !== null) {
      if (parsed.kind !== "person" && parsed.kind !== "thread") {
        v2Error("INVALID_ARGUMENT", `${JSON.stringify(input)} is not a person or 1:1 thread handle`, { field });
      }
      const handleEntry = entry(coerced);
      if (handleEntry === undefined) {
        v2Error("ENTITY_NOT_FOUND", `handle ${JSON.stringify(input)} was not found; call \`resolve\` first`, { field });
      }
      if (handleEntry.meta.kind === "thread") {
        const threadKey = handleEntry.meta.thread_key;
        const info = readThreadByKey(peopleDb, threadKey, stores.work);
        const isGroup = handleEntry.meta.is_group ?? info?.is_group ?? false;
        const counterparty = isGroup ? undefined : counterpartyOfThread(threadKey);
        const threadEntity = readEntitiesById(peopleDb, [threadEntityId(threadKey)], stores.work).get(threadEntityId(threadKey));
        if (counterparty !== undefined && stores.gate.isPersonSealed(counterparty)) {
          stores.gate.noteWithheld("seal");
          v2Error("ENTITY_NOT_FOUND", `person for thread ${JSON.stringify(input)} was not found`, { field });
        }
        const td = stores.gate.threadDecision({
          thread_key: threadKey,
          source_slug: handleEntry.meta.source || info?.source_slug || "",
          is_group: isGroup,
          ...(info?.last_ms === undefined ? {} : { last_ms: info.last_ms }),
          ...(info?.members === undefined ? {} : { members: info.members }),
          kind: handleEntry.meta.family,
          ...(threadEntity === undefined ? {} : { entity: threadEntity }),
        });
        if (td === "seal") {
          v2Error("ENTITY_NOT_FOUND", `person for thread ${JSON.stringify(input)} was not found`, { field });
        }
        if (td === "grant" || !stores.gate.allowsEntry(handleEntry, { indexV2: stores.index, work: stores.work })) {
          v2Error("OUTSIDE_ACCESS", `thread ${JSON.stringify(input)} lies outside your access`, { field });
        }
        if (stores.gate.isNarrowed && stores.index !== null && stores.index !== undefined) {
          const stats = recomputeThreadActivity(stores.index, threadKey, handleEntry.meta.family, stores.gate, stores.clock, stores.work);
          if (stats.count === 0 && !stats.budgetExhausted) {
            v2Error("OUTSIDE_ACCESS", `thread ${JSON.stringify(input)} lies outside your access`, { field });
          }
        }
        if (isGroup) {
          v2Error(
            "INVALID_ARGUMENT",
            `${coerced} is a group thread; pass thread: ${JSON.stringify(coerced)} instead of people`,
            { field },
          );
        }
        if (counterparty === undefined) {
          v2Error(
            "INVALID_ARGUMENT",
            `${coerced} is not an unambiguous 1:1 thread; pass thread: ${JSON.stringify(coerced)} instead of people`,
            { field },
          );
        }
        const outcome = resolveVisiblePersonOutcome(counterparty, stores);
        if (outcome.status === "not_found" || outcome.status === "sealed") {
          v2Error("ENTITY_NOT_FOUND", `person for thread ${JSON.stringify(input)} was not found`, { field });
        }
        if (outcome.status === "outside_access") {
          v2Error("OUTSIDE_ACCESS", `person for thread ${JSON.stringify(input)} lies outside your access`, { field });
        }
        const res = toPersonFilter(outcome.value);
        personCache.set(cacheKey, res);
        return res;
      }
      if (handleEntry.meta.kind !== "person") {
        v2Error("INVALID_ARGUMENT", `${JSON.stringify(input)} is not a person or 1:1 thread handle`, { field });
      }
      if (stores.gate.isPersonSealed(handleEntry.meta.entity_id, handleEntry.meta.is_self)) {
        stores.gate.noteWithheld("seal");
        v2Error("ENTITY_NOT_FOUND", `person ${JSON.stringify(input)} was not found`, { field });
      }
      if (!stores.gate.allowsEntry(handleEntry, { indexV2: stores.index, work: stores.work })) {
        v2Error("OUTSIDE_ACCESS", `person ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const outcome = resolveVisiblePersonOutcome(handleEntry.meta.entity_id, stores);
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `person ${JSON.stringify(input)} was not found`, { field });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `person ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const res = toPersonFilter(outcome.value);
      personCache.set(cacheKey, res);
      return res;
    }

    if (coerced.startsWith("person:")) {
      const outcome = resolveVisiblePersonOutcome(coerced, stores);
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `person ${JSON.stringify(input)} was not found`, { field });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `person ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const res = toPersonFilter(outcome.value);
      personCache.set(cacheKey, res);
      return res;
    }

    const hits = searchEntityDir(peopleDb, trimmed, { types: ["person"], limit: 120, threadsPerKind: THREADS_PER_KIND }, stores.work);
    const visibleMatches: { entity: EntityRecord; threads: readonly EntityThread[]; tier: number; rank: number; canonicalHandle?: "p0" }[] = [];
    for (const hit of hits) {
      const decision = stores.gate.personDecision(hit.entity);
      if (decision !== "allow") continue;
      if (stores.gate.isNarrowed) {
        const res = recomputeEntityUnderNarrowAccess(hit.entity, hit.threads, stores.index, stores.gate, stores.clock, stores.work, stores.building);
        if (!res.visible) continue;
        visibleMatches.push({
          entity: res.entity,
          threads: res.threads,
          tier: hit.tier,
          rank: hit.rank,
          ...(res.entity.is_self ? { canonicalHandle: "p0" as const } : {}),
        });
      } else {
        const visibleThreads = hit.threads.filter((t) => stores.gate.threadDecision({
          thread_key: t.thread_key,
          source_slug: t.source_slug,
          is_group: t.is_group,
          last_ms: t.last_ms,
          kind: t.kind,
        }) === "allow");
        visibleMatches.push({
          entity: hit.entity,
          threads: visibleThreads,
          tier: hit.tier,
          rank: hit.rank,
          ...(hit.entity.is_self ? { canonicalHandle: "p0" as const } : {}),
        });
      }
    }

    visibleMatches.sort(compareMatches);

    if (visibleMatches.length === 0) {
      v2Error(
        "ENTITY_NOT_FOUND",
        `no person found matching ${JSON.stringify(input)}; try \`resolve\` or \`search\``,
        { field },
      );
    }

    const winner = clearWinner(visibleMatches);
    if (winner !== null) {
      const res = toPersonFilter({
        entity: winner.entity,
        threads: winner.threads,
        ...(winner.canonicalHandle === undefined ? {} : { canonicalHandle: winner.canonicalHandle }),
        withheld: false,
        budgetExhausted: false,
      });
      personCache.set(cacheKey, res);
      return res;
    }

    const candidates = buildAmbiguousCandidates(visibleMatches);
    v2Error(
      "AMBIGUOUS_ENTITY",
      `person ${JSON.stringify(input)} matches multiple people; re-call with one of the candidate handles`,
      { field, candidates },
    );
  };

  const entityRawHandles = (entity: Pick<EntityRecord, "handles">): readonly string[] =>
    entity.handles.map((h) => (h.id !== "" ? h.id : h.value)).filter((v) => v !== "");

  const personByContact = (rawHandle: string): {
    readonly entityId: string;
    readonly name: string;
    readonly isSelf: boolean;
    readonly handles: readonly string[];
  } | undefined => {
    const trimmed = rawHandle.trim();
    const peopleDb = stores.peopleDb;
    if (trimmed === "" || peopleDb === null || peopleDb === undefined) return undefined;
    if (contactCache.has(trimmed)) return contactCache.get(trimmed) ?? undefined;
    const aliased = (key: string) => preparedValue<{ readonly id: string }>(peopleDb, "alias", key)?.id;
    const personId = trimmed.startsWith("person:")
      ? trimmed
      : stores.gate.allowsHandles([trimmed]) ? aliased(trimmed) ?? aliased(canonicalHandle(trimmed)) : undefined;
    const entity = personId === undefined ? undefined : readEntitiesById(peopleDb, [personEntityId(personId)], stores.work).get(personEntityId(personId));
    const found = entity === undefined || !isPersonEntityType(entity.type) || stores.gate.isPersonSealed(entity.entity_id, entity.is_self)
      ? null
      : { entityId: entity.entity_id, name: entity.name, isSelf: entity.is_self, handles: entityRawHandles(entity) };
    contactCache.set(trimmed, found);
    return found ?? undefined;
  };

  const place = (input: string, field = "place"): ResolvedPlaceFilter => {
    const trimmed = input.trim();
    const cacheKey = `${field}\0${trimmed}`;
    const cached = placeCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const parsed = parseHandle(trimmed);
    if (parsed !== null) {
      if (parsed.kind !== "place") {
        v2Error("INVALID_ARGUMENT", `${JSON.stringify(input)} is not a place handle; expected lN or a place/city/country name`, { field });
      }
      assertPlacesStore(stores);
      assertNarrowIndex(stores);
      const handleEntry = entry(trimmed);
      if (handleEntry === undefined) {
        v2Error("ENTITY_NOT_FOUND", `place handle ${JSON.stringify(input)} was not found; call \`resolve\` first`, { field });
      }
      if (handleEntry.meta.kind !== "place") {
        v2Error("INVALID_ARGUMENT", `${JSON.stringify(input)} is not a place handle; expected lN or a place/city/country name`, { field });
      }
      if (!stores.gate.allowsEntry(handleEntry, { indexV2: stores.index, work: stores.work })) {
        v2Error("OUTSIDE_ACCESS", `place ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const outcome = resolveVisiblePlaceOutcome(handleEntry.meta.place_id, stores);
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `place ${JSON.stringify(input)} was not found`, { field });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `place ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const areaIds = resolveAreaIdsForTerms(placeTermsOf(outcome.value.entity.name));
      const res: ResolvedPlaceFilter = {
        kind: "entity",
        entity: outcome.value.entity,
        ...(areaIds === undefined ? {} : { areaIds }),
      };
      placeCache.set(cacheKey, res);
      return res;
    }

    if (trimmed.startsWith("place:")) {
      assertPlacesStore(stores);
      assertNarrowIndex(stores);
      const outcome = resolveVisiblePlaceOutcome(trimmed, stores);
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `place ${JSON.stringify(input)} was not found`, { field });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `place ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const areaIds = resolveAreaIdsForTerms(placeTermsOf(outcome.value.entity.name));
      const res: ResolvedPlaceFilter = {
        kind: "entity",
        entity: outcome.value.entity,
        ...(areaIds === undefined ? {} : { areaIds }),
      };
      placeCache.set(cacheKey, res);
      return res;
    }

    const isBooleanExpr = /\s+OR\s+/u.test(trimmed) || trimmed.startsWith("-") || /\s+-/u.test(trimmed);
    if (!isBooleanExpr && stores.placesDb !== null && stores.placesDb !== undefined) {
      if (stores.gate.isNarrowed) assertNarrowIndex(stores);
      const exactMatches: { entity: EntityRecord }[] = [];
      for (const entity of exactEntityMatches(stores.placesDb, trimmed, ["place"], stores.work)) {
        if (stores.gate.isNarrowed) {
          if (!stores.gate.allowsFamily("physical")) continue;
          const res = recomputeEntityUnderNarrowAccess(entity, [], stores.index, stores.gate, stores.clock, stores.work, stores.building);
          if (!res.visible) continue;
          exactMatches.push({ entity: res.entity });
        } else {
          exactMatches.push({ entity });
        }
      }
      if (exactMatches.length === 1) {
        const entity = exactMatches[0]!.entity;
        const areaIds = resolveAreaIdsForTerms(placeTermsOf(entity.name));
        const res: ResolvedPlaceFilter = {
          kind: "entity",
          entity,
          ...(areaIds === undefined ? {} : { areaIds }),
        };
        placeCache.set(cacheKey, res);
        return res;
      }
      if (exactMatches.length > 1) {
        const candidates = buildAmbiguousCandidates(exactMatches);
        v2Error(
          "AMBIGUOUS_ENTITY",
          `place ${JSON.stringify(input)} matches multiple saved places; re-call with one of the candidate handles`,
          { field, candidates },
        );
      }
    }

    const terms = placeTermsOf(trimmed);
    const areaIds = resolveAreaIdsForTerms(terms);
    const res: ResolvedPlaceFilter = {
      kind: "geography",
      query: trimmed,
      terms,
      ...(areaIds === undefined ? {} : { areaIds }),
    };
    placeCache.set(cacheKey, res);
    return res;
  };

  const thread = (
    input: string,
    field = "thread",
    opts?: { readonly allowPerson1on1?: boolean },
  ): ResolvedThreadFilter => {
    const trimmed = input.trim();
    const cacheKey = `${field}\0${opts?.allowPerson1on1 === true ? "1" : "0"}\0${trimmed}`;
    const cached = threadCache.get(cacheKey);
    if (cached !== undefined) return cached;

    const coerced = coerceSelfHandle(trimmed);
    const parsed = parseHandle(coerced);
    if (parsed !== null) {
      const handleEntry = entry(coerced);
      if (parsed.kind === "screen") {
        if (handleEntry === undefined) {
          v2Error("ENTITY_NOT_FOUND", `screen handle ${JSON.stringify(input)} was not found`, { field });
        }
        if (handleEntry.meta.kind !== "episode") {
          v2Error("INVALID_ARGUMENT", `${trimmed} is not a thread handle`, { field });
        }
        if (!stores.gate.allowsEntry(handleEntry, { indexV2: stores.index, work: stores.work })) {
          v2Error("OUTSIDE_ACCESS", `screen handle ${JSON.stringify(input)} lies outside your access`, { field });
        }
        const res: ResolvedThreadFilter = { kind: "screen", episodeId: Number(handleEntry.meta.episode_id) };
        threadCache.set(cacheKey, res);
        return res;
      }
      if (parsed.kind === "thread") {
        if (handleEntry === undefined) {
          v2Error("ENTITY_NOT_FOUND", `thread handle ${JSON.stringify(input)} was not found`, { field });
        }
        if (handleEntry.meta.kind !== "thread") {
          v2Error("INVALID_ARGUMENT", `${trimmed} is not a thread handle`, { field });
        }
        const rawKey = handleEntry.meta.thread_key;
        const info = stores.peopleDb !== null && stores.peopleDb !== undefined
          ? readThreadByKey(stores.peopleDb, rawKey, stores.work)
          : undefined;
        const isGroup = handleEntry.meta.is_group ?? info?.is_group;
        const counterparty = isGroup === true ? undefined : counterpartyOfThread(rawKey);
        if (
          (counterparty !== undefined && stores.gate.isPersonSealed(counterparty))
          || stores.gate.isThreadSealed(rawKey, { isGroup, members: info?.members })
        ) {
          stores.gate.noteWithheld("seal");
          v2Error("ENTITY_NOT_FOUND", `thread handle ${JSON.stringify(input)} was not found`, { field });
        }
        if (!stores.gate.allowsEntry(handleEntry, { indexV2: stores.index, work: stores.work })) {
          v2Error("OUTSIDE_ACCESS", `thread handle ${JSON.stringify(input)} lies outside your access`, { field });
        }
        const res: ResolvedThreadFilter = {
          kind: "thread",
          threadKey: rawKey,
          title: handleEntry.meta.title,
          family: handleEntry.meta.family,
          sourceSlug: slugOf(handleEntry.meta.source),
          ...(isGroup === undefined ? {} : { isGroup }),
          ...(counterparty === undefined ? {} : { counterpartyPersonId: counterparty }),
        };
        threadCache.set(cacheKey, res);
        return res;
      }
      if (parsed.kind === "item") {
        if (handleEntry === undefined) {
          v2Error("ENTITY_NOT_FOUND", `thread handle ${JSON.stringify(input)} was not found`, { field });
        }
        if (handleEntry.meta.kind !== "item") {
          v2Error("INVALID_ARGUMENT", `${trimmed} is not a thread handle`, { field });
        }
        if (handleEntry.meta.chat_key === undefined) {
          v2Error("INVALID_ARGUMENT", `${trimmed} is a standalone item with no thread`, { field });
        }
        const rawKey = handleEntry.meta.chat_key;
        const info = stores.peopleDb !== null && stores.peopleDb !== undefined
          ? readThreadByKey(stores.peopleDb, rawKey, stores.work)
          : undefined;
        if (stores.gate.isThreadSealed(rawKey, { isGroup: info?.is_group, members: info?.members })) {
          stores.gate.noteWithheld("seal");
          v2Error("ENTITY_NOT_FOUND", `thread handle ${JSON.stringify(input)} was not found`, { field });
        }
        if (!stores.gate.allowsEntry(handleEntry, { indexV2: stores.index, work: stores.work })) {
          v2Error("OUTSIDE_ACCESS", `thread handle ${JSON.stringify(input)} lies outside your access`, { field });
        }
        const res: ResolvedThreadFilter = {
          kind: "thread",
          threadKey: rawKey,
          title: info?.title ?? handleEntry.meta.title,
          ...(info?.kind === undefined ? {} : { family: info.kind }),
          ...(info?.source_slug !== undefined
            ? { sourceSlug: info.source_slug }
            : handleEntry.meta.record !== undefined
              ? { sourceSlug: slugOf(handleEntry.meta.record.source) }
              : {}),
          ...(info?.is_group === undefined ? {} : { isGroup: info.is_group }),
        };
        threadCache.set(cacheKey, res);
        return res;
      }
      if (parsed.kind === "person" && opts?.allowPerson1on1 === true) {
        const resolvedPerson = person(coerced, field);
        const dmThreads = resolvedPerson.threads.filter((t) => !t.is_group);
        if (dmThreads.length === 0) {
          v2Error("ENTITY_NOT_FOUND", `no 1:1 thread found for ${JSON.stringify(input)}`, { field });
        }
        if (dmThreads.length > 1) {
          const candidates: AmbiguousCandidate[] = dmThreads.slice(0, MAX_AMBIGUOUS_CANDIDATES).map((t) => ({
            handle: threadEntityId(t.thread_key),
            entity_id: threadEntityId(t.thread_key),
            type: "thread",
            name: t.title,
            subtitle: t.source_slug,
            source: t.source_slug,
            family: t.kind,
            is_group: t.is_group,
          }));
          v2Error("AMBIGUOUS_ENTITY", `${JSON.stringify(input)} has multiple 1:1 threads; pass a specific thread handle`, {
            field,
            candidates,
          });
        }
        const only = dmThreads[0]!;
        const res: ResolvedThreadFilter = {
          kind: "thread",
          threadKey: only.thread_key,
          title: only.title,
          family: only.kind,
          sourceSlug: only.source_slug,
          isGroup: false,
          counterpartyPersonId: resolvedPerson.entity.entity_id,
        };
        threadCache.set(cacheKey, res);
        return res;
      }
      v2Error("INVALID_ARGUMENT", `${trimmed} is not a thread handle`, { field });
    }

    if (trimmed.startsWith("thread:")) {
      const rawKey = trimmed.slice("thread:".length);
      const info = stores.peopleDb !== null && stores.peopleDb !== undefined
        ? readThreadByKey(stores.peopleDb, rawKey, stores.work)
        : undefined;
      const counterparty = info?.is_group === true ? undefined : counterpartyOfThread(rawKey);
      if (
        (counterparty !== undefined && stores.gate.isPersonSealed(counterparty))
        || stores.gate.isThreadSealed(rawKey, { isGroup: info?.is_group, members: info?.members })
      ) {
        stores.gate.noteWithheld("seal");
        v2Error("ENTITY_NOT_FOUND", `thread handle ${JSON.stringify(input)} was not found`, { field });
      }
      if (info !== undefined) {
        const td = stores.gate.threadDecision({
          thread_key: rawKey,
          source_slug: info.source_slug,
          is_group: info.is_group,
          last_ms: info.last_ms,
          members: info.members,
          kind: info.kind,
        });
        if (td === "seal") v2Error("ENTITY_NOT_FOUND", `thread handle ${JSON.stringify(input)} was not found`, { field });
        if (td === "grant") v2Error("OUTSIDE_ACCESS", `thread ${JSON.stringify(input)} lies outside your access`, { field });
      }
      const res: ResolvedThreadFilter = {
        kind: "thread",
        threadKey: rawKey,
        title: info?.title ?? rawKey,
        ...(info?.kind === undefined ? {} : { family: info.kind }),
        ...(info?.source_slug === undefined ? {} : { sourceSlug: info.source_slug }),
        ...(info?.is_group === undefined ? {} : { isGroup: info.is_group }),
        ...(counterparty === undefined ? {} : { counterpartyPersonId: counterparty }),
      };
      threadCache.set(cacheKey, res);
      return res;
    }

    if (trimmed.startsWith("screen:")) {
      const epId = Number(trimmed.slice("screen:".length));
      if (!Number.isSafeInteger(epId)) {
        v2Error("INVALID_ARGUMENT", `invalid screen episode id ${JSON.stringify(input)}`, { field });
      }
      const res: ResolvedThreadFilter = { kind: "screen", episodeId: epId };
      threadCache.set(cacheKey, res);
      return res;
    }

    if (stores.peopleDb !== null && stores.peopleDb !== undefined) {
      const hits = searchEntityDir(stores.peopleDb, trimmed, { types: ["thread"], limit: 25, threadsPerKind: 0 }, stores.work);
      const visible: { entity: EntityRecord; tier: number }[] = [];
      for (const hit of hits) {
        const rawKey = hit.entity.entity_id.startsWith("thread:")
          ? hit.entity.entity_id.slice("thread:".length)
          : hit.entity.entity_id;
        const info = readThreadByKey(stores.peopleDb, rawKey, stores.work);
        const isGroup = hit.entity.thread?.is_group ?? info?.is_group ?? (hit.entity.subtitle != null && /\bgroup\b/iu.test(hit.entity.subtitle));
        const td = stores.gate.threadDecision({
          thread_key: rawKey,
          source_slug: hit.entity.thread?.source_slug ?? info?.source_slug ?? "",
          is_group: isGroup,
          last_ms: hit.entity.last_ms,
          ...(info?.members === undefined ? {} : { members: info.members }),
          ...(hit.entity.thread?.kind === undefined ? {} : { kind: hit.entity.thread.kind }),
          entity: hit.entity,
        });
        if (td !== "allow") continue;
        if (stores.gate.isNarrowed) {
          assertNarrowIndex(stores);
          const res = recomputeEntityUnderNarrowAccess(hit.entity, [], stores.index, stores.gate, stores.clock, stores.work, stores.building);
          if (!res.visible) continue;
          visible.push({ entity: res.entity, tier: hit.tier });
        } else {
          visible.push({ entity: hit.entity, tier: hit.tier });
        }
      }
      if (visible.length > 0) {
        const winner = clearWinner(visible);
        if (winner !== null) {
          const rawKey = winner.entity.entity_id.startsWith("thread:")
            ? winner.entity.entity_id.slice("thread:".length)
            : winner.entity.entity_id;
          const info = readThreadByKey(stores.peopleDb, rawKey, stores.work);
          const isGroup = winner.entity.thread?.is_group ?? info?.is_group ?? (winner.entity.subtitle != null && /\bgroup\b/iu.test(winner.entity.subtitle));
          const res: ResolvedThreadFilter = {
            kind: "thread",
            threadKey: rawKey,
            title: winner.entity.name,
            ...(winner.entity.thread?.kind !== undefined ? { family: winner.entity.thread.kind } : info?.kind !== undefined ? { family: info.kind } : {}),
            ...(winner.entity.thread?.source_slug !== undefined ? { sourceSlug: winner.entity.thread.source_slug } : info?.source_slug !== undefined ? { sourceSlug: info.source_slug } : {}),
            isGroup,
          };
          threadCache.set(cacheKey, res);
          return res;
        }
        const candidates = buildAmbiguousCandidates(visible);
        v2Error("AMBIGUOUS_ENTITY", `thread ${JSON.stringify(input)} matches multiple threads`, { field, candidates });
      }
    }

    v2Error("ENTITY_NOT_FOUND", `thread handle ${JSON.stringify(input)} was not found`, { field });
  };

  const speakerLabel = (rawSpeaker: string): string | undefined => {
    const found = personByContact(rawSpeaker);
    if (found === undefined) return undefined;
    return found.isSelf ? "You" : found.name;
  };

  const offsetAndPlaceAt = (timeMs: number, day?: string): { readonly offset: string; readonly place?: string } => {
    const presence = stores.presence ?? undefined;
    const zone = presence?.zoneAt(timeMs) ?? stores.clock.zone;
    const offset = formatOffset(offsetMinutes(timeMs, zone));
    if (presence === undefined) return { offset };
    const piece = presence.pieceAt(timeMs);
    const areaId = piece === undefined ? null : piece.known ?? piece.guessed;
    const area = areaId === null ? undefined : presence.area(areaId);
    if (area !== undefined) {
      const primary = [area.place, area.city].filter((x): x is string => x !== null && x !== "").join(", ");
      const label = primary !== "" ? primary : (area.region ?? area.country ?? undefined);
      if (label !== undefined && label !== "") return { offset, place: label };
    }
    if (day !== undefined) {
      const placed = presence.placedOn(day);
      const cities: string[] = [];
      for (const { area: placedArea } of placed) {
        const label = placedArea.city ?? placedArea.place ?? placedArea.country;
        if (label !== null && label !== "" && !cities.includes(label)) cities.push(label);
      }
      if (cities.length > 0) return { offset, place: cities.slice(0, 2).join(" → ") };
    }
    return { offset };
  };

  return {
    entry,
    self,
    person,
    personByContact,
    place,
    thread,
    threadByKey,
    speakerLabel,
    offsetAndPlaceAt,
    sourceSlugOf: slugOf,
  };
}
