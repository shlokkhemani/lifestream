import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import {
  accountOf,
  addDays,
  civilDay,
  dayBounds,
  GONE,
  offsetMinutes,
  selects,
  type DaySettings,
  type Head,
  type JsonObject,
  type OpenView,
  type RecordRef,
  type SourceRow,
  type Version,
} from "@lifestreamprotocol/core";
import type { DayAtom, DayDocument, Family } from "@lifestreamprotocol/families";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import type { EntityThread } from "../directory.js";
import {
  areasKept,
  placeStretches,
  placeTermsOf,
  placesKept,
  type Presence,
  type TimeStretch,
} from "../presence.js";
import { searchInputs } from "../search.js";
import { refused } from "../refusal.js";
import { READ_TOO_BROAD, type Work } from "../work.js";
import {
  ARRIVED_MAX_MS,
  COLLECTION_FAMILY,
  coerceSelfHandle,
  DEFAULT_AFTER_ITEMS,
  DEFAULT_BEFORE_ITEMS,
  FAMILIES,
  v2Error,
  type ParsedReadRequest,
  type ReadOrder,
  type ReadView,
  type TimeWindow,
  type V2Collection,
  type V2Family,
} from "./contract.js";
import {
  streamGroupFacts,
  type CountEnv,
  type CountItemRow,
  type V2GroupDescriptor,
} from "./count.js";
import { openFullV2Gate, type V2Gate } from "./gate.js";
import {
  decodeArrivalMark,
  decodeGroupRowRef,
  encodeArrivalMark,
  lineIdOfTargetKey,
  type ArrivalMarkPayload,
} from "./handles.js";
import {
  accountsRestedOn,
  TOLD_FAMILIES,
  type IndexV2Read,
  type SearchUnitRow,
  type UnitItemSlice,
} from "./index-db.js";
import { canonicalHandle } from "./index-facts.js";
import {
  openV2Lookup,
  resolveVisiblePersonOutcome,
  resolveVisiblePlaceOutcome,
  type V2Lookup,
  type V2LookupStores,
} from "./lookup.js";
import {
  listEpisodeRuns,
  readEpisodeRun,
  type EpisodeLine,
  type ScreenEpisodeDetail,
} from "./screen-db.js";

export { decodeArrivalMark, encodeArrivalMark, type ArrivalMarkPayload };

export const READ_THREAD_DAY_UNITS_SQL =
  "SELECT * FROM search_units WHERE thread_key = ? AND day = ? ORDER BY slot ASC LIMIT ?";
export const READ_INDEX_DAY_INPUTS_SQL =
  "SELECT inputs FROM days WHERE day = ?";
export const READ_RECENT_DAY_TOTALS_SQL =
  "SELECT source, u FROM day_total INDEXED BY day_total_day WHERE day <= ? ORDER BY day DESC LIMIT ?";
export const READ_RECENT_UNITS_SQL =
  "SELECT source, start_ms, end_ms FROM search_units INDEXED BY search_units_day WHERE day <= ? ORDER BY day DESC LIMIT ?";

const DAY_MS = 86_400_000;
const FRESH_RECENT_MS = 15 * 60_000;
const COALESCE_GAP = 3;
const SUMMARY_DAILY_MAX_DAYS = 21;
const ARRIVED_MAX_LINES = 400;
const ARRIVED_MAX_ALSO = 40;
const ARRIVED_PAGE_SIZE = 512;
const ARRIVED_OVERHEAD_CHARS = 350;
const ARRIVED_ALSO_ENTRY_CHARS = 90;
const ARRIVED_LINE_OVERHEAD_CHARS = 80;
const FULL_BLOCK_HEADER_CHARS = 140;
const FULL_PRIOR_HEADER_CHARS = 80;
const STANDALONE_DEFAULT_FULL_FAMILIES: ReadonlySet<string> = new Set([
  "notes",
  "mail",
  "photos",
  "voice",
  "web",
  "calendar",
  "money",
  "health",
  "physical",
  "listening",
  "calls",
  "phone",
]);
const DAY_LINE_CHARS = 48;
const DAY_PAGE_HEAD_CHARS = 300;
const DAY_CHAT_LINES = 20;
const DIGEST_MS = Number.MIN_SAFE_INTEGER;
const HEADING_MS = Number.MIN_SAFE_INTEGER + 1;
const SUMMARY_CATEGORY_ORDER = [
  "where",
  "health",
  "calendar",
  "messages",
  "calls",
  "mail",
  "money",
  "screen",
  "photos",
  "ai",
  "notes",
  "voice",
  "web",
  "listening",
  "phone",
] as const;

export interface DayDocumentWithSchedule extends DayDocument {
  readonly scheduled?: boolean;
}

export interface V2ReadImage {
  readonly hash: string;
  readonly mediaType: string;
  readonly data: Buffer;
  readonly caption?: string;
  readonly sourceHandle?: string;
  readonly row?: number;
}

export type V2ReadTargetResolved =
  | {
      readonly kind: "item";
      readonly handle: string;
      readonly family: V2Family;
      readonly unit?: string;
      readonly lineId?: string;
      readonly slot?: number;
      readonly itemIdx?: number;
      readonly record?: RecordRef;
      readonly item?: string;
      readonly day?: string;
      readonly at_ms?: number | null;
      readonly threadKey?: string | null;
      readonly source?: string;
    }
  | {
      readonly kind: "thread";
      readonly handle: string;
      readonly threadKey: string;
      readonly title?: string;
      readonly family?: V2Family;
      readonly sourceSlug?: string;
      readonly isGroup?: boolean;
    }
  | {
      readonly kind: "episode";
      readonly handle: string;
      readonly episodeId: number;
      readonly matchedAtMs?: number;
    }
  | {
      readonly kind: "person";
      readonly handle: string;
      readonly personId: string;
    }
  | {
      readonly kind: "place";
      readonly handle: string;
      readonly placeId: string;
      readonly name?: string;
      readonly areaIds?: readonly number[];
    }
  | {
      readonly kind: "group";
      readonly handle: string;
      readonly descriptor: V2GroupDescriptor;
    };

export interface ReadEnv {
  readonly caller: "chat" | "mcp" | "cli" | "person";
  readonly index: IndexV2Read;
  readonly screenDb?: Database.Database;
  readonly view?: OpenView;
  readonly work: Work;
  readonly clock: DaySettings;
  readonly nowMs: number;
  readonly gate?: V2Gate;
  readonly lookup?: V2Lookup;
  readonly presence?: Presence;
  readonly peopleDb?: Database.Database;
  readonly placesDb?: Database.Database;
  readonly handles?: ReadonlyMap<string, V2HandleEntry>;
  readonly families?: readonly Family[];
  readonly readDayDoc: (day: string) => DayDocumentWithSchedule | null;
  readonly listAvailableDays?: (fromDay: string, toDay: string) => string[];
  readonly readBlobImage?: (hash: string) => V2ReadImage | undefined;
  readonly recordBlobs?: (record: RecordRef) => readonly { readonly hash: string; readonly mediaType?: string; readonly caption?: string }[];
  readonly sourceSlugOf?: (source: string) => string;
  readonly building?: readonly string[];
}

interface ReadCtx {
  readonly env: ReadEnv;
  readonly gate: V2Gate;
  readonly lookup: V2Lookup;
  readonly stores: V2LookupStores;
  readonly slugOf: (source: string) => string;
}

function openReadCtx(env: ReadEnv): ReadCtx {
  const gate = env.gate ?? openFullV2Gate();
  const stores: V2LookupStores = {
    peopleDb: env.peopleDb ?? null,
    placesDb: env.placesDb ?? null,
    index: env.index,
    presence: env.presence ?? null,
    ...(env.handles === undefined ? {} : { handles: env.handles }),
    gate,
    work: env.work,
    clock: env.clock,
    nowMs: env.nowMs,
    caller: env.caller === "person" ? "internal" : env.caller,
    ...(env.sourceSlugOf === undefined ? {} : { sourceSlugOf: env.sourceSlugOf }),
    ...(env.building === undefined ? {} : { building: env.building }),
  };
  const lookup = env.lookup ?? openV2Lookup(stores);
  return { env, gate, lookup, stores, slugOf: (s) => lookup.sourceSlugOf(s) };
}

export interface ReadItemEntry {
  readonly handle?: string;
  readonly family: V2Family;
  readonly source: string;
  readonly sourceSlug: string;
  readonly day: string;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly dateOnly: boolean;
  readonly localOffset: string;
  readonly localPlace?: string;
  readonly threadKey?: string;
  readonly threadTitle?: string;
  readonly sender?: string;
  readonly text: string;
  readonly isAnchor?: boolean;
  readonly scheduled?: boolean;
  readonly record?: RecordRef;
  readonly item?: string;
  readonly slot?: number;
  readonly itemIdx?: number;
  readonly episodeId?: number;
  readonly screen?: ReadScreenRun;
  readonly transcript?: "pending" | "none";
  readonly unit?: string;
  readonly lineId?: string;
  readonly digest?: ReadDigest;
}

export interface DigestOpen {
  readonly families?: readonly V2Family[];
  readonly sources?: readonly string[];
}

export type ReadDigest =
  | { readonly what: "chat"; readonly count: number }
  | { readonly what: "call"; readonly count: number }
  | { readonly what: "more chats"; readonly count: number; readonly open: DigestOpen }
  | { readonly what: "lines"; readonly count: number; readonly open: DigestOpen };

export interface ReadScreenRun {
  readonly app: string;
  readonly name: string;
  readonly machine: string;
  readonly activeTenths: number;
}

export interface ReadPaging {
  readonly grow: "forward" | "backward" | "around";
  readonly anchor?: readonly [number, number];
  readonly rows: readonly JsonObject[];
  readonly prev?: ReadCursorState;
  readonly next?: ReadCursorState;
  readonly earlier?: number;
  readonly later?: number;
  readonly total?: number;
}

export interface ReadPriorVersion {
  readonly version: string;
  readonly atMs: number | null;
  readonly chars: number;
  readonly text: string;
}

export interface ReadFullBlock {
  readonly handle: string;
  readonly family: V2Family;
  readonly source: string;
  readonly day: string | null;
  readonly startMs: number | null;
  readonly title?: string;
  readonly text: string;
  readonly totalChars: number;
  readonly charOffset: number;
  readonly truncated: boolean;
  readonly versionHash: string;
  readonly versionsMeta?: {
    readonly currentAtMs: number | null;
    readonly currentChars: number;
    readonly priorCount: number;
  };
  readonly priorVersions?: readonly ReadPriorVersion[];
}

export interface ReadContextGroup {
  readonly kind: "thread" | "episode";
  readonly handle?: string;
  readonly threadKey?: string;
  readonly episodeId?: number;
  readonly title: string;
  readonly family: V2Family;
  readonly sourceSlug: string;
  readonly anchorHandles: readonly string[];
  readonly items: readonly ReadItemEntry[];
  readonly paging: ReadPaging;
  readonly prevCursorState?: ReadCursorState;
  readonly nextCursorState?: ReadCursorState;
}

export interface ReadEntityBlock {
  readonly kind: "person" | "place";
  readonly handle: string;
  readonly entityId: string;
  readonly name: string;
  readonly subtitle: string | null;
  readonly handles: readonly { readonly kind: string; readonly value: string }[];
  readonly reach: Readonly<Record<string, readonly [number, string, string]>>;
  readonly threads: readonly EntityThread[];
  readonly recentItems: readonly ReadItemEntry[];
}

export interface ReadDaySummary {
  readonly day: string;
  readonly offset: string;
  readonly place?: string;
  readonly scheduled: boolean;
  readonly bullets: Readonly<Record<string, readonly string[]>>;
  readonly also: readonly string[];
  readonly itemRefs: readonly ReadItemEntry[];
}

export interface ReadWeekSummary {
  readonly week: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly scheduled: boolean;
  readonly places: readonly { readonly label: string; readonly fromDay: string; readonly toDay: string; readonly away: boolean }[];
  readonly highlights: readonly ReadItemEntry[];
  readonly familyCounts: Readonly<Record<string, number>>;
}

export interface ReadFreshness {
  readonly syncedRecentCount: number;
  readonly lagging: readonly {
    readonly id: string;
    readonly product: string;
    readonly lastSyncMs: number | null;
    readonly lastItemMs: number | null;
  }[];
}

export interface ArrivedLine {
  readonly family: V2Family;
  readonly source: string;
  readonly product: string;
  readonly day: string;
  readonly atMs: number | null;
  readonly text: string;
  readonly record?: RecordRef;
  readonly item?: string;
  readonly slot?: number;
  readonly itemIdx?: number;
  readonly scheduled?: boolean;
  readonly transcript?: "pending" | "none";
}

export interface ArrivedAlsoEntry {
  readonly product: string;
  readonly n: number;
  readonly fromMs: number | null;
  readonly toMs: number | null;
}

export interface ArrivedResult {
  readonly lines: readonly ArrivedLine[];
  readonly changed: readonly ArrivedLine[];
  readonly also: readonly ArrivedAlsoEntry[];
  readonly asOfMs: number;
  readonly mark: string;
  readonly moreWaiting: boolean;
  readonly outsideAccess: boolean;
  readonly reset?: string;
}

export type WindowKey = {
  readonly day: string;
  readonly dated: boolean;
  readonly ms: number;
  readonly id: string;
};

export interface WindowCursorContext {
  readonly time: TimeWindow;
  readonly order?: ReadOrder;
  readonly families?: readonly V2Family[];
  readonly sources?: readonly string[];
  readonly people?: readonly string[];
  readonly people_mode?: "any" | "all";
  readonly place?: string;
  readonly day_page?: { readonly budget: number };
}

export type ReadCursorState =
  | {
      readonly kind: "full_slice";
      readonly targetHandle: string;
      readonly charOffset: number;
      readonly versionHash: string;
      readonly remainingChars: number;
      readonly remainingHandles?: readonly string[];
      readonly pendingImageOffset?: number;
      readonly pendingImageHandles?: readonly string[];
    }
  | {
      readonly kind: "images_page";
      readonly imageOffset: number;
      readonly omittedImages: number;
      readonly targetHandle?: string;
      readonly ids?: readonly string[];
      readonly view?: ReadView;
      readonly window?: WindowCursorContext;
    }
  | {
      readonly kind: "thread_page";
      readonly threadKey: string;
      readonly direction: "prev" | "next";
      readonly boundaryDay: string;
      readonly boundarySlot: number;
      readonly boundaryItemIdx: number;
      readonly boundaryAtMs: number | null;
      readonly time?: TimeWindow;
      readonly order?: ReadOrder;
    }
  | { readonly kind: "episode_page"; readonly episodeId: number; readonly direction: "prev" | "next"; readonly boundary: number }
  | {
      readonly kind: "window_items";
      readonly key: WindowKey;
      readonly resume: "after" | "images";
      readonly imageOffset: number;
      readonly window?: WindowCursorContext;
    }
  | {
      readonly kind: "summary_page";
      readonly nextFromDay: string;
      readonly toDay: string;
      readonly weekly: boolean;
      readonly window: WindowCursorContext;
    }
  | {
      readonly kind: "group_items";
      readonly handle: string;
      readonly afterSortKey: number;
      readonly afterTimeMs: number;
      readonly remainingHandles?: readonly string[];
      readonly order?: ReadOrder;
    };

export interface ReadResult {
  readonly view: ReadView;
  readonly targetKind: "ids" | "thread" | "window" | "arrived";
  readonly scheduled?: boolean;
  readonly time?: TimeWindow;
  readonly freshness?: ReadFreshness;
  readonly contextGroups?: readonly ReadContextGroup[];
  readonly fullBlocks?: readonly ReadFullBlock[];
  readonly entities?: readonly ReadEntityBlock[];
  readonly daySummaries?: readonly ReadDaySummary[];
  readonly weekSummaries?: readonly ReadWeekSummary[];
  readonly items?: readonly ReadItemEntry[];
  readonly arrived?: ArrivedResult;
  readonly images: readonly V2ReadImage[];
  readonly omittedImages: number;
  readonly prevCursorState?: ReadCursorState;
  readonly nextCursorState?: ReadCursorState;
  readonly paging?: ReadPaging;
  readonly outsideAccess: boolean;
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function offsetAt(ms: number, presence: Presence | undefined, clock: DaySettings): string {
  const zone = presence?.zoneAt(ms) ?? clock.zone;
  return formatOffset(offsetMinutes(ms, zone));
}

function placeLabelAt(ms: number | null, day: string, dateOnly: boolean, presence: Presence | undefined): string | undefined {
  if (presence === undefined) return undefined;
  if (dateOnly || ms === null) {
    const placed = presence.placedOn(day);
    if (placed.length === 0) return undefined;
    const area = placed[0]!.area;
    return area.place ?? (area.city !== null ? `${area.city}, ${area.country}` : area.country);
  }
  const piece = presence.pieceAt(ms);
  if (piece === undefined) return undefined;
  const id = piece.known ?? piece.guessed;
  const area = id === null ? undefined : presence.area(id);
  if (area === undefined) return undefined;
  return area.place ?? (area.city !== null ? `${area.city}, ${area.country}` : area.country);
}

function dayHeadingPlace(day: string, presence: Presence | undefined): string | undefined {
  if (presence === undefined) return undefined;
  const placed = presence.placedOn(day);
  if (placed.length === 0) return undefined;
  const labels: string[] = [];
  for (const { area } of placed) {
    const label = area.city ?? area.place ?? area.country;
    if (label !== "" && !labels.includes(label)) labels.push(label);
  }
  return labels.length === 0 ? undefined : labels.join(" → ");
}

function isAskSource(source: string, slugOf: (s: string) => string): boolean {
  return source.startsWith("ask:") || slugOf(source).toLowerCase() === "ask";
}

function excludesAsk(env: ReadEnv, sources: readonly string[] | undefined): boolean {
  if (env.caller !== "chat") return false;
  if (sources === undefined) return true;
  return !sources.some((s) => s.toLowerCase() === "ask" || s.toLowerCase().startsWith("ask:"));
}

function sliceTextClean(text: string, startOffset: number, budget: number): { readonly slice: string; readonly endOffset: number } {
  if (startOffset >= text.length) return { slice: "", endOffset: text.length };
  const rawEnd = Math.min(text.length, startOffset + Math.max(1, budget));
  if (rawEnd >= text.length) return { slice: text.slice(startOffset), endOffset: text.length };

  let end = rawEnd;
  const minPreferred = startOffset + Math.floor((rawEnd - startOffset) * 0.7);
  const para = text.lastIndexOf("\n\n", rawEnd);
  if (para >= minPreferred) {
    end = para + 2;
  } else {
    const nl = text.lastIndexOf("\n", rawEnd);
    if (nl >= minPreferred) {
      end = nl + 1;
    } else {
      const sp = text.lastIndexOf(" ", rawEnd);
      if (sp >= minPreferred) {
        end = sp + 1;
      }
    }
  }

  if (end > startOffset && end < text.length) {
    const prevCode = text.charCodeAt(end - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      end = end - 1 > startOffset ? end - 1 : end + 1;
    }
  }

  return { slice: text.slice(startOffset, end), endOffset: end };
}

function sha256Short(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function versionTextOf(version: Version): string {
  const c = version.content;
  if (typeof c === "string") return c;
  if (c !== null && typeof c === "object" && !Array.isArray(c)) {
    const rec = c as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof rec["subject"] === "string" && rec["subject"].trim() !== "") parts.push(`Subject: ${rec["subject"]}`);
    if (typeof rec["title"] === "string" && rec["title"].trim() !== "") parts.push(rec["title"]);
    for (const field of ["text", "body", "markdown", "transcript", "summary", "caption", "description", "notes"]) {
      const val = rec[field];
      if (typeof val === "string" && val.trim() !== "") {
        parts.push(val);
        break;
      }
    }
    if (parts.length > 0) return parts.join("\n\n");
  }
  return JSON.stringify(c);
}

function versionTimeMs(version: Version): number | null {
  const t = version.time;
  if (t === null || t === undefined) return null;
  if ("start_ms" in t && typeof t.start_ms === "number") return t.start_ms;
  return null;
}

class PageFeed {
  #chars = 0;

  constructor(readonly maxChars: number) {}

  get full(): boolean {
    return this.#chars >= this.maxChars;
  }

  add(text: string): void {
    this.#chars += text.length;
  }

  addChars(chars: number): void {
    this.#chars += chars;
  }
}

function threadBoundaryOf(entry: Pick<ReadItemEntry, "day" | "slot" | "itemIdx" | "startMs">): JsonObject {
  return {
    boundaryDay: entry.day,
    boundarySlot: entry.slot ?? 0,
    boundaryItemIdx: entry.itemIdx ?? 0,
    boundaryAtMs: entry.startMs,
  };
}

function threadCursor(
  threadKey: string,
  direction: "prev" | "next",
  entry: Pick<ReadItemEntry, "day" | "slot" | "itemIdx" | "startMs">,
  extra: { readonly time?: TimeWindow; readonly order?: ReadOrder } = {},
): ReadCursorState {
  return {
    kind: "thread_page",
    threadKey,
    direction,
    boundaryDay: entry.day,
    boundarySlot: entry.slot ?? 0,
    boundaryItemIdx: entry.itemIdx ?? 0,
    boundaryAtMs: entry.startMs,
    ...(extra.time === undefined ? {} : { time: extra.time }),
    ...(extra.order === undefined ? {} : { order: extra.order }),
  };
}

function threadPaging(
  threadKey: string,
  rows: readonly ReadItemEntry[],
  shape: { readonly grow: ReadPaging["grow"]; readonly newestFirst: boolean; readonly anchor?: readonly [number, number] },
  extra: { readonly time?: TimeWindow; readonly order?: ReadOrder } = {},
): ReadPaging {
  const first = rows[0];
  const older = first === undefined ? undefined : threadCursor(threadKey, "prev", first, extra);
  const newer = first === undefined ? undefined : threadCursor(threadKey, "next", first, extra);
  const sides = older === undefined || newer === undefined
    ? {}
    : shape.newestFirst ? { prev: newer, next: older } : { prev: older, next: newer };
  return {
    grow: shape.grow,
    ...(shape.anchor === undefined ? {} : { anchor: shape.anchor }),
    rows: rows.map(threadBoundaryOf),
    ...sides,
  };
}

interface ThreadSequenceItem {
  readonly day: string;
  readonly slot: number;
  readonly itemIdx: number;
  readonly family: V2Family;
  readonly source: string;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly dateOnly: boolean;
  readonly sender?: string;
  readonly text: string;
  readonly record?: RecordRef;
  readonly item?: string;
}

function isSliceSealed(
  gate: V2Gate,
  unit: Pick<SearchUnitRow, "thread_key">,
  slice: UnitItemSlice,
  threadKey?: string | null,
): boolean {
  if (!gate.hasSeal) return false;
  const tk = threadKey ?? unit.thread_key;
  if (tk !== null && tk !== undefined && tk !== "" && gate.isThreadSealed(tk)) return true;
  const rawHandles: string[] = [];
  for (const s of slice.sender ?? []) rawHandles.push(s);
  for (const w of slice.who ?? []) rawHandles.push(w);
  for (const n of slice.names ?? []) rawHandles.push(n.who);
  return !gate.allowsHandles(rawHandles);
}

function isAtomSealed(
  gate: V2Gate,
  atom: DayAtom,
  threadKey?: string | null,
): boolean {
  if (!gate.hasSeal) return false;
  const tk = threadKey ?? atom.chat;
  if (tk !== null && tk !== undefined && tk !== "" && gate.isThreadSealed(tk)) return true;
  const rawHandles: string[] = [];
  for (const n of atom.names ?? []) rawHandles.push(n.who);
  const sender = (atom as { readonly sender?: readonly string[] }).sender;
  for (const s of sender ?? []) rawHandles.push(s);
  return !gate.allowsHandles(rawHandles);
}

function resolveTargetFromLookup(
  handle: string,
  lookup: V2Lookup,
  slugOf: (s: string) => string,
): V2ReadTargetResolved | undefined {
  const coerced = coerceSelfHandle(handle);
  if (coerced === "p0") {
    const self = lookup.self();
    if (self !== undefined) {
      return { kind: "person", handle: "p0", personId: self.entity.entity_id };
    }
  }
  const entry = lookup.entry(coerced);
  if (entry === undefined) return undefined;
  const meta = entry.meta;
  if (meta.kind === "item") {
    let slot: number | undefined;
    let itemIdx: number | undefined;
    const unitMatch = /^unit:(\d+):(\d+)$/u.exec(entry.target_key);
    if (unitMatch !== null) {
      slot = Number(unitMatch[1]);
      itemIdx = Number(unitMatch[2]);
    }
    const lineId = lineIdOfTargetKey(entry.target_key);
    return {
      kind: "item",
      handle: coerced,
      family: meta.family as V2Family,
      ...(meta.unit === undefined ? {} : { unit: meta.unit }),
      ...(lineId === undefined ? {} : { lineId }),
      ...(slot === undefined ? {} : { slot }),
      ...(itemIdx === undefined ? {} : { itemIdx }),
      ...(meta.record === undefined ? {} : { record: meta.record }),
      ...(meta.item === undefined ? {} : { item: meta.item }),
      day: meta.day,
      ...(meta.at_ms === undefined ? {} : { at_ms: meta.at_ms }),
      ...(meta.chat_key === undefined ? {} : { threadKey: meta.chat_key }),
      ...(meta.record === undefined ? {} : { source: meta.record.source }),
    };
  }
  if (meta.kind === "thread") {
    return {
      kind: "thread",
      handle: coerced,
      threadKey: meta.thread_key,
      title: meta.title,
      family: meta.family,
      sourceSlug: slugOf(meta.source),
      ...(meta.is_group === undefined ? {} : { isGroup: meta.is_group }),
    };
  }
  if (meta.kind === "episode") {
    return {
      kind: "episode",
      handle: coerced,
      episodeId: Number(meta.episode_id),
      ...(meta.matched_at_ms === undefined ? {} : { matchedAtMs: meta.matched_at_ms }),
    };
  }
  if (meta.kind === "person") {
    return { kind: "person", handle: coerced, personId: meta.entity_id };
  }
  if (meta.kind === "place") {
    return { kind: "place", handle: coerced, placeId: meta.place_id, name: meta.title };
  }
  const decoded = decodeGroupRowRef<V2GroupDescriptor>(meta.row_ref);
  if (decoded === null || decoded.version !== 2 || decoded.time === undefined) {
    v2Error("INVALID_ARGUMENT", `group handle ${JSON.stringify(meta.title)} has an invalid row reference`);
  }
  return { kind: "group", handle: coerced, descriptor: decoded };
}

function gateAllowsAtom(
  gate: V2Gate,
  record: RecordRef | undefined,
  accounts: readonly string[],
  startMs: number | null,
): boolean {
  if (!gate.isNarrowed) return true;
  if (record !== undefined && !gate.allowsRecord(record, startMs, true)) {
    return false;
  }
  const effAccounts = accounts.length > 0 ? accounts : (record === undefined ? [] : [accountOf(record.source)]);
  if (effAccounts.length > 0) {
    return gate.allowsAccounts(effAccounts, startMs, true);
  }
  if (record === undefined) {
    return gate.allowsAccounts([], startMs, true);
  }
  return true;
}

function loadThreadDayItems(
  ctx: ReadCtx,
  threadKey: string,
  day: string,
): { readonly items: ThreadSequenceItem[]; readonly outsideAccess: boolean } {
  const { env, gate, lookup } = ctx;
  const stmt = env.index.db.prepare(READ_THREAD_DAY_UNITS_SQL);
  const { rows } = env.work.walk<SearchUnitRow>(stmt, [threadKey, day], 500);
  const out: ThreadSequenceItem[] = [];
  let outsideAccess = false;
  let rawSlicesFound = 0;

  for (const unit of rows) {
    let slices: UnitItemSlice[] = [];
    try {
      slices = JSON.parse(unit.items_json) as UnitItemSlice[];
    } catch {
      continue;
    }
    rawSlicesFound += slices.length;
    for (let idx = 0; idx < slices.length; idx++) {
      const slice = slices[idx]!;
      const source = slice.record?.source ?? unit.source;
      const startMs = slice.start_ms ?? unit.start_ms;
      if (!gateAllowsAtom(gate, slice.record, accountsRestedOn(unit), startMs)) {
        outsideAccess = true;
        continue;
      }
      if (isSliceSealed(gate, unit, slice, threadKey)) continue;
      const senderHandle = slice.sender?.[0];
      const senderName = senderHandle === undefined
        ? undefined
        : (lookup.personByContact(senderHandle)?.name ?? senderHandle);
      out.push({
        day: slice.day ?? unit.day,
        slot: unit.slot,
        itemIdx: idx,
        family: unit.family as V2Family,
        source,
        startMs,
        endMs: slice.end_ms ?? unit.end_ms,
        dateOnly: slice.dated === true || unit.dated === 1,
        ...(senderName === undefined ? {} : { sender: senderName }),
        text: slice.text,
        ...(slice.record === undefined ? {} : { record: slice.record }),
        ...(slice.item === undefined ? {} : { item: slice.item }),
      });
    }
  }

  if (rawSlicesFound === 0) {
    const doc = env.readDayDoc(day);
    if (doc !== null) {
      for (const atom of doc.atoms) {
        if ((atom.chat ?? atom.unit) !== threadKey) continue;
        const source = atom.record?.source ?? `${atom.family}:local:day`;
        const accounts = atom.accounts ?? (atom.record === undefined ? [] : [accountOf(atom.record.source)]);
        if (!gateAllowsAtom(gate, atom.record, accounts, lineMs(atom, day, env.clock))) {
          outsideAccess = true;
          continue;
        }
        if (isAtomSealed(gate, atom, threadKey)) continue;
        out.push({
          day,
          slot: atom.n,
          itemIdx: 0,
          family: atom.family as V2Family,
          source,
          startMs: atom.start_ms,
          endMs: atom.end_ms,
          dateOnly: atom.flags.includes("date_only"),
          text: atom.text,
          ...(atom.record === undefined ? {} : { record: atom.record }),
          ...(atom.item === undefined ? {} : { item: atom.item }),
        });
      }
    }
  }

  return { items: out, outsideAccess };
}

function toReadItemEntry(
  seq: ThreadSequenceItem,
  threadKey: string | undefined,
  threadTitle: string | undefined,
  env: ReadEnv,
  slugOf: (s: string) => string,
  extra: { readonly handle?: string; readonly isAnchor?: boolean; readonly scheduled?: boolean } = {},
): ReadItemEntry {
  const refMs = seq.startMs ?? dayBounds(seq.day, env.clock).start_ms;
  const localPlace = placeLabelAt(seq.startMs, seq.day, seq.dateOnly, env.presence);
  return {
    ...(extra.handle === undefined ? {} : { handle: extra.handle }),
    family: seq.family,
    source: seq.source,
    sourceSlug: slugOf(seq.source),
    day: seq.day,
    startMs: seq.startMs,
    endMs: seq.endMs,
    dateOnly: seq.dateOnly,
    localOffset: offsetAt(refMs, env.presence, env.clock),
    ...(localPlace === undefined ? {} : { localPlace }),
    ...(threadKey === undefined ? {} : { threadKey }),
    ...(threadTitle === undefined ? {} : { threadTitle }),
    ...(seq.sender === undefined ? {} : { sender: seq.sender }),
    text: seq.text,
    ...(extra.isAnchor === true ? { isAnchor: true } : {}),
    ...(extra.scheduled === true ? { scheduled: true } : {}),
    ...(seq.record === undefined ? {} : { record: seq.record }),
    ...(seq.item === undefined ? {} : { item: seq.item }),
    slot: seq.slot,
    itemIdx: seq.itemIdx,
  };
}

interface LoadedThreadWindow {
  readonly items: readonly ThreadSequenceItem[];
  readonly totalItems: number;
  readonly earlierBeforeLoaded: number;
  readonly laterAfterLoaded: number;
  readonly outsideAccess: boolean;
}

function loadThreadWindowsAroundDays(
  ctx: ReadCtx,
  threadKey: string,
  anchorDays: readonly string[],
  beforeItems: number,
  afterItems: number,
): readonly LoadedThreadWindow[] {
  const { env } = ctx;
  const sortedAnchorDays = [...new Set(anchorDays)].sort();
  if (sortedAnchorDays.length === 0) return [];

  const { rows: allDaysAsc } = env.index.walkThreadDays(
    threadKey,
    { newest: false, limit: 20_000 },
    env.work,
  );

  if (allDaysAsc.length === 0) {
    const out: LoadedThreadWindow[] = [];
    for (const d of sortedAnchorDays) {
      const loaded = loadThreadDayItems(ctx, threadKey, d);
      out.push({
        items: loaded.items,
        totalItems: loaded.items.length,
        earlierBeforeLoaded: 0,
        laterAfterLoaded: 0,
        outsideAccess: loaded.outsideAccess,
      });
    }
    return out;
  }

  const totalItems = allDaysAsc.reduce((sum, r) => sum + r.item_count, 0);
  const intervals: { lo: number; hi: number }[] = [];

  for (const anchorDay of sortedAnchorDays) {
    let idx = allDaysAsc.findIndex((r) => r.day >= anchorDay);
    if (idx < 0) idx = allDaysAsc.length - 1;
    let lo = idx;
    let accBefore = 0;
    while (lo > 0 && accBefore < beforeItems) {
      lo -= 1;
      accBefore += allDaysAsc[lo]!.item_count;
    }
    let hi = idx;
    let accAfter = 0;
    while (hi + 1 < allDaysAsc.length && accAfter < afterItems) {
      hi += 1;
      accAfter += allDaysAsc[hi]!.item_count;
    }
    const prev = intervals.at(-1);
    if (prev !== undefined && lo <= prev.hi + 1) {
      if (hi > prev.hi) prev.hi = hi;
    } else {
      intervals.push({ lo, hi });
    }
  }

  const windows: LoadedThreadWindow[] = [];
  for (const { lo, hi } of intervals) {
    let earlierBeforeLoaded = 0;
    for (let i = 0; i < lo; i++) earlierBeforeLoaded += allDaysAsc[i]!.item_count;
    let laterAfterLoaded = 0;
    for (let i = hi + 1; i < allDaysAsc.length; i++) laterAfterLoaded += allDaysAsc[i]!.item_count;
    const items: ThreadSequenceItem[] = [];
    let outsideAccess = false;
    for (let i = lo; i <= hi; i++) {
      const loaded = loadThreadDayItems(ctx, threadKey, allDaysAsc[i]!.day);
      items.push(...loaded.items);
      if (loaded.outsideAccess) outsideAccess = true;
    }
    windows.push({ items, totalItems, earlierBeforeLoaded, laterAfterLoaded, outsideAccess });
  }

  return windows;
}

interface PendingContextCluster {
  readonly kind: "thread" | "episode";
  readonly threadKey?: string;
  readonly episodeId?: number;
  readonly title: string;
  readonly family: V2Family;
  readonly sourceSlug: string;
  readonly sequence: readonly ReadItemEntry[];
  readonly anchorIndices: readonly number[];
  readonly anchorHandles: readonly string[];
  readonly totalItems: number;
  readonly earlierBeforeLoaded: number;
  readonly laterAfterLoaded: number;
  readonly beforeCap: number;
  readonly afterCap: number;
}

function episodeCursor(episodeId: number, direction: "prev" | "next", boundary: number): ReadCursorState {
  return { kind: "episode_page", episodeId, direction, boundary };
}

function episodePaging(
  episodeId: number,
  rows: readonly ReadItemEntry[],
  shape: { readonly grow: ReadPaging["grow"]; readonly newestFirst: boolean; readonly anchor?: readonly [number, number] },
): ReadPaging {
  const older = episodeCursor(episodeId, "prev", 0);
  const newer = episodeCursor(episodeId, "next", 0);
  return {
    grow: shape.grow,
    ...(shape.anchor === undefined ? {} : { anchor: shape.anchor }),
    rows: rows.map((row) => ({ boundary: row.itemIdx ?? 0 })),
    ...(shape.newestFirst ? { prev: newer, next: older } : { prev: older, next: newer }),
  };
}

function contextGroupOf(cluster: PendingContextCluster): ReadContextGroup {
  const base = {
    kind: cluster.kind,
    ...(cluster.threadKey === undefined ? {} : { threadKey: cluster.threadKey }),
    ...(cluster.episodeId === undefined ? {} : { episodeId: cluster.episodeId }),
    title: cluster.title,
    family: cluster.family,
    sourceSlug: cluster.sourceSlug,
    anchorHandles: cluster.anchorHandles,
  };
  if (cluster.anchorIndices.length === 0) {
    return { ...base, items: [], paging: { grow: "forward", rows: [], total: cluster.totalItems } };
  }
  const minAnchor = Math.min(...cluster.anchorIndices);
  const maxAnchor = Math.max(...cluster.anchorIndices);
  const lo = Math.max(0, minAnchor - cluster.beforeCap);
  const hi = Math.min(cluster.sequence.length - 1, maxAnchor + cluster.afterCap);
  const anchorSet = new Set(cluster.anchorIndices);
  const items: ReadItemEntry[] = [];
  for (let i = lo; i <= hi; i++) {
    const entry = cluster.sequence[i]!;
    items.push(anchorSet.has(i) ? { ...entry, isAnchor: true } : entry);
  }
  const earlier = cluster.earlierBeforeLoaded + lo;
  const later = cluster.laterAfterLoaded + Math.max(0, cluster.sequence.length - 1 - hi);
  const shape = { grow: "around" as const, newestFirst: false, anchor: [minAnchor - lo, maxAnchor - lo] as const };
  const first = items[0]!;
  const last = items.at(-1)!;
  if (cluster.kind === "thread" && cluster.threadKey !== undefined) {
    return {
      ...base,
      items,
      paging: { ...threadPaging(cluster.threadKey, items, shape), earlier, later, total: cluster.totalItems },
      ...(earlier > 0 ? { prevCursorState: threadCursor(cluster.threadKey, "prev", first) } : {}),
      ...(later > 0 ? { nextCursorState: threadCursor(cluster.threadKey, "next", last) } : {}),
    };
  }
  const episodeId = cluster.episodeId ?? 0;
  return {
    ...base,
    items,
    paging: { ...episodePaging(episodeId, items, shape), earlier, later, total: cluster.totalItems },
    ...(earlier > 0 ? { prevCursorState: episodeCursor(episodeId, "prev", first.itemIdx ?? 0) } : {}),
    ...(later > 0 ? { nextCursorState: episodeCursor(episodeId, "next", last.itemIdx ?? 0) } : {}),
  };
}

function episodeToSequence(ep: ScreenEpisodeDetail, episodeId: number, env: ReadEnv): ReadItemEntry[] {
  return ep.lines.map((line: EpisodeLine, idx: number) => ({
    family: "screen",
    source: `mac-screen:${ep.machine}:local`,
    sourceSlug: "mac-screen",
    day: ep.day,
    startMs: line.first_seen_ms,
    endMs: line.last_seen_ms,
    dateOnly: false,
    localOffset: offsetAt(line.first_seen_ms, env.presence, env.clock),
    threadKey: `screen:${episodeId}`,
    threadTitle: `${ep.app} "${ep.name}"`,
    text: line.text,
    episodeId,
    itemIdx: idx,
  }));
}

interface PendingImageRef {
  readonly hash: string;
  readonly mediaType?: string;
  readonly caption?: string;
  readonly sourceHandle?: string;
}

function listRecordBlobRefs(
  env: ReadEnv,
  record: RecordRef | undefined,
  sourceHandle: string | undefined,
): PendingImageRef[] {
  if (record === undefined || env.readBlobImage === undefined) return [];
  const refs: readonly { readonly hash: string; readonly mediaType?: string; readonly caption?: string }[] = env.recordBlobs !== undefined
    ? env.recordBlobs(record)
    : (() => {
        const head = env.view?.head(record);
        if (head === undefined || head.version === GONE) return [];
        return env.view!.blobsOf(head.version).map((hash) => ({ hash }));
      })();
  return refs.map((ref) => ({
    hash: ref.hash,
    ...(ref.mediaType === undefined ? {} : { mediaType: ref.mediaType }),
    ...(ref.caption === undefined ? {} : { caption: ref.caption }),
    ...(sourceHandle === undefined ? {} : { sourceHandle }),
  }));
}

function loadBlobImagesSlice(
  env: ReadEnv,
  refs: readonly PendingImageRef[],
  offset: number,
  maxImages: number,
): { readonly images: V2ReadImage[]; readonly nextOffset: number; readonly omittedImages: number } {
  if (env.readBlobImage === undefined || offset >= refs.length || maxImages <= 0) {
    return { images: [], nextOffset: Math.min(offset, refs.length), omittedImages: Math.max(0, refs.length - offset) };
  }
  const images: V2ReadImage[] = [];
  let idx = offset;
  while (idx < refs.length && images.length < maxImages) {
    const ref = refs[idx]!;
    idx += 1;
    const img = env.readBlobImage(ref.hash);
    if (img !== undefined) {
      images.push({
        ...img,
        ...(ref.caption === undefined ? {} : { caption: ref.caption }),
        ...(ref.sourceHandle === undefined ? {} : { sourceHandle: ref.sourceHandle }),
      });
    }
  }
  const omittedImages = Math.max(0, refs.length - idx);
  return { images, nextOffset: idx, omittedImages };
}

function atomOfTarget(doc: DayDocument, target: Extract<V2ReadTargetResolved, { kind: "item" }>): DayAtom | undefined {
  const named = doc.atoms.filter((a) =>
    (target.item !== undefined && a.item === target.item)
    || (target.unit !== undefined && a.unit === target.unit)
    || (target.record !== undefined && a.record !== undefined && a.record.source === target.record.source && a.record.kind === target.record.kind && a.record.key === target.record.key),
  );
  const exact = target.lineId === undefined ? undefined : named.find((a) => atomKeyId(a) === target.lineId);
  const at = target.at_ms ?? null;
  if (target.lineId !== undefined) return exact;
  return named.find((a) => a.start_ms === at) ?? named[0];
}

function isRecordSealedViaIndexOrDay(
  ctx: ReadCtx,
  target: Extract<V2ReadTargetResolved, { kind: "item" }>,
  day: string | null,
): boolean {
  const { env, gate } = ctx;
  if (!gate.hasSeal) return false;
  if (target.threadKey !== undefined && target.threadKey !== null && gate.isThreadSealed(target.threadKey)) {
    return true;
  }
  if (target.record !== undefined) {
    const locs = env.index.lookupRecord(target.record, env.work, 5);
    for (const loc of locs) {
      const unit = env.index.pointUnit(loc.slot, env.work);
      if (unit === undefined) continue;
      if (unit.thread_key !== null && gate.isThreadSealed(unit.thread_key)) return true;
      try {
        const slices = JSON.parse(unit.items_json) as UnitItemSlice[];
        const slice = slices[loc.item_idx];
        if (slice !== undefined && isSliceSealed(gate, unit, slice, unit.thread_key)) return true;
      } catch {
        continue;
      }
    }
  }
  if (day !== null) {
    const doc = env.readDayDoc(day);
    if (doc !== null) {
      const atom = atomOfTarget(doc, target);
      if (atom !== undefined && isAtomSealed(gate, atom, atom.chat ?? target.threadKey ?? undefined)) {
        return true;
      }
    }
  }
  return false;
}

function executeFullIds(
  req: ParsedReadRequest,
  targets: readonly Extract<V2ReadTargetResolved, { kind: "item" }>[],
  ctx: ReadCtx,
  cursorState: ReadCursorState | undefined,
): ReadResult {
  const { env, gate, slugOf } = ctx;
  const fullBlocks: ReadFullBlock[] = [];
  const pendingImageRefs: PendingImageRef[] = [];
  let remainingBudget = req.max_chars;
  let nextCursorState: ReadCursorState | undefined;
  let outsideAccess = false;

  const sliceCursor = cursorState?.kind === "full_slice" ? cursorState : undefined;
  const imgCursor = cursorState?.kind === "images_page" ? cursorState : undefined;

  let startTargetIdx = 0;
  if (sliceCursor !== undefined) {
    const foundIdx = targets.findIndex((t) => t.handle === sliceCursor.targetHandle);
    if (foundIdx >= 0) startTargetIdx = foundIdx;
    if (sliceCursor.pendingImageOffset !== undefined && startTargetIdx > 0) {
      for (let p = 0; p < startTargetIdx; p++) {
        const prev = targets[p]!;
        if (prev.record !== undefined) {
          const prevDay = prev.day ?? null;
          const accs = [accountOf(prev.record.source)];
          if (gateAllowsAtom(gate, prev.record, accs, prev.at_ms ?? null) && !isRecordSealedViaIndexOrDay(ctx, prev, prevDay)) {
            pendingImageRefs.push(...listRecordBlobRefs(env, prev.record, prev.handle));
          }
        }
      }
    }
  }

  for (let tIdx = startTargetIdx; tIdx < targets.length; tIdx++) {
    const target = targets[tIdx]!;
    const isResumedTarget = sliceCursor !== undefined && tIdx === startTargetIdx && sliceCursor.targetHandle === target.handle;

    if (fullBlocks.length > 0 && remainingBudget < FULL_BLOCK_HEADER_CHARS + 120) {
      const remainingHandles = targets.slice(tIdx + 1).map((t) => t.handle);
      nextCursorState = {
        kind: "full_slice",
        targetHandle: target.handle,
        charOffset: 0,
        versionHash: "",
        remainingChars: 0,
        ...(remainingHandles.length > 0 ? { remainingHandles } : {}),
      };
      break;
    }

    let fullText = "";
    let versionHash = "";
    let title: string | undefined;
    let day: string | null = target.day ?? null;
    let startMs: number | null = target.at_ms ?? null;
    let source = target.source ?? `${target.family}:local:unknown`;
    let currentAtMs: number | null = null;
    let priorVersions: ReadPriorVersion[] | undefined;
    let effectiveRecord: RecordRef | undefined = target.record;

    if (target.record !== undefined && env.view !== undefined) {
      const head = env.view.head(target.record);
      if (head === undefined || head.version === GONE) {
        v2Error("ENTITY_NOT_FOUND", `item ${target.handle} no longer exists`);
      }
      source = target.record.source;
      startMs = head.start_ms ?? startMs;
      if (day === null && startMs !== null) day = civilDay(startMs, env.clock);
      if (!gateAllowsAtom(gate, target.record, [accountOf(target.record.source)], head.start_ms ?? dayStartMs(day, env.clock))) {
        v2Error("OUTSIDE_ACCESS", `item ${target.handle} is outside your access`);
      }
      if (isRecordSealedViaIndexOrDay(ctx, target, day)) {
        if (targets.length === 1) {
          v2Error("ENTITY_NOT_FOUND", `item ${target.handle} was not found`);
        }
        continue;
      }
      const version = env.view.version(head.version);
      fullText = versionTextOf(version);
      versionHash = head.version;
      currentAtMs = versionTimeMs(version) ?? head.start_ms;

      if (req.include_history) {
        const stmts = env.view.history(target.record);
        const seen = new Set<string>([head.version, GONE]);
        const priors: ReadPriorVersion[] = [];
        for (let i = stmts.length - 1; i >= 0; i--) {
          const st = stmts[i]!;
          if (seen.has(st.version)) continue;
          seen.add(st.version);
          const v = env.view.version(st.version);
          const priorAtMs = st.stated_ms ?? versionTimeMs(v);
          if (!gateAllowsAtom(gate, target.record, [accountOf(target.record.source)], priorAtMs)) {
            outsideAccess = true;
            continue;
          }
          const vText = versionTextOf(v);
          priors.push({
            version: st.version,
            atMs: priorAtMs,
            chars: vText.length,
            text: vText,
          });
        }
        priorVersions = priors;
      }
    } else if (target.slot !== undefined) {
      const unit = env.index.pointUnit(target.slot, env.work);
      if (unit === undefined) v2Error("ENTITY_NOT_FOUND", `item ${target.handle} was not found in the index`);
      source = unit.source;
      day = unit.day;
      startMs = unit.start_ms;
      title = unit.title || undefined;
      let slices: UnitItemSlice[] = [];
      try {
        slices = JSON.parse(unit.items_json) as UnitItemSlice[];
      } catch {
        slices = [];
      }
      const chosen = target.itemIdx !== undefined ? slices[target.itemIdx] : undefined;
      effectiveRecord = chosen?.record ?? target.record;
      const effStartMs = chosen?.start_ms ?? unit.start_ms ?? dayStartMs(day, env.clock);
      if (!gateAllowsAtom(gate, effectiveRecord, accountsRestedOn(unit), effStartMs)) {
        v2Error("OUTSIDE_ACCESS", `item ${target.handle} is outside your access`);
      }
      const sliceSealed = chosen !== undefined
        ? isSliceSealed(gate, unit, chosen, unit.thread_key ?? target.threadKey ?? undefined)
        : (unit.thread_key !== null && gate.isThreadSealed(unit.thread_key))
          || (target.threadKey !== undefined && target.threadKey !== null && gate.isThreadSealed(target.threadKey))
          || slices.some((s) => isSliceSealed(gate, unit, s, unit.thread_key));
      if (sliceSealed) {
        if (targets.length === 1) {
          v2Error("ENTITY_NOT_FOUND", `item ${target.handle} was not found`);
        }
        continue;
      }
      fullText = chosen?.text ?? unit.body;
      versionHash = unit.text_hash || sha256Short(fullText);
      currentAtMs = effStartMs;
    } else if (target.day !== undefined) {
      const doc = env.readDayDoc(target.day);
      const found = doc === null ? undefined : atomOfTarget(doc, target);
      if (found === undefined) v2Error("ENTITY_NOT_FOUND", `item ${target.handle} was not found`);
      effectiveRecord = found.record ?? target.record;
      source = effectiveRecord?.source ?? target.source ?? `${found.family}:local:day`;
      const accounts = found.accounts ?? (effectiveRecord === undefined ? [] : [accountOf(effectiveRecord.source)]);
      if (!gateAllowsAtom(gate, effectiveRecord, accounts, lineMs(found, target.day, env.clock))) {
        v2Error("OUTSIDE_ACCESS", `item ${target.handle} is outside your access`);
      }
      if (isAtomSealed(gate, found, found.chat ?? target.threadKey ?? undefined)) {
        if (targets.length === 1) {
          v2Error("ENTITY_NOT_FOUND", `item ${target.handle} was not found`);
        }
        continue;
      }
      fullText = found.text;
      day = target.day;
      startMs = found.start_ms;
      versionHash = sha256Short(fullText);
      currentAtMs = found.start_ms;
    } else {
      v2Error("ENTITY_NOT_FOUND", `item ${target.handle} could not be resolved`);
    }

    if (isResumedTarget && sliceCursor.versionHash !== "" && sliceCursor.versionHash !== versionHash) {
      v2Error("CURSOR_EXPIRED", `item ${target.handle} changed while paginating; re-read from the beginning`);
    }

    const headerCost = FULL_BLOCK_HEADER_CHARS + (title?.length ?? 0) + (req.include_history ? 70 : 0);
    const remainingTargetsCount = Math.max(1, targets.length - tIdx);
    const targetBudget = Math.max(200, Math.min(remainingBudget, Math.floor(remainingBudget / remainingTargetsCount)));
    let textBudget = Math.max(120, targetBudget - headerCost);

    let budgetedPriors: ReadPriorVersion[] | undefined;
    let priorCostUsed = 0;
    if (req.include_history) {
      budgetedPriors = [];
      const maxPriorTotal = Math.max(200, Math.floor(textBudget * 0.45));
      for (const prior of priorVersions ?? []) {
        const fullPriorCost = FULL_PRIOR_HEADER_CHARS + prior.text.length;
        if (priorCostUsed + fullPriorCost <= maxPriorTotal) {
          budgetedPriors.push(prior);
          priorCostUsed += fullPriorCost;
        } else {
          const room = maxPriorTotal - priorCostUsed - FULL_PRIOR_HEADER_CHARS;
          if (room >= 80) {
            const clipped = sliceTextClean(prior.text, 0, room);
            budgetedPriors.push({
              ...prior,
              text: clipped.slice,
            });
            priorCostUsed += FULL_PRIOR_HEADER_CHARS + clipped.slice.length;
          }
          break;
        }
      }
      textBudget = Math.max(120, textBudget - priorCostUsed);
    }

    const charOffset = isResumedTarget ? sliceCursor.charOffset : 0;
    const { slice, endOffset } = sliceTextClean(fullText, charOffset, textBudget);
    const truncated = endOffset < fullText.length;
    remainingBudget = Math.max(0, remainingBudget - (headerCost + priorCostUsed + slice.length));

    fullBlocks.push({
      handle: target.handle,
      family: target.family,
      source: slugOf(source),
      day,
      startMs,
      ...(title === undefined ? {} : { title }),
      text: slice,
      totalChars: fullText.length,
      charOffset,
      truncated,
      versionHash,
      ...(req.include_history
        ? {
            versionsMeta: {
              currentAtMs,
              currentChars: fullText.length,
              priorCount: priorVersions?.length ?? 0,
            },
            priorVersions: budgetedPriors ?? [],
          }
        : {}),
    });

    const targetAlreadyRendered = isResumedTarget && (sliceCursor.charOffset > 0 || sliceCursor.versionHash !== "");
    if (!targetAlreadyRendered || sliceCursor.pendingImageOffset !== undefined) {
      pendingImageRefs.push(...listRecordBlobRefs(env, effectiveRecord, target.handle));
    }

    if (truncated) {
      const remainingHandles = targets.slice(tIdx + 1).map((t) => t.handle);
      nextCursorState = {
        kind: "full_slice",
        targetHandle: target.handle,
        charOffset: endOffset,
        versionHash,
        remainingChars: fullText.length - endOffset,
        ...(remainingHandles.length > 0 ? { remainingHandles } : {}),
      };
      break;
    }
  }

  const imageOffset = imgCursor?.imageOffset ?? sliceCursor?.pendingImageOffset ?? 0;
  const imgSlice = loadBlobImagesSlice(env, pendingImageRefs, imageOffset, req.max_images);
  const slicedImages = imgSlice.images;
  const omittedImages = imgSlice.omittedImages;
  const allTargetHandles = targets.map((t) => t.handle);

  if (nextCursorState?.kind === "full_slice" && omittedImages > 0) {
    nextCursorState = {
      ...nextCursorState,
      pendingImageOffset: imgSlice.nextOffset,
      pendingImageHandles: allTargetHandles,
    };
  } else if (omittedImages > 0 && nextCursorState === undefined) {
    nextCursorState = {
      kind: "images_page",
      imageOffset: imgSlice.nextOffset,
      omittedImages,
      ...(allTargetHandles.length === 1 ? { targetHandle: allTargetHandles[0]! } : {}),
      ids: allTargetHandles,
      view: "full",
    };
  }

  return {
    view: "full",
    targetKind: "ids",
    fullBlocks,
    images: slicedImages,
    omittedImages,
    ...(nextCursorState === undefined ? {} : { nextCursorState }),
    outsideAccess,
  };
}

function executeEntityTarget(
  target: Extract<V2ReadTargetResolved, { kind: "person" | "place" }>,
  view: ReadView,
  ctx: ReadCtx,
): { readonly block: ReadEntityBlock; readonly items: ReadItemEntry[]; readonly outsideAccess: boolean } {
  const { env, gate, stores, slugOf } = ctx;
  const skipAsk = excludesAsk(env, undefined);
  const recentItems: ReadItemEntry[] = [];
  let outsideAccess = false;
  let entityId: string;
  let name: string;
  let subtitle: string | null = null;
  let visibleHandles: { readonly kind: string; readonly value: string }[] = [];
  let visibleReach: Readonly<Record<string, readonly [number, string, string]>> = {};
  let visibleThreads: EntityThread[] = [];

  if (target.kind === "person") {
    const idOrSelf = target.handle === "p0" || target.personId === "p0" ? "self" : target.personId;
    const outcome = resolveVisiblePersonOutcome(idOrSelf, stores);
    if (outcome.status === "sealed") {
      v2Error("ENTITY_NOT_FOUND", `person ${target.handle} was not found`);
    }
    if (outcome.status === "outside_access") {
      v2Error("OUTSIDE_ACCESS", `person ${target.handle} lies outside your access`);
    }
    if (outcome.status === "not_found") {
      if (gate.isPersonSealed(target.personId)) {
        v2Error("ENTITY_NOT_FOUND", `person ${target.handle} was not found`);
      }
      entityId = target.personId;
      name = target.personId;
    } else {
      const loaded = outcome.value;
      entityId = loaded.entity.entity_id;
      name = loaded.entity.name;
      subtitle = loaded.entity.subtitle;
      outsideAccess = loaded.withheld;
      visibleReach = loaded.entity.reach;
      visibleHandles = loaded.entity.handles
        .filter((h) => gate.allowsHandles([h.id, h.value]))
        .map((h) => ({ kind: h.kind, value: h.value }));
      visibleThreads = loaded.threads
        .filter((t) => !(skipAsk && t.source_slug.toLowerCase() === "ask"))
        .slice(0, 10);

      for (const thread of visibleThreads.slice(0, 3)) {
        const { rows } = env.index.walkThreadDays(thread.thread_key, { newest: true, limit: 2 }, env.work);
        for (const td of rows) {
          const loadedDay = loadThreadDayItems(ctx, thread.thread_key, td.day);
          if (loadedDay.outsideAccess) outsideAccess = true;
          for (const seq of loadedDay.items.slice(-3)) {
            if (skipAsk && isAskSource(seq.source, slugOf)) continue;
            recentItems.push(toReadItemEntry(seq, thread.thread_key, thread.title, env, slugOf));
          }
        }
      }
    }
  } else {
    const outcome = resolveVisiblePlaceOutcome(target.placeId, stores);
    if (outcome.status === "sealed") {
      v2Error("ENTITY_NOT_FOUND", `place ${target.handle} was not found`);
    }
    if (outcome.status === "outside_access") {
      v2Error("OUTSIDE_ACCESS", `place ${target.handle} lies outside your access`);
    }
    if (outcome.status === "not_found") {
      entityId = target.placeId;
      name = target.name ?? target.placeId;
    } else {
      const loaded = outcome.value;
      entityId = loaded.entity.entity_id;
      name = loaded.entity.name;
      subtitle = loaded.entity.subtitle;
      outsideAccess = loaded.withheld;
      visibleReach = loaded.entity.reach;
    }

    if (env.presence !== undefined) {
      const today = civilDay(env.nowMs, env.clock);
      const fromDay = addDays(today, -30);
      const areaIds = target.areaIds !== undefined
        ? new Set(target.areaIds)
        : new Set(areasKept(env.presence.areas, placesKept(env.presence.areas, placeTermsOf(name))).in ?? []);
      for (let d = today; d >= fromDay && recentItems.length < 15; d = addDays(d, -1)) {
        const placed = env.presence.placedOn(d);
        if (!placed.some(({ area }) => areaIds.has(area.id))) continue;
        const doc = env.readDayDoc(d);
        if (doc === null) continue;
        let addedForDay = 0;
        for (const atom of doc.atoms) {
          if (atom.flags.includes("heading")) continue;
          const source = atom.record?.source ?? `${atom.family}:local:day`;
          if (skipAsk && isAskSource(source, slugOf)) continue;
          const accounts = atom.accounts ?? (atom.record === undefined ? [] : [accountOf(atom.record.source)]);
          if (!gateAllowsAtom(gate, atom.record, accounts, lineMs(atom, d, env.clock))) {
            outsideAccess = true;
            continue;
          }
          if (isAtomSealed(gate, atom, atom.chat)) continue;
          if (addedForDay < 3 && recentItems.length < 15) {
            recentItems.push({
              family: atom.family as V2Family,
              source,
              sourceSlug: slugOf(source),
              day: d,
              startMs: atom.start_ms,
              endMs: atom.end_ms,
              dateOnly: atom.flags.includes("date_only"),
              localOffset: offsetAt(atom.start_ms ?? dayBounds(d, env.clock).start_ms, env.presence, env.clock),
              text: atom.text,
              ...(atom.record === undefined ? {} : { record: atom.record }),
            });
            addedForDay += 1;
          }
        }
      }
    }
  }

  recentItems.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));
  const block: ReadEntityBlock = {
    kind: target.kind,
    handle: target.handle,
    entityId,
    name,
    subtitle,
    handles: visibleHandles,
    reach: visibleReach,
    threads: visibleThreads,
    recentItems: view === "items" ? recentItems : recentItems.slice(-10),
  };
  return { block, items: recentItems, outsideAccess };
}

function countItemToReadItem(item: CountItemRow, collection: V2Collection, env: ReadEnv): ReadItemEntry {
  const keysSummary = Object.entries(item.keys).map(([k, v]) => `${k}=${v}`).join(" · ");
  const measSummary = Object.entries(item.measures)
    .map(([k, m]) => {
      if (m.kind === "minor") return `${k}=${m.formatted ?? "null"} ${m.currency}`;
      if (m.kind === "number") return `${k}=${m.value ?? "null"}`;
      return `${k}=${m.day ?? ""}`;
    })
    .join(" · ");
  let text = [keysSummary, measSummary].filter((p) => p !== "").join(" | ");
  if (item.record !== null) {
    const locs = env.index.lookupRecord(item.record, env.work, 1);
    if (locs.length > 0) {
      const unit = env.index.pointUnit(locs[0]!.slot, env.work);
      if (unit !== undefined) {
        try {
          const slices = JSON.parse(unit.items_json) as UnitItemSlice[];
          const slice = slices[locs[0]!.item_idx];
          if (slice !== undefined && slice.text !== "") text = slice.text;
        } catch {
          if (unit.body !== "") text = unit.body;
        }
      }
    }
  }
  const refMs = item.time_ms;
  const family: V2Family = COLLECTION_FAMILY[collection] ?? "messages";
  return {
    family,
    source: item.source,
    sourceSlug: item.source_slug,
    day: item.day,
    startMs: item.start_ms,
    endMs: item.end_ms,
    dateOnly: item.date_only,
    localOffset: offsetAt(refMs, env.presence, env.clock),
    text,
    ...(item.record === null ? {} : { record: item.record }),
    ...(item.item === null ? {} : { item: item.item }),
  };
}

function streamGroupTargets(
  groupTargets: readonly Extract<V2ReadTargetResolved, { kind: "group" }>[],
  order: ReadOrder | undefined,
  maxChars: number,
  cursorState: ReadCursorState | undefined,
  ctx: ReadCtx,
): {
  readonly items: ReadItemEntry[];
  readonly paging: ReadPaging;
  readonly nextCursorState?: ReadCursorState;
  readonly outsideAccess: boolean;
} {
  const { env, gate, lookup } = ctx;
  const countEnv: CountEnv = {
    index: env.index,
    work: env.work,
    clock: env.clock,
    nowMs: env.nowMs,
    gate,
    lookup,
    ...(env.presence === undefined ? {} : { presence: env.presence }),
    ...(env.peopleDb === undefined ? {} : { peopleDb: env.peopleDb }),
    ...(env.placesDb === undefined ? {} : { placesDb: env.placesDb }),
    ...(env.handles === undefined ? {} : { handles: env.handles }),
    ...(env.building === undefined ? {} : { building: env.building }),
  };
  const items: ReadItemEntry[] = [];
  const rows: JsonObject[] = [];
  const feed = new PageFeed(maxChars);
  let nextCursorState: ReadCursorState | undefined;
  let outsideAccess = false;

  const grpCursorState = cursorState?.kind === "group_items" ? cursorState : undefined;
  const effOrder = order ?? grpCursorState?.order ?? "newest";
  const ascending = effOrder === "chronological" || effOrder === "oldest";
  let startIdx = 0;
  if (grpCursorState !== undefined) {
    const found = groupTargets.findIndex((g) => g.handle === grpCursorState.handle);
    if (found >= 0) startIdx = found;
  }
  const resumeAt = (gIdx: number, afterSortKey: number, afterTimeMs: number): ReadCursorState => {
    const remainingHandles = groupTargets.slice(gIdx + 1).map((g) => g.handle);
    return {
      kind: "group_items",
      handle: groupTargets[gIdx]!.handle,
      afterSortKey,
      afterTimeMs,
      ...(remainingHandles.length > 0 ? { remainingHandles } : {}),
      order: effOrder,
    };
  };

  groupLoop: for (let gIdx = startIdx; gIdx < groupTargets.length; gIdx++) {
    const grp = groupTargets[gIdx]!;
    const isResumed = grpCursorState !== undefined && gIdx === startIdx && grpCursorState.handle === grp.handle;
    const grpCursor = isResumed
      ? { afterSortKey: grpCursorState.afterSortKey, afterTimeMs: grpCursorState.afterTimeMs }
      : undefined;
    const streamed = streamGroupFacts(countEnv, grp.descriptor, {
      order: effOrder,
      limit: 50,
      ...(grpCursor === undefined ? {} : { cursor: grpCursor }),
    });
    if (streamed.outsideAccess) outsideAccess = true;

    let lastIncludedRow: CountItemRow | undefined;
    for (const row of streamed.items) {
      if (feed.full) {
        nextCursorState = lastIncludedRow !== undefined
          ? resumeAt(gIdx, lastIncludedRow.sort_key, lastIncludedRow.time_ms)
          : resumeAt(
              gIdx,
              grpCursor?.afterSortKey ?? (ascending ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER),
              grpCursor?.afterTimeMs ?? (ascending ? Number.MIN_SAFE_INTEGER : Number.MAX_SAFE_INTEGER),
            );
        break groupLoop;
      }
      const entry = countItemToReadItem(row, grp.descriptor.collection, env);
      items.push(entry);
      rows.push(resumeAt(gIdx, row.sort_key, row.time_ms) as unknown as JsonObject);
      feed.add(entry.text);
      lastIncludedRow = row;
    }

    if (streamed.more && streamed.nextCursor !== undefined) {
      nextCursorState = resumeAt(gIdx, streamed.nextCursor.afterSortKey, streamed.nextCursor.afterTimeMs);
      break;
    }
  }

  const first = rows[0];
  return {
    items,
    paging: {
      grow: "forward",
      rows,
      ...(first === undefined ? {} : { next: first as unknown as ReadCursorState }),
    },
    ...(nextCursorState === undefined ? {} : { nextCursorState }),
    outsideAccess,
  };
}

function executeIdsRead(
  req: ParsedReadRequest,
  ids: readonly string[],
  ctx: ReadCtx,
  cursorState: ReadCursorState | undefined,
): ReadResult {
  const { env, gate, lookup, slugOf } = ctx;
  const resolved: V2ReadTargetResolved[] = [];
  for (const id of ids) {
    const t = resolveTargetFromLookup(id, lookup, slugOf);
    if (t === undefined) v2Error("ENTITY_NOT_FOUND", `handle ${id} was not found or has been erased`);
    resolved.push(t);
  }

  if (resolved.every((t): t is Extract<V2ReadTargetResolved, { kind: "group" }> => t.kind === "group")) {
    const res = streamGroupTargets(resolved, req.order, req.max_chars, cursorState, ctx);
    return {
      view: "items",
      targetKind: "ids",
      items: res.items,
      paging: res.paging,
      images: [],
      omittedImages: 0,
      ...(res.nextCursorState === undefined ? {} : { nextCursorState: res.nextCursorState }),
      outsideAccess: res.outsideAccess,
    };
  }

  if (resolved.every((t): t is Extract<V2ReadTargetResolved, { kind: "person" | "place" }> => t.kind === "person" || t.kind === "place")) {
    const view = req.view_explicit ? req.view : "summary";
    const entities: ReadEntityBlock[] = [];
    const allItems: ReadItemEntry[] = [];
    let outsideAccess = false;
    for (const ent of resolved) {
      const res = executeEntityTarget(ent, view, ctx);
      entities.push(res.block);
      allItems.push(...res.items);
      if (res.outsideAccess) outsideAccess = true;
    }
    return {
      view,
      targetKind: "ids",
      entities,
      ...(view === "items" ? { items: allItems } : {}),
      images: [],
      omittedImages: 0,
      outsideAccess,
    };
  }

  const allStandaloneItems = resolved.every(
    (t): t is Extract<V2ReadTargetResolved, { kind: "item" }> =>
      t.kind === "item" && STANDALONE_DEFAULT_FULL_FAMILIES.has(t.family) && (t.threadKey === undefined || t.threadKey === null),
  );
  const effectiveView: ReadView = req.view_explicit ? req.view : (allStandaloneItems ? "full" : "context");

  if (effectiveView === "full" && resolved.every((t): t is Extract<V2ReadTargetResolved, { kind: "item" }> => t.kind === "item")) {
    return executeFullIds(req, resolved, ctx, cursorState);
  }

  const beforeItems = req.before ?? DEFAULT_BEFORE_ITEMS;
  const afterItems = req.after ?? DEFAULT_AFTER_ITEMS;

  const byThread = new Map<string, Extract<V2ReadTargetResolved, { kind: "item" }>[]>();
  const episodeTargets: Extract<V2ReadTargetResolved, { kind: "episode" }>[] = [];
  const standaloneTargets: Extract<V2ReadTargetResolved, { kind: "item" }>[] = [];
  const threadTargets: Extract<V2ReadTargetResolved, { kind: "thread" }>[] = [];
  const entityTargets: Extract<V2ReadTargetResolved, { kind: "person" | "place" }>[] = [];
  const groupTargets: Extract<V2ReadTargetResolved, { kind: "group" }>[] = [];

  for (const t of resolved) {
    if (t.kind === "episode") {
      episodeTargets.push(t);
    } else if (t.kind === "thread") {
      threadTargets.push(t);
    } else if (t.kind === "person" || t.kind === "place") {
      entityTargets.push(t);
    } else if (t.kind === "group") {
      groupTargets.push(t);
    } else if (t.kind === "item") {
      let threadKey = t.threadKey ?? null;
      let day = t.day;
      let slot = t.slot;
      let itemIdx = t.itemIdx;
      if ((threadKey === null || day === undefined) && slot !== undefined) {
        const unit = env.index.pointUnit(slot, env.work);
        if (unit !== undefined) {
          threadKey = threadKey ?? unit.thread_key;
          day = day ?? unit.day;
        }
      }
      if ((threadKey === null || day === undefined) && t.record !== undefined) {
        const locs = env.index.lookupRecord(t.record, env.work, 1);
        if (locs.length > 0) {
          slot = slot ?? locs[0]!.slot;
          itemIdx = itemIdx ?? locs[0]!.item_idx;
          const unit = env.index.pointUnit(locs[0]!.slot, env.work);
          if (unit !== undefined) {
            threadKey = threadKey ?? unit.thread_key;
            day = day ?? unit.day;
          }
        }
      }
      const enriched: Extract<V2ReadTargetResolved, { kind: "item" }> = {
        ...t,
        ...(threadKey === null ? {} : { threadKey }),
        ...(day === undefined ? {} : { day }),
        ...(slot === undefined ? {} : { slot }),
        ...(itemIdx === undefined ? {} : { itemIdx }),
      };
      if (threadKey !== null && day !== undefined) {
        const list = byThread.get(threadKey) ?? [];
        list.push(enriched);
        byThread.set(threadKey, list);
      } else {
        standaloneTargets.push(enriched);
      }
    }
  }

  const clusters: PendingContextCluster[] = [];
  let outsideAccess = false;
  const pendingImageRefs: PendingImageRef[] = [];

  for (const [threadKey, anchors] of byThread) {
    if (gate.isThreadSealed(threadKey)) {
      if (resolved.length === anchors.length) {
        v2Error("ENTITY_NOT_FOUND", `item ${anchors[0]!.handle} was not found`);
      }
      continue;
    }
    const anchorDays = anchors.map((a) => a.day!);
    const windows = loadThreadWindowsAroundDays(ctx, threadKey, anchorDays, beforeItems, afterItems);
    const tInfo = lookup.threadByKey(threadKey);
    const title = tInfo?.title ?? threadKey;

    for (const loaded of windows) {
      if (loaded.outsideAccess) outsideAccess = true;
      const sequence = loaded.items.map((seq) => toReadItemEntry(seq, threadKey, title, env, slugOf));
      const anchorPositions: { readonly pos: number; readonly handle: string }[] = [];

      for (const a of anchors) {
        let idx = -1;
        if (a.slot !== undefined && a.itemIdx !== undefined) {
          idx = sequence.findIndex((s) => s.slot === a.slot && s.itemIdx === a.itemIdx);
        }
        if (idx < 0 && a.record !== undefined) {
          idx = sequence.findIndex((s) => s.record !== undefined && s.record.source === a.record!.source && s.record.kind === a.record!.kind && s.record.key === a.record!.key);
        }
        if (idx < 0 && a.at_ms !== undefined && a.at_ms !== null) {
          idx = sequence.findIndex((s) => s.startMs === a.at_ms);
        }
        if (idx >= 0) {
          anchorPositions.push({ pos: idx, handle: a.handle });
          pendingImageRefs.push(...listRecordBlobRefs(env, a.record, a.handle));
        }
      }

      anchorPositions.sort((x, y) => x.pos - y.pos);
      const merged: { indices: number[]; handles: string[] }[] = [];
      for (const ap of anchorPositions) {
        const prev = merged.at(-1);
        if (prev !== undefined && ap.pos - prev.indices.at(-1)! <= COALESCE_GAP) {
          if (!prev.indices.includes(ap.pos)) prev.indices.push(ap.pos);
          if (!prev.handles.includes(ap.handle)) prev.handles.push(ap.handle);
        } else {
          merged.push({ indices: [ap.pos], handles: [ap.handle] });
        }
      }

      for (const group of merged) {
        const firstSeq = sequence[group.indices[0]!];
        clusters.push({
          kind: "thread",
          threadKey,
          title,
          family: tInfo?.kind ?? firstSeq?.family ?? "messages",
          sourceSlug: tInfo?.source_slug ?? firstSeq?.sourceSlug ?? "messages",
          sequence,
          anchorIndices: group.indices,
          anchorHandles: group.handles,
          totalItems: loaded.totalItems,
          earlierBeforeLoaded: loaded.earlierBeforeLoaded,
          laterAfterLoaded: loaded.laterAfterLoaded,
          beforeCap: beforeItems,
          afterCap: afterItems,
        });
      }
    }
  }

  for (const epTarget of episodeTargets) {
    if (env.screenDb === undefined) v2Error("ENTITY_NOT_FOUND", `screen episode ${epTarget.handle} unavailable`);
    const ep = readEpisodeRun(env.screenDb, epTarget.episodeId, env.work);
    if (ep === undefined) v2Error("ENTITY_NOT_FOUND", `screen episode ${epTarget.handle} was not found`);
    if (gate.isNarrowed && !gate.allowsScreen(ep.machine, ep.start_ms, true)) {
      v2Error("OUTSIDE_ACCESS", `screen episode ${epTarget.handle} is outside your access`);
    }
    const sequence = episodeToSequence(ep, epTarget.episodeId, env);
    let anchorIdx = 0;
    if (epTarget.matchedAtMs !== undefined && sequence.length > 0) {
      const found = sequence.findIndex((s) => (s.startMs ?? 0) >= epTarget.matchedAtMs!);
      anchorIdx = found >= 0 ? found : sequence.length - 1;
    }
    const reach = (step: 1 | -1): number => {
      const feed = new PageFeed(req.max_chars);
      let at = anchorIdx;
      while (!feed.full && at + step >= 0 && at + step < sequence.length) {
        at += step;
        feed.add(sequence[at]!.text);
      }
      return Math.abs(at - anchorIdx);
    };
    clusters.push({
      kind: "episode",
      episodeId: epTarget.episodeId,
      title: `${ep.app} "${ep.name}"`,
      family: "screen",
      sourceSlug: "mac-screen",
      sequence,
      anchorIndices: sequence.length > 0 ? [anchorIdx] : [],
      anchorHandles: [epTarget.handle],
      totalItems: ep.lines.length,
      earlierBeforeLoaded: 0,
      laterAfterLoaded: 0,
      beforeCap: reach(-1),
      afterCap: reach(1),
    });
  }

  const activeSections = (clusters.length > 0 ? 1 : 0)
    + (standaloneTargets.length > 0 ? 1 : 0)
    + (entityTargets.length > 0 ? 1 : 0)
    + (threadTargets.length > 0 ? 1 : 0)
    + (groupTargets.length > 0 ? 1 : 0);
  const contextGroups = clusters.map(contextGroupOf);

  let fullBlocks: ReadFullBlock[] | undefined;
  let extraImages: V2ReadImage[] = [];
  let mixedNextCursor: ReadCursorState | undefined;

  if (standaloneTargets.length > 0) {
    const fullBudget = activeSections > 1 ? Math.max(400, Math.floor(req.max_chars / activeSections)) : req.max_chars;
    const fullRes = executeFullIds({ ...req, max_chars: fullBudget }, standaloneTargets, ctx, cursorState);
    fullBlocks = fullRes.fullBlocks ? [...fullRes.fullBlocks] : undefined;
    extraImages = [...fullRes.images];
    if (fullRes.outsideAccess) outsideAccess = true;
    if (fullRes.nextCursorState !== undefined) mixedNextCursor = fullRes.nextCursorState;
  }

  const entities: ReadEntityBlock[] = [];
  for (const ent of entityTargets) {
    const res = executeEntityTarget(ent, effectiveView, ctx);
    entities.push(res.block);
    if (res.outsideAccess) outsideAccess = true;
  }

  for (const th of threadTargets) {
    if (gate.isThreadSealed(th.threadKey)) {
      if (resolved.length === 1) {
        v2Error("ENTITY_NOT_FOUND", `thread ${th.handle} was not found`);
      }
      continue;
    }
    const thRes = executeThreadRead(req, th.threadKey, undefined, ctx, cursorState);
    if (thRes.outsideAccess) outsideAccess = true;
    contextGroups.push({
      kind: "thread",
      handle: th.handle,
      threadKey: th.threadKey,
      title: th.title ?? th.threadKey,
      family: th.family ?? "messages",
      sourceSlug: th.sourceSlug ?? "messages",
      anchorHandles: [],
      items: thRes.items ?? [],
      paging: thRes.paging ?? { grow: "forward", rows: [] },
      ...(thRes.prevCursorState === undefined ? {} : { prevCursorState: thRes.prevCursorState }),
      ...(thRes.nextCursorState === undefined ? {} : { nextCursorState: thRes.nextCursorState }),
    });
  }

  let groupItems: ReadItemEntry[] | undefined;
  let groupPaging: ReadPaging | undefined;
  if (groupTargets.length > 0) {
    const grpRes = streamGroupTargets(groupTargets, req.order, req.max_chars, cursorState, ctx);
    groupItems = grpRes.items;
    groupPaging = grpRes.paging;
    if (grpRes.outsideAccess) outsideAccess = true;
    if (mixedNextCursor === undefined && grpRes.nextCursorState !== undefined) {
      mixedNextCursor = grpRes.nextCursorState;
    }
  }

  const imgOffset = cursorState?.kind === "images_page" ? cursorState.imageOffset : 0;
  const maxRemainingImages = Math.max(0, req.max_images - extraImages.length);
  const imgSlice = loadBlobImagesSlice(env, pendingImageRefs, imgOffset, maxRemainingImages);
  const images = [...extraImages, ...imgSlice.images].slice(0, req.max_images);
  const omittedImages = imgSlice.omittedImages + Math.max(0, extraImages.length + imgSlice.images.length - req.max_images);
  const singleGroup = contextGroups.length === 1 ? contextGroups[0] : undefined;
  let nextCursorState = singleGroup?.nextCursorState ?? mixedNextCursor;
  if (omittedImages > 0 && nextCursorState === undefined) {
    nextCursorState = {
      kind: "images_page",
      imageOffset: imgSlice.nextOffset,
      omittedImages,
      ids,
      view: effectiveView,
    };
  }

  return {
    view: effectiveView,
    targetKind: "ids",
    contextGroups,
    ...(fullBlocks === undefined ? {} : { fullBlocks }),
    ...(entities.length === 0 ? {} : { entities }),
    ...(groupItems === undefined ? {} : { items: groupItems }),
    ...(groupPaging === undefined ? {} : { paging: groupPaging }),
    images,
    omittedImages,
    ...(singleGroup?.prevCursorState === undefined ? {} : { prevCursorState: singleGroup.prevCursorState }),
    ...(nextCursorState === undefined ? {} : { nextCursorState }),
    outsideAccess,
  };
}

function executeThreadRead(
  req: ParsedReadRequest,
  threadKey: string,
  time: TimeWindow | undefined,
  ctx: ReadCtx,
  cursorState: ReadCursorState | undefined,
): ReadResult {
  const { env, gate, lookup, slugOf } = ctx;
  if (cursorState?.kind === "thread_page" && cursorState.threadKey !== threadKey) {
    v2Error("INVALID_ARGUMENT", `cursor belongs to thread ${cursorState.threadKey}, not ${threadKey}`, { field: "cursor" });
  }
  if (gate.isThreadSealed(threadKey)) {
    v2Error("ENTITY_NOT_FOUND", `thread ${threadKey} was not found`);
  }
  const tInfo = lookup.threadByKey(threadKey);
  const title = tInfo?.title ?? threadKey;

  const pageCursor = cursorState?.kind === "thread_page" ? cursorState : undefined;
  const effTime = time ?? pageCursor?.time;
  const effOrder = req.order ?? pageCursor?.order;
  const fromDay = effTime?.from_day ?? (effTime?.from_ms != null ? civilDay(effTime.from_ms, env.clock) : undefined);
  const toDay = effTime?.to_day ?? (effTime?.to_ms != null ? civilDay(effTime.to_ms, env.clock) : undefined);

  const isBareLatest = effTime === undefined && pageCursor === undefined && (effOrder === undefined || effOrder === "chronological" || effOrder === "newest");
  const walkNewest = pageCursor !== undefined ? pageCursor.direction === "prev" : (isBareLatest || effOrder === "newest");

  const { rows: threadDays } = env.index.walkThreadDays(
    threadKey,
    {
      ...(pageCursor?.direction === "next" ? { fromDay: pageCursor.boundaryDay } : fromDay === undefined ? {} : { fromDay }),
      ...(pageCursor?.direction === "prev" ? { toDay: pageCursor.boundaryDay } : toDay === undefined ? {} : { toDay }),
      newest: walkNewest,
      limit: 500,
    },
    env.work,
  );

  let outsideAccess = false;
  const feed = new PageFeed(req.max_chars);
  const picked: ReadItemEntry[] = [];
  let hasEarlier = false;
  let hasLater = false;

  if (walkNewest) {
    const collectedRev: ReadItemEntry[] = [];
    let hitBudget = false;
    for (let dIdx = 0; dIdx < threadDays.length; dIdx++) {
      const td = threadDays[dIdx]!;
      const loaded = loadThreadDayItems(ctx, threadKey, td.day);
      if (loaded.outsideAccess) outsideAccess = true;
      for (let i = loaded.items.length - 1; i >= 0; i--) {
        const seq = loaded.items[i]!;
        if (effTime?.from_ms != null && seq.startMs !== null && seq.startMs < effTime.from_ms) {
          continue;
        }
        if (effTime?.to_ms != null && seq.startMs !== null && seq.startMs > effTime.to_ms) {
          hasLater = true;
          continue;
        }
        if (pageCursor?.direction === "prev") {
          const isBefore = seq.day < pageCursor.boundaryDay
            || (seq.day === pageCursor.boundaryDay && (seq.slot < pageCursor.boundarySlot || (seq.slot === pageCursor.boundarySlot && seq.itemIdx < pageCursor.boundaryItemIdx)));
          if (!isBefore) {
            hasLater = true;
            continue;
          }
        }
        if (feed.full) {
          hasEarlier = true;
          hitBudget = true;
          break;
        }
        const entry = toReadItemEntry(seq, threadKey, title, env, slugOf);
        collectedRev.push(entry);
        feed.add(entry.text);
      }
      if (hitBudget) break;
    }
    if (!hitBudget && threadDays.length > 0) {
      const oldestDay = threadDays.at(-1)!.day;
      const olderCheck = env.index.walkThreadDays(threadKey, { toDay: addDays(oldestDay, -1), newest: true, limit: 1 }, env.work);
      if (olderCheck.rows.length > 0 && (fromDay === undefined || olderCheck.rows[0]!.day >= fromDay)) {
        hasEarlier = true;
      }
    }
    picked.push(...collectedRev.reverse());
  } else {
    let hitBudget = false;
    for (let dIdx = 0; dIdx < threadDays.length; dIdx++) {
      const td = threadDays[dIdx]!;
      const loaded = loadThreadDayItems(ctx, threadKey, td.day);
      if (loaded.outsideAccess) outsideAccess = true;
      for (let i = 0; i < loaded.items.length; i++) {
        const seq = loaded.items[i]!;
        if (effTime?.from_ms != null && seq.startMs !== null && seq.startMs < effTime.from_ms) {
          hasEarlier = true;
          continue;
        }
        if (effTime?.to_ms != null && seq.startMs !== null && seq.startMs > effTime.to_ms) {
          hasLater = true;
          continue;
        }
        if (pageCursor?.direction === "next") {
          const isAfter = seq.day > pageCursor.boundaryDay
            || (seq.day === pageCursor.boundaryDay && (seq.slot > pageCursor.boundarySlot || (seq.slot === pageCursor.boundarySlot && seq.itemIdx > pageCursor.boundaryItemIdx)));
          if (!isAfter) {
            hasEarlier = true;
            continue;
          }
        }
        if (feed.full) {
          hasLater = true;
          hitBudget = true;
          break;
        }
        const entry = toReadItemEntry(seq, threadKey, title, env, slugOf);
        picked.push(entry);
        feed.add(entry.text);
      }
      if (hitBudget) break;
    }
    if (!hitBudget && threadDays.length > 0) {
      const newestDay = threadDays.at(-1)!.day;
      const newerCheck = env.index.walkThreadDays(threadKey, { fromDay: addDays(newestDay, 1), newest: false, limit: 1 }, env.work);
      if (newerCheck.rows.length > 0 && (toDay === undefined || newerCheck.rows[0]!.day <= toDay)) {
        hasLater = true;
      }
    }
  }

  const newestFirst = effOrder === "newest";
  if (newestFirst) picked.reverse();
  const extra = {
    ...(effTime === undefined ? {} : { time: effTime }),
    ...(effOrder === undefined ? {} : { order: effOrder }),
  };
  const top = picked[0];
  const bottom = picked.at(-1);
  const above = newestFirst ? hasLater : hasEarlier;
  const below = newestFirst ? hasEarlier : hasLater;
  const prevCursorState = above && top !== undefined ? threadCursor(threadKey, newestFirst ? "next" : "prev", top, extra) : undefined;
  const nextCursorState = below && bottom !== undefined ? threadCursor(threadKey, newestFirst ? "prev" : "next", bottom, extra) : undefined;

  return {
    view: req.view,
    targetKind: "thread",
    ...(effTime === undefined ? {} : { time: effTime }),
    items: picked,
    paging: threadPaging(threadKey, picked, { grow: walkNewest !== newestFirst ? "backward" : "forward", newestFirst }, extra),
    images: [],
    omittedImages: 0,
    ...(prevCursorState === undefined ? {} : { prevCursorState }),
    ...(nextCursorState === undefined ? {} : { nextCursorState }),
    outsideAccess,
  };
}

function executeEpisodeThreadRead(
  req: ParsedReadRequest,
  episodeId: number,
  ctx: ReadCtx,
  cursorState: ReadCursorState | undefined,
): ReadResult {
  const { env, gate } = ctx;
  if (env.screenDb === undefined) v2Error("ENTITY_NOT_FOUND", `screen episode ${episodeId} unavailable`);
  const ep = readEpisodeRun(env.screenDb, episodeId, env.work);
  if (ep === undefined) v2Error("ENTITY_NOT_FOUND", `screen episode ${episodeId} was not found`);
  if (gate.isNarrowed && !gate.allowsScreen(ep.machine, ep.start_ms, true)) {
    v2Error("OUTSIDE_ACCESS", `screen episode ${episodeId} is outside your access`);
  }

  const all = episodeToSequence(ep, episodeId, env);
  const epCursor = cursorState?.kind === "episode_page" ? cursorState : undefined;
  const walkBack = epCursor !== undefined ? epCursor.direction === "prev" : req.order !== "oldest";
  const feed = new PageFeed(req.max_chars);
  let lo: number;
  let hi: number;
  if (walkBack) {
    hi = Math.min(all.length, epCursor?.direction === "prev" ? epCursor.boundary : all.length) - 1;
    lo = hi + 1;
    while (lo > 0 && !feed.full) {
      lo -= 1;
      feed.add(all[lo]!.text);
    }
  } else {
    lo = Math.max(0, epCursor?.direction === "next" ? epCursor.boundary + 1 : 0);
    hi = lo - 1;
    while (hi + 1 < all.length && !feed.full) {
      hi += 1;
      feed.add(all[hi]!.text);
    }
  }

  const slice = lo <= hi ? all.slice(lo, hi + 1) : [];
  const newestFirst = req.order === "newest";
  const items = newestFirst ? [...slice].reverse() : slice;
  const olderLeft = lo > 0 && slice.length > 0 ? episodeCursor(episodeId, "prev", lo) : undefined;
  const newerLeft = hi + 1 < all.length && slice.length > 0 ? episodeCursor(episodeId, "next", hi) : undefined;
  const prevCursorState = newestFirst ? newerLeft : olderLeft;
  const nextCursorState = newestFirst ? olderLeft : newerLeft;
  return {
    view: req.view,
    targetKind: "thread",
    items,
    paging: episodePaging(episodeId, items, { grow: walkBack !== newestFirst ? "backward" : "forward", newestFirst }),
    images: [],
    omittedImages: 0,
    ...(prevCursorState === undefined ? {} : { prevCursorState }),
    ...(nextCursorState === undefined ? {} : { nextCursorState }),
    outsideAccess: false,
  };
}

function computeFreshness(
  req: ParsedReadRequest,
  ctx: ReadCtx,
): ReadFreshness {
  const { env, gate, slugOf } = ctx;
  const sources = env.view?.tables.sources.list() ?? [];
  const sourceFilter = req.sources === undefined ? null : new Set(req.sources.map((s) => s.toLowerCase()));
  const familyFilter = req.families === undefined ? null : new Set<string>(req.families);
  const skipAsk = excludesAsk(env, req.sources);

  const familyMatchSource = (src: SourceRow): boolean => {
    if (familyFilter === null || env.families === undefined) return true;
    for (const fam of env.families) {
      if (!familyFilter.has(fam.name)) continue;
      if (fam.inputs.some((inp) => selects(inp.sources, src))) return true;
    }
    return false;
  };

  let syncedRecentCount = 0;
  const laggingSources: { id: string; product: string; lastSyncMs: number | null }[] = [];

  for (const src of sources) {
    const product = slugOf(src.id);
    if (skipAsk && isAskSource(src.id, slugOf)) continue;
    if (sourceFilter !== null && !sourceFilter.has(product.toLowerCase()) && !sourceFilter.has(src.id.toLowerCase())) continue;
    if (!familyMatchSource(src)) continue;
    if (gate.isNarrowed && !gate.allowsAccounts([accountOf(src.id)], env.nowMs, false)) continue;

    const syncedMs = src.read_through_ms;
    if (syncedMs !== null && env.nowMs - syncedMs <= FRESH_RECENT_MS) {
      syncedRecentCount += 1;
    } else {
      laggingSources.push({ id: src.id, product, lastSyncMs: syncedMs });
    }
  }

  const lastItemBySource = new Map<string, number>();
  if (laggingSources.length > 0) {
    const laggingIds = new Set(laggingSources.map((s) => s.id));
    const today = civilDay(env.nowMs, env.clock);
    const recordMax = (sourceId: string, ms: number | null): void => {
      if (ms === null || ms > env.nowMs || !laggingIds.has(sourceId)) return;
      const prev = lastItemBySource.get(sourceId);
      if (prev === undefined || ms > prev) lastItemBySource.set(sourceId, ms);
    };

    if (!env.work.out) {
      const dtStmt = env.index.db.prepare(READ_RECENT_DAY_TOTALS_SQL);
      const { rows: dtRows } = env.work.walk<{ source: string; u: number }>(dtStmt, [today], 500);
      for (const r of dtRows) recordMax(r.source, r.u);
    }
    if (!env.work.out) {
      const uStmt = env.index.db.prepare(READ_RECENT_UNITS_SQL);
      const { rows: uRows } = env.work.walk<{ source: string; start_ms: number | null; end_ms: number | null }>(uStmt, [today], 500);
      for (const r of uRows) recordMax(r.source, r.end_ms ?? r.start_ms);
    }
    if (env.view !== undefined) {
      const lookbackMs = env.nowMs - 30 * DAY_MS;
      for (const lag of laggingSources) {
        for (const kind of env.view.kinds(lag.id)) {
          let checked = 0;
          for (const head of env.view.heads(lag.id, kind, { start_ms: lookbackMs, end_ms: env.nowMs + 1 })) {
            const t = head.end_ms ?? head.start_ms;
            if (t !== null && t <= env.nowMs) {
              if (!gate.isNarrowed || gate.allowsAccounts([accountOf(lag.id)], t, false)) {
                recordMax(lag.id, t);
              }
            }
            checked += 1;
            if (checked >= 200) break;
          }
        }
      }
    }
  }

  const lagging = laggingSources.map((s) => ({
    id: s.id,
    product: s.product,
    lastSyncMs: s.lastSyncMs,
    lastItemMs: lastItemBySource.get(s.id) ?? null,
  }));

  return { syncedRecentCount, lagging };
}

function atomMatchesPeople(
  atom: DayAtom,
  peopleSets: readonly ReadonlySet<string>[],
  peopleIds: readonly string[],
  mode: "any" | "all",
  lookup: V2Lookup,
): boolean {
  const handles = new Set<string>();
  const pids = new Set<string>();
  for (const span of atom.names ?? []) {
    handles.add(canonicalHandle(span.who));
    pids.add(span.who);
    const p = lookup.personByContact(span.who);
    if (p !== undefined) pids.add(p.entityId);
  }
  const matches = (idx: number): boolean => {
    const hSet = peopleSets[idx];
    if (hSet !== undefined) {
      for (const h of hSet) if (handles.has(h)) return true;
    }
    const pid = peopleIds[idx];
    if (pid !== undefined && pids.has(pid)) return true;
    return false;
  };
  const n = Math.max(peopleSets.length, peopleIds.length);
  if (mode === "all") {
    for (let i = 0; i < n; i++) if (!matches(i)) return false;
    return true;
  }
  for (let i = 0; i < n; i++) if (matches(i)) return true;
  return false;
}

function inTimeStretches(stretches: readonly TimeStretch[], startMs: number, endMs: number): boolean {
  for (const [from, to] of stretches) {
    if ((from === null || endMs >= from) && (to === null || startMs < to)) return true;
  }
  return false;
}

function summaryCategoryOf(family: V2Family): string {
  if (family === "physical") return "where";
  if (family === "callaudio") return "calls";
  return family;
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
  const weekNo = Math.ceil(((dt.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

interface DayEntryWithMedia {
  readonly entry: ReadItemEntry;
  readonly key: WindowKey;
  readonly imageRecord?: RecordRef;
  readonly atom?: DayAtom;
}

function compareWindowKeys(a: WindowKey, b: WindowKey, descending: boolean): number {
  const toward = descending ? -1 : 1;
  if (a.day !== b.day) return (a.day < b.day ? -1 : 1) * toward;
  if (a.dated !== b.dated) return a.dated ? -1 : 1;
  if (a.ms !== b.ms) return (a.ms < b.ms ? -1 : 1) * toward;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function dayStartMs(day: string | null, clock: DaySettings): number | null {
  return day === null ? null : dayBounds(day, clock).start_ms;
}

function lineMs(atom: DayAtom, day: string, clock: DaySettings): number {
  return atom.start_ms ?? dayBounds(day, clock).start_ms;
}

function atomKeyId(atom: DayAtom): string {
  return sha256Short(`${atom.family}\u0000${atom.unit}\u0000${atom.item ?? ""}\u0000${atom.text}`);
}

function screenNamed(familySet: ReadonlySet<string> | null, sourceSet: ReadonlySet<string> | null): boolean {
  const screenSource = sourceSet !== null && (sourceSet.has("mac-screen") || sourceSet.has("screen"));
  const allowed = (familySet === null || familySet.has("screen")) && (sourceSet === null || screenSource);
  return allowed && (familySet?.has("screen") === true || screenSource);
}

function windowCursor(key: WindowKey, window: WindowCursorContext): ReadCursorState {
  return { kind: "window_items", key, resume: "after", imageOffset: 0, window };
}

function loadWindowDayEntries(
  day: string,
  today: string,
  time: TimeWindow,
  ctx: ReadCtx,
  opts: {
    readonly familySet: ReadonlySet<string> | null;
    readonly sourceSet: ReadonlySet<string> | null;
    readonly skipAsk: boolean;
    readonly peopleSets: readonly ReadonlySet<string>[] | null;
    readonly peopleIds: readonly string[] | null;
    readonly peopleMode: "any" | "all";
    readonly stretches: { readonly clock: readonly TimeStretch[]; readonly date: readonly TimeStretch[] } | null;
    readonly order: ReadOrder | undefined;
    readonly collectMedia: boolean;
    readonly headings?: boolean;
  },
): { readonly entries: DayEntryWithMedia[]; readonly isScheduled: boolean; readonly outsideAccess: boolean; readonly screenCut: boolean } {
  const { env, gate, lookup, slugOf } = ctx;
  const doc = env.readDayDoc(day);
  const isScheduled = doc?.scheduled === true || day > today;
  const entries: DayEntryWithMedia[] = [];
  let outsideAccess = false;

  if (doc !== null) {
    for (const atom of doc.atoms) {
      const heading = atom.flags.includes("heading");
      if (heading && opts.headings !== true) continue;
      const family = atom.family as V2Family;
      if (opts.familySet !== null && !opts.familySet.has(family)) continue;
      const source = atom.record?.source ?? `${family}:local:day`;
      const slug = slugOf(source);
      if (opts.skipAsk && isAskSource(source, slugOf)) continue;
      if (opts.sourceSet !== null && !opts.sourceSet.has(slug.toLowerCase()) && !opts.sourceSet.has(source.toLowerCase())) continue;

      const dateOnly = atom.flags.includes("date_only");
      if (!dateOnly) {
        const s = atom.start_ms;
        const e = atom.end_ms ?? s;
        if (time.from_ms !== null && e !== null && e < time.from_ms) continue;
        if (time.to_ms !== null && s !== null && s > time.to_ms) continue;
      }

      const accounts = atom.accounts ?? (atom.record === undefined ? [] : [accountOf(atom.record.source)]);
      if (!gateAllowsAtom(gate, atom.record, accounts, lineMs(atom, day, env.clock))) {
        outsideAccess = true;
        continue;
      }
      if (isAtomSealed(gate, atom, atom.chat)) continue;
      if (opts.peopleSets !== null && opts.peopleIds !== null && !atomMatchesPeople(atom, opts.peopleSets, opts.peopleIds, opts.peopleMode, lookup)) {
        continue;
      }
      if (opts.stretches !== null) {
        const b = dayBounds(day, env.clock);
        const ok = dateOnly
          ? inTimeStretches(opts.stretches.date, b.start_ms, b.end_ms)
          : atom.start_ms !== null && inTimeStretches(opts.stretches.clock, atom.start_ms, Math.max(atom.start_ms + 1, atom.end_ms ?? atom.start_ms + 1));
        if (!ok) continue;
      }

      const refMs = lineMs(atom, day, env.clock);
      const lineId = atomKeyId(atom);
      const key: WindowKey = heading
        ? { day, dated: true, ms: HEADING_MS, id: lineId }
        : { day, dated: dateOnly, ms: atom.start_ms ?? 0, id: lineId };
      const localPlace = placeLabelAt(atom.start_ms, day, dateOnly, env.presence);
      const entry: ReadItemEntry = {
        family,
        source,
        sourceSlug: slug,
        day,
        startMs: atom.start_ms,
        endMs: atom.end_ms,
        dateOnly,
        localOffset: offsetAt(refMs, env.presence, env.clock),
        ...(localPlace === undefined ? {} : { localPlace }),
        ...(atom.chat === undefined ? {} : { threadKey: atom.chat, threadTitle: lookup.threadByKey(atom.chat)?.title ?? atom.chat }),
        text: atom.text,
        ...(isScheduled ? { scheduled: true } : {}),
        ...(atom.record === undefined ? {} : { record: atom.record }),
        ...(atom.item === undefined ? {} : { item: atom.item }),
        unit: atom.unit,
        lineId,
      };
      const hasMedia = opts.collectMedia && (family === "photos" || (atom.pictures !== undefined && atom.pictures > 0)) && atom.record !== undefined;
      entries.push({ entry, key, atom, ...(hasMedia ? { imageRecord: atom.record } : {}) });
    }
  }

  const wantScreen = screenNamed(opts.familySet, opts.sourceSet) && opts.peopleSets === null;
  let screenCut = false;
  if (wantScreen && env.screenDb !== undefined && !isScheduled) {
    const { runs, more } = env.work.out ? { runs: [], more: true } : listEpisodeRuns(env.screenDb, {
      day,
      ...(time.from_ms === null ? {} : { from_ms: time.from_ms }),
      ...(time.to_ms === null ? {} : { to_ms: time.to_ms }),
      limit: Math.min(2_000, Math.max(1, env.work.left - 2)),
      work: env.work,
    });
    screenCut = more;
    for (const run of runs) {
      if (gate.isNarrowed && !gate.allowsScreen(run.machine, run.start_ms, true)) {
        outsideAccess = true;
        continue;
      }
      if (opts.stretches !== null && !inTimeStretches(opts.stretches.clock, run.start_ms, Math.max(run.start_ms + 1, run.end_ms))) {
        continue;
      }
      entries.push({
        entry: {
          family: "screen",
          source: `mac-screen:${run.machine}:local`,
          sourceSlug: "mac-screen",
          day: run.day,
          startMs: run.start_ms,
          endMs: run.end_ms,
          dateOnly: false,
          localOffset: offsetAt(run.start_ms, env.presence, env.clock),
          text: `${run.app} "${run.name}"`,
          episodeId: run.episode_id,
          screen: { app: run.app, name: run.name, machine: run.machine, activeTenths: run.active_tenths },
        },
        key: { day, dated: false, ms: run.start_ms, id: `screen\u0000${run.machine}\u0000${run.key_id}\u0000${run.run_start_ms}` },
      });
    }
  }

  const descending = opts.order === "newest";
  entries.sort((a, b) => compareWindowKeys(a.key, b.key, descending));

  return { entries, isScheduled, outsideAccess, screenCut };
}

function buildWindowCursorContext(req: ParsedReadRequest, time: TimeWindow): WindowCursorContext {
  return {
    time,
    ...(req.order === undefined ? {} : { order: req.order }),
    ...(req.families === undefined ? {} : { families: req.families }),
    ...(req.sources === undefined ? {} : { sources: req.sources }),
    ...(req.people === undefined ? {} : { people: req.people }),
    people_mode: req.people_mode,
    ...(req.place === undefined ? {} : { place: req.place }),
  };
}

function isDayPage(req: ParsedReadRequest, time: TimeWindow, cursorState: ReadCursorState | undefined): boolean {
  const unfiltered = req.view === "items" && req.families === undefined && req.sources === undefined
    && req.people === undefined && req.place === undefined && req.order !== "newest";
  if (!unfiltered) return false;
  if (cursorState !== undefined) return cursorState.kind === "window_items" && cursorState.window?.day_page !== undefined;
  return time.source === "date";
}

function dayLineChars(entry: ReadItemEntry): number {
  const open = entry.digest === undefined || !("open" in entry.digest) ? 0 : JSON.stringify(entry.digest.open).length;
  return DAY_LINE_CHARS + entry.text.length + open;
}

function spanOf(entries: readonly ReadItemEntry[]): { readonly startMs: number | null; readonly endMs: number | null } {
  let startMs: number | null = null;
  let endMs: number | null = null;
  for (const entry of entries) {
    if (entry.startMs === null || entry.dateOnly) continue;
    const end = entry.endMs ?? entry.startMs;
    if (startMs === null || entry.startMs < startMs) startMs = entry.startMs;
    if (endMs === null || end > endMs) endMs = end;
  }
  return { startMs, endMs };
}

function familyRank(family: string): number {
  const at = (FAMILIES as readonly string[]).indexOf(family);
  return at === -1 ? FAMILIES.length : at;
}

interface DayStream {
  readonly family: string;
  readonly slug: string;
  readonly members: readonly DayEntryWithMedia[];
}

interface DayPageParts {
  readonly headings: readonly DayEntryWithMedia[];
  readonly calls: ReadonlyMap<string, readonly DayEntryWithMedia[]>;
  readonly chats: ReadonlyMap<string, readonly DayEntryWithMedia[]>;
  readonly streams: readonly DayStream[];
}

function partsOfDay(entries: readonly DayEntryWithMedia[]): DayPageParts {
  const headings: DayEntryWithMedia[] = [];
  const calls = new Map<string, DayEntryWithMedia[]>();
  const chats = new Map<string, DayEntryWithMedia[]>();
  const streams = new Map<string, { family: string; slug: string; members: DayEntryWithMedia[] }>();
  const into = (map: Map<string, DayEntryWithMedia[]>, key: string, each: DayEntryWithMedia): void => {
    const list = map.get(key) ?? [];
    list.push(each);
    map.set(key, list);
  };
  for (const each of entries) {
    const { family, threadKey, sourceSlug } = each.entry;
    if (each.atom?.flags.includes("heading") === true) headings.push(each);
    else if (family === "callaudio" && threadKey !== undefined) into(calls, threadKey, each);
    else if (family === "messages" && threadKey !== undefined) into(chats, threadKey, each);
    else {
      const key = `${family}\u0000${sourceSlug}`;
      const stream = streams.get(key) ?? { family, slug: sourceSlug, members: [] };
      stream.members.push(each);
      streams.set(key, stream);
    }
  }
  const ordered = [...streams.values()].sort((a, b) =>
    familyRank(a.family) - familyRank(b.family)
    || (a.family < b.family ? -1 : a.family > b.family ? 1 : 0)
    || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return { headings, calls, chats, streams: ordered };
}

function wholeStreams(streams: readonly DayStream[], summaries: readonly ReadItemEntry[], room: number): ReadonlySet<DayStream> {
  const extra = streams.map((stream, at) => ({
    stream,
    extra: stream.members.reduce((sum, each) => sum + dayLineChars(each.entry), 0) - dayLineChars(summaries[at]!),
  }));
  extra.sort((a, b) => a.extra - b.extra);
  const whole = new Set<DayStream>();
  let left = room;
  for (const { stream, extra: more } of extra) {
    if (more > 0 && more > left) break;
    whole.add(stream);
    left -= more;
  }
  return whole;
}

function dayPageOf(
  day: string,
  entries: readonly DayEntryWithMedia[],
  budget: number,
  ctx: ReadCtx,
): { readonly digests: readonly DayEntryWithMedia[]; readonly timeline: readonly DayEntryWithMedia[] } {
  const { env, lookup } = ctx;
  const dayOffset = offsetAt(dayBounds(day, env.clock).start_ms, env.presence, env.clock);
  const parts = partsOfDay(entries);

  const digestOf = (members: readonly DayEntryWithMedia[], family: V2Family, text: string, digest: ReadDigest, threadKey?: string): ReadItemEntry => {
    const lines = members.map((each) => each.entry);
    const { startMs, endMs } = spanOf(lines);
    const slugs = [...new Set(lines.map((entry) => entry.sourceSlug))];
    return {
      family,
      source: lines[0]?.source ?? `${family}:local:day`,
      sourceSlug: slugs.join(", "),
      day,
      startMs,
      endMs,
      dateOnly: false,
      localOffset: dayOffset,
      ...(threadKey === undefined ? {} : { threadKey, threadTitle: lines[0]?.threadTitle ?? threadKey }),
      text,
      digest,
    };
  };

  const callLines = [...parts.calls.entries()].map(([threadKey, members]) => {
    const head = members.reduce((held, each) => {
      const start = each.entry.startMs ?? Infinity;
      const heldStart = held.entry.startMs ?? Infinity;
      const longer = (each.entry.endMs ?? start) > (held.entry.endMs ?? heldStart);
      return start < heldStart || (start === heldStart && longer) ? each : held;
    });
    return digestOf(members, "callaudio", head.entry.text, { what: "call", count: members.length - 1 }, threadKey);
  }).sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0));

  const chatsByActivity = [...parts.chats.entries()].map(([threadKey, members]) => {
    const timed = members.filter((each) => each.entry.startMs !== null);
    return { threadKey, members, timed, startMs: spanOf(timed.map((each) => each.entry)).startMs };
  }).sort((a, b) => b.timed.length - a.timed.length || (a.startMs ?? Infinity) - (b.startMs ?? Infinity));
  const shown = chatsByActivity.length > DAY_CHAT_LINES ? chatsByActivity.slice(0, DAY_CHAT_LINES - 1) : chatsByActivity;
  const chatLines = shown.map(({ threadKey, members, timed }) => {
    const title = timed.length === 0
      ? members[0]!.entry.text
      : lookup.threadByKey(threadKey)?.title ?? timed[0]!.atom?.block?.title ?? "a chat";
    return digestOf(timed.length === 0 ? members : timed, "messages", title, { what: "chat", count: timed.length }, threadKey);
  });
  const rest = chatsByActivity.slice(shown.length);
  if (rest.length > 0) {
    chatLines.push(digestOf(rest.flatMap(({ members }) => members), "messages", "", { what: "more chats", count: rest.length, open: { families: ["messages"] } }));
  }

  const streamsOfFamily = new Map<string, number>();
  for (const stream of parts.streams) streamsOfFamily.set(stream.family, (streamsOfFamily.get(stream.family) ?? 0) + 1);
  const summaries = parts.streams.map((stream) => {
    const named = (FAMILIES as readonly string[]).includes(stream.family);
    const open: DigestOpen = {
      ...(named ? { families: [stream.family as V2Family] } : {}),
      ...(!named || streamsOfFamily.get(stream.family)! > 1 ? { sources: [stream.slug] } : {}),
    };
    return digestOf(stream.members, stream.family as V2Family, "", { what: "lines", count: stream.members.length, open });
  });

  const fixed = [...callLines, ...chatLines, ...parts.headings.map((each) => each.entry)];
  const room = budget - DAY_PAGE_HEAD_CHARS
    - fixed.reduce((sum, entry) => sum + dayLineChars(entry), 0)
    - summaries.reduce((sum, entry) => sum + dayLineChars(entry), 0);
  const whole = wholeStreams(parts.streams, summaries, room);

  const digestEntries = [...callLines, ...chatLines, ...summaries.filter((_, at) => !whole.has(parts.streams[at]!))];
  const digests = digestEntries.map((entry, at) => ({
    entry,
    key: { day, dated: true, ms: DIGEST_MS, id: `digest\u0000${String(at).padStart(4, "0")}` },
  }));
  const timeline = [...parts.headings, ...parts.streams.filter((stream) => whole.has(stream)).flatMap((stream) => stream.members)]
    .sort((a, b) => compareWindowKeys(a.key, b.key, false));
  return { digests, timeline };
}

function executeDayPage(
  req: ParsedReadRequest,
  time: TimeWindow,
  ctx: ReadCtx,
  cursorState: ReadCursorState | undefined,
): ReadResult {
  const { env } = ctx;
  const today = civilDay(env.nowMs, env.clock);
  const day = time.from_day ?? civilDay(time.from_ms ?? env.nowMs, env.clock);
  const held = env.listAvailableDays === undefined || env.listAvailableDays(day, day).includes(day);
  const loaded = held
    ? loadWindowDayEntries(day, today, time, ctx, {
        familySet: null,
        sourceSet: null,
        skipAsk: excludesAsk(env, undefined),
        peopleSets: null,
        peopleIds: null,
        peopleMode: req.people_mode,
        stretches: null,
        order: req.order,
        collectMedia: false,
        headings: true,
      })
    : { entries: [], isScheduled: day > today, outsideAccess: false, screenCut: false };
  const resumed = cursorState?.kind === "window_items" ? cursorState : undefined;
  const budget = resumed?.window?.day_page?.budget ?? req.max_chars;
  const windowCtx: WindowCursorContext = { ...buildWindowCursorContext(req, time), day_page: { budget } };
  const { digests, timeline } = dayPageOf(day, loaded.entries, budget, ctx);

  const feed = new PageFeed(req.max_chars);
  const items: ReadItemEntry[] = [];
  const rows: JsonObject[] = [];
  let firstKey: WindowKey | undefined;
  let lastKey: WindowKey | undefined;
  let nextCursorState: ReadCursorState | undefined;
  for (const each of [...digests, ...timeline]) {
    if (resumed !== undefined && compareWindowKeys(each.key, resumed.key, false) <= 0) continue;
    if (feed.full) {
      if (lastKey !== undefined) nextCursorState = windowCursor(lastKey, windowCtx);
      break;
    }
    items.push(each.entry);
    rows.push({ key: each.key, resume: "after", imageOffset: 0 });
    feed.addChars(dayLineChars(each.entry));
    firstKey ??= each.key;
    lastKey = each.key;
  }

  return {
    view: "items",
    targetKind: "window",
    ...(loaded.isScheduled ? { scheduled: true } : {}),
    time,
    items,
    paging: {
      grow: "forward",
      rows,
      ...(firstKey === undefined ? {} : { next: windowCursor(firstKey, windowCtx) }),
    },
    images: [],
    omittedImages: 0,
    ...(nextCursorState === undefined ? {} : { nextCursorState }),
    outsideAccess: loaded.outsideAccess,
  };
}

function executeWindowRead(
  req: ParsedReadRequest,
  time: TimeWindow,
  ctx: ReadCtx,
  cursorState: ReadCursorState | undefined,
): ReadResult {
  if (isDayPage(req, time, cursorState)) return executeDayPage(req, time, ctx, cursorState);
  const { env, lookup } = ctx;
  const today = civilDay(env.nowMs, env.clock);
  const fromDay = time.from_day ?? (time.from_ms !== null ? civilDay(time.from_ms, env.clock) : today);
  const toDay = time.to_day ?? (time.to_ms !== null ? civilDay(time.to_ms, env.clock) : today);

  const daysList: string[] = [];
  if (env.listAvailableDays !== undefined) {
    daysList.push(...env.listAvailableDays(fromDay, toDay));
  } else {
    for (let d = fromDay; d <= toDay; d = addDays(d, 1)) daysList.push(d);
  }
  const calendarDayCount = (() => {
    let n = 0;
    for (let d = fromDay; d <= toDay && n <= 1000; d = addDays(d, 1)) n++;
    return n;
  })();

  const familySet = req.families === undefined ? null : new Set<string>(req.families);
  const sourceSet = req.sources === undefined ? null : new Set(req.sources.map((s) => s.toLowerCase()));
  const skipAsk = excludesAsk(env, req.sources);

  let peopleSets: ReadonlySet<string>[] | null = null;
  let peopleIds: string[] | null = null;
  if (req.people !== undefined && req.people.length > 0) {
    peopleSets = [];
    peopleIds = [];
    for (const raw of req.people) {
      const p = lookup.person(raw, "people");
      peopleIds.push(p.entity.entity_id);
      peopleSets.push(p.canonicalHandles);
    }
  }

  let stretches: { readonly clock: readonly TimeStretch[]; readonly date: readonly TimeStretch[] } | null = null;
  if (req.place !== undefined && env.presence !== undefined) {
    const resolved = lookup.place(req.place, "place");
    if (resolved.areaIds !== undefined) {
      stretches = placeStretches(env.presence, { in: resolved.areaIds, out: [] }, env.clock);
    } else {
      const terms = resolved.kind === "geography" ? resolved.terms : placeTermsOf(resolved.entity.name);
      const kept = placesKept(env.presence.areas, terms);
      stretches = placeStretches(env.presence, areasKept(env.presence.areas, kept), env.clock);
    }
  }

  const freshness = time.source === "last" ? computeFreshness(req, ctx) : undefined;
  const windowCtx = buildWindowCursorContext(req, time);
  const filterOpts = {
    familySet,
    sourceSet,
    skipAsk,
    peopleSets,
    peopleIds,
    peopleMode: req.people_mode,
    stretches,
    order: req.order,
  };

  if (req.view === "summary") {
    const sumCursor = cursorState?.kind === "summary_page" ? cursorState : undefined;
    const useWeekly = sumCursor?.weekly ?? (calendarDayCount > SUMMARY_DAILY_MAX_DAYS);
    const resumeFromDay = sumCursor?.nextFromDay ?? fromDay;
    const scopedDays = daysList.filter((d) => d >= resumeFromDay && d <= toDay).sort();
    let outsideAccess = false;
    let anyScheduled = false;
    const feed = new PageFeed(req.max_chars);
    const rows: JsonObject[] = [];
    let nextCursorState: ReadCursorState | undefined;
    const summaryCursor = (nextFromDay: string, weekly: boolean): ReadCursorState => ({
      kind: "summary_page",
      nextFromDay,
      toDay,
      weekly,
      window: windowCtx,
    });
    const summaryPaging = (weekly: boolean): ReadPaging => ({
      grow: "forward",
      rows,
      ...(rows.length === 0 ? {} : { next: summaryCursor(fromDay, weekly) }),
    });

    if (useWeekly) {
      const homeCity = (() => {
        if (env.presence === undefined) return null;
        const counts = new Map<string, number>();
        for (const [, areaId] of env.presence.placed) {
          const area = env.presence.area(areaId);
          if (area?.city != null) counts.set(area.city, (counts.get(area.city) ?? 0) + 1);
        }
        let best: string | null = null;
        let bestN = 0;
        for (const [city, n] of counts) {
          if (n > bestN) {
            best = city;
            bestN = n;
          }
        }
        return best;
      })();

      const weekGroups = new Map<string, string[]>();
      for (const d of scopedDays) {
        const wk = isoWeekOfDay(d);
        const arr = weekGroups.get(wk) ?? [];
        arr.push(d);
        weekGroups.set(wk, arr);
      }
      const orderedWeeks = [...weekGroups.entries()].sort(([a], [b]) => a.localeCompare(b));
      const weekSummaries: ReadWeekSummary[] = [];

      for (let wIdx = 0; wIdx < orderedWeeks.length; wIdx++) {
        const [wk, weekDays] = orderedWeeks[wIdx]!;
        const weekFrom = weekDays[0]!;
        const weekTo = weekDays.at(-1)!;
        const weekItems: ReadItemEntry[] = [];
        let weekScheduled = false;

        for (const d of weekDays) {
          const loaded = loadWindowDayEntries(d, today, time, ctx, {
            ...filterOpts,
            collectMedia: false,
          });
          if (loaded.screenCut) refused("TOO_BROAD", READ_TOO_BROAD);
          if (loaded.outsideAccess) outsideAccess = true;
          if (loaded.isScheduled) {
            weekScheduled = true;
            anyScheduled = true;
          }
          for (const item of loaded.entries) weekItems.push(item.entry);
        }

        const familyCounts: Record<string, number> = {};
        for (const item of weekItems) {
          familyCounts[item.family] = (familyCounts[item.family] ?? 0) + 1;
        }
        const placesMap = new Map<string, { label: string; fromDay: string; toDay: string; away: boolean }>();
        if (env.presence !== undefined) {
          for (const d of weekDays) {
            for (const { area } of env.presence.placedOn(d)) {
              const label = area.place !== null && area.city !== null && area.city !== homeCity
                ? `${area.city} · ${area.place}`
                : (area.city ?? area.place ?? area.country);
              if (label === "") continue;
              const away = homeCity !== null && area.city !== null && area.city !== homeCity;
              const prev = placesMap.get(label);
              if (prev === undefined) {
                placesMap.set(label, { label, fromDay: d, toDay: d, away });
              } else {
                if (d < prev.fromDay) prev.fromDay = d;
                if (d > prev.toDay) prev.toDay = d;
                if (away) prev.away = true;
              }
            }
          }
        }
        const highlights = weekItems.filter((i) => i.family === "physical" || i.family === "calendar" || i.family === "money" || i.family === "calls").slice(0, 6);

        if (feed.full) {
          nextCursorState = summaryCursor(weekFrom, true);
          break;
        }
        for (const place of placesMap.values()) feed.add(place.label);
        for (const highlight of highlights) feed.add(highlight.text);
        rows.push({ nextFromDay: addDays(weekTo, 1) });
        weekSummaries.push({
          week: wk,
          fromDay: weekFrom,
          toDay: weekTo,
          scheduled: weekScheduled,
          places: [...placesMap.values()],
          highlights,
          familyCounts,
        });
      }

      return {
        view: "summary",
        targetKind: "window",
        ...(anyScheduled ? { scheduled: true } : {}),
        time,
        ...(freshness === undefined ? {} : { freshness }),
        weekSummaries,
        paging: summaryPaging(true),
        images: [],
        omittedImages: 0,
        ...(nextCursorState === undefined ? {} : { nextCursorState }),
        outsideAccess,
      };
    }

    const daySummaries: ReadDaySummary[] = [];
    const perDayBudget = Math.max(250, Math.floor(req.max_chars / Math.max(1, scopedDays.length)));
    for (let dIdx = 0; dIdx < scopedDays.length; dIdx++) {
      const day = scopedDays[dIdx]!;
      const loaded = loadWindowDayEntries(day, today, time, ctx, {
        ...filterOpts,
        collectMedia: false,
      });
      if (loaded.screenCut) refused("TOO_BROAD", READ_TOO_BROAD);
      if (loaded.outsideAccess) outsideAccess = true;
      if (loaded.isScheduled) anyScheduled = true;
      if (loaded.entries.length === 0) continue;

      if (feed.full) {
        nextCursorState = summaryCursor(day, false);
        break;
      }

      const grouped = new Map<string, ReadItemEntry[]>();
      for (const { entry } of loaded.entries) {
        const cat = summaryCategoryOf(entry.family);
        const list = grouped.get(cat) ?? [];
        list.push(entry);
        grouped.set(cat, list);
      }

      const bullets: Record<string, string[]> = {};
      const also: string[] = [];
      const itemRefs: ReadItemEntry[] = [];
      let dayChars = 64;

      for (const cat of SUMMARY_CATEGORY_ORDER) {
        const catItems = grouped.get(cat);
        if (catItems === undefined || catItems.length === 0) continue;
        const lines: string[] = [];
        let foldedCount = 0;
        for (const ci of catItems) {
          const snippet = ci.text.length > 140 ? `${ci.text.slice(0, 137)}…` : ci.text;
          const addCost = snippet.length + (lines.length === 0 ? cat.length + 8 : 4);
          if (dayChars + addCost <= perDayBudget || lines.length === 0) {
            lines.push(snippet);
            itemRefs.push(ci);
            dayChars += addCost;
          } else {
            foldedCount += 1;
          }
        }
        if (lines.length > 0) bullets[cat] = lines;
        if (foldedCount > 0) {
          const alsoStr = `${cat}: +${foldedCount} more`;
          also.push(alsoStr);
          dayChars += alsoStr.length + 4;
        }
      }

      for (const ref of itemRefs) feed.add(ref.text.length > 140 ? ref.text.slice(0, 140) : ref.text);
      rows.push({ nextFromDay: addDays(day, 1) });

      const headingPlace = dayHeadingPlace(day, env.presence);
      daySummaries.push({
        day,
        offset: offsetAt(dayBounds(day, env.clock).start_ms, env.presence, env.clock),
        ...(headingPlace === undefined ? {} : { place: headingPlace }),
        scheduled: loaded.isScheduled,
        bullets,
        also,
        itemRefs,
      });
    }

    return {
      view: "summary",
      targetKind: "window",
      ...(anyScheduled ? { scheduled: true } : {}),
      time,
      ...(freshness === undefined ? {} : { freshness }),
      daySummaries,
      paging: summaryPaging(false),
      images: [],
      omittedImages: 0,
      ...(nextCursorState === undefined ? {} : { nextCursorState }),
      outsideAccess,
    };
  }

  const descending = req.order === "newest";
  const orderedDays = descending ? [...daysList].sort().reverse() : [...daysList].sort();
  const winCursor = cursorState?.kind === "window_items" ? cursorState : undefined;
  const imgCursor = cursorState?.kind === "images_page" ? cursorState : undefined;

  if (imgCursor !== undefined) {
    const allRefs: PendingImageRef[] = [];
    let outsideAccess = false;
    let anyScheduled = false;
    for (const day of orderedDays) {
      const loaded = loadWindowDayEntries(day, today, time, ctx, {
        ...filterOpts,
        collectMedia: true,
      });
      if (loaded.screenCut) refused("TOO_BROAD", READ_TOO_BROAD);
      if (loaded.outsideAccess) outsideAccess = true;
      if (loaded.isScheduled) anyScheduled = true;
      for (const item of loaded.entries) {
        if (item.imageRecord !== undefined) {
          allRefs.push(...listRecordBlobRefs(env, item.imageRecord, undefined));
        }
      }
    }
    const sliced = loadBlobImagesSlice(env, allRefs, imgCursor.imageOffset, req.max_images);
    const nextCursorState: ReadCursorState | undefined = sliced.omittedImages > 0
      ? {
          kind: "images_page",
          imageOffset: sliced.nextOffset,
          omittedImages: sliced.omittedImages,
          window: windowCtx,
        }
      : undefined;
    return {
      view: "items",
      targetKind: "window",
      ...(anyScheduled ? { scheduled: true } : {}),
      time,
      ...(freshness === undefined ? {} : { freshness }),
      items: [],
      images: sliced.images,
      omittedImages: sliced.omittedImages,
      ...(nextCursorState === undefined ? {} : { nextCursorState }),
      outsideAccess,
    };
  }

  const feed = new PageFeed(req.max_chars);
  const pageItems: ReadItemEntry[] = [];
  const rows: JsonObject[] = [];
  const pageImages: V2ReadImage[] = [];
  let omittedImages = 0;
  let outsideAccess = false;
  let anyScheduled = false;
  let nextCursorState: ReadCursorState | undefined;
  let firstKey: WindowKey | undefined;
  let lastKey: WindowKey | undefined;

  let startDayIdx = 0;
  if (winCursor !== undefined) {
    const found = orderedDays.findIndex((d) => (descending ? d <= winCursor.key.day : d >= winCursor.key.day));
    startDayIdx = found >= 0 ? found : orderedDays.length;
  }
  const isUnread = (key: WindowKey): boolean => {
    if (winCursor === undefined) return true;
    const order = compareWindowKeys(key, winCursor.key, descending);
    return winCursor.resume === "images" ? order >= 0 : order > 0;
  };

  dayLoop: for (let dIdx = startDayIdx; dIdx < orderedDays.length; dIdx++) {
    const day = orderedDays[dIdx]!;
    const loaded = loadWindowDayEntries(day, today, time, ctx, {
      ...filterOpts,
      collectMedia: true,
    });
    if (loaded.screenCut) {
      if (lastKey === undefined) refused("TOO_BROAD", READ_TOO_BROAD);
      nextCursorState = windowCursor(lastKey, windowCtx);
      break;
    }
    if (loaded.outsideAccess) outsideAccess = true;
    if (loaded.isScheduled) anyScheduled = true;

    for (const item of loaded.entries) {
      if (!isUnread(item.key)) continue;
      if (feed.full) {
        if (lastKey !== undefined) nextCursorState = windowCursor(lastKey, windowCtx);
        break dayLoop;
      }

      if (item.imageRecord !== undefined) {
        const refs = listRecordBlobRefs(env, item.imageRecord, undefined);
        const startImgOffset = winCursor?.resume === "images" && compareWindowKeys(item.key, winCursor.key, descending) === 0
          ? winCursor.imageOffset
          : 0;
        if (refs.length > startImgOffset) {
          const imgRoom = req.max_images - pageImages.length;
          if (imgRoom <= 0 && lastKey !== undefined) {
            nextCursorState = windowCursor(lastKey, windowCtx);
            break dayLoop;
          }
          if (imgRoom > 0) {
            const imgSlice = loadBlobImagesSlice(env, refs, startImgOffset, imgRoom);
            pageImages.push(...imgSlice.images.map((image) => ({ ...image, row: pageItems.length })));
            if (imgSlice.omittedImages > 0) {
              pageItems.push(item.entry);
              rows.push({ key: item.key, resume: "after", imageOffset: 0 });
              firstKey ??= item.key;
              omittedImages = imgSlice.omittedImages;
              nextCursorState = { kind: "window_items", key: item.key, resume: "images", imageOffset: imgSlice.nextOffset, window: windowCtx };
              break dayLoop;
            }
          }
        }
      }

      pageItems.push(item.entry);
      rows.push({ key: item.key, resume: "after", imageOffset: 0 });
      feed.add(item.entry.text);
      firstKey ??= item.key;
      lastKey = item.key;
    }
  }

  return {
    view: "items",
    targetKind: "window",
    ...(anyScheduled ? { scheduled: true } : {}),
    time,
    ...(freshness === undefined ? {} : { freshness }),
    items: pageItems,
    paging: {
      grow: "forward",
      rows,
      ...(firstKey === undefined ? {} : { next: windowCursor(firstKey, windowCtx) }),
    },
    images: pageImages,
    omittedImages,
    ...(nextCursorState === undefined ? {} : { nextCursorState }),
    outsideAccess,
  };
}

function indexDayInputs(env: ReadEnv, day: string, cache: Map<string, string | null>): string | null | "work_out" {
  const cached = cache.get(day);
  if (cached !== undefined) return cached;
  if (env.work.out || env.work.left < 1) return "work_out";
  const stmt = env.index.db.prepare(READ_INDEX_DAY_INPUTS_SQL);
  const row = env.work.point<{ inputs: string }>(stmt, [day]);
  const val = row !== undefined && row.inputs !== "" ? row.inputs : null;
  cache.set(day, val);
  return val;
}

function daysSpanOf(startMs: number | null, endMs: number | null, fallbackMs: number, clock: DaySettings): string[] {
  const s = startMs ?? fallbackMs;
  const e = endMs ?? s;
  const first = civilDay(s, clock);
  const last = civilDay(Math.max(s, e > s ? e - 1 : e), clock);
  const out: string[] = [];
  for (let d = first; d <= last && out.length < 32; d = addDays(d, 1)) out.push(d);
  return out;
}

function matchingFamiliesForRecord(
  sourceRow: SourceRow | undefined,
  kind: string,
  families: readonly Family[] | undefined,
): { readonly evidenceFamilies: readonly Family[]; readonly statementFed: ReadonlySet<string> } {
  if (families === undefined || sourceRow === undefined) {
    return { evidenceFamilies: [], statementFed: new Set() };
  }
  const evidenceFamilies: Family[] = [];
  const statementFed = new Set<string>();
  const textInputs = searchInputs(families);

  for (const fam of families) {
    const readsEvidence = fam.inputs.some(
      (inp) => inp.role === "evidence" && inp.kinds.includes(kind) && selects(inp.sources, sourceRow),
    );
    if (readsEvidence) evidenceFamilies.push(fam);
  }
  for (const fam of families) {
    if (fam.text === undefined) continue;
    const matchedText = textInputs.some(
      (inp) => inp.kinds.includes(kind) && selects(inp.sources, sourceRow),
    );
    if (matchedText && fam.inputs.some((inp) => inp.kinds.includes(kind) && selects(inp.sources, sourceRow))) {
      statementFed.add(fam.name);
    }
  }
  return { evidenceFamilies, statementFed };
}

function transcriptStateOf(
  view: OpenView,
  family: string,
  item: string | undefined,
  toldPrompts: readonly string[] | undefined,
): "pending" | "none" | undefined {
  if (item === undefined || !TOLD_FAMILIES.has(family)) return undefined;
  const prompts = toldPrompts ?? [];
  const asks = view.tables.asks.ofItem(family, item);
  const promptNames = new Set<string>([...prompts, ...asks.map((a) => a.prompt)]);

  let hasPending = false;
  let hasNone = false;
  for (const prompt of promptNames) {
    const enr = view.enrichment(family, item, prompt);
    if (enr !== undefined) {
      if (enr.state === "done") return undefined;
      if (enr.state === "refused" || enr.state === "given-up") hasNone = true;
    }
  }
  for (const ask of asks) {
    if (ask.state === "pending") hasPending = true;
    else if (ask.state === "given-up") hasNone = true;
  }
  if (hasPending) return "pending";
  if (hasNone) return "none";
  return undefined;
}

function areDaysPrinted(
  env: ReadEnv,
  view: OpenView,
  days: readonly string[],
  dayInputsCache: Map<string, string | null>,
  isReadyPrint: (printRow: NonNullable<ReturnType<OpenView["tables"]["prints"]["of"]>>) => boolean,
  allowUnprintedDay?: (day: string) => boolean,
): "ready" | "not_ready" | "work_out" {
  for (const d of days) {
    const idxInputs = indexDayInputs(env, d, dayInputsCache);
    if (idxInputs === "work_out") return "work_out";
    if (idxInputs === null) {
      if (allowUnprintedDay?.(d) === true) continue;
      return "not_ready";
    }
    const printRow = view.tables.prints.of(d, idxInputs);
    if (printRow === undefined || !isReadyPrint(printRow)) return "not_ready";
  }
  return "ready";
}

function collectArrivedUnitLines(
  ctx: ReadCtx,
  locs: readonly { readonly slot: number; readonly item_idx: number }[],
  opts: {
    readonly today: string;
    readonly isFirst: boolean;
    readonly acceptUnit?: (unit: SearchUnitRow) => boolean;
    readonly buildLine: (
      unit: SearchUnitRow,
      slice: UnitItemSlice,
      loc: { readonly slot: number; readonly item_idx: number },
    ) => { readonly dedupKey: string; readonly line: ArrivedLine };
    readonly addRenderedLine: (dedupKey: string, line: ArrivedLine, isFirst: boolean) => boolean;
  },
): "budget_out" | { readonly emitted: boolean; readonly sealedAny: boolean } {
  const { env, gate } = ctx;
  let emitted = false;
  let sealedAny = false;
  for (const loc of locs) {
    if (env.work.out || env.work.left < 1) return "budget_out";
    const unit = env.index.pointUnit(loc.slot, env.work);
    if (unit === undefined) continue;
    if (opts.acceptUnit !== undefined && !opts.acceptUnit(unit)) continue;
    let slices: UnitItemSlice[] = [];
    try {
      slices = JSON.parse(unit.items_json) as UnitItemSlice[];
    } catch {
      continue;
    }
    const slice = slices[loc.item_idx];
    if (slice === undefined) continue;
    if (isSliceSealed(gate, unit, slice, unit.thread_key)) {
      sealedAny = true;
      continue;
    }
    const { dedupKey, line } = opts.buildLine(unit, slice, loc);
    if (!opts.addRenderedLine(dedupKey, line, opts.isFirst)) return "budget_out";
    emitted = true;
  }
  return { emitted, sealedAny };
}

function executeArrivedRead(
  req: ParsedReadRequest,
  ctx: ReadCtx,
  markToken: string | undefined,
): ReadResult {
  const { env, gate, slugOf } = ctx;
  if (env.view === undefined) {
    v2Error("NOT_NOW", "arrived read requires an open home.db view");
  }
  const view = env.view;
  const top = view.tables.arrivals.top();
  const today = civilDay(env.nowMs, env.clock);

  let reset: string | undefined;
  let prevS = 0;
  let prevT = env.nowMs;
  let prevFloors: Readonly<Record<string, number>> = {};
  let effectiveFamilies = req.families;
  let effectiveSources = req.sources;
  let walkAfterN = 0;

  if (markToken !== undefined) {
    let decoded: ArrivalMarkPayload | null = null;
    try {
      decoded = decodeArrivalMark(markToken);
    } catch {
      decoded = null;
    }
    let valid = false;
    if (decoded !== null) {
      effectiveFamilies = effectiveFamilies ?? (decoded.filter?.families as readonly V2Family[] | undefined);
      effectiveSources = effectiveSources ?? decoded.filter?.sources;
      const ageOk = env.nowMs - decoded.t <= ARRIVED_MAX_MS;
      let anchorOk = false;
      if (decoded.s === 0) {
        anchorOk = decoded.t <= env.nowMs + 60_000;
      } else {
        const atRow = view.tables.arrivals.at(decoded.s);
        if (atRow !== undefined) {
          anchorOk = atRow.at_ms === decoded.t;
        } else {
          anchorOk = decoded.s <= top;
        }
      }
      if (!ageOk) {
        reset = "mark is older than 24h; reset to last 24h (may repeat earlier items)";
      } else if (!anchorOk) {
        reset = "mark did not match this home; reset to last 24h (may repeat earlier items)";
      } else {
        valid = true;
        prevS = decoded.s;
        prevT = decoded.t;
        prevFloors = decoded.f;
        const floorValues = Object.values(prevFloors);
        const minFloor = floorValues.length > 0 ? Math.min(...floorValues) : Number.POSITIVE_INFINITY;
        walkAfterN = Math.min(prevS, minFloor - 1);
      }
    } else {
      reset = "invalid mark token; reset to last 24h (may repeat earlier items)";
    }

    if (!valid) {
      const startN = view.tables.arrivals.startOf(env.nowMs - ARRIVED_MAX_MS);
      walkAfterN = startN;
      prevS = startN;
      prevT = startN > 0 ? (view.tables.arrivals.at(startN)?.at_ms ?? env.nowMs) : env.nowMs;
      prevFloors = {};
    }
  } else {
    const durationMs = req.target.kind === "arrived" ? req.target.duration_ms : ARRIVED_MAX_MS;
    const startN = view.tables.arrivals.startOf(env.nowMs - durationMs);
    walkAfterN = startN;
    prevS = startN;
    prevT = startN > 0 ? (view.tables.arrivals.at(startN)?.at_ms ?? env.nowMs) : env.nowMs;
  }

  const familyFilter = effectiveFamilies === undefined ? null : new Set<string>(effectiveFamilies);
  const sourceFilter = effectiveSources === undefined ? null : new Set(effectiveSources.map((s) => s.toLowerCase()));
  const skipAsk = excludesAsk(env, effectiveSources);

  const sourcesById = new Map<string, SourceRow>(view.tables.sources.list().map((s) => [s.id, s]));
  const familyByName = new Map<string, Family>((env.families ?? []).map((f) => [f.name, f]));
  const dayInputsCache = new Map<string, string | null>();
  const asideCache = new Map<string, boolean>();

  const isDayAside = (day: string): boolean => {
    const cached = asideCache.get(day);
    if (cached !== undefined) return cached;
    const dirty = view.tables.dirty.between(day, day);
    const aside = dirty.some((d) => d.day === day && d.aside);
    asideCache.set(day, aside);
    return aside;
  };

  const heldFloors: Record<string, number> = {};
  const alsoMap = new Map<string, { product: string; n: number; fromMs: number | null; toMs: number | null }>();
  const linesMap = new Map<string, { line: ArrivedLine; isNew: boolean }>();
  const lineOrder: string[] = [];

  let outsideAccess = false;
  let moreWaiting = false;
  let charsUsed = ARRIVED_OVERHEAD_CHARS;
  let lastCompletedN = walkAfterN;
  let lastCompletedAtMs = prevT;

  const addAlso = (product: string, eventMs: number | null): boolean => {
    const existing = alsoMap.get(product);
    if (existing === undefined) {
      if (alsoMap.size >= ARRIVED_MAX_ALSO) return false;
      if ((alsoMap.size > 0 || lineOrder.length > 0) && charsUsed + ARRIVED_ALSO_ENTRY_CHARS > req.max_chars) {
        return false;
      }
      alsoMap.set(product, { product, n: 1, fromMs: eventMs, toMs: eventMs });
      charsUsed += ARRIVED_ALSO_ENTRY_CHARS;
      return true;
    }
    existing.n += 1;
    if (eventMs !== null) {
      if (existing.fromMs === null || eventMs < existing.fromMs) existing.fromMs = eventMs;
      if (existing.toMs === null || eventMs > existing.toMs) existing.toMs = eventMs;
    }
    return true;
  };

  const addRenderedLine = (dedupKey: string, line: ArrivedLine, isFirst: boolean): boolean => {
    const existing = linesMap.get(dedupKey);
    if (existing !== undefined) {
      const delta = Math.max(0, line.text.length - existing.line.text.length);
      if (delta > 0 && lineOrder.length > 1 && charsUsed + delta > req.max_chars) {
        return false;
      }
      linesMap.set(dedupKey, { line, isNew: existing.isNew || isFirst });
      charsUsed += delta;
      return true;
    }
    const cost = ARRIVED_LINE_OVERHEAD_CHARS + line.text.length;
    if (lineOrder.length >= ARRIVED_MAX_LINES || (lineOrder.length > 0 && charsUsed + cost > req.max_chars)) {
      return false;
    }
    linesMap.set(dedupKey, { line, isNew: isFirst });
    lineOrder.push(dedupKey);
    charsUsed += cost;
    return true;
  };

  const snapshotRowState = () => ({
    lineCount: lineOrder.length,
    charsUsed,
    heldFloors: { ...heldFloors },
    lines: new Map(linesMap),
    also: new Map([...alsoMap.entries()].map(([k, v]) => [k, { ...v }])),
  });

  const restoreRowState = (snap: ReturnType<typeof snapshotRowState>) => {
    lineOrder.length = snap.lineCount;
    charsUsed = snap.charsUsed;
    for (const k of Object.keys(heldFloors)) delete heldFloors[k];
    Object.assign(heldFloors, snap.heldFloors);
    linesMap.clear();
    for (const [k, v] of snap.lines) linesMap.set(k, v);
    alsoMap.clear();
    for (const [k, v] of snap.also) alsoMap.set(k, v);
  };

  const completeRow = (rowN: number, rowAtMs: number): void => {
    lastCompletedN = rowN;
    lastCompletedAtMs = rowAtMs;
  };

  let cursorN = walkAfterN;
  outer: for (;;) {
    if (env.work.out || env.work.left < 2) {
      moreWaiting = true;
      break;
    }
    const page = view.tables.arrivals.after(cursorN, ARRIVED_PAGE_SIZE);
    if (page.length === 0) break;

    for (const row of page) {
      if (env.work.out || env.work.left < 2) {
        moreWaiting = true;
        break outer;
      }
      cursorN = row.n;
      const snap = snapshotRowState();

      if (row.seq !== null) {
        const stmt = view.statementAt(row.seq);
        if (stmt === undefined) {
          completeRow(row.n, row.at_ms);
          continue;
        }
        const head: Head | undefined = view.head(stmt);
        if (head === undefined || head.version === GONE) {
          completeRow(row.n, row.at_ms);
          continue;
        }

        const product = slugOf(stmt.source);
        if (skipAsk && isAskSource(stmt.source, slugOf)) {
          completeRow(row.n, row.at_ms);
          continue;
        }
        if (sourceFilter !== null && !sourceFilter.has(product.toLowerCase()) && !sourceFilter.has(stmt.source.toLowerCase())) {
          completeRow(row.n, row.at_ms);
          continue;
        }

        const srcRow = sourcesById.get(stmt.source);
        const { evidenceFamilies, statementFed } = matchingFamiliesForRecord(srcRow, stmt.kind, env.families);
        const targetFamilies = evidenceFamilies.filter((f) => familyFilter === null || familyFilter.has(f.name));
        if (familyFilter !== null && targetFamilies.length === 0) {
          completeRow(row.n, row.at_ms);
          continue;
        }

        const relevantFamilies = row.n <= prevS
          ? targetFamilies.filter((f) => prevFloors[f.name] !== undefined && prevFloors[f.name]! <= row.n)
          : targetFamilies;
        if (row.n <= prevS && relevantFamilies.length === 0) {
          completeRow(row.n, row.at_ms);
          continue;
        }

        const isScreenRecord = stmt.kind === "frame" || stmt.kind === "ax" || product === "mac-screen";
        const eventMs = head.end_ms ?? head.start_ms;
        if (gate.isNarrowed) {
          let allowed: boolean;
          if (isScreenRecord) {
            const machine = stmt.source.split(":")[1] ?? stmt.source;
            allowed = gate.allowsScreen(machine, head.start_ms ?? row.at_ms, true);
          } else {
            allowed = gateAllowsAtom(gate, stmt, [accountOf(stmt.source)], head.start_ms ?? row.at_ms);
          }
          if (!allowed) {
            outsideAccess = true;
            completeRow(row.n, row.at_ms);
            continue;
          }
        }

        if (eventMs !== null && row.at_ms - eventMs > DAY_MS) {
          if (!addAlso(product, head.start_ms ?? eventMs)) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          completeRow(row.n, row.at_ms);
          continue;
        }

        if (relevantFamilies.length === 0) {
          if (!addAlso(product, head.start_ms ?? eventMs)) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          completeRow(row.n, row.at_ms);
          continue;
        }

        const affectedDays = daysSpanOf(head.start_ms, head.end_ms, row.at_ms, env.clock);
        const nonAsideDays = affectedDays.filter((d) => !isDayAside(d));

        if (nonAsideDays.length === 0) {
          if (!addAlso(product, head.start_ms ?? eventMs)) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          completeRow(row.n, row.at_ms);
          continue;
        }

        let anyFamilyReady = false;
        let allFamiliesReady = true;
        const readyFamilyNames: string[] = [];

        for (const fam of relevantFamilies) {
          if (heldFloors[fam.name] !== undefined) {
            allFamiliesReady = false;
            continue;
          }
          let ready = false;
          if (statementFed.has(fam.name)) {
            ready = env.index.seq >= row.seq;
          } else {
            const printed = areDaysPrinted(
              env,
              view,
              nonAsideDays,
              dayInputsCache,
              (printRow) => (printRow.seqs[fam.name] ?? -1) >= row.seq!,
              fam.name === "calendar" ? (d) => d > today && env.index.seq >= row.seq! : undefined,
            );
            if (printed === "work_out") {
              restoreRowState(snap);
              moreWaiting = true;
              break outer;
            }
            ready = printed === "ready";
          }

          if (ready) {
            anyFamilyReady = true;
            readyFamilyNames.push(fam.name);
          } else {
            allFamiliesReady = false;
            if (env.nowMs - row.at_ms >= DAY_MS) {
              if (!addAlso(product, head.start_ms ?? eventMs)) {
                restoreRowState(snap);
                moreWaiting = true;
                break outer;
              }
            } else {
              heldFloors[fam.name] = Math.min(heldFloors[fam.name] ?? Number.POSITIVE_INFINITY, row.n);
            }
          }
        }

        if (anyFamilyReady) {
          if (env.work.out || env.work.left < 2) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          const hist = view.history(stmt);
          const isFirst = hist.length <= 1 || hist[0]?.seq === row.seq;
          const locs = env.index.lookupRecord(stmt, env.work, 10);
          const collected = collectArrivedUnitLines(ctx, locs, {
            today,
            isFirst,
            acceptUnit: (unit) => readyFamilyNames.includes(unit.family),
            buildLine: (unit, slice, loc) => {
              const famObj = familyByName.get(unit.family);
              const transcript = transcriptStateOf(view, unit.family, slice.item, famObj?.told);
              const lineDay = slice.day ?? unit.day;
              return {
                dedupKey: `rec:${unit.family}:${stmt.source}\0${stmt.kind}\0${stmt.key}`,
                line: {
                  family: unit.family as V2Family,
                  source: stmt.source,
                  product,
                  day: lineDay,
                  atMs: slice.start_ms ?? head.start_ms,
                  text: slice.text,
                  record: { source: stmt.source, kind: stmt.kind, key: stmt.key },
                  ...(slice.item === undefined ? {} : { item: slice.item }),
                  slot: loc.slot,
                  itemIdx: loc.item_idx,
                  ...(lineDay > today ? { scheduled: true } : {}),
                  ...(transcript === undefined ? {} : { transcript }),
                },
              };
            },
            addRenderedLine,
          });
          if (collected === "budget_out") {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          if (!collected.emitted && !collected.sealedAny && allFamiliesReady) {
            if (!addAlso(product, head.start_ms ?? eventMs)) {
              restoreRowState(snap);
              moreWaiting = true;
              break outer;
            }
          }
        }

        completeRow(row.n, row.at_ms);
      } else {
        const famName = row.family;
        const itemKey = row.item;
        if (familyFilter !== null && !familyFilter.has(famName)) {
          completeRow(row.n, row.at_ms);
          continue;
        }
        if (row.n <= prevS && (prevFloors[famName] === undefined || prevFloors[famName]! > row.n)) {
          completeRow(row.n, row.at_ms);
          continue;
        }
        if (heldFloors[famName] !== undefined) {
          completeRow(row.n, row.at_ms);
          continue;
        }
        if (env.work.out || env.work.left < 3) {
          restoreRowState(snap);
          moreWaiting = true;
          break outer;
        }

        const locs = env.index.lookupToldItem(famName, itemKey, env.work, 10);
        const asks = view.tables.asks.ofItem(famName, itemKey);
        const unitId = asks[0]?.unit;
        const ext = unitId !== undefined ? view.extract(famName, unitId) : undefined;
        let extractDays: string[];
        if (ext !== undefined && ext.days.length > 0) {
          extractDays = ext.days;
        } else {
          extractDays = [];
          for (const l of locs) {
            if (env.work.out || env.work.left < 1) {
              restoreRowState(snap);
              moreWaiting = true;
              break outer;
            }
            const d = env.index.pointUnit(l.slot, env.work)?.day;
            if (d !== undefined) extractDays.push(d);
          }
        }

        if (extractDays.length === 0 && locs.length === 0) {
          completeRow(row.n, row.at_ms);
          continue;
        }

        let firstUnit: SearchUnitRow | undefined;
        if (locs.length > 0) {
          if (env.work.out || env.work.left < 1) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          firstUnit = env.index.pointUnit(locs[0]!.slot, env.work);
        }
        const source = firstUnit?.source ?? `${famName}:local:told`;
        const product = slugOf(source);
        if (sourceFilter !== null && !sourceFilter.has(product.toLowerCase()) && !sourceFilter.has(source.toLowerCase())) {
          completeRow(row.n, row.at_ms);
          continue;
        }

        const eventMs = ext?.end_ms ?? ext?.start_ms ?? firstUnit?.end_ms ?? firstUnit?.start_ms ?? null;
        if (gate.isNarrowed) {
          if (!gate.allowsAccounts(firstUnit === undefined ? [] : accountsRestedOn(firstUnit), eventMs, true)) {
            outsideAccess = true;
            completeRow(row.n, row.at_ms);
            continue;
          }
        }

        if (eventMs !== null && row.at_ms - eventMs > DAY_MS) {
          if (!addAlso(product, eventMs)) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          completeRow(row.n, row.at_ms);
          continue;
        }

        const nonAsideDays = [...new Set(extractDays)].filter((d) => !isDayAside(d));
        if (nonAsideDays.length === 0) {
          if (!addAlso(product, eventMs)) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
          completeRow(row.n, row.at_ms);
          continue;
        }

        const printed = areDaysPrinted(env, view, nonAsideDays, dayInputsCache, (printRow) => printRow.n >= row.n);
        if (printed === "work_out") {
          restoreRowState(snap);
          moreWaiting = true;
          break outer;
        }

        if (printed !== "ready") {
          if (env.nowMs - row.at_ms >= DAY_MS) {
            if (!addAlso(product, eventMs)) {
              restoreRowState(snap);
              moreWaiting = true;
              break outer;
            }
          } else {
            heldFloors[famName] = Math.min(heldFloors[famName] ?? Number.POSITIVE_INFINITY, row.n);
          }
          completeRow(row.n, row.at_ms);
          continue;
        }

        const famObj = familyByName.get(famName);
        const transcript = transcriptStateOf(view, famName, itemKey, famObj?.told);
        const collected = collectArrivedUnitLines(ctx, locs, {
          today,
          isFirst: false,
          buildLine: (unit, slice, loc) => {
            const lineDay = slice.day ?? unit.day;
            return {
              dedupKey: slice.record !== undefined
                ? `rec:${famName}:${slice.record.source}\0${slice.record.kind}\0${slice.record.key}`
                : `item:${famName}:${itemKey}`,
              line: {
                family: famName as V2Family,
                source: slice.record?.source ?? unit.source,
                product,
                day: lineDay,
                atMs: slice.start_ms ?? eventMs,
                text: slice.text,
                ...(slice.record === undefined ? {} : { record: slice.record }),
                item: itemKey,
                slot: loc.slot,
                itemIdx: loc.item_idx,
                ...(lineDay > today ? { scheduled: true } : {}),
                ...(transcript === undefined ? {} : { transcript }),
              },
            };
          },
          addRenderedLine,
        });
        if (collected === "budget_out") {
          restoreRowState(snap);
          moreWaiting = true;
          break outer;
        }
        if (!collected.emitted && !collected.sealedAny) {
          if (!addAlso(product, eventMs)) {
            restoreRowState(snap);
            moreWaiting = true;
            break outer;
          }
        }

        completeRow(row.n, row.at_ms);
      }
    }

    if (page.length < ARRIVED_PAGE_SIZE) break;
  }

  if (moreWaiting && lastCompletedN < prevS) {
    for (const [famName, oldFloor] of Object.entries(prevFloors)) {
      if (oldFloor <= prevS && heldFloors[famName] === undefined) {
        heldFloors[famName] = Math.max(oldFloor, lastCompletedN + 1);
      }
    }
  }

  const newS = Math.max(prevS, lastCompletedN);
  const newT = lastCompletedN > prevS ? lastCompletedAtMs : prevT;

  const lines: ArrivedLine[] = [];
  const changed: ArrivedLine[] = [];
  for (const key of lineOrder) {
    const entry = linesMap.get(key)!;
    if (entry.isNew) lines.push(entry.line);
    else changed.push(entry.line);
  }
  const also = [...alsoMap.values()].sort((a, b) => b.n - a.n || a.product.localeCompare(b.product));

  const hasFilter = (effectiveFamilies !== undefined && effectiveFamilies.length > 0)
    || (effectiveSources !== undefined && effectiveSources.length > 0);
  const nextMark = encodeArrivalMark({
    s: newS,
    t: newT,
    f: heldFloors,
    ...(hasFilter
      ? {
          filter: {
            ...(effectiveFamilies === undefined ? {} : { families: effectiveFamilies }),
            ...(effectiveSources === undefined ? {} : { sources: effectiveSources }),
          },
        }
      : {}),
  });

  return {
    view: "items",
    targetKind: "arrived",
    arrived: {
      lines,
      changed,
      also,
      asOfMs: env.nowMs,
      mark: nextMark,
      moreWaiting,
      outsideAccess,
      ...(reset === undefined ? {} : { reset }),
    },
    images: [],
    omittedImages: 0,
    outsideAccess,
  };
}

function mergeWindowCursorReq(req: ParsedReadRequest, ctx: WindowCursorContext | undefined, forcedView: ReadView): ParsedReadRequest {
  if (ctx === undefined) {
    return { ...req, view: forcedView, view_explicit: true };
  }
  return {
    ...req,
    view: forcedView,
    view_explicit: true,
    ...(req.order === undefined && ctx.order !== undefined ? { order: ctx.order } : {}),
    ...(req.families === undefined && ctx.families !== undefined ? { families: ctx.families } : {}),
    ...(req.sources === undefined && ctx.sources !== undefined ? { sources: ctx.sources } : {}),
    ...(req.people === undefined && ctx.people !== undefined ? { people: ctx.people } : {}),
    ...(ctx.people_mode !== undefined && req.people === undefined ? { people_mode: ctx.people_mode } : {}),
    ...(req.place === undefined && ctx.place !== undefined ? { place: ctx.place } : {}),
  };
}

export function executeRead(
  req: ParsedReadRequest,
  env: ReadEnv,
  cursorState?: ReadCursorState,
): ReadResult {
  const ctx = openReadCtx(env);
  const { lookup, slugOf } = ctx;

  if (req.target.kind === "arrived") {
    return executeArrivedRead(req, ctx, req.cursor?.kind === "mark" ? req.cursor.raw : undefined);
  }

  if (req.target.kind === "cursor" && req.target.cursor.kind === "mark") {
    return executeArrivedRead(req, ctx, req.target.cursor.raw);
  }

  if (cursorState !== undefined) {
    if (cursorState.kind === "thread_page") {
      let threadKey = cursorState.threadKey;
      let time: TimeWindow | undefined = cursorState.time;
      if (req.target.kind === "thread") {
        time = req.target.time ?? time;
        const resolved = resolveTargetFromLookup(req.target.thread, lookup, slugOf);
        if (resolved?.kind === "episode") {
          v2Error("INVALID_ARGUMENT", `cursor belongs to thread ${cursorState.threadKey}, not episode ${resolved.episodeId}`, { field: "cursor" });
        }
        let resolvedKey: string | undefined;
        if (resolved?.kind === "thread") {
          resolvedKey = resolved.threadKey;
        } else if (resolved === undefined) {
          const thr = lookup.thread(req.target.thread, "thread");
          if (thr.kind === "screen") {
            v2Error("INVALID_ARGUMENT", `cursor belongs to thread ${cursorState.threadKey}, not episode ${thr.episodeId}`, { field: "cursor" });
          }
          resolvedKey = thr.threadKey;
        }
        if (resolvedKey !== undefined && resolvedKey !== cursorState.threadKey) {
          v2Error("INVALID_ARGUMENT", `cursor belongs to thread ${cursorState.threadKey}, not ${resolvedKey}`, { field: "cursor" });
        }
        if (resolvedKey !== undefined) threadKey = resolvedKey;
      }
      return executeThreadRead(req, threadKey, time, ctx, cursorState);
    }
    if (cursorState.kind === "episode_page") {
      if (req.target.kind === "thread") {
        const resolved = resolveTargetFromLookup(req.target.thread, lookup, slugOf);
        if (resolved?.kind === "episode" && resolved.episodeId !== cursorState.episodeId) {
          v2Error("INVALID_ARGUMENT", `cursor belongs to episode ${cursorState.episodeId}, not ${resolved.episodeId}`, { field: "cursor" });
        }
      }
      return executeEpisodeThreadRead(req, cursorState.episodeId, ctx, cursorState);
    }
    if (cursorState.kind === "full_slice") {
      const baseHandles = cursorState.pendingImageHandles ?? [cursorState.targetHandle];
      const seen = new Set(baseHandles);
      const handles = [...baseHandles];
      if (!seen.has(cursorState.targetHandle)) {
        seen.add(cursorState.targetHandle);
        handles.push(cursorState.targetHandle);
      }
      for (const h of cursorState.remainingHandles ?? []) {
        if (!seen.has(h)) {
          seen.add(h);
          handles.push(h);
        }
      }
      return executeIdsRead({ ...req, view: "full", view_explicit: true }, handles, ctx, cursorState);
    }
    if (cursorState.kind === "group_items") {
      const handles = [cursorState.handle, ...(cursorState.remainingHandles ?? [])];
      return executeIdsRead(req, handles, ctx, cursorState);
    }
    if (cursorState.kind === "summary_page") {
      const effReq = mergeWindowCursorReq(req, cursorState.window, "summary");
      const effTime = req.target.kind === "window" ? req.target.time : cursorState.window.time;
      return executeWindowRead(effReq, effTime, ctx, cursorState);
    }
    if (cursorState.kind === "window_items") {
      const effTime = req.target.kind === "window" ? req.target.time : cursorState.window?.time;
      if (effTime === undefined) {
        v2Error("CURSOR_EXPIRED", "cursor requires the saved read request context to continue");
      }
      const effReq = mergeWindowCursorReq(req, cursorState.window, "items");
      return executeWindowRead(effReq, effTime, ctx, cursorState);
    }
    if (cursorState.kind === "images_page") {
      if (req.target.kind === "ids" || cursorState.ids !== undefined || cursorState.targetHandle !== undefined) {
        const handles = cursorState.ids ?? (req.target.kind === "ids" ? req.target.ids : [cursorState.targetHandle!]);
        const effReq = cursorState.view === undefined
          ? req
          : { ...req, view: cursorState.view, view_explicit: true };
        return executeIdsRead(effReq, handles, ctx, cursorState);
      }
      const effTime = req.target.kind === "window" ? req.target.time : cursorState.window?.time;
      if (effTime === undefined) {
        v2Error("CURSOR_EXPIRED", "cursor requires the saved read request context to continue");
      }
      const effReq = mergeWindowCursorReq(req, cursorState.window, "items");
      return executeWindowRead(effReq, effTime, ctx, cursorState);
    }
  }

  if (req.target.kind === "cursor") {
    v2Error("CURSOR_EXPIRED", "cursor expired or was not found; re-run the original read");
  }

  if (req.target.kind === "ids") {
    return executeIdsRead(req, req.target.ids, ctx, cursorState);
  }

  if (req.target.kind === "thread") {
    const rawThread = req.target.thread;
    const resolvedTarget = resolveTargetFromLookup(rawThread, lookup, slugOf);
    if (resolvedTarget !== undefined) {
      if (resolvedTarget.kind === "episode") {
        return executeEpisodeThreadRead(req, resolvedTarget.episodeId, ctx, cursorState);
      }
      if (resolvedTarget.kind === "item") {
        if (resolvedTarget.threadKey === undefined || resolvedTarget.threadKey === null) {
          v2Error("INVALID_ARGUMENT", `${rawThread} is a standalone item with no thread; pass ids: [${JSON.stringify(rawThread)}] to read`, { field: "thread" });
        }
        if (req.view_explicit && (req.view === "items" || req.view === "summary")) {
          return executeThreadRead(req, resolvedTarget.threadKey, req.target.time, ctx, cursorState);
        }
        return executeIdsRead(req, [resolvedTarget.handle], ctx, cursorState);
      }
      if (resolvedTarget.kind === "thread") {
        return executeThreadRead(req, resolvedTarget.threadKey, req.target.time, ctx, cursorState);
      }
      v2Error("INVALID_ARGUMENT", `${rawThread} is a ${resolvedTarget.kind}, not a thread; pass ids: [${JSON.stringify(rawThread)}]`, { field: "thread" });
    }
    const resolved = lookup.thread(rawThread, "thread");
    if (resolved.kind === "screen") {
      return executeEpisodeThreadRead(req, resolved.episodeId, ctx, cursorState);
    }
    return executeThreadRead(req, resolved.threadKey, req.target.time, ctx, cursorState);
  }

  return executeWindowRead(req, req.target.time, ctx, cursorState);
}
