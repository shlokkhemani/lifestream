import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import type Database from "better-sqlite3";
import {
  addDays, canonical, civilDay, dayBounds, DAYS_MARK, GONE, instantIn, render, sha256,
  type BlobStore, type DaySettings, type HomeFolder, type Json, type OpenView, type RecordRef,
} from "@lifestreamprotocol/core";
import type { Connector } from "@lifestreamprotocol/connect";
import { LISTENING_FAMILY, PHOTOS_FAMILY, recordFocus, unitFocus, type Family } from "@lifestreamprotocol/families";
import { personEntityId, placeEntityId, readEntitiesById } from "../directory.js";
import { timeParameter } from "../home-clock.js";
import type { HomeFile } from "../home-file.js";
import { asOfIn, freshMembers, freshOf, indexAnswer, OPEN_FROM, type Fresh, type IndexState } from "../index-file.js";
import {
  countOf, KINDS_SHOWN, kindsParams, partialOf,
  type GroupCount, type Kind, type KindsAnswer, type KindsHit, type KindsPage, type ListeningPage,
  type MatchedWindow, type RecordPage, type ScreenPage, type Sitting, type TopRow, type Track,
} from "../kinds-contract.js";
import type { AnswerOf, Body, PageAsk } from "../pages.js";
import { openPrepared, PEOPLE, PLACES, preparedDirOf, preparedFileOf, type PreparedRead } from "../prepared.js";
import type { Presence, PresenceSource } from "../presence.js";
import { makeRef, personRef, readRef, type Cell as V1Cell, type RefParts } from "../refs.js";
import { refuse, Refusal, refused, starting } from "../refusal.js";
import { busy, metaOf, screenFileOf, waitsOf } from "../screen-index.js";
import { firstMsOf, MachineSittings, type Sittings } from "../screen-sittings.js";
import { machineSources, screenRoles } from "../screen-source.js";
import type { VectorScanner } from "../screen-vectors.js";
import { FAMILIES, paramsOf, type Citation, type Family as ContractFamily } from "../search-contract.js";
import { searchFileOf } from "../search-index.js";
import { EXPIRED } from "../cursor-text.js";
import { meaningModel, whenNamed } from "../search-route.js";
import type { Retrieval, Settings } from "../settings.js";
import { readsSource } from "../sources-read.js";
import { Work } from "../work.js";
import {
  COLLECTION_CATALOG, isV2Error, parseCountRequest, parseResolveRequest, parseSearchRequest, PLACE_GROUP_DIMS, TIME_GROUP_DIMS,
  type CollectionKeySpec, type ParsedCountRequest, type ParsedMeasureSpec, type PlaceGroupDim, type ResolveType,
  type TimeGroupDim, type TimeWindow, type V2Collection, type V2Family, type WhereFilter,
} from "./contract.js";
import { DAY_RE, sameDigest16, stripPrefix } from "./citations.js";
import {
  countGroupFacts, defaultSourceSlug, executeCount, streamGroupFacts,
  type CountCursorState, type CountEnv, type CountItemRow, type V2GroupDescriptor,
} from "./count.js";
import { openFullV2Gate, type V2Gate } from "./gate.js";
import { decodeGroupRowRef, encodeGroupRowRef } from "./handles.js";
import { buildingV2FileOf, indexV2Filled, recordV2Building, recordV2Hold, searchV2FileOf, type IndexV2Read, type UnitItemSlice } from "./index-db.js";
import { openV2Lookup, type V2Lookup } from "./lookup.js";
import { formatMetricCell, hasEntityDirTable, hhmmOf, loadPresenceFromPlaces } from "./reader.js";
import { executeResolve, type ResolveEnv } from "./resolve.js";
import {
  readScreenV2, screenV2Building, screenV2BuildingFile, screenV2Bytes, screenV2DaySpan, screenV2DaysOf,
  screenV2FileOf, screenV2Generation, screenV2MeaningCounts, screenV2PositionOf, screenV2WordsThrough,
} from "./screen-db.js";
import { executeSearch, type SearchCursorState, type SearchEnv, type SearchItemHit, type SearchScreenHit } from "./search.js";

const ADAPTER_WORK_BUDGET = 120_000;
const KIND_PAGE = 40;
const SCREEN_PAGE = 20;
const TRACK_PAGE = 50;
const TRACK_MONTHS = 12;
const CITATION_PAGE = 50;
const MINUTE_MS = 60_000;
const RESOLVE_QUERY_MAX = 200;
const MONTH_RE = /^\d{4}-\d{2}$/u;
const YEAR_RE = /^\d{4}$/u;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/u;
const TRAILING_WORD_RE = /^(.*\s)?([\p{L}\p{N}]{3,})$/u;
const SCREEN = "screen";
const SCREEN_WORD = "Screen";
const NOT_OURS = "`cursor` is not a next this route gave.";
const TIME_DIM_SET: ReadonlySet<string> = new Set(TIME_GROUP_DIMS);
const PLACE_DIM_SET: ReadonlySet<string> = new Set(PLACE_GROUP_DIMS);
const RECORD_FAMILIES = FAMILIES.filter((each): each is Exclude<ContractFamily, "listening" | "screen"> => each !== "listening" && each !== "screen");
const UNREAD_PLAYS: Readonly<Record<string, string>> = {
  SCAN_LIMIT_REACHED: "Too many plays match to count. Add a word or pick a time.",
  INDEX_BUILDING: "Your plays are being counted again. Try again in a few minutes.",
  NOT_NOW: "Your plays could not be counted just now.",
};

export interface V2PagePhoto {
  readonly day: string | null;
  readonly focus: string | null;
  readonly hash: string;
  readonly at_ms: number | null;
  readonly caption: string | null;
  readonly chat: { readonly network: string; readonly chat: string; readonly title: string } | null;
}

export interface V2PageDeps {
  readonly folder: HomeFolder;
  readonly home: HomeFile;
  readonly blobs: BlobStore;
  readonly settings: () => Settings;
  readonly connectors: readonly Connector[];
  readonly families: readonly Family[];
  readonly readWaitMs?: number;
  readonly vectorScanner?: VectorScanner;
  readonly presenceOf?: (machine: string) => PresenceSource;
  readonly product: (id: string) => string;
  readonly photoOfRecord: (view: OpenView, record: RecordRef, clock: DaySettings) => string | undefined;
  readonly photosByHex: (
    view: OpenView,
    hexes: readonly string[],
    machine: string,
    nowMs: number,
    open: { readonly people?: PreparedRead; readonly places?: PreparedRead },
  ) => ReadonlyMap<string, V2PagePhoto>;
}

interface OpenedV2Stores {
  readonly machine: string;
  readonly view: OpenView;
  readonly indexV2: IndexV2Read | undefined;
  readonly screenDb: Database.Database | undefined;
  readonly screenBusy: boolean;
  readonly screenPath: string;
  readonly peopleRead: PreparedRead | undefined;
  readonly placesRead: PreparedRead | undefined;
  readonly peopleDb: Database.Database | undefined;
  readonly placesDb: Database.Database | undefined;
  readonly presence: Presence | undefined;
  readonly clock: DaySettings;
  readonly work: Work;
  readonly gate: V2Gate;
  readonly lookup: V2Lookup;
  readonly sittings: () => Sittings;
  end(): void;
}

interface V2KindsCursor {
  readonly v: 2;
  readonly see: ContractFamily;
  readonly query: string;
  readonly from?: string;
  readonly to?: string;
  readonly typing?: 1;
  readonly upcoming?: 1;
  readonly gen: string;
  readonly state: SearchCursorState | CountCursorState;
}

interface V2TrackCursor {
  readonly v: 2;
  readonly track: string;
  readonly artist: string | null;
  readonly gen: string;
  readonly afterSortKey: number;
  readonly afterTimeMs: number;
}

interface V2CitationCursor {
  readonly v: 2;
  readonly refHash: string;
  readonly gen: string;
  readonly n: number;
  readonly now: number | null;
  readonly state: { readonly kind: "stream"; readonly afterSortKey: number; readonly afterTimeMs: number } | { readonly kind: "offset"; readonly offset: number };
}

interface CitationTarget {
  readonly descriptor: V2GroupDescriptor;
  readonly origN: number | null;
  readonly unitFilter?: { readonly unit: string; readonly factId: string | null };
}

interface ScreenBucket {
  readonly unit?: string;
  readonly atMs: number;
  readonly day: string;
  readonly rank: number;
  summary?: string | undefined;
  snippet?: string | undefined;
  readonly windows: { readonly window: MatchedWindow; readonly span: { readonly from_ms: number; readonly to_ms: number } }[];
}

const sessionStores = new AsyncLocalStorage<OpenedV2Stores>();

export const V2_FILLING = "the v2 index is still reading the days and the screen: Chat and agents search with v1 until it has read them all, then with v2 on their own";

export function servedRetrieval(set: Retrieval, folder: HomeFolder, machine: string): Retrieval {
  return set === "v2" && indexV2Filled(folder, searchV2FileOf(folder.root, machine)) && screenV2Ready(folder.root, machine) ? "v2" : "v1";
}

function screenV2Ready(root: string, machine: string): boolean {
  const v2Screen = screenV2FileOf(root, machine);
  return !existsSync(screenFileOf(searchFileOf(root, machine))) || (existsSync(v2Screen) && !existsSync(screenV2BuildingFile(v2Screen)));
}

export function v2Filling(set: Retrieval, folder: HomeFolder, machine: string): boolean {
  return set === "v2" && servedRetrieval(set, folder, machine) === "v1";
}

export function recordOnV2(set: Retrieval, folder: HomeFolder, machine: string): boolean {
  return servedRetrieval(set, folder, machine) === "v2" || !existsSync(searchFileOf(folder.root, machine));
}

export function screenOnV2(set: Retrieval, folder: HomeFolder, machine: string): boolean {
  return servedRetrieval(set, folder, machine) === "v2" || !existsSync(screenFileOf(searchFileOf(folder.root, machine)));
}

export function citationOnV2(set: Retrieval, folder: HomeFolder, machine: string, ref: string): boolean {
  return decodeGroupRowRef(ref) !== null || recordOnV2(set, folder, machine);
}

export function v2Building(folder: HomeFolder, machine: string, of: number): { done: number; of: number } | null {
  return recordV2Building(folder, searchV2FileOf(folder.root, machine), of);
}

export async function withV2PageSession<T>(deps: V2PageDeps, machine: string, nowMs: number, run: () => Promise<T>): Promise<T> {
  const existing = sessionStores.getStore();
  if (existing !== undefined && existing.machine === machine) return run();
  const stores = openV2PageStoresRaw(deps, machine, nowMs);
  try {
    return await sessionStores.run(stores, run);
  } finally {
    stores.end();
  }
}

export function v2SessionPosition(machine: string): string | undefined {
  const existing = sessionStores.getStore();
  return existing !== undefined && existing.machine === machine ? existing.view.position() : undefined;
}

function closeAll(ends: readonly (() => void)[]): void {
  for (let i = ends.length - 1; i >= 0; i--) {
    try { ends[i]!(); } catch {}
  }
}

function openV2PageStoresRaw(deps: V2PageDeps, machine: string, nowMs: number): OpenedV2Stores {
  const ends: (() => void)[] = [];
  try {
    const openedView = deps.home.open();
    if (openedView === undefined) starting();
    ends.push(openedView.end);
    const view = openedView.view;

    const heldIndex = recordV2Hold(deps.folder, searchV2FileOf(deps.folder.root, machine), deps.readWaitMs);
    if (heldIndex === "busy") return indexAnswer<never>("busy", "search");
    let indexV2: IndexV2Read | undefined;
    if (heldIndex !== "none") {
      ends.push(heldIndex.end);
      indexV2 = heldIndex.read;
    }

    const screenPath = screenV2FileOf(deps.folder.root, machine);
    let screenDb: Database.Database | undefined;
    let screenBusy = false;
    try {
      const openedScreen = readScreenV2(deps.folder, screenPath, deps.readWaitMs);
      if (openedScreen !== undefined) {
        ends.push(() => openedScreen.close());
        screenDb = openedScreen;
      }
    } catch (error) {
      if (busy(error)) screenBusy = true;
      else throw error;
    }

    const peopleHeld = openPrepared(deps.folder, preparedFileOf(preparedDirOf(deps.folder.root, machine, "people"), "people"), PEOPLE.format);
    if (peopleHeld !== undefined) ends.push(peopleHeld.end);
    const placesHeld = openPrepared(deps.folder, preparedFileOf(preparedDirOf(deps.folder.root, machine, "places"), "places"), PLACES.format);
    if (placesHeld !== undefined) ends.push(placesHeld.end);

    const peopleDb = hasEntityDirTable(peopleHeld?.read.db) ? peopleHeld!.read.db : undefined;
    const placesDb = hasEntityDirTable(placesHeld?.read.db) ? placesHeld!.read.db : undefined;
    const presence = loadPresenceFromPlaces(placesHeld?.read, deps.presenceOf?.(machine));
    const clock = indexV2?.clock ?? deps.settings().day;
    const work = new Work(ADAPTER_WORK_BUDGET, false);
    const gate = openFullV2Gate();
    const lookup = openV2Lookup({
      peopleDb: peopleDb ?? null, placesDb: placesDb ?? null, index: indexV2 ?? null, presence: presence ?? null,
      gate, work, clock, nowMs, placesConfigured: placesDb !== undefined, sourceSlugOf: defaultSourceSlug,
    });
    let cachedSittings: Sittings | undefined;
    const sittings = (): Sittings => (cachedSittings ??= new MachineSittings(view, machineSources(view, screenRoles(deps.families))));

    return {
      machine, view, indexV2, screenDb, screenBusy, screenPath,
      peopleRead: peopleHeld?.read, placesRead: placesHeld?.read,
      peopleDb, placesDb, presence, clock, work, gate, lookup, sittings,
      end: () => closeAll(ends),
    };
  } catch (error) {
    closeAll(ends);
    throw error;
  }
}

function acquireStores(
  deps: V2PageDeps,
  machine: string,
  nowMs: number,
  options: { readonly requireIndex?: boolean } = {},
): { readonly stores: OpenedV2Stores; readonly release: () => void } {
  const existing = sessionStores.getStore();
  if (existing !== undefined && existing.machine === machine) {
    if (options.requireIndex === true && existing.indexV2 === undefined) {
      refuse(503, "INDEX_BUILDING", "Lifestream's index is being built: ask again in a moment.");
    }
    return { stores: existing, release: () => {} };
  }
  const stores = openV2PageStoresRaw(deps, machine, nowMs);
  if (options.requireIndex === true && stores.indexV2 === undefined) {
    stores.end();
    refuse(503, "INDEX_BUILDING", "Lifestream's index is being built: ask again in a moment.");
  }
  return { stores, release: () => stores.end() };
}

export function v2SearchState(
  deps: Pick<V2PageDeps, "folder" | "settings" | "readWaitMs">,
  machine: string,
  viewed: <T>(work: (view: OpenView) => T) => T,
): Record<string, unknown> {
  const indexPath = searchV2FileOf(deps.folder.root, machine);
  const screenPath = screenV2FileOf(deps.folder.root, machine);
  const heldIndex = recordV2Hold(deps.folder, indexPath, deps.readWaitMs);
  if (heldIndex === "busy") return indexAnswer<never>("busy", "search");
  let recordSeq: number | undefined;
  let recordClock: DaySettings | undefined;
  if (heldIndex !== "none") {
    try {
      recordSeq = heldIndex.read.seq;
      recordClock = heldIndex.read.clock;
    } finally {
      heldIndex.end();
    }
  }

  let screenDb: Database.Database | undefined;
  try {
    screenDb = readScreenV2(deps.folder, screenPath, deps.readWaitMs);
  } catch (error) {
    if (busy(error)) indexAnswer("busy", "screen");
    throw error;
  }

  let screenSeq: number | undefined;
  let screenClock: DaySettings | undefined;
  const nowSettings = deps.settings();
  const chosen = meaningModel(nowSettings);
  const noneCounts = { embedded: 0, queued: 0, named: 0, skipped: 0 };
  let screenMembers: Record<string, unknown> = {
    power: nowSettings.search.power, words_indexed_through: null, bytes: 0, vectors_bytes: 0, waits: null, waits_line: null, ...noneCounts,
  };
  if (screenDb !== undefined) {
    try {
      screenSeq = screenV2PositionOf(screenDb)?.seq;
      screenClock = screenV2DaysOf(screenDb);
      const words = screenV2WordsThrough(screenDb);
      const available = chosen !== null && metaOf(screenDb, "meaning") === "true" && metaOf(screenDb, "vector_model") === chosen.file;
      const counts = available ? screenV2MeaningCounts(screenDb) : noneCounts;
      const waits = available && counts.queued > 0 ? waitsOf(screenDb) : null;
      screenMembers = {
        power: nowSettings.search.power,
        words_indexed_through: words === null ? null : render(words, screenClock.zone, "minute"),
        ...screenV2Bytes(screenPath),
        waits: waits?.waits ?? null,
        waits_line: waits?.line ?? null,
        ...counts,
      };
    } finally {
      screenDb.close();
    }
  }

  const snap = viewed((view) => ({
    of: view.through,
    recordAsOf: recordSeq === undefined || recordClock === undefined ? null : asOfIn(recordSeq, view, recordClock.zone),
    screenAsOf: screenSeq === undefined || screenClock === undefined ? null : asOfIn(screenSeq, view, screenClock.zone),
  }));

  let screenBuild: IndexState["building"];
  try {
    screenBuild = screenV2Building(deps.folder, screenPath, snap.of, deps.readWaitMs);
  } catch (error) {
    if (busy(error)) indexAnswer("busy", "screen");
    throw error;
  }

  return {
    record: { as_of: snap.recordAsOf, building: recordV2Building(deps.folder, indexPath, snap.of) },
    screen: { as_of: snap.screenAsOf, building: screenBuild, ...screenMembers },
  };
}

const encodeToken = <T>(prefix: string, payload: T): string =>
  `${prefix}${Buffer.from(canonical(JSON.parse(JSON.stringify(payload)) as Json), "utf8").toString("base64url")}`;

function decodeToken<T>(raw: string, prefix: string): T | null {
  if (!raw.startsWith(prefix)) return null;
  const body = raw.slice(prefix.length);
  if (body.length === 0 || !BASE64URL_RE.test(body)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function normalizeWhenEdge(value: string | undefined, edge: "from" | "to"): string | undefined {
  if (value === undefined || DAY_RE.test(value)) return value;
  if (MONTH_RE.test(value)) {
    if (edge === "from") return `${value}-01`;
    const last = new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(5, 7)), 0)).getUTCDate();
    return `${value}-${String(last).padStart(2, "0")}`;
  }
  return YEAR_RE.test(value) ? (edge === "from" ? `${value}-01-01` : `${value}-12-31`) : value;
}

function normalizeBounds(from: string | undefined, to: string | undefined): { readonly from?: string; readonly to?: string } {
  const nFrom = normalizeWhenEdge(from, "from");
  const nTo = normalizeWhenEdge(to, "to");
  return { ...(nFrom === undefined ? {} : { from: nFrom }), ...(nTo === undefined ? {} : { to: nTo }) };
}

function typingQuery(raw: string, typing?: 1): string {
  if (typing !== 1 || raw.includes('"')) return raw;
  const match = TRAILING_WORD_RE.exec(raw);
  return match === null ? raw : `${match[1] ?? ""}${match[2]}*`;
}

const counted = (n: number, partial: boolean): GroupCount => (partial ? { n, partial: true } : n);
const shownAt = (ms: number, clock: DaySettings, presence: Presence | undefined): string => instantIn(ms, presence?.zoneAt(ms) ?? clock.zone);
const clockOfMs = (ms: number, clock: DaySettings, presence: Presence | undefined): string => hhmmOf(ms, presence?.zoneAt(ms) ?? clock.zone) ?? "00:00";

function shiftMonth(month: string, delta: number): string {
  const dt = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1 + delta, 1));
  return `${String(dt.getUTCFullYear()).padStart(4, "0")}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
}

function sortedKinds(kinds: Kind[]): Kind[] {
  const size = (kind: Kind) => ("n" in kind && kind.n !== undefined ? countOf(kind.n) : -1);
  return kinds.sort((left, right) => size(right) - size(left) || (left.family < right.family ? -1 : left.family > right.family ? 1 : 0));
}

function refOfUnitHit(hit: SearchItemHit): string {
  if (hit.slice?.record !== undefined) return makeRef("record", hit.slice.record);
  const unitKey = hit.slice?.unit ?? hit.threadKey ?? `${hit.family}/${hit.slot}`;
  return makeRef("line", { day: hit.day, same: sameDigest16(`${hit.slot}:${hit.itemIdx}:${unitKey}`), m: 0, unit: unitKey, item: hit.slice?.item ?? null });
}

function speakerFromSlice(slice: UnitItemSlice | undefined, lookup: V2Lookup): string | undefined {
  if (slice === undefined) return undefined;
  const rawSender = slice.sender?.[0] ?? slice.who?.[0];
  let from: string | undefined;
  if (rawSender !== undefined && rawSender !== "") {
    if (rawSender === "me" || rawSender === "the user" || rawSender === "self") from = "the user";
    else {
      const label = lookup.speakerLabel(rawSender);
      const span = slice.names?.find((each) => each.who === rawSender);
      from = label === "You" ? "the user" : (label ?? (span === undefined ? undefined : slice.text.slice(span.start, span.end)) ?? rawSender);
    }
  }
  const colon = slice.text.indexOf(": ");
  if (colon > 0 && colon < 48) {
    const prefix = slice.text.slice(0, colon).trim();
    if (prefix === "You" || prefix === "the user") return "the user";
    if (from === undefined && prefix !== "") return prefix;
  }
  return from;
}

function stripSpeakerPrefix(snippet: string, from: string | undefined): string {
  if (from === undefined) return snippet;
  const colon = snippet.indexOf(":");
  if (colon <= 0) return snippet;
  const plainPrefix = snippet.slice(0, colon).replace(/[«»]/gu, "").trim().toLocaleLowerCase();
  const labels = from === "the user" ? ["you", "the user"] : [from.trim().toLocaleLowerCase()];
  return labels.includes(plainPrefix) ? snippet.slice(colon + 1).trimStart() : snippet;
}

function toKindsHit(hit: SearchItemHit, stores: OpenedV2Stores, deps: V2PageDeps): KindsHit {
  const family = hit.family as ContractFamily;
  const dated = hit.unit.dated === 1 || hit.slice?.dated === true;
  const day = DAY_RE.test(hit.day) ? hit.day : undefined;
  const at = !dated && hit.startMs !== null && day !== undefined ? shownAt(hit.startMs, stores.clock, stores.presence) : undefined;
  const product = defaultSourceSlug(hit.source);
  const threadInfo = hit.threadKey !== null ? stores.lookup.threadByKey(hit.threadKey) : undefined;
  const chatTitle = family === "messages" ? (threadInfo?.title || hit.title || undefined) : undefined;
  const title = family === "messages" ? (chatTitle ?? hit.title) : (hit.title || undefined);
  const from = speakerFromSlice(hit.slice, stores.lookup);
  const snippet = stripSpeakerPrefix(hit.snippet, from);
  const record = hit.slice?.record;
  const image = family === PHOTOS_FAMILY && record !== undefined ? deps.photoOfRecord(stores.view, record, stores.clock) : undefined;
  return {
    ref: refOfUnitHit(hit), family,
    ...(day === undefined ? {} : { day }),
    ...(at === undefined ? {} : { at }),
    ...(product === "" ? {} : { product }),
    ...(title === undefined || title === "" ? {} : { title }),
    ...(from === undefined ? {} : { from }),
    ...(snippet === "" ? {} : { snippet }),
    ...(hit.threadKey === null || hit.threadKey === "" ? {} : { chat: makeRef("chat", { key: hit.threadKey }) }),
    ...(chatTitle === undefined || chatTitle === "" ? {} : { chat_title: chatTitle }),
    ...(image === undefined ? {} : { image }),
  };
}

const searchEnvOf = (stores: OpenedV2Stores, deps: V2PageDeps, nowMs: number): SearchEnv => ({
  indexV2: stores.indexV2 ?? null, screenDb: stores.screenDb ?? null, screenFile: stores.screenPath,
  peopleDb: stores.peopleDb ?? null, placesDb: stores.placesDb ?? null, presence: stores.presence ?? null,
  vectorScanner: deps.vectorScanner ?? null, caller: "internal", clock: stores.clock, nowMs,
  gate: stores.gate, lookup: stores.lookup, work: stores.work,
});

const countEnvOf = (stores: OpenedV2Stores, nowMs: number): CountEnv => ({
  index: stores.indexV2!, work: stores.work, clock: stores.clock, nowMs, gate: stores.gate, lookup: stores.lookup,
  ...(stores.presence === undefined ? {} : { presence: stores.presence }),
  peopleDb: stores.peopleDb ?? null, placesDb: stores.placesDb ?? null, sourceSlugOf: defaultSourceSlug,
});

const listensConfigured = (view: OpenView, families: readonly Family[]): boolean => {
  const family = families.find((each) => each.name === LISTENING_FAMILY);
  return family !== undefined && view.sources().some((row) => readsSource(family, row));
};

function tracksFromCountRows(rows: ReturnType<typeof executeCount>["rows"]): Track[] {
  const out: Track[] = [];
  for (const row of rows) {
    const trackCell = row.keys.find((cell) => cell.dim === "track");
    const artist = row.keys.find((cell) => cell.dim === "artist")?.key ?? "";
    const name = trackCell?.label ?? trackCell?.key ?? "";
    if (name === "") continue;
    const metric = row.measures.times;
    const plays = metric?.kind === "number" && metric.value !== null ? Math.max(1, Math.round(metric.value)) : Math.max(1, row.n);
    out.push({ ref: encodeGroupRowRef({ ...row.descriptor, n: row.n }), track: name, ...(artist === "" ? {} : { artist }), plays });
  }
  return out.sort((a, b) => b.plays - a.plays || a.track.localeCompare(b.track));
}

function buildSittingsFromHits(hits: readonly (SearchItemHit | SearchScreenHit)[], stores: OpenedV2Stores, sortMode: "rank" | "newest"): Sitting[] {
  const byUnit = new Map<string, ScreenBucket>();
  const runs: ScreenBucket[] = [];
  const spans = stores.sittings();
  hits.forEach((hit, rank) => {
    if (hit.kind === "item") {
      const unitKey = hit.slice?.unit;
      if (unitKey === undefined || unitKey === "") return;
      const existing = byUnit.get(unitKey);
      if (existing === undefined) {
        byUnit.set(unitKey, { unit: unitKey, atMs: hit.startMs ?? firstMsOf(unitKey), day: hit.day, rank, summary: hit.title || undefined, snippet: hit.snippet || undefined, windows: [] });
      } else {
        existing.summary ??= hit.title || undefined;
        existing.snippet ??= hit.snippet || undefined;
      }
      return;
    }
    const ep = hit.episode;
    const atMs = hit.matchedAtMs;
    const matchedWindow: MatchedWindow = {
      ref: makeRef("window", { machine: ep.machine, day: ep.day, app: ep.app, site: ep.site, name: ep.name, at_ms: Math.trunc(atMs) }),
      at: shownAt(atMs, stores.clock, stores.presence), app: ep.app,
      title: ep.name || hit.titles[0] || ep.app, snippet: hit.snippet || ep.name || ep.app,
    };
    const span = { from_ms: atMs, to_ms: Math.max(atMs + MINUTE_MS, ep.end_ms) };
    const holding = spans.holding(ep.machine, ep.day, ep.start_ms, ep.end_ms);
    if (holding.length === 0) { runs.push({ atMs, day: ep.day, rank, windows: [{ window: matchedWindow, span }] }); return; }
    const seen = new Set<string>();
    for (const sitting of holding) {
      if (seen.has(sitting.unit)) continue;
      seen.add(sitting.unit);
      let bucket = byUnit.get(sitting.unit);
      if (bucket === undefined) byUnit.set(sitting.unit, bucket = { unit: sitting.unit, atMs: sitting.start_ms, day: ep.day, rank, windows: [] });
      bucket.windows.push({ window: matchedWindow, span });
    }
  });
  const all = [...byUnit.values(), ...runs].sort((a, b) => sortMode === "newest" ? (b.atMs - a.atMs || a.rank - b.rank) : (a.rank - b.rank || b.atMs - a.atMs));
  return all.map((bucket): Sitting => {
    const at = shownAt(bucket.atMs, stores.clock, stores.presence);
    const day = DAY_RE.test(bucket.day) ? bucket.day : civilDay(bucket.atMs, stores.clock);
    const shownWindows = bucket.windows.slice(0, KINDS_SHOWN);
    if (bucket.unit === undefined) return { at, day, windows: bucket.windows.length, matched: shownWindows.map(({ window }) => window) };
    const matched = shownWindows.map(({ window, span }) => ({ ...window, focus: unitFocus(bucket.unit!, span) }));
    return {
      focus: unitFocus(bucket.unit), at, day,
      summary: bucket.summary || matched[0]?.app || bucket.snippet?.replace(/[«»]/gu, "") || SCREEN_WORD,
      ...(bucket.snippet === undefined ? {} : { snippet: bucket.snippet }),
      windows: bucket.windows.length, matched,
    };
  });
}

function heldSpanOf(stores: OpenedV2Stores, extraDays: readonly string[]): { first: string; last: string } | undefined {
  let first: string | undefined;
  let last: string | undefined;
  const note = (day: string | undefined): void => {
    if (day === undefined || !DAY_RE.test(day)) return;
    if (first === undefined || day < first) first = day;
    if (last === undefined || day > last) last = day;
  };
  const idxSpan = stores.indexV2?.heldSpan(stores.work);
  note(idxSpan?.first);
  note(idxSpan?.last);
  const scrSpan = stores.screenDb === undefined ? undefined : screenV2DaySpan(stores.screenDb, stores.work);
  note(scrSpan?.first);
  note(scrSpan?.last);
  for (const day of extraDays) note(day);
  return first !== undefined && last !== undefined ? { first, last } : undefined;
}

function freshFor(stores: OpenedV2Stores, fromDay: string, toDay: string, today: string): Fresh | undefined {
  if (stores.indexV2 === undefined || stores.view.tables.meta.get(DAYS_MARK) === undefined) return undefined;
  const begun = toDay < today ? toDay : today;
  const dirty = fromDay <= begun ? stores.view.tables.dirty.between(fromDay, begun) : [];
  const hasRendered = stores.view.derived.days.page(fromDay, toDay, undefined, 1).length > 0;
  if (!hasRendered) {
    const as_of = asOfIn(stores.indexV2.seq, stores.view, stores.clock.zone);
    if (dirty.length === 0) return { as_of, pending: [] };
    const pending = dirty
      .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0))
      .map(({ day, aside }) => ({ day, why: (aside ? "failed" : "new") as "failed" | "new" }));
    return { as_of, pending: pending.slice(0, 100), ...(pending.length > 100 ? { pending_more: pending.length - 100 } : {}) };
  }
  return freshOf(stores.indexV2.seq, stores.indexV2.held(fromDay, toDay, stores.work), stores.view, today, stores.clock.zone) ?? undefined;
}

const cursorGeneration = (see: ContractFamily, stores: OpenedV2Stores): string =>
  see === SCREEN ? (stores.screenDb === undefined ? "" : screenV2Generation(stores.screenDb)) : (stores.indexV2?.generation ?? "");

function rethrowV2AsRefusal(error: unknown): never {
  if (isV2Error(error)) {
    if (error.code === "INDEX_BUILDING") refuse(503, "INDEX_BUILDING", error.message);
    if (error.code === "NOT_NOW") refuse(503, "NOT_NOW", error.message, error.retryAfter);
    if (error.code === "CURSOR_EXPIRED") refuse(409, "CURSOR_EXPIRED", error.message);
    refuse(error.status, error.code === "INVALID_ARGUMENT" ? "BAD_PARAMETER" : error.code, error.message);
  }
  throw error;
}

export async function v2Kinds(deps: V2PageDeps, ask: PageAsk, query: URLSearchParams): Promise<KindsAnswer | KindsPage> {
  const params = paramsOf(kindsParams, query);
  const { stores, release } = acquireStores(deps, ask.machine, ask.now_ms, { requireIndex: params.see !== SCREEN });
  try {
    if (params.cursor !== undefined) {
      const decoded = decodeToken<V2KindsCursor>(params.cursor, "v2k.");
      if (decoded === null || decoded.v !== 2 || typeof decoded.see !== "string" || typeof decoded.query !== "string") refused("BAD_PARAMETER", NOT_OURS);
      const gen = cursorGeneration(decoded.see, stores);
      if (decoded.gen !== gen) refused("CURSOR_EXPIRED", EXPIRED);
      const { v: _v, gen: _g, state, ...asked } = decoded;
      return await v2KindPage(deps, stores, ask, asked, gen, state);
    }
    if (params.query === undefined || params.query.trim() === "") refused("BAD_PARAMETER", "`query` names the words to find.");
    const base = {
      query: params.query,
      ...(params.from === undefined ? {} : { from: params.from }),
      ...(params.to === undefined ? {} : { to: params.to }),
      ...(params.typing === undefined ? {} : { typing: params.typing }),
    };
    if (params.see !== undefined) {
      return await v2KindPage(deps, stores, ask, { see: params.see, ...base, ...(params.upcoming === undefined ? {} : { upcoming: params.upcoming }) }, cursorGeneration(params.see, stores), undefined);
    }
    return await v2Overview(deps, stores, ask, base);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    rethrowV2AsRefusal(error);
  } finally {
    release();
  }
}

async function v2Overview(
  deps: V2PageDeps,
  stores: OpenedV2Stores,
  ask: PageAsk,
  asked: { readonly query: string; readonly from?: string; readonly to?: string; readonly typing?: 1 },
): Promise<KindsAnswer> {
  const rawQuery = asked.query.trim();
  const searchQuery = typingQuery(rawQuery, asked.typing);
  const today = civilDay(ask.now_ms, stores.clock);
  const todayEndMs = dayBounds(today, stores.clock).end_ms;
  const bounds = normalizeBounds(asked.from, asked.to);
  const parseCtx = { settings: stores.clock, now_ms: ask.now_ms };

  const resolveTypes: ResolveType[] = [...(stores.peopleDb !== undefined ? ["person" as const] : []), ...(stores.placesDb !== undefined ? ["place" as const] : [])];
  const persons: { readonly ref: string; readonly name: string; readonly messages?: number }[] = [];
  const places: { readonly ref: string; readonly name: string; readonly days: number }[] = [];

  if (resolveTypes.length > 0 && rawQuery.length <= RESOLVE_QUERY_MAX) {
    try {
      const resolveEnv: ResolveEnv = {
        peopleDb: stores.peopleDb ?? null, placesDb: stores.placesDb ?? null, placesConfigured: stores.placesDb !== undefined,
        indexV2: stores.indexV2 ?? null, presence: stores.presence ?? null, clock: stores.clock, nowMs: ask.now_ms,
        gate: stores.gate, lookup: stores.lookup, work: stores.work,
      };
      const resolved = executeResolve(parseResolveRequest({ queries: [rawQuery], types: resolveTypes, limit: KINDS_SHOWN * 2 }, parseCtx), resolveEnv);
      for (const match of resolved.sections[0]?.matches ?? []) {
        if (match.entity.type === "place") {
          if (places.length < KINDS_SHOWN) places.push({ ref: makeRef("place", { id: stripPrefix(match.entity.entity_id, "place:") }), name: match.entity.name, days: match.entity.reach.stays?.[0] ?? 0 });
        } else if (match.entity.type !== "thread" && persons.length < KINDS_SHOWN) {
          const messages = match.entity.reach.messages?.[0];
          persons.push({
            ref: personRef({ id: stripPrefix(match.entity.entity_id, "person:"), handles: match.entity.handles.map((h) => h.id).filter((h) => h !== "") }),
            name: match.entity.name, ...(messages === undefined ? {} : { messages }),
          });
        }
      }
    } catch (error) {
      if (!isV2Error(error) || error.code !== "INDEX_BUILDING") throw error;
    }
  }

  const keptPersons = persons.slice(0, KINDS_SHOWN);
  const keptPlaces = places.slice(0, Math.max(0, KINDS_SHOWN - keptPersons.length));
  const searchEnv = searchEnvOf(stores, deps, ask.now_ms);
  const recordRes = await executeSearch(
    parseSearchRequest({ query: searchQuery, families: RECORD_FAMILIES as unknown as V2Family[], order: "relevance", group_by: "none", limit: 100, ...bounds }, parseCtx),
    searchEnv,
  );
  const convertedRecordHits = recordRes.hits
    .filter((hit): hit is SearchItemHit => hit.kind === "item" && hit.family !== LISTENING_FAMILY && hit.family !== SCREEN)
    .map((hit) => ({ hit, kinds: toKindsHit(hit, stores, deps) }));
  const recordPartial = recordRes.capped || recordRes.hasMore;

  const topHits = convertedRecordHits.slice(0, Math.max(0, KINDS_SHOWN - keptPersons.length - keptPlaces.length)).map((each) => each.kinds);
  const inTop = new Set(topHits.map((hit) => hit.ref));
  const byFamily = new Map<Exclude<ContractFamily, "listening" | "screen">, { total: number; upcoming: number; shown: KindsHit[] }>();
  for (const { hit, kinds } of convertedRecordHits) {
    const fam = kinds.family as Exclude<ContractFamily, "listening" | "screen">;
    let entry = byFamily.get(fam);
    if (entry === undefined) byFamily.set(fam, entry = { total: 0, upcoming: 0, shown: [] });
    entry.total += 1;
    if ((hit.startMs !== null && hit.startMs >= todayEndMs) || (DAY_RE.test(hit.day) && hit.day > today)) entry.upcoming += 1;
    if (!inTop.has(kinds.ref) && entry.shown.length < KINDS_SHOWN) entry.shown.push(kinds);
  }

  const kinds: Kind[] = [...byFamily].map(([family, entry]) => ({
    family, n: counted(entry.total, recordPartial), ...(entry.upcoming > 0 ? { upcoming: counted(entry.upcoming, recordPartial) } : {}), hits: entry.shown,
  }));

  const screenDays: string[] = [];
  if (stores.screenDb !== undefined || stores.screenBusy || stores.sittings().machines().length > 0) {
    if (stores.screenBusy) kinds.push({ family: SCREEN, unread: "Screen search is busy: try again in a moment." });
    else if (stores.screenDb === undefined) kinds.push({ family: SCREEN, unread: "Screen search is getting ready." });
    else {
      const screenRes = await executeSearch(parseSearchRequest({ query: searchQuery, families: [SCREEN], order: "relevance", group_by: "none", limit: 30, ...bounds }, parseCtx), searchEnv);
      const screenHits = screenRes.hits.filter((hit): hit is SearchItemHit | SearchScreenHit => hit.kind === "screen" || (hit.kind === "item" && hit.family === SCREEN));
      for (const hit of screenHits) screenDays.push(hit.kind === "screen" ? hit.episode.day : hit.day);
      const allSittings = buildSittingsFromHits(screenHits, stores, "rank");
      if (allSittings.length > 0) kinds.push({ family: SCREEN, n: counted(allSittings.length, screenRes.capped || screenRes.hasMore), sittings: allSittings.slice(0, KINDS_SHOWN) });
    }
  }

  if (listensConfigured(stores.view, deps.families)) {
    try {
      const playsRes = executeCount(
        parseCountRequest({ collection: "plays", measure: "times", op: "sum", group_by: ["track", "artist"], query: searchQuery, order: "value_desc", limit: KINDS_SHOWN, ...bounds }, parseCtx),
        countEnvOf(stores, ask.now_ms),
      );
      const tracks = tracksFromCountRows(playsRes.rows);
      const totalMetric = playsRes.totals[0]?.measures.times;
      const totalPlays = totalMetric?.kind === "number" && totalMetric.value !== null ? Math.round(totalMetric.value) : tracks.reduce((sum, t) => sum + t.plays, 0);
      if (tracks.length > 0 && totalPlays > 0) kinds.push({ family: LISTENING_FAMILY, n: totalPlays, tracks });
    } catch (error) {
      if (isV2Error(error) && Object.hasOwn(UNREAD_PLAYS, error.code)) kinds.push({ family: LISTENING_FAMILY, unread: UNREAD_PLAYS[error.code]! });
      else throw error;
    }
  }

  const sorted = sortedKinds(kinds);
  const sum = sorted.reduce((acc, kind) => acc + ("n" in kind && kind.n !== undefined ? countOf(kind.n) : 0), 0);
  const partly = sorted.some((kind) => ("unread" in kind && kind.unread !== undefined) || ("n" in kind && kind.n !== undefined && partialOf(kind.n)));
  const named = whenNamed(rawQuery.toLowerCase(), today);
  const held = heldSpanOf(stores, screenDays);
  const top: TopRow[] = [...keptPersons.map((person) => ({ person })), ...keptPlaces.map((place) => ({ place })), ...topHits.map((hit) => ({ hit }))];

  return {
    ...freshMembers(freshFor(stores, bounds.from ?? OPEN_FROM, bounds.to ?? today, today)),
    ...(held === undefined ? {} : { held }),
    total: counted(sum, partly), capped: recordRes.capped,
    ...(named.day === null ? {} : { day: named.day }),
    ...(named.month === null ? {} : { month: named.month }),
    top, kinds: sorted,
  };
}

async function v2KindPage(
  deps: V2PageDeps,
  stores: OpenedV2Stores,
  ask: PageAsk,
  asked: { readonly see: ContractFamily; readonly query: string; readonly from?: string; readonly to?: string; readonly typing?: 1; readonly upcoming?: 1 },
  gen: string,
  cursorState: SearchCursorState | CountCursorState | undefined,
): Promise<KindsPage> {
  const searchQuery = typingQuery(asked.query.trim(), asked.typing);
  const bounds = normalizeBounds(asked.from, asked.to);
  const today = civilDay(ask.now_ms, stores.clock);
  const parseCtx = { settings: stores.clock, now_ms: ask.now_ms };

  if (asked.see === LISTENING_FAMILY) {
    if (!listensConfigured(stores.view, deps.families)) return { family: LISTENING_FAMILY, tracks: [], next: null } as ListeningPage;
    try {
      const playsRes = executeCount(
        parseCountRequest({ collection: "plays", measure: "times", op: "sum", group_by: ["track", "artist"], query: searchQuery, order: "value_desc", limit: KIND_PAGE, ...bounds }, parseCtx),
        countEnvOf(stores, ask.now_ms),
        cursorState as CountCursorState | undefined,
      );
      const tracks = tracksFromCountRows(playsRes.rows);
      const next = tracks.length > 0 && playsRes.hasMore === true && playsRes.nextCursorState !== undefined
        ? encodeToken<V2KindsCursor>("v2k.", { v: 2, ...asked, gen, state: playsRes.nextCursorState })
        : null;
      const { as_of: _asOf, ...pendingMembers } = freshMembers(freshFor(stores, bounds.from ?? OPEN_FROM, bounds.to ?? today, today));
      return { ...pendingMembers, family: LISTENING_FAMILY, tracks, next };
    } catch (error) {
      if (isV2Error(error) && Object.hasOwn(UNREAD_PLAYS, error.code)) {
        if (cursorState !== undefined) refused("NOT_NOW", UNREAD_PLAYS[error.code]!);
        return { family: LISTENING_FAMILY, unread: UNREAD_PLAYS[error.code]! };
      }
      throw error;
    }
  }

  if (asked.see === SCREEN) {
    if (stores.screenBusy || stores.screenDb === undefined) {
      const unread = stores.screenBusy ? "Screen search is busy: try again in a moment." : "Screen search is getting ready.";
      if (cursorState !== undefined) refused("NOT_NOW", unread);
      return { family: SCREEN, sittings: [], next: null, unread } as ScreenPage;
    }
    const screenRes = await executeSearch(
      parseSearchRequest({ query: searchQuery, families: [SCREEN], order: "newest", group_by: "none", limit: SCREEN_PAGE, ...bounds }, parseCtx),
      searchEnvOf(stores, deps, ask.now_ms),
      cursorState as SearchCursorState | undefined,
    );
    const screenHits = screenRes.hits.filter((hit): hit is SearchItemHit | SearchScreenHit => hit.kind === "screen" || (hit.kind === "item" && hit.family === SCREEN));
    const sittings = buildSittingsFromHits(screenHits, stores, "newest");
    const next = sittings.length > 0 && screenRes.hasMore && screenRes.nextCursor !== undefined
      ? encodeToken<V2KindsCursor>("v2k.", { v: 2, ...asked, gen, state: screenRes.nextCursor })
      : null;
    return { family: SCREEN, sittings, next };
  }

  const coming = asked.upcoming === 1;
  const tomorrow = addDays(today, 1);
  const effectiveFrom = coming ? (bounds.from !== undefined && bounds.from > tomorrow ? bounds.from : tomorrow) : bounds.from;
  const effectiveTo = coming ? bounds.to : (bounds.to !== undefined && bounds.to < today ? bounds.to : today);
  if (effectiveFrom !== undefined && effectiveTo !== undefined && effectiveTo < effectiveFrom) {
    return { family: asked.see, ...(coming ? { upcoming: true as const } : {}), hits: [], next: null } as RecordPage;
  }

  const res = await executeSearch(
    parseSearchRequest({
      query: searchQuery, families: [asked.see as V2Family], order: coming ? "oldest" : "newest", group_by: "none", limit: KIND_PAGE,
      ...(effectiveFrom === undefined ? {} : { from: effectiveFrom }),
      ...(effectiveTo === undefined ? {} : { to: effectiveTo }),
    }, parseCtx),
    searchEnvOf(stores, deps, ask.now_ms),
    cursorState as SearchCursorState | undefined,
  );
  const hits = res.hits.filter((hit): hit is SearchItemHit => hit.kind === "item" && hit.family === asked.see).map((hit) => toKindsHit(hit, stores, deps));
  const next = hits.length > 0 && res.hasMore && res.nextCursor !== undefined
    ? encodeToken<V2KindsCursor>("v2k.", { v: 2, ...asked, gen, state: res.nextCursor })
    : null;
  const { as_of: _asOf, ...pendingMembers } = freshMembers(freshFor(stores, effectiveFrom ?? OPEN_FROM, effectiveTo ?? today, today));
  return { ...pendingMembers, family: asked.see, ...(coming ? { upcoming: true as const } : {}), hits, next } as RecordPage;
}

export function v2DescribeRefs(deps: V2PageDeps, ask: PageAsk, refs: readonly string[]): ReadonlyMap<string, Citation> {
  const unique = [...new Set(refs)];
  const out = new Map<string, Citation>();
  if (unique.length === 0) return out;

  const { stores, release } = acquireStores(deps, ask.machine, ask.now_ms);
  try {
    const parsedEntries: { readonly given: string; readonly parsed: ReturnType<typeof readRef> }[] = [];
    const pictureHexes: string[] = [];
    const placeIds = new Set<string>();

    for (const given of unique) {
      if (given.startsWith("row.")) {
        const v2 = decodeGroupRowRef<V2GroupDescriptor & { readonly n?: unknown }>(given);
        if (v2 !== null) {
          let n = typeof v2.n === "number" && Number.isInteger(v2.n) && v2.n > 0 ? v2.n : 0;
          if (n === 0 && stores.indexV2 !== undefined && Object.hasOwn(COLLECTION_CATALOG, v2.collection) && typeof v2.time === "object" && v2.time !== null) {
            try { const { n: _n, ...desc } = v2; n = countGroupFacts(countEnvOf(stores, ask.now_ms), { ...desc, version: 2 }); } catch {}
          }
          out.set(given, { ref: given, kind: "row", asked: v2.collection, n, opens: { page: "read" } });
          continue;
        }
      }
      let parsed: ReturnType<typeof readRef>;
      try { parsed = readRef(given, "ref"); } catch { out.set(given, { ref: given, kind: "gone", why: "This reference is no longer valid." }); continue; }
      if (parsed.kind === "picture") pictureHexes.push(parsed.parts.image.replace(/^sha256:/u, ""));
      if (parsed.kind === "place") placeIds.add(placeEntityId(parsed.parts.id));
      parsedEntries.push({ given, parsed });
    }

    const photos = pictureHexes.length === 0
      ? new Map<string, V2PagePhoto>()
      : deps.photosByHex(stores.view, pictureHexes, ask.machine, ask.now_ms, {
          ...(stores.peopleRead === undefined ? {} : { people: stores.peopleRead }),
          ...(stores.placesRead === undefined ? {} : { places: stores.placesRead }),
        });
    const placesById = placeIds.size > 0 && stores.placesDb !== undefined ? readEntitiesById(stores.placesDb, [...placeIds], stores.work) : new Map();
    const selfId = stores.lookup.self()?.entity.entity_id;

    for (const { given, parsed } of parsedEntries) {
      switch (parsed.kind) {
        case "person": {
          const handle = parsed.parts.handle;
          const hit = stores.lookup.personByContact(handle) ?? stores.lookup.personByContact(personEntityId(handle));
          const person = hit === undefined ? undefined : stripPrefix(hit.entityId, "person:");
          out.set(given, { ref: given, kind: "person", name: hit?.name ?? handle, opens: { page: "people", id: handle, ...(person === undefined ? {} : { person }) } });
          break;
        }
        case "place": {
          const slug = parsed.parts.id;
          out.set(given, { ref: given, kind: "place", name: placesById.get(placeEntityId(slug))?.name ?? slug, opens: { page: "places", id: slug } });
          break;
        }
        case "chat": {
          const key = parsed.parts.key;
          const info = stores.lookup.threadByKey(key);
          const peer = info !== undefined && !info.is_group ? (info.members.find((m) => m !== selfId) ?? info.members[0]) : undefined;
          const person = peer === undefined ? undefined : stripPrefix(peer, "person:");
          out.set(given, {
            ref: given, kind: "chat", name: info?.title ?? key,
            opens: { page: "people", id: key, ...(info?.is_group === true ? { person: null, group: key } : person === undefined ? {} : { person }) },
          });
          break;
        }
        case "record": {
          const record = parsed.parts;
          const head = stores.view.head(record);
          if (head === undefined || head.version === GONE) { out.set(given, { ref: given, kind: "gone", why: "This record is no longer in your home." }); break; }
          const located = stores.indexV2?.lookupRecord(record, stores.work, 1)[0];
          const unit = located === undefined ? undefined : stores.indexV2!.pointUnit(located.slot, stores.work);
          const day = (unit !== undefined && DAY_RE.test(unit.day) ? unit.day : undefined) ?? (head.start_ms !== null ? civilDay(head.start_ms, stores.clock) : undefined);
          const title = unit !== undefined && unit.title !== "" ? unit.title : undefined;
          out.set(given, {
            ref: given, kind: unit?.family === "messages" ? "message" : unit?.family === "ai" ? "turn" : "record",
            ...(day === undefined ? {} : { day }), ...(title === undefined ? {} : { title }),
            opens: day === undefined ? { page: "read" } : { page: "days", day, focus: recordFocus(record) },
          });
          break;
        }
        case "line":
          out.set(given, { ref: given, kind: "line", day: parsed.parts.day, opens: { page: "days", day: parsed.parts.day, focus: unitFocus(parsed.parts.unit) } });
          break;
        case "picture": {
          const photo = photos.get(parsed.parts.image.replace(/^sha256:/u, ""));
          out.set(given, photo === undefined
            ? { ref: given, kind: "gone", why: "This picture is no longer in your home." }
            : { ref: given, kind: "photo", image: photo.hash, ...(photo.day === null ? {} : { day: photo.day }), opens: photo.day === null ? { page: "read" } : { page: "days", day: photo.day, ...(photo.focus === null ? {} : { focus: photo.focus }) } });
          break;
        }
        case "window": {
          const { machine, day, app, name, at_ms } = parsed.parts;
          const minute = at_ms === null ? undefined : { from_ms: at_ms, to_ms: at_ms + MINUTE_MS };
          const sitting = at_ms === null ? undefined : stores.sittings().holding(machine, day, at_ms, at_ms + MINUTE_MS)[0];
          out.set(given, {
            ref: given, kind: "window", day, app, title: name !== "" ? name : app,
            ...(at_ms === null ? {} : { at: shownAt(at_ms, stores.clock, stores.presence) }),
            opens: { page: "days", day, ...(sitting === undefined ? {} : { focus: unitFocus(sitting.unit, minute) }) },
          });
          break;
        }
        case "row":
          out.set(given, { ref: given, kind: "row", asked: parsed.parts.ask.of, n: parsed.parts.n, opens: { page: "read" } });
          break;
      }
    }
    return out;
  } finally {
    release();
  }
}

export function v2TrackRead(
  deps: V2PageDeps,
  ask: PageAsk,
  params: { readonly track: string; readonly artist: string | null; readonly cursor: string | null },
): { readonly position: string; readonly body: Body<AnswerOf<"track">> } {
  const { stores, release } = acquireStores(deps, ask.machine, ask.now_ms, { requireIndex: true });
  try {
    const position = stores.view.position();
    const indexV2 = stores.indexV2!;
    const gen = indexV2.generation;
    let after: { readonly timeMs: number; readonly sortKey: number } | undefined;
    if (params.cursor !== null) {
      const decoded = decodeToken<V2TrackCursor>(params.cursor, "v2t.");
      if (decoded === null || decoded.v !== 2 || decoded.track !== params.track || decoded.artist !== params.artist) refused("BAD_PARAMETER", NOT_OURS);
      if (decoded.gen !== gen) refused("CURSOR_EXPIRED", EXPIRED);
      after = { timeMs: decoded.afterTimeMs, sortKey: decoded.afterSortKey };
    }
    const res = indexV2.readTrackPlays(params.track, params.artist, { limit: TRACK_PAGE, ...(after === undefined ? {} : { after }) }, stores.work);
    const nowMonth = ask.today.slice(0, 7);
    const bars = Array.from({ length: TRACK_MONTHS }, (_, i) => {
      const month = shiftMonth(nowMonth, i - TRACK_MONTHS + 1);
      return { month, plays: res.byMonth.get(month) ?? 0 };
    });
    const plays = res.plays.map((row) => ({
      id: row.id, day: row.day, clock: clockOfMs(row.time_ms, stores.clock, stores.presence),
      at_ms: row.time_ms, app: row.app === "" ? null : deps.product(row.app), times: row.times,
    }));
    const last = res.plays.at(-1);
    const next = res.more && last !== undefined
      ? encodeToken<V2TrackCursor>("v2t.", { v: 2, track: params.track, artist: params.artist, gen, afterSortKey: last.sort_key, afterTimeMs: last.time_ms })
      : null;
    return {
      position,
      body: { track: params.track, artist: params.artist, album: res.album, total: res.total, first_day: res.firstDay, last_day: res.lastDay, bars, plays, next },
    };
  } catch (error) {
    if (error instanceof Refusal) throw error;
    rethrowV2AsRefusal(error);
  } finally {
    release();
  }
}

const cellText = (cell: V1Cell): string =>
  cell === null ? "" : typeof cell === "string" ? cell : typeof cell === "number" ? String(cell) : Array.isArray(cell) ? (cell[0] ?? "") : cell.v;

const whereFilterForV1Value = (value: string, spec: CollectionKeySpec): WhereFilter =>
  spec.kind === "enum" ? { kind: "enum", include: [value], exclude: [] } : { kind: "exact", value };

function translateV1RowRef(ref: RefParts["row"], clock: DaySettings): CitationTarget | null {
  const { ask, kept, scope, n } = ref;
  if (!Object.hasOwn(COLLECTION_CATALOG, ask.of)) return null;
  const collection = ask.of as V2Collection;
  const catalog = COLLECTION_CATALOG[collection];
  const fromMs = ask.from === undefined ? null : timeParameter("from", ask.from, clock, "start");
  const toExclusiveMs = ask.to === undefined ? null : timeParameter("to", ask.to, clock, "end");
  const toMs = toExclusiveMs === null ? null : toExclusiveMs - 1;
  const time: TimeWindow = {
    source: fromMs === null && toMs === null ? "unbounded" : "range",
    from_ms: fromMs, to_ms: toMs, to_exclusive_ms: toExclusiveMs,
    ...(fromMs === null ? {} : { from_day: civilDay(fromMs, clock) }),
    ...(toMs === null ? {} : { to_day: civilDay(toMs, clock) }),
    anchored_now: false,
  };

  const where: Record<string, WhereFilter> = {};
  for (const [key, rawVal] of Object.entries(ask.match ?? {})) {
    const spec = catalog.keys[key];
    if (spec === undefined) continue;
    if (spec.kind === "enum") where[key] = { kind: "enum", include: [rawVal], exclude: [] };
    else if (rawVal.startsWith("=")) where[key] = { kind: "exact", value: rawVal.slice(1) };
    else {
      const words = rawVal.trim().split(/\s+/u).filter(Boolean);
      if (words.length > 0) where[key] = { kind: "text", groups: words.map((w) => [{ text: w, prefix: false }]), exclude: [] };
    }
  }
  for (const [key, keptVal] of Object.entries(kept.values ?? {})) {
    const spec = catalog.keys[key];
    if (spec === undefined || keptVal.in === undefined || keptVal.in.length === 0) continue;
    where[key] = spec.kind === "enum"
      ? { kind: "enum", include: keptVal.in, exclude: [] }
      : keptVal.in.length === 1
        ? whereFilterForV1Value(keptVal.in[0]!, spec)
        : { kind: "text", groups: [keptVal.in.map((text) => ({ text, prefix: false }))], exclude: [] };
  }

  const extraWhere: Record<string, string> = {};
  const groupTime: { dim: TimeGroupDim; value: string }[] = [];
  const groupPlace: { level: PlaceGroupDim; key: string; label: string }[] = [];
  let groupPersonHandles: string[] | undefined;
  let groupThreadKey: string | undefined;
  let partition: { readonly key: "currency" | "instrument"; readonly value: string } | undefined;
  let unitFilter: CitationTarget["unitFilter"];
  const partKey: "currency" | "instrument" | null = collection === "payments" ? "currency" : collection === "days" ? "instrument" : null;

  if ("t" in scope && scope.t !== null && partKey !== null) partition = { key: partKey, value: scope.t };
  else if ("g" in scope) {
    const dims = ask.by ?? [];
    for (let i = 0; i < Math.min(dims.length, scope.g.length); i++) {
      const [dim, val] = [dims[i]!, scope.g[i]!];
      const text = cellText(val);
      if (TIME_DIM_SET.has(dim)) { if (text !== "") groupTime.push({ dim: dim as TimeGroupDim, value: text }); }
      else if (PLACE_DIM_SET.has(dim)) { if (text !== "") groupPlace.push({ level: dim as PlaceGroupDim, key: text, label: text }); }
      else if (dim === "person") { if (Array.isArray(val)) groupPersonHandles = val; else if (text !== "") groupPersonHandles = [text]; }
      else if (dim === "chat" || dim === "thread") { if (text !== "") groupThreadKey = text; }
      else if (Object.hasOwn(catalog.keys, dim)) extraWhere[dim] = text;
    }
    if (scope.p !== null && partKey !== null) partition = { key: partKey, value: scope.p };
  } else if ("u" in scope) {
    unitFilter = { unit: scope.u[0], factId: scope.u[2] };
    if (scope.u[1] !== null && partKey !== null) partition = { key: partKey, value: scope.u[1] };
  }

  const peopleHandles = kept.persons !== undefined && kept.persons.length > 0 ? kept.persons.map((e) => (Array.isArray(e) ? e : [e])) : undefined;
  const people = peopleHandles !== undefined ? peopleHandles.map((_, idx) => `v1p:${idx}`) : (ask.person !== undefined && ask.person.length > 0 ? [...ask.person] : undefined);
  if (groupThreadKey === undefined) {
    if (kept.chat !== undefined && kept.chat.length > 0) groupThreadKey = kept.chat[0];
    else if (ask.chat !== undefined) { try { groupThreadKey = readRef(ask.chat, "chat", ["chat"]).parts.key; } catch {} }
  }
  for (const p of kept.place?.in ?? []) if (PLACE_DIM_SET.has(p.level)) groupPlace.push({ level: p.level as PlaceGroupDim, key: p.id, label: p.id });

  return {
    descriptor: {
      version: 2, collection, time,
      ...(Object.keys(where).length === 0 ? {} : { where }),
      ...(Object.keys(extraWhere).length === 0 ? {} : { extraWhere }),
      ...(groupTime.length === 0 ? {} : { groupTime }),
      ...(groupPlace.length === 0 ? {} : { groupPlace }),
      ...(groupPersonHandles === undefined ? {} : { groupPersonHandles }),
      ...(groupThreadKey === undefined ? {} : { groupThreadKey }),
      ...(partition === undefined ? {} : { partition }),
      ...(people === undefined ? {} : { people }),
      ...(peopleHandles === undefined ? {} : { peopleHandles }),
      ...(ask.place === undefined || groupPlace.length > 0 ? {} : { place: ask.place }),
      ...(ask.words === undefined ? {} : { query: ask.words }),
      ...(ask.measure !== undefined && Object.hasOwn(catalog.measures, ask.measure) ? { measure: ask.measure } : {}),
      ...(ask.at_least === undefined ? {} : { min_value: ask.at_least }),
      ...(ask.at_most === undefined ? {} : { max_value: ask.at_most }),
    },
    origN: n, ...(unitFilter === undefined ? {} : { unitFilter }),
  };
}

function decodeCitationTarget(ref: string, clock: DaySettings): CitationTarget | null {
  const v2 = decodeGroupRowRef<V2GroupDescriptor & { readonly n?: unknown }>(ref);
  if (v2 !== null) {
    if (!Object.hasOwn(COLLECTION_CATALOG, v2.collection) || typeof v2.time !== "object" || v2.time === null) return null;
    const origN = typeof v2.n === "number" && Number.isInteger(v2.n) && v2.n >= 0 ? v2.n : null;
    const { n: _n, ...descriptor } = v2;
    return { descriptor: { ...descriptor, version: 2 }, origN };
  }
  try { return translateV1RowRef(readRef(ref, "ref", ["row"]).parts, clock); } catch { return null; }
}

function formatCitationRows(
  collection: V2Collection,
  items: readonly CountItemRow[],
  measureSpecs: readonly ParsedMeasureSpec[],
  clock: DaySettings,
  presence: Presence | undefined,
): { readonly columns: string[]; readonly rows: string[][] } {
  const keyCols = Object.keys(COLLECTION_CATALOG[collection].keys);
  return {
    columns: ["day", "time", ...keyCols, ...measureSpecs.map((m) => m.name)],
    rows: items.map((item) => [
      item.day, item.date_only ? "" : clockOfMs(item.time_ms, clock, presence),
      ...keyCols.map((k) => item.keys[k] ?? ""),
      ...measureSpecs.map((m) => { const text = formatMetricCell(item.measures[m.name], m.op); return text === "—" ? "" : text; }),
    ]),
  };
}

const matchesUnit = (item: CountItemRow, unitFilter: CitationTarget["unitFilter"]): boolean =>
  unitFilter === undefined || (item.unit === unitFilter.unit && (unitFilter.factId === null || item.fact_id === unitFilter.factId));

export function v2CitationRead(
  deps: V2PageDeps,
  ask: PageAsk,
  params: { readonly ref: string; readonly cursor: string | null },
): { readonly position: string; readonly body: Body<AnswerOf<"citation">> } {
  const { stores, release } = acquireStores(deps, ask.machine, ask.now_ms);
  try {
    const position = stores.view.position();
    if (stores.indexV2 === undefined) {
      if (existsSync(buildingV2FileOf(searchV2FileOf(deps.folder.root, ask.machine)))) {
        refuse(503, "INDEX_BUILDING", "Lifestream's index is being built: ask again in a moment.");
      }
      return { position, body: { opened: { kind: "gone" } } };
    }
    const target = decodeCitationTarget(params.ref, stores.clock);
    if (target === null) return { position, body: { opened: { kind: "gone" } } };

    const gen = stores.indexV2.generation;
    const refHash = sha256(params.ref).slice(0, 16);
    let decodedCursor: V2CitationCursor | undefined;
    if (params.cursor !== null) {
      const decoded = decodeToken<V2CitationCursor>(params.cursor, "v2c.");
      if (decoded === null || decoded.v !== 2 || decoded.refHash !== refHash) refused("BAD_PARAMETER", NOT_OURS);
      if (decoded.gen !== gen) refused("CURSOR_EXPIRED", EXPIRED);
      decodedCursor = decoded;
    }

    const { descriptor, origN, unitFilter } = target;
    const countEnv = countEnvOf(stores, ask.now_ms);
    const catalog = COLLECTION_CATALOG[descriptor.collection];
    const measureNames = descriptor.measure !== undefined && Object.hasOwn(catalog.measures, descriptor.measure) ? [descriptor.measure] : Object.keys(catalog.measures);
    const measureSpecs: ParsedMeasureSpec[] = measureNames.map((name) => ({ name, op: catalog.measures[name]!.defaultOp, spec: catalog.measures[name]! }));

    const answerFacts = (items: readonly CountItemRow[], n: number, now: number | null, nextState: V2CitationCursor["state"] | null) => {
      const formatted = formatCitationRows(descriptor.collection, items, measureSpecs, stores.clock, stores.presence);
      const next = nextState === null ? null : encodeToken<V2CitationCursor>("v2c.", { v: 2, refHash, gen, n, now, state: nextState });
      return { position, body: { opened: { kind: "facts" as const, n, now, columns: formatted.columns, rows: formatted.rows, next } } };
    };

    if (descriptor.query !== undefined) {
      const where: Record<string, WhereFilter> = { ...(descriptor.where ?? {}) };
      for (const [k, v] of Object.entries(descriptor.extraWhere ?? {})) {
        const spec = catalog.keys[k];
        if (spec !== undefined) where[k] = whereFilterForV1Value(v, spec);
      }
      if (descriptor.partition !== undefined) where[descriptor.partition.key] = { kind: "exact", value: descriptor.partition.value };
      const req: ParsedCountRequest = {
        collection: descriptor.collection, measures: measureSpecs, op: measureSpecs[0]?.op ?? "count", group_by: ["item"],
        ...(Object.keys(where).length === 0 ? {} : { where }),
        query: descriptor.query,
        ...(descriptor.sources === undefined ? {} : { sources: descriptor.sources }),
        ...(descriptor.people === undefined ? {} : { people: descriptor.people }),
        people_mode: descriptor.people_mode ?? "any",
        ...(descriptor.place === undefined ? {} : { place: descriptor.place }),
        time: descriptor.time,
        ...(descriptor.min_value === undefined ? {} : { min_value: descriptor.min_value }),
        ...(descriptor.max_value === undefined ? {} : { max_value: descriptor.max_value }),
        order: "time_desc", limit: CITATION_PAGE,
      };
      let offset = decodedCursor?.state.kind === "offset" ? decodedCursor.state.offset : 0;
      const items: CountItemRow[] = [];
      let nextOffset: number | null = null;
      let totalMatched = 0;
      for (;;) {
        const res = executeCount(req, countEnv, offset > 0 ? { kind: "count_offset", offset } : undefined);
        if (unitFilter === undefined) totalMatched = res.matchedFacts;
        let consumed = 0;
        for (const item of res.items ?? []) {
          consumed += 1;
          if (!matchesUnit(item, unitFilter)) continue;
          if (items.length < CITATION_PAGE) items.push(item);
          else { nextOffset = offset + consumed - 1; break; }
        }
        if (nextOffset !== null || res.hasMore !== true || res.nextCursorState?.kind !== "count_offset") break;
        offset = res.nextCursorState.offset;
        if (items.length >= CITATION_PAGE && unitFilter === undefined) { nextOffset = offset; break; }
      }
      if (decodedCursor === undefined && items.length === 0) return { position, body: { opened: { kind: "gone" } } };
      if (decodedCursor !== undefined) return answerFacts(items, decodedCursor.n, decodedCursor.now, nextOffset === null ? null : { kind: "offset", offset: nextOffset });
      if (unitFilter !== undefined) {
        totalMatched = items.length;
        for (let scanOff = nextOffset; scanOff !== null;) {
          const res = executeCount(req, countEnv, { kind: "count_offset", offset: scanOff });
          for (const item of res.items ?? []) if (matchesUnit(item, unitFilter)) totalMatched += 1;
          scanOff = res.hasMore === true && res.nextCursorState?.kind === "count_offset" ? res.nextCursorState.offset : null;
        }
      }
      const currentCount = totalMatched > 0 ? totalMatched : items.length;
      return answerFacts(items, origN ?? currentCount, origN === null || currentCount === origN ? null : currentCount, nextOffset === null ? null : { kind: "offset", offset: nextOffset });
    }

    const streamCursor = decodedCursor?.state.kind === "stream" ? { afterSortKey: decodedCursor.state.afterSortKey, afterTimeMs: decodedCursor.state.afterTimeMs } : undefined;
    const items: CountItemRow[] = [];
    let cur = streamCursor;
    let more = false;
    for (;;) {
      const res = streamGroupFacts(countEnv, descriptor, { order: "newest", limit: unitFilter === undefined ? CITATION_PAGE : Math.min(100, CITATION_PAGE * 2), ...(cur === undefined ? {} : { cursor: cur }) });
      for (const item of res.items) {
        if (!matchesUnit(item, unitFilter)) continue;
        if (items.length < CITATION_PAGE) items.push(item);
        else { more = true; break; }
      }
      if (more || !res.more || res.nextCursor === undefined) break;
      if (items.length >= CITATION_PAGE) { more = true; break; }
      cur = res.nextCursor;
    }
    if (streamCursor === undefined && items.length === 0) return { position, body: { opened: { kind: "gone" } } };
    const last = items.at(-1);
    const nextState: V2CitationCursor["state"] | null = more && last !== undefined ? { kind: "stream", afterSortKey: last.sort_key, afterTimeMs: last.time_ms } : null;
    if (decodedCursor !== undefined) return answerFacts(items, decodedCursor.n, decodedCursor.now, nextState);
    const currentCount = !more ? items.length : countGroupFacts(countEnv, descriptor, unitFilter);
    if (currentCount === 0) return { position, body: { opened: { kind: "gone" } } };
    return answerFacts(items, origN ?? currentCount, origN === null || currentCount === origN ? null : currentCount, nextState);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    if (isV2Error(error) && (error.code === "ENTITY_NOT_FOUND" || error.code === "INVALID_ARGUMENT")) {
      return { position: stores.view.position(), body: { opened: { kind: "gone" } } };
    }
    rethrowV2AsRefusal(error);
  } finally {
    release();
  }
}
