import { existsSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import {
  accountOf,
  addDays,
  civilDay,
  dayBounds,
  GONE,
  instantIn,
  MEDIA_HEAD,
  mediaTypeOf,
  offsetMinutes,
  type BlobStore,
  type DaySettings,
  type HomeFolder,
  type JsonObject,
  type OpenView,
  type RecordRef,
} from "@lifestreamprotocol/core";
import type { Connector } from "@lifestreamprotocol/connect";
import type { Family } from "@lifestreamprotocol/families";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import type { Access } from "@lifestreamprotocol/privacy";
import type { WithheldBy } from "../call.js";
import { dayFile } from "../derive.js";
import { readThreadByKey, threadEntityId, type EntityRecord } from "../directory.js";
import type { HomeFile } from "../home-file.js";
import { peopleJoined } from "../people.js";
import { fromBlob, openPictures, picturesDirOf, type Pictures } from "../pictures.js";
import { placesJoined } from "../places.js";
import { openPrepared, PEOPLE, PLACES, preparedDirOf, preparedFileOf, type PreparedRead } from "../prepared.js";
import { PRESENCE_META, presenceOver, type Presence, type PresenceAreaRow, type PresenceSource, type PresenceTables } from "../presence.js";
import { faceEngine } from "../programs.js";
import { busy, metaOf } from "../screen-index.js";
import { screenAccounts } from "../screen-reads.js";
import type { VectorScanner } from "../screen-vectors.js";
import type { Settings } from "../settings.js";
import { readsSource } from "../sources-read.js";
import { Work } from "../work.js";
import {
  COLLECTION_CATALOG,
  COLLECTIONS,
  FAMILIES,
  isV2Error,
  v2Error,
  type ParsedCountRequest,
  type ParsedReadRequest,
  type ParsedResolveRequest,
  type ParsedSearchRequest,
  type TimeWindow,
  type V2Collection,
  type V2Error,
  type V2Family,
} from "./contract.js";
import {
  defaultSourceSlug,
  executeCount,
  type CountCursorState,
  type CountEnv,
  type CountMetricValue,
  type CountResult,
} from "./count.js";
import {
  DraftCollector,
  isDraftToken,
  stripNullBytes,
  type SerializedReadImage,
  type SerializedV2Error,
  type V2CallerKind,
  type V2Draft,
  type V2DraftPage,
  type V2PageSide,
  type V2RowLedger,
  type V2ReaderPayload,
  type V2ReadWireData,
  type V2ToolName,
} from "./draft.js";
import { openV2Gate, type V2Gate, type V2SealInput } from "./gate.js";
import { encodeGroupRowRef, lineTargetKey } from "./handles.js";
import { accountsRestedOn, recordV2Hold, searchV2FileOf, type IndexV2Read } from "./index-db.js";
import { openV2Lookup, type V2Lookup } from "./lookup.js";
import {
  executeRead,
  type DayDocumentWithSchedule,
  type ReadCursorState,
  type ReadDigest,
  type ReadEnv,
  type ReadItemEntry,
  type ReadPaging,
  type ReadResult,
} from "./read.js";
import {
  formatDecimal,
  formatInteger,
  type V2CatalogData,
  type V2CatalogFamily,
  type V2CountData,
  type V2CountGroupRow,
  type V2CountItemRow,
  type V2CountTable,
  type V2CountTotalEntry,
  type V2ReadArrivedData,
  type V2ReadContextData,
  type V2ReadContextDay,
  type V2ReadContextItem,
  type V2ReadData,
  type V2ReadEntityData,
  type V2ReadFullData,
  type V2ReadFullRecord,
  type V2ReadGroupData,
  type V2ReadItemsData,
  type V2ReadSummaryBullet,
  type V2ReadSummaryData,
  type V2ReadSummaryDay,
  type V2ReadSummaryWeek,
  type V2ReadTimelineDay,
  type V2ReadTimelineDigest,
  type V2ReadTimelineEntry,
  type V2ResolveActivitySpan,
  type V2ResolveData,
  type V2ResolveInWindow,
  type V2ResolveMatch,
  type V2ResolveSection,
  type V2ResolveThreadSummary,
  type V2SearchData,
  type V2SearchHit,
} from "./render.js";
import {
  executeResolve,
  type ResolveCursorState,
  type ResolvedEntityMatch,
  type ResolveEnv,
  type ResolveResult,
} from "./resolve.js";
import { getEpisode, readScreenV2, screenV2FileOf } from "./screen-db.js";
import {
  executeSearch,
  type SearchCursorState,
  type SearchEnv,
  type SearchResult,
  type SemanticStatus,
} from "./search.js";

const READER_WORK_BUDGET = 120_000;
const DAY_JSON_RE = /^(\d{4}-\d{2}-\d{2})\.day\.json$/u;
const DAY_STR_RE = /^\d{4}-\d{2}-\d{2}$/u;
const SHA256_BLOB_RE = /^sha256:[0-9a-f]{64}$/u;
const DAY_FILE_DIRECT_STAT_MAX_DAYS = 400;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_SNIFF_BYTES = Math.max(32, MEDIA_HEAD);
const WEB_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
const CONVERTIBLE_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/heic", "image/avif", "image/tiff", "image/bmp"]);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const picturesCache = new Map<string, Pictures>();

export interface V2PreEmbedded {
  readonly vector: readonly number[] | null;
  readonly model: string | null;
  readonly embedMs: number;
  readonly embedCached: boolean;
  readonly semanticStatus: SemanticStatus;
}

export type V2SerializedSeal =
  | { readonly people: readonly string[]; readonly handles?: readonly string[] }
  | { readonly except: readonly string[]; readonly ownerId?: string };

export interface V2ReaderAsk {
  readonly tool: "catalog" | V2ToolName;
  readonly caller: V2CallerKind;
  readonly args?: unknown;
  readonly cursorState?: unknown;
  readonly resolvedHandles?: Readonly<Record<string, V2HandleEntry>>;
  readonly access?: Access;
  readonly sealed?: V2SerializedSeal;
  readonly preEmbedded?: V2PreEmbedded;
  readonly updating?: boolean;
}

export interface V2ReaderDeps {
  readonly folder: HomeFolder;
  readonly home: HomeFile;
  readonly blobs: BlobStore;
  readonly settings: () => Settings;
  readonly connectors: readonly Connector[];
  readonly families: readonly Family[];
  readonly machine: string;
  readonly nowMs: number;
  readonly readWaitMs?: number;
  readonly vectorScanner?: VectorScanner;
  readonly pictures?: Pictures;
  readonly presence?: Presence;
  readonly presenceSource?: PresenceSource;
}

interface ThreadInfo {
  readonly source?: string;
  readonly family?: "messages" | "callaudio" | "ai";
  readonly isGroup?: boolean;
}

export function serializeV2Error(err: V2Error): SerializedV2Error {
  return {
    code: err.code,
    status: err.status,
    message: err.message,
    ...(err.retryAfter === undefined ? {} : { retryAfter: err.retryAfter }),
    details: err.details,
  };
}

export function threadFamilyOf(family: string): "messages" | "callaudio" | "ai" {
  if (family === "callaudio") return "callaudio";
  if (family === "ai") return "ai";
  return "messages";
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

export function hhmmOf(ms: number | null | undefined, zone: string): string | undefined {
  if (ms === null || ms === undefined) return undefined;
  const formatted = instantIn(ms, zone);
  const t = formatted.indexOf("T");
  return t >= 0 ? formatted.slice(t + 1, t + 6) : undefined;
}

function weekdayOf(day: string): string {
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const d = Number(day.slice(8, 10));
  return WEEKDAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] ?? "";
}

function itemTargetKey(item: {
  readonly record?: RecordRef | null | undefined;
  readonly item?: string | null | undefined;
  readonly family: string;
  readonly slot?: number | undefined;
  readonly itemIdx?: number | undefined;
  readonly factId?: string | undefined;
  readonly unit?: string | undefined;
  readonly lineId?: string | undefined;
  readonly day?: string | undefined;
  readonly startMs?: number | null | undefined;
}): string {
  if (item.record !== undefined && item.record !== null) {
    return `record:${item.record.source}\0${item.record.kind}\0${item.record.key}`;
  }
  if (item.item !== undefined && item.item !== null) {
    return `item:${item.family}\0${item.item}`;
  }
  if (item.unit !== undefined && item.lineId !== undefined && item.day !== undefined) {
    return lineTargetKey({ family: item.family, day: item.day, unit: item.unit, startMs: item.startMs ?? null, lineId: item.lineId });
  }
  if (item.slot !== undefined) {
    return `unit:${item.slot}:${item.itemIdx ?? 0}`;
  }
  if (item.factId !== undefined) {
    return `fact:${item.factId}`;
  }
  return `item:${item.family}\0anon`;
}

export function formatMetricCell(metric: CountMetricValue | undefined, op: string, clock?: DaySettings, dateOnly = false): string {
  if (metric === undefined) return "—";
  if (metric.kind === "minor") {
    return metric.formatted ?? "—";
  }
  if (metric.kind === "time") {
    const dayStr = metric.day ?? (metric.ms !== null && clock !== undefined ? civilDay(metric.ms, clock) : null);
    if (dayStr === null) return "—";
    if (!dateOnly && metric.ms !== null && clock !== undefined) {
      const hhmm = hhmmOf(metric.ms, clock.zone);
      if (hhmm !== undefined) return `${dayStr} ${hhmm}`;
    }
    return dayStr;
  }
  if (metric.value === null) return "—";
  const num = Number(metric.value);
  if (Number.isInteger(num) && op !== "avg") return formatInteger(num);
  return formatDecimal(num, 2);
}

function scopeLabelOfTime(time: TimeWindow): string {
  if (time.source === "date" && time.from_day !== undefined) return time.from_day;
  if (time.source === "last" && time.duration_ms !== undefined) {
    const mins = Math.round(time.duration_ms / 60_000);
    if (mins % 1440 === 0) return `last ${mins / 1440}d`;
    if (mins % 60 === 0) return `last ${mins / 60}h`;
    return `last ${mins}m`;
  }
  if (time.source === "through_now") return "through now";
  if (time.source === "unbounded") return "all time";
  const left = time.from_day ?? (time.from_ms === null ? "…" : new Date(time.from_ms).toISOString().slice(0, 10));
  const right = time.to_day ?? (time.to_ms === null ? "…" : new Date(time.to_ms).toISOString().slice(0, 10));
  return `${left}..${right}`;
}

function formatFreshnessLine(freshness: NonNullable<ReadResult["freshness"]>, zone: string): string {
  const parts: string[] = [];
  if (freshness.syncedRecentCount > 0) {
    parts.push(`${freshness.syncedRecentCount} ${freshness.syncedRecentCount === 1 ? "source" : "sources"} synced ≤15m ago`);
  }
  if (freshness.lagging.length > 0) {
    const lagText = freshness.lagging.map((l) => {
      const synced = hhmmOf(l.lastSyncMs, zone) ?? "never";
      const lastItem = hhmmOf(l.lastItemMs, zone);
      return lastItem === undefined ? `${l.product} (synced ${synced})` : `${l.product} (synced ${synced}, last item ${lastItem})`;
    }).join(", ");
    parts.push(`lagging: ${lagText}`);
  }
  return parts.join("; ") || "no synced sources";
}

function momentOffsetAndPlace(
  startMs: number | null,
  day: string,
  dated: boolean,
  presence: Presence | undefined,
  clock: DaySettings,
): { readonly offset: string; readonly place?: string } {
  const refMs = startMs ?? dayBounds(day, clock).start_ms;
  const zone = (!dated && startMs !== null ? presence?.zoneAt(startMs) : undefined) ?? clock.zone;
  const offset = formatOffset(offsetMinutes(refMs, zone));
  if (presence === undefined) return { offset };
  if (!dated && startMs !== null) {
    const piece = presence.pieceAt(startMs);
    const areaId = piece === undefined ? null : piece.known ?? piece.guessed;
    const area = areaId === null ? undefined : presence.area(areaId);
    if (area !== undefined) {
      const primary = [area.place, area.city].filter((x): x is string => x !== null && x !== "").join(", ");
      const label = primary !== "" ? primary : (area.region ?? area.country ?? undefined);
      if (label !== undefined && label !== "") return { offset, place: label };
    }
    return { offset };
  }
  const placed = presence.placedOn(day);
  const cities: string[] = [];
  for (const { area } of placed) {
    const label = area.city ?? area.place ?? area.country;
    if (label !== null && label !== "" && !cities.includes(label)) cities.push(label);
  }
  if (cities.length > 0) return { offset, place: cities.slice(0, 2).join(" → ") };
  return { offset };
}

export function loadPresenceFromPlaces(
  places: PreparedRead | undefined,
  source?: PresenceSource,
): Presence | undefined {
  if (places === undefined) return undefined;
  const version = places.meta(PRESENCE_META);
  if (version === undefined) return undefined;
  const load = (): PresenceTables => {
    const areas = places.db.prepare("SELECT id, place, city, city_id, region, country, country_code, zone FROM area ORDER BY id").all() as PresenceAreaRow[];
    const piecesRaw = places.db.prepare("SELECT start_ms, end_ms, known, guessed, zone, accounts FROM presence ORDER BY start_ms").raw().all() as [number, number, number | null, number | null, string | null, string][];
    const placedRaw = places.db.prepare("SELECT day, area, guessed FROM placed ORDER BY day, area").raw().all() as [string, number, number][];
    return {
      version,
      areas,
      pieces: piecesRaw.map(([s, e, k, g, z, acc]) => [s, e, k, g, z, acc === "" ? [] : acc.split("\x1e")]),
      placed: placedRaw.map(([d, a, g]) => [d, a, g === 1]),
    };
  };
  try {
    return source !== undefined ? source.held(version, load) : presenceOver(load());
  } catch {
    return undefined;
  }
}

export function hasEntityDirTable(db: Database.Database | undefined): db is Database.Database {
  if (db === undefined) return false;
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entity_dir'").get();
  return row !== undefined;
}

function getPicturesFor(folder: HomeFolder, machine: string, injected?: Pictures): Pictures | undefined {
  if (injected !== undefined) return injected;
  if (!existsSync(faceEngine())) return undefined;
  const key = `${folder.root}\0${machine}`;
  let cached = picturesCache.get(key);
  if (cached === undefined) {
    cached = openPictures(picturesDirOf(folder, machine));
    picturesCache.set(key, cached);
  }
  return cached;
}

export function buildCatalogData(
  view: OpenView,
  indexV2: IndexV2Read | undefined,
  screenDb: Database.Database | undefined,
  families: readonly Family[],
  gate: V2Gate,
  clock: DaySettings,
  nowMs: number,
  caller: V2CallerKind,
  work: Work,
): { readonly data: V2CatalogData; readonly collections: readonly V2Collection[] } {
  const familySources = new Map<V2Family, Set<string>>();
  const familySpans = new Map<V2Family, { first: string; last: string }>();

  const addSource = (family: V2Family, source: string): void => {
    const slug = defaultSourceSlug(source).toLowerCase();
    if (caller === "chat" && slug === "ask") return;
    let set = familySources.get(family);
    if (set === undefined) {
      set = new Set<string>();
      familySources.set(family, set);
    }
    set.add(slug);
  };

  const addSpan = (family: V2Family, day: string): void => {
    const prev = familySpans.get(family);
    if (prev === undefined) {
      familySpans.set(family, { first: day, last: day });
    } else {
      if (day < prev.first) prev.first = day;
      if (day > prev.last) prev.last = day;
    }
  };

  const familySet = new Set<string>(FAMILIES);

  for (const row of view.sources()) {
    const acc = accountOf(row.id);
    if (gate.isNarrowed && !gate.allowsAccounts([acc], null, false)) continue;
    for (const fam of families) {
      if (!familySet.has(fam.name)) continue;
      if (readsSource(fam, row)) {
        addSource(fam.name as V2Family, row.id);
      }
    }
  }

  if (indexV2 !== undefined) {
    const boundLimit = !gate.isNarrowed ? 1 : 64;
    const minUnitStmt = indexV2.db.prepare(
      "SELECT day, source, accounts, start_ms, end_ms FROM search_units INDEXED BY search_units_family_day WHERE family = ? AND day >= ? ORDER BY day ASC, slot ASC LIMIT ?",
    );
    const maxUnitStmt = indexV2.db.prepare(
      "SELECT day, source, accounts, start_ms, end_ms FROM search_units INDEXED BY search_units_family_day WHERE family = ? AND day <= ? ORDER BY day DESC, slot DESC LIMIT ?",
    );
    const acceptUnitBound = (
      fam: V2Family,
      rows: readonly { day: string; source: string; accounts: string; start_ms: number | null; end_ms: number | null }[],
    ): void => {
      for (const row of rows) {
        if (gate.isNarrowed && !gate.allowsAccounts(accountsRestedOn(row), row.end_ms ?? row.start_ms, false)) continue;
        addSource(fam, row.source);
        if (row.day) addSpan(fam, row.day);
        break;
      }
    };
    for (const fam of FAMILIES) {
      acceptUnitBound(fam, work.walk<{ day: string; source: string; accounts: string; start_ms: number | null; end_ms: number | null }>(minUnitStmt, [fam, "0000-01-01"], boundLimit).rows);
      acceptUnitBound(fam, work.walk<{ day: string; source: string; accounts: string; start_ms: number | null; end_ms: number | null }>(maxUnitStmt, [fam, "9999-12-31"], boundLimit).rows);
    }

    const minFactStmt = indexV2.db.prepare(
      "SELECT day, source, accounts FROM day_total WHERE of = ? AND day >= ? ORDER BY day ASC LIMIT ?",
    );
    const maxFactStmt = indexV2.db.prepare(
      "SELECT day, source, accounts FROM day_total WHERE of = ? AND day <= ? ORDER BY day DESC LIMIT ?",
    );
    const acceptFactBound = (
      fam: V2Family,
      rows: readonly { day: string; source: string; accounts: string }[],
    ): void => {
      for (const row of rows) {
        if (gate.isNarrowed && !gate.allowsAccounts(accountsRestedOn(row), null, false)) continue;
        addSource(fam, row.source);
        if (row.day) addSpan(fam, row.day);
        break;
      }
    };
    for (const colName of COLLECTIONS) {
      const col = COLLECTION_CATALOG[colName];
      acceptFactBound(col.family, work.walk<{ day: string; source: string; accounts: string }>(minFactStmt, [colName, "0000-01-01"], boundLimit).rows);
      acceptFactBound(col.family, work.walk<{ day: string; source: string; accounts: string }>(maxFactStmt, [colName, "9999-12-31"], boundLimit).rows);
    }
  }

  let screenVectorsReady = false;
  if (screenDb !== undefined) {
    const wmStmt = screenDb.prepare("SELECT machine FROM screen_watermark WHERE machine >= ? ORDER BY machine ASC LIMIT ?");
    const minEpStmt = screenDb.prepare(
      "SELECT day, end_ms FROM screen_episode INDEXED BY screen_episode_machine_day WHERE machine = ? AND day >= ? ORDER BY day ASC, episode_id ASC LIMIT ?",
    );
    const maxEpStmt = screenDb.prepare(
      "SELECT day, end_ms FROM screen_episode INDEXED BY screen_episode_machine_day WHERE machine = ? AND day <= ? ORDER BY day DESC, episode_id DESC LIMIT ?",
    );
    const epLimit = !gate.isNarrowed ? 1 : 64;
    const { rows: wmRows } = work.walk<{ machine: string }>(wmStmt, [""], 100);
    for (const wm of wmRows) {
      if (gate.isNarrowed && !gate.allowsScreen(wm.machine, nowMs, false)) continue;
      const acceptEpBound = (rows: readonly { day: string; end_ms: number }[]): void => {
        for (const row of rows) {
          if (gate.isNarrowed && !gate.allowsScreen(wm.machine, row.end_ms, false)) continue;
          addSource("screen", `mac-screen:${wm.machine}`);
          if (row.day) addSpan("screen", row.day);
          break;
        }
      };
      acceptEpBound(work.walk<{ day: string; end_ms: number }>(minEpStmt, [wm.machine, "0000-01-01"], epLimit).rows);
      acceptEpBound(work.walk<{ day: string; end_ms: number }>(maxEpStmt, [wm.machine, "9999-12-31"], epLimit).rows);
    }
    screenVectorsReady = metaOf(screenDb, "meaning") === "true" && metaOf(screenDb, "vector_model") !== undefined;
  }

  const catalogFamilies: V2CatalogFamily[] = [];
  const accessibleFamilySet = new Set<V2Family>();
  for (const fam of FAMILIES) {
    const srcs = familySources.get(fam);
    const span = familySpans.get(fam);
    if ((srcs === undefined || srcs.size === 0) && span === undefined) continue;
    accessibleFamilySet.add(fam);
    catalogFamilies.push({
      family: fam,
      ...(span === undefined ? {} : { first_day: span.first, last_day: span.last }),
      sources: srcs === undefined ? [] : [...srcs].sort(),
      ...(fam === "screen" && screenVectorsReady ? { screen_vectors_ready: true } : {}),
    });
  }

  const collections = COLLECTIONS.filter((col) => accessibleFamilySet.has(COLLECTION_CATALOG[col].family));
  const data: V2CatalogData = {
    snapshot_day: civilDay(nowMs, clock),
    zone: clock.zone,
    day_starts: `${String(clock.day_start_hour).padStart(2, "0")}:00`,
    families: catalogFamilies,
  };
  return { data, collections };
}

function calendarDaySpan(fromDay: string, toDay: string): number {
  if (fromDay > toDay) return 0;
  const fromUtc = Date.UTC(Number(fromDay.slice(0, 4)), Number(fromDay.slice(5, 7)) - 1, Number(fromDay.slice(8, 10)));
  const toUtc = Date.UTC(Number(toDay.slice(0, 4)), Number(toDay.slice(5, 7)) - 1, Number(toDay.slice(8, 10)));
  return Math.floor((toUtc - fromUtc) / 86_400_000) + 1;
}

export function listAvailableDayFiles(folder: HomeFolder, fromDay: string, toDay: string): string[] {
  const span = calendarDaySpan(fromDay, toDay);
  if (span <= 0) return [];
  if (span <= DAY_FILE_DIRECT_STAT_MAX_DAYS) {
    const out: string[] = [];
    for (let d = fromDay; d <= toDay; d = addDays(d, 1)) {
      if (dayFile(folder, d, "json").stat() !== undefined) out.push(d);
    }
    return out;
  }
  const daysDir = join(folder.root, "days");
  let names: string[];
  try {
    names = folder.names(daysDir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of names) {
    const match = DAY_JSON_RE.exec(name);
    if (match === null) continue;
    const day = match[1]!;
    if (day >= fromDay && day <= toDay) out.push(day);
  }
  out.sort();
  return out;
}

export function readDayDocument(folder: HomeFolder, day: string): DayDocumentWithSchedule | null {
  try {
    const buf = dayFile(folder, day, "json").read();
    if (buf === undefined) return null;
    return JSON.parse(buf.toString("utf8")) as DayDocumentWithSchedule;
  } catch {
    return null;
  }
}

export function toResolveDraft(input: {
  readonly req: ParsedResolveRequest;
  readonly res: ResolveResult;
  readonly clock: DaySettings;
  readonly threadInfo: (threadKey: string) => ThreadInfo;
  readonly counting?: true;
  readonly withheldBy?: WithheldBy;
  readonly withheldLeast?: boolean;
}): V2Draft<V2ResolveData> {
  const { req, res, clock, threadInfo, counting, withheldBy, withheldLeast } = input;
  const collector = new DraftCollector();
  const allMatches: ResolvedEntityMatch[] = [
    ...res.sections.flatMap((s) => s.matches),
    ...res.ids,
  ];

  const refEntity = (entity: EntityRecord, canonicalHandle?: "p0"): string => {
    const cleanName = stripNullBytes(entity.name);
    const cleanSubtitle = entity.subtitle === null ? undefined : stripNullBytes(entity.subtitle);
    if (entity.type === "place") {
      return collector.ref({
        kind: "place",
        placeId: entity.entity_id,
        title: cleanName,
        ...(cleanSubtitle === undefined ? {} : { subtitle: cleanSubtitle }),
      });
    }
    if (entity.type === "thread") {
      const threadKey = entity.entity_id.startsWith("thread:") ? entity.entity_id.slice("thread:".length) : entity.entity_id;
      const tm = threadInfo(threadKey);
      const family = tm.family ?? entity.thread?.kind ?? (entity.reach.callaudio !== undefined ? "callaudio" : entity.reach.ai !== undefined ? "ai" : "messages");
      const handleAcc = entity.handles.find((hd) => typeof hd.account === "string" && hd.account.includes(":"))?.account ?? undefined;
      const source = (tm.source !== undefined && tm.source.includes(":") ? tm.source : undefined)
        ?? handleAcc
        ?? tm.source
        ?? entity.thread?.source_slug
        ?? defaultSourceSlug(threadKey);
      const isGroup = tm.isGroup ?? entity.thread?.is_group;
      return collector.ref({
        kind: "thread",
        targetKey: entity.entity_id,
        threadKey,
        title: cleanName,
        family,
        source,
        ...(isGroup === undefined ? {} : { isGroup }),
        auditDay: null,
      });
    }
    const isSelf = entity.is_self || canonicalHandle === "p0";
    return collector.ref({
      kind: "person",
      entityId: entity.entity_id,
      title: cleanName,
      role: entity.type,
      ...(cleanSubtitle === undefined ? {} : { subtitle: cleanSubtitle }),
      ...(isSelf ? { isSelf: true, preferZero: true } : {}),
      contactHandleIds: entity.handles.map((hd) => hd.id),
    });
  };

  for (const m of allMatches) {
    refEntity(m.entity, m.canonicalHandle);
  }

  const inWindowOf = (m: ResolvedEntityMatch): V2ResolveInWindow | undefined => {
    if (m.window === undefined || res.window === undefined) return undefined;
    const lastDay = Object.values(m.entity.reach).reduce<string | undefined>((last, [, , day]) => (day !== "" && (last === undefined || day > last) ? day : last), undefined);
    const { fromDay, toDay } = res.window;
    const span = fromDay === toDay ? fromDay : `${fromDay}..${toDay}`;
    if (m.window === "uncounted") return { span, counts: [], uncounted: true };
    return {
      span,
      counts: m.window.counts.map((each) => ({ label: stripNullBytes(each.label), count: each.count, ...(each.more ? { more: true } : {}) })),
      ...(lastDay === undefined ? {} : { last_day: lastDay }),
      ...(m.window.partial ? { partial: true } : {}),
    };
  };

  const mapMatch = (m: ResolvedEntityMatch): V2ResolveMatch => {
    const entity = m.entity;
    const inWindow = inWindowOf(m);
    const handle = refEntity(entity, m.canonicalHandle);
    const cleanName = stripNullBytes(entity.name);
    const cleanSubtitle = entity.subtitle === null ? undefined : stripNullBytes(entity.subtitle);
    if (entity.type === "place") {
      const stays = entity.reach.stays;
      return {
        type: "place",
        handle,
        name: cleanName,
        ...(cleanSubtitle === undefined ? {} : { subtitle: cleanSubtitle }),
        ...(stays === undefined ? {} : { stays: stays[0], first_day: stays[1], last_day: stays[2] }),
      };
    }
    if (entity.type === "thread") {
      const reachEntry = Object.values(entity.reach)[0];
      const threadKey = entity.entity_id.startsWith("thread:") ? entity.entity_id.slice("thread:".length) : entity.entity_id;
      const tm = threadInfo(threadKey);
      const source = stripNullBytes(entity.thread?.source_slug ?? defaultSourceSlug(tm.source ?? entity.entity_id));
      const isGroup = tm.isGroup ?? entity.thread?.is_group === true;
      return {
        type: "thread",
        handle,
        title: cleanName,
        source,
        ...(isGroup ? { is_group: true } : {}),
        count: reachEntry?.[0] ?? 0,
        ...(reachEntry === undefined ? {} : { first_day: reachEntry[1], last_day: reachEntry[2] }),
        ...(inWindow === undefined ? {} : { in_window: inWindow }),
      };
    }
    const activity: V2ResolveActivitySpan[] = Object.entries(entity.reach).map(([label, [count, first_day, last_day]]) => ({
      label: stripNullBytes(label),
      count,
      first_day,
      last_day,
    }));
    const mapThreads = (list: typeof m.threads.messages): V2ResolveThreadSummary[] =>
      list.map((t) => {
        const tm = threadInfo(t.thread_key);
        const sourceForMeta = (tm.source !== undefined && tm.source.includes(":") ? tm.source : undefined)
          ?? entity.handles.find((hd) => typeof hd.account === "string" && hd.account.startsWith(`${t.source_slug}:`))?.account
          ?? t.source_slug;
        const cleanTitle = stripNullBytes(t.title);
        const tHandle = collector.ref({
          kind: "thread",
          targetKey: threadEntityId(t.thread_key),
          threadKey: t.thread_key,
          title: cleanTitle,
          family: t.kind,
          source: sourceForMeta,
          isGroup: t.is_group,
          auditDay: null,
        });
        return {
          handle: tHandle,
          title: cleanTitle,
          source: stripNullBytes(t.source_slug),
          ...(t.is_group ? { is_group: true } : {}),
          count: t.msg_count,
          ...(t.last_ms > 0 ? { last_day: civilDay(t.last_ms, clock) } : {}),
        };
      });
    const contactHandles = entity.handles.map((h) => stripNullBytes(h.value)).filter((v) => v !== "");
    const threads = mapThreads(m.threads.messages);
    const callTranscripts = mapThreads(m.threads.callaudio);
    const aiThreads = mapThreads(m.threads.ai);
    return {
      type: "person",
      handle,
      name: cleanName,
      role: entity.type,
      ...(cleanSubtitle === undefined ? {} : { subtitle: cleanSubtitle }),
      ...(contactHandles.length === 0 ? {} : { contact_handles: contactHandles }),
      ...(activity.length === 0 ? {} : { activity }),
      ...(inWindow === undefined ? {} : { in_window: inWindow }),
      ...(threads.length === 0 ? {} : { threads, total_threads: m.threads.messagesTotal }),
      ...(callTranscripts.length === 0 ? {} : { call_transcripts: callTranscripts }),
      ...(aiThreads.length === 0 ? {} : { ai_threads: aiThreads }),
    };
  };

  const sections: V2ResolveSection[] = [
    ...res.sections.map((s): V2ResolveSection => ({
      label: stripNullBytes(s.query),
      kind: "query",
      matches: s.matches.map(mapMatch),
      ...(s.totalAvailable > s.matches.length ? { total: s.totalAvailable } : {}),
    })),
    ...res.ids.map((m, idx): V2ResolveSection => ({
      label: stripNullBytes(req.ids?.[idx] ?? m.entity.name),
      kind: "id",
      matches: [mapMatch(m)],
    })),
  ];

  const nextCursor = res.nextCursor === undefined
    ? null
    : collector.cursor({ tool: "resolve", state: res.nextCursor as unknown as JsonObject });

  const isIdsOnly = (req.queries === undefined || req.queries.length === 0) && req.ids !== undefined && req.ids.length > 0;
  const data: V2ResolveData = {
    mode: isIdsOnly ? "ids" : "queries",
    count: isIdsOnly ? req.ids!.length : (req.queries?.length ?? 0),
    total_matches: res.totalMatches,
    ...(res.updating === true ? { updating: true } : {}),
    next_cursor: nextCursor,
    ...(res.withheld ? { outside_access: true } : {}),
    sections,
  };

  return {
    tool: "resolve",
    data,
    refs: collector.refs,
    cursors: collector.cursors,
    ...(counting === true ? { counting: true as const } : {}),
    ...(withheldBy === undefined ? {} : { withheldBy }),
    ...(withheldLeast === undefined ? {} : { withheldLeast }),
  };
}

export function toSearchDraft(input: {
  readonly req: ParsedSearchRequest;
  readonly res: SearchResult;
  readonly clock: DaySettings;
  readonly nowMs: number;
  readonly presence?: Presence;
  readonly lookup: Pick<V2Lookup, "speakerLabel">;
  readonly threadInfo: (threadKey: string) => ThreadInfo;
  readonly photoBlob?: (record: RecordRef) => string | undefined;
  readonly indexRevision: string;
  readonly withheldBy?: WithheldBy;
  readonly withheldLeast?: boolean;
}): V2Draft<V2SearchData> {
  const { req, res, clock, nowMs, presence, lookup, threadInfo, photoBlob, indexRevision, withheldBy, withheldLeast } = input;
  const collector = new DraftCollector();
  const today = civilDay(nowMs, clock);
  const renderedHits: V2SearchHit[] = [];

  for (const hit of res.hits) {
    if (hit.kind === "thread") {
      const info = momentOffsetAndPlace(hit.items[0]?.startMs ?? null, hit.day, false, presence, clock);
      const tMeta = threadInfo(hit.threadKey);
      const cleanTitle = stripNullBytes(hit.title);
      const cHandle = collector.ref({
        kind: "thread",
        targetKey: threadEntityId(hit.threadKey),
        threadKey: hit.threadKey,
        title: cleanTitle,
        family: threadFamilyOf(hit.family),
        source: hit.source,
        ...(tMeta.isGroup === undefined ? {} : { isGroup: tMeta.isGroup }),
        opensDay: hit.day,
        auditDay: hit.day,
      });
      const mappedItems = hit.items.map((item) => {
        const tKey = itemTargetKey({
          record: item.slice.record,
          item: item.slice.item,
          family: hit.family,
          slot: item.slot,
          itemIdx: item.itemIdx,
        });
        const itemDay = item.slice.day ?? hit.day;
        const imageBlob = hit.family === "photos" && item.slice.record !== undefined ? photoBlob?.(item.slice.record) : undefined;
        const iHandle = collector.ref({
          kind: "item",
          targetKey: tKey,
          title: cleanTitle,
          family: hit.family,
          source: hit.source,
          ...(item.slice.unit === undefined ? {} : { unit: item.slice.unit }),
          ...(item.slice.record === undefined ? {} : { record: item.slice.record }),
          ...(item.slice.item === undefined ? {} : { item: item.slice.item }),
          day: itemDay,
          ...(item.startMs === null ? {} : { atMs: item.startMs }),
          ...(item.endMs === null ? {} : { endMs: item.endMs }),
          chatKey: hit.threadKey,
          ...(imageBlob === undefined ? {} : { imageBlob }),
          opensDay: itemDay,
        });
        const tStr = hhmmOf(item.startMs, clock.zone);
        const rawSpeaker = item.slice.sender?.[0];
        const resolvedSpeaker = rawSpeaker !== undefined && rawSpeaker.trim() !== ""
          ? (lookup.speakerLabel(rawSpeaker) ?? rawSpeaker)
          : rawSpeaker;
        const speaker = resolvedSpeaker === undefined ? undefined : stripNullBytes(resolvedSpeaker);
        return {
          handle: iHandle,
          ...(tStr === undefined ? {} : { time: tStr }),
          ...(speaker === undefined ? {} : { speaker }),
          text: stripNullBytes(item.snippet),
          full: item.full,
          total_chars: item.charLen,
        };
      });
      renderedHits.push({
        kind: "thread",
        handle: cHandle,
        title: cleanTitle,
        source: stripNullBytes(defaultSourceSlug(hit.source)),
        family: hit.family,
        day: hit.day,
        offset: info.offset,
        ...(info.place === undefined ? {} : { place: stripNullBytes(info.place) }),
        ...(hit.day > today ? { scheduled: true } : {}),
        items: mappedItems,
      });
    } else if (hit.kind === "item") {
      const info = momentOffsetAndPlace(hit.startMs, hit.day, hit.unit.dated === 1, presence, clock);
      const tKey = itemTargetKey({
        record: hit.slice?.record,
        item: hit.slice?.item,
        family: hit.family,
        slot: hit.slot,
        itemIdx: hit.itemIdx,
      });
      const imageBlob = hit.family === "photos" && hit.slice?.record !== undefined ? photoBlob?.(hit.slice.record) : undefined;
      const iHandle = collector.ref({
        kind: "item",
        targetKey: tKey,
        title: stripNullBytes(hit.title || hit.family),
        family: hit.family,
        source: hit.source,
        ...(hit.slice?.unit === undefined ? {} : { unit: hit.slice.unit }),
        ...(hit.slice?.record === undefined ? {} : { record: hit.slice.record }),
        ...(hit.slice?.item === undefined ? {} : { item: hit.slice.item }),
        day: hit.day,
        ...(hit.startMs === null ? {} : { atMs: hit.startMs }),
        ...(hit.endMs === null ? {} : { endMs: hit.endMs }),
        ...(hit.threadKey === null ? {} : { chatKey: hit.threadKey }),
        ...(imageBlob === undefined ? {} : { imageBlob }),
        opensDay: hit.day,
      });
      const tStr = hit.unit.dated === 1 ? undefined : hhmmOf(hit.startMs, clock.zone);
      const headerFields = hit.highlightedTitle !== "" ? [stripNullBytes(hit.highlightedTitle)] : undefined;
      renderedHits.push({
        kind: "item",
        handle: iHandle,
        family: hit.family,
        source: stripNullBytes(defaultSourceSlug(hit.source)),
        day: hit.day,
        ...(tStr === undefined ? {} : { time: tStr }),
        offset: info.offset,
        ...(info.place === undefined ? {} : { place: stripNullBytes(info.place) }),
        ...(hit.day > today ? { scheduled: true } : {}),
        ...(headerFields === undefined ? {} : { header_fields: headerFields }),
        text: stripNullBytes(hit.snippet),
        full: hit.full,
        total_chars: hit.charLen,
      });
    } else {
      const info = momentOffsetAndPlace(hit.episode.start_ms, hit.episode.day, false, presence, clock);
      const cleanTitle = stripNullBytes(hit.titles[0] ?? hit.episode.name);
      const cleanApp = stripNullBytes(hit.episode.app);
      const cleanMachine = stripNullBytes(hit.episode.machine);
      const wHandle = collector.ref({
        kind: "episode",
        episodeId: String(hit.episodeId),
        machine: cleanMachine,
        day: hit.episode.day,
        app: cleanApp,
        ...(hit.episode.site === "" ? {} : { site: stripNullBytes(hit.episode.site) }),
        title: cleanTitle,
        startMs: hit.episode.start_ms,
        endMs: hit.episode.end_ms,
        matchedAtMs: hit.matchedAtMs,
        auditStartMs: hit.episode.start_ms,
        opensDay: hit.episode.day,
      });
      const startStr = hhmmOf(hit.episode.start_ms, clock.zone) ?? "00:00";
      const endStr = hhmmOf(hit.episode.end_ms, clock.zone) ?? startStr;
      renderedHits.push({
        kind: "screen",
        handle: wHandle,
        app: cleanApp,
        title: cleanTitle,
        machine: cleanMachine,
        day: hit.episode.day,
        time_span: startStr === endStr ? startStr : `${startStr}–${endStr}`,
        offset: info.offset,
        ...(info.place === undefined ? {} : { place: stripNullBytes(info.place) }),
        lines: hit.snippetLines.map((l) => {
          const lt = hhmmOf(l.firstSeenMs, clock.zone);
          return { ...(lt === undefined ? {} : { time: lt }), text: stripNullBytes(l.text) };
        }),
      });
    }
  }

  const nextCursor = res.nextCursor === undefined
    ? null
    : collector.cursor({ tool: "search", state: res.nextCursor as unknown as JsonObject });

  const data: V2SearchData = {
    ...(req.query === undefined ? {} : { query: stripNullBytes(req.query) }),
    order: res.order,
    group_by: res.groupBy,
    matched_items: res.totalMatchedItems,
    ...(res.scope === undefined ? { scope_label: scopeLabelOfTime(req.time) } : { scope_label: stripNullBytes(res.scope) }),
    next_cursor: nextCursor,
    ...(res.scannedFrom === null ? {} : { scanned_from: res.scannedFrom }),
    ...(res.unscanned === undefined ? {} : { unscanned: res.unscanned }),
    ...(res.semanticStatus === "unavailable" ? { semantic_unavailable: true } : {}),
    ...(res.clampedLimit ? { clamped_limit: res.limit } : {}),
    ...(res.withheld ? { outside_access: true } : {}),
    hits: renderedHits,
  };

  return {
    tool: "search",
    data,
    refs: collector.refs,
    cursors: collector.cursors,
    indexRevision,
    ...(withheldBy === undefined ? {} : { withheldBy }),
    ...(withheldLeast === undefined ? {} : { withheldLeast }),
  };
}

export function toCountDraft(input: {
  readonly res: CountResult;
  readonly clock: DaySettings;
  readonly threadInfo: (threadKey: string) => ThreadInfo;
  readonly indexRevision: string;
  readonly withheldBy?: WithheldBy;
  readonly withheldLeast?: boolean;
}): V2Draft<V2CountData> {
  const { res, clock, threadInfo, indexRevision, withheldBy, withheldLeast } = input;
  const collector = new DraftCollector();
  const isDateOnlyCollection = res.collection === "days";
  const isTimeOp = res.measures.length === 0 && (res.op === "first" || res.op === "last");
  const primaryMeasure = res.measures[0];

  const totals: V2CountTotalEntry[] = res.totals.map((t, index) => {
    const rowRef = encodeGroupRowRef({ ...t.descriptor, n: t.n });
    const cleanPart = t.partitionValue === undefined ? undefined : stripNullBytes(t.partitionValue);
    const title = `${res.collection} total${cleanPart ? ` (${cleanPart})` : ""}`;
    const handle = collector.ref({
      kind: "group",
      rowRef,
      title,
      collection: t.descriptor.collection,
      ...(t.descriptor.sources === undefined ? {} : { sources: t.descriptor.sources }),
      ...(index === 0 ? { preferZero: true } : {}),
      auditDay: null,
    });
    const valStr = primaryMeasure !== undefined
      ? formatMetricCell(t.measures[primaryMeasure.name], primaryMeasure.op, clock, isDateOnlyCollection)
      : isTimeOp
        ? formatMetricCell(t.measures[res.op], res.op, clock, isDateOnlyCollection)
        : formatInteger(t.n);
    return {
      value: stripNullBytes(valStr),
      ...(cleanPart === undefined || cleanPart === "" ? {} : { partition: cleanPart }),
      facts: t.n,
      handle,
    };
  });

  let table: V2CountTable | undefined;
  if (res.mode === "streak" && res.streaks !== undefined) {
    table = {
      kind: "streak",
      rows: res.streaks.map((s) => {
        const rowRef = encodeGroupRowRef({ ...s.descriptor, n: s.facts });
        const handle = collector.ref({
          kind: "group",
          rowRef,
          title: `${res.collection} streak ${s.from_day}..${s.to_day}`,
          collection: s.descriptor.collection,
          ...(s.descriptor.sources === undefined ? {} : { sources: s.descriptor.sources }),
          auditDay: s.from_day,
        });
        return {
          from_day: s.from_day,
          to_day: s.to_day,
          days: s.days,
          top_place: stripNullBytes(s.top_place ?? "—"),
          handle,
        };
      }),
    };
  } else if (res.mode === "item" && res.items !== undefined) {
    const keyCols = Object.keys(COLLECTION_CATALOG[res.collection].keys);
    const measureCols = res.measures.map((m) => m.name);
    const fam = COLLECTION_CATALOG[res.collection].family;
    const itemRows: V2CountItemRow[] = res.items.map((item) => {
      const tKey = itemTargetKey({ record: item.record, item: item.item, family: fam, factId: item.fact_id });
      const handle = collector.ref({
        kind: "item",
        targetKey: tKey,
        title: `${res.collection} ${item.day}`,
        family: fam,
        source: item.source,
        unit: item.unit,
        ...(item.record === null ? {} : { record: item.record }),
        ...(item.item === null ? {} : { item: item.item }),
        day: item.day,
        atMs: item.time_ms,
        endMs: item.end_ms,
        opensDay: item.day,
      });
      return {
        day: item.day,
        time: item.date_only ? "all-day" : (hhmmOf(item.time_ms, clock.zone) ?? "00:00"),
        keys: keyCols.map((k) => stripNullBytes(item.keys[k] ?? "")),
        measures: res.measures.map((m) => stripNullBytes(formatMetricCell(item.measures[m.name], m.op, clock, item.date_only))),
        handle,
      };
    });
    table = { kind: "item", key_columns: keyCols, measure_columns: measureCols, rows: itemRows };
  } else if (res.mode === "grouped") {
    const hasPartition = res.rows.some((r) => r.partitionValue !== undefined && r.partitionValue !== "");
    const partCol = res.totals[0]?.partitionKey ?? "partition";
    const measureCols = isTimeOp
      ? [res.op]
      : res.measures.map((m) => (res.measures.length === 1 ? m.op : `${m.op}(${m.name})`));
    const columns = [
      ...res.group_by,
      ...(hasPartition ? [partCol] : []),
      "n",
      ...measureCols,
    ];
    const rows: V2CountGroupRow[] = res.rows.map((row) => {
      const rowRef = encodeGroupRowRef({ ...row.descriptor, n: row.n });
      const formattedKeys = row.keys.map((cell) => {
        const cleanLabel = stripNullBytes(cell.label);
        const cleanSub = cell.subtitle === undefined ? undefined : stripNullBytes(cell.subtitle);
        if (cell.entityKind === "person" && cell.entityId !== undefined) {
          const h = collector.ref({
            kind: "person",
            entityId: cell.entityId,
            title: cleanLabel,
            audit: false,
          });
          return `[${h}] ${cleanLabel}`;
        }
        if (cell.entityKind === "thread" && cell.entityId !== undefined) {
          const threadKey = cell.entityId.startsWith("thread:") ? cell.entityId.slice("thread:".length) : cell.entityId;
          const tm = threadInfo(threadKey);
          const source = tm.source ?? cell.subtitle ?? "messages";
          const family = tm.family ?? "messages";
          const h = collector.ref({
            kind: "thread",
            targetKey: cell.entityId,
            threadKey,
            title: cleanLabel,
            family,
            source,
            ...(tm.isGroup === undefined ? {} : { isGroup: tm.isGroup }),
            audit: false,
          });
          return cleanSub ? `[${h}] ${cleanLabel} (${cleanSub})` : `[${h}] ${cleanLabel}`;
        }
        if (cell.entityKind === "place" && cell.entityId !== undefined) {
          const h = collector.ref({
            kind: "place",
            placeId: cell.entityId,
            title: cleanLabel,
            audit: false,
          });
          return `[${h}] ${cleanLabel}`;
        }
        return cleanLabel;
      });
      const cleanPart = row.partitionValue === undefined ? undefined : stripNullBytes(row.partitionValue);
      const labelTitle = `${res.collection} ${row.keys.map((k) => `${k.dim}=${stripNullBytes(k.label)}`).join(", ")}${cleanPart ? ` (${cleanPart})` : ""}`;
      const handle = collector.ref({
        kind: "group",
        rowRef,
        title: labelTitle,
        collection: row.descriptor.collection,
        ...(row.descriptor.sources === undefined ? {} : { sources: row.descriptor.sources }),
        auditDay: null,
      });
      const metricCells = isTimeOp
        ? [stripNullBytes(formatMetricCell(row.measures[res.op], res.op, clock, isDateOnlyCollection))]
        : res.measures.map((m) => stripNullBytes(formatMetricCell(row.measures[m.name], m.op, clock, isDateOnlyCollection)));
      const cells = [
        ...formattedKeys,
        ...(hasPartition ? [cleanPart ?? ""] : []),
        formatInteger(row.n),
        ...metricCells,
      ];
      return { cells, handle };
    });
    table = { kind: "groups", columns, rows };
  }

  const opSpec = res.measures.length === 0
    ? (res.group_by.length > 0 ? `${res.op} by ${res.group_by.join(", ")}` : res.op)
    : `${res.measures.map((m) => `${m.op}(${m.name})`).join(", ")}${res.group_by.length > 0 ? ` by ${res.group_by.join(", ")}` : ""}`;

  const nextCursor = res.nextCursorState === undefined
    ? null
    : collector.cursor({ tool: "count", state: res.nextCursorState as unknown as JsonObject });

  const data: V2CountData = {
    collection: res.collection,
    op_spec: opSpec,
    scope_label: scopeLabelOfTime(res.time),
    matched_total: res.matchedFacts,
    ...(res.measures.length > 0 ? { matched_valued: res.valuedFacts, matched_missing: res.missingFacts } : {}),
    ...(totals.length === 0 ? {} : { totals }),
    ...(table === undefined ? {} : { table }),
    next_cursor: nextCursor,
    ...(res.remainingGroups > 0 ? { more_groups: res.remainingGroups } : {}),
    ...(res.outsideAccess ? { outside_access: true } : {}),
  };

  return {
    tool: "count",
    data,
    refs: collector.refs,
    cursors: collector.cursors,
    indexRevision,
    ...(withheldBy === undefined ? {} : { withheldBy }),
    ...(withheldLeast === undefined ? {} : { withheldLeast }),
  };
}

interface ReadDraftContext {
  readonly collector: DraftCollector;
  readonly clock: DaySettings;
  readonly today: string;
  readonly defaultMachine: string;
  readonly threadInfo: (threadKey: string) => ThreadInfo;
  readonly episodeMachine: (episodeId: number) => string | undefined;
  readonly photoBlob?: (record: RecordRef) => string | undefined;
}

function refReadItem(item: ReadItemEntry, ctx: ReadDraftContext): { readonly handle: string; readonly machineName?: string } {
  const { collector, clock, defaultMachine, episodeMachine } = ctx;
  const cleanText = stripNullBytes(item.text);
  if (item.episodeId !== undefined) {
    const machineName = stripNullBytes(
      item.screen?.machine
        ?? episodeMachine(item.episodeId)
        ?? (item.source.startsWith("mac-screen:") ? item.source.split(":")[1] : undefined)
        ?? defaultMachine,
    );
    const app = stripNullBytes(item.screen?.app ?? (item.threadTitle ?? cleanText).split(" ")[0] ?? "") || "Screen";
    const title = stripNullBytes(item.screen?.name ?? item.threadTitle ?? cleanText);
    const startMs = item.startMs ?? dayBounds(item.day, clock).start_ms;
    const endMs = item.endMs ?? item.startMs ?? dayBounds(item.day, clock).start_ms;
    if (item.handle !== undefined) {
      collector.audit({ kind: "window", machine: machineName, day: item.day, app, site: "", title, startMs: item.startMs });
      collector.outbound({ day: item.day });
      return { handle: item.handle, machineName };
    }
    const handle = collector.ref({
      kind: "episode",
      episodeId: String(item.episodeId),
      machine: machineName,
      day: item.day,
      app,
      title,
      startMs,
      endMs,
      auditStartMs: item.startMs,
      opensDay: item.day,
    });
    return { handle, machineName };
  }

  const tKey = itemTargetKey(item);
  if (item.handle !== undefined) {
    if (item.record !== undefined) {
      collector.audit({ kind: "record", family: item.family, record: item.record, day: item.day });
      collector.outbound(item.record);
    } else {
      collector.audit({ kind: "line", family: item.family, source: item.source, day: item.day, unit: tKey, item: item.item ?? null, keyForSame: tKey });
    }
    collector.outbound({ day: item.day });
    return { handle: item.handle };
  }

  const imageBlob = item.family === "photos" && item.record !== undefined ? ctx.photoBlob?.(item.record) : undefined;
  const handle = collector.ref({
    kind: "item",
    targetKey: tKey,
    title: stripNullBytes(item.threadTitle ?? cleanText.slice(0, 80)),
    family: item.family,
    source: item.source,
    ...(item.record === undefined ? {} : { record: item.record }),
    ...(item.item === undefined ? {} : { item: item.item }),
    ...(item.record === undefined && item.item === undefined && item.unit !== undefined ? { unit: item.unit } : {}),
    day: item.day,
    ...(item.startMs === null ? {} : { atMs: item.startMs }),
    ...(item.endMs === null ? {} : { endMs: item.endMs }),
    ...(item.threadKey === undefined ? {} : { chatKey: item.threadKey }),
    ...(imageBlob === undefined ? {} : { imageBlob }),
    opensDay: item.day,
  });
  return { handle };
}

function threadRefOf(item: ReadItemEntry, threadKey: string, ctx: ReadDraftContext, audited: boolean): string {
  const tm = ctx.threadInfo(threadKey);
  const threadSource = item.source.includes(":") ? item.source : (tm.source ?? item.sourceSlug);
  return ctx.collector.ref({
    kind: "thread",
    targetKey: threadEntityId(threadKey),
    threadKey,
    title: stripNullBytes(item.threadTitle ?? threadKey),
    family: tm.family ?? threadFamilyOf(item.family),
    source: threadSource,
    ...(tm.isGroup === undefined ? {} : { isGroup: tm.isGroup }),
    opensDay: item.day,
    ...(audited ? { auditDay: item.day } : { audit: false }),
  });
}

function digestWords(item: ReadItemEntry, digest: ReadDigest): string {
  switch (digest.what) {
    case "chat":
      return digest.count === 0
        ? `${item.text} (you were quiet)`
        : `${item.text} · ${formatInteger(digest.count)} ${digest.count === 1 ? "message" : "messages"}`;
    case "call":
      return digest.count === 0
        ? item.text
        : `${item.text} · ${formatInteger(digest.count)} transcript ${digest.count === 1 ? "line" : "lines"}`;
    case "more chats":
      return `${formatInteger(digest.count)} more ${digest.count === 1 ? "chat" : "chats"}`;
    case "lines":
      return `${formatInteger(digest.count)} ${digest.count === 1 ? "line" : "lines"}`;
  }
}

function digestEntryOf(item: ReadItemEntry, digest: ReadDigest, ctx: ReadDraftContext): V2ReadTimelineDigest {
  const start = hhmmOf(item.startMs, ctx.clock.zone);
  const end = hhmmOf(item.endMs, ctx.clock.zone) ?? start;
  const handle = item.threadKey === undefined ? undefined : threadRefOf(item, item.threadKey, ctx, true);
  const open = "open" in digest ? digest.open : undefined;
  return {
    kind: "digest",
    ...(handle === undefined ? {} : { handle }),
    ...(start === undefined ? {} : { time_span: start === end ? start : `${start}–${end}` }),
    offset: item.localOffset,
    family: item.family,
    source: stripNullBytes(item.sourceSlug),
    text: stripNullBytes(digestWords(item, digest)),
    ...(open?.families === undefined ? {} : { open_families: [...open.families] }),
    ...(open?.sources === undefined ? {} : { open_sources: open.sources.map(stripNullBytes) }),
  };
}

export function groupTimelineItems(items: readonly ReadItemEntry[], ctx: ReadDraftContext, windowStartMs?: number): V2ReadTimelineDay[] {
  const { collector, clock, today } = ctx;
  const runs: ReadItemEntry[][] = [];
  for (const item of items) {
    const run = runs.at(-1);
    if (run !== undefined && run[0]!.day === item.day) run.push(item);
    else runs.push([item]);
  }
  const days: V2ReadTimelineDay[] = [];
  for (const list of runs) {
    const day = list[0]!.day;
    collector.outbound({ day });
    const dayOffset = list[0]!.localOffset;
    const rawDayPlace = list.find((i) => i.localPlace !== undefined)?.localPlace;
    const dayPlace = rawDayPlace === undefined ? undefined : stripNullBytes(rawDayPlace);
    const scheduled = list.some((i) => i.scheduled === true) || day > today;
    const entries: V2ReadTimelineEntry[] = [];
    for (const item of list) {
      if (item.digest !== undefined) {
        entries.push(digestEntryOf(item, item.digest, ctx));
        continue;
      }
      const cleanText = stripNullBytes(item.text);
      const cleanPlace = item.localPlace === undefined ? undefined : stripNullBytes(item.localPlace);
      if (item.screen !== undefined) {
        const { handle: wHandle, machineName } = refReadItem(item, ctx);
        const startStr = hhmmOf(item.startMs, clock.zone) ?? "00:00";
        const endStr = hhmmOf(item.endMs, clock.zone) ?? startStr;
        entries.push({
          kind: "screen",
          handle: wHandle,
          time_span: startStr === endStr ? startStr : `${startStr}–${endStr}`,
          offset: item.localOffset,
          ...(cleanPlace === undefined ? {} : { place: cleanPlace }),
          app: stripNullBytes(item.screen.app),
          title: stripNullBytes(item.screen.name),
          machine: machineName!,
          active_tenths: item.screen.activeTenths,
        });
        continue;
      }

      const { handle: iHandle } = refReadItem(item, ctx);
      const threadHandle = item.threadKey !== undefined && item.episodeId === undefined
        ? threadRefOf(item, item.threadKey, ctx, false)
        : undefined;

      const startedBefore = windowStartMs !== undefined && item.startMs !== null && item.endMs !== null && item.startMs < windowStartMs && item.endMs > item.startMs;
      const timeStr = item.dateOnly ? "all-day" : startedBefore ? `${hhmmOf(item.startMs, clock.zone)}–${hhmmOf(item.endMs, clock.zone)}` : hhmmOf(item.startMs, clock.zone);
      entries.push({
        kind: "item",
        handle: iHandle,
        ...(timeStr === undefined ? {} : { time: timeStr }),
        offset: item.localOffset,
        ...(cleanPlace === undefined ? {} : { place: cleanPlace }),
        family: item.family,
        source: stripNullBytes(item.sourceSlug),
        ...(threadHandle === undefined ? {} : { thread_handle: threadHandle }),
        ...(item.sender === undefined ? {} : { speaker: stripNullBytes(item.sender) }),
        text: cleanText,
        ...(item.transcript === undefined ? {} : { transcript: item.transcript }),
      });
    }
    days.push({
      day,
      weekday: weekdayOf(day),
      offset: dayOffset,
      ...(dayPlace === undefined ? {} : { place: dayPlace }),
      ...(scheduled ? { scheduled: true } : {}),
      entries,
    });
  }
  return days;
}

function isClosedRead(
  req: ParsedReadRequest,
  res: ReadResult,
  blocks: readonly V2ReadData[],
  hydratedImages: readonly SerializedReadImage[],
  clock: DaySettings,
  today: string,
): boolean {
  if (hydratedImages.length > 0 || (res.omittedImages ?? 0) > 0) return false;
  if (req.target.kind === "arrived" || res.arrived !== undefined || res.targetKind === "arrived") return false;
  const pendingDays = (res as { readonly pendingDays?: readonly string[] }).pendingDays;
  if (pendingDays !== undefined && pendingDays.length > 0) return false;
  if (blocks.length === 0) return false;
  for (const block of blocks) {
    if (block.kind === "entity" || block.kind === "group" || block.kind === "arrived") return false;
  }

  let touchedDay = false;
  const checkDay = (d: string | null | undefined): boolean => {
    if (d === undefined || d === null || !DAY_STR_RE.test(d) || d >= today) return false;
    touchedDay = true;
    return true;
  };
  const checkWindow = (time: TimeWindow | undefined): boolean => {
    if (time === undefined) return true;
    if (time.source === "last" || time.source === "through_now" || time.anchored_now) return false;
    if (time.source === "range" && time.to_ms === null) return false;
    if (time.from_day !== undefined && !checkDay(time.from_day)) return false;
    if (time.to_day !== undefined && !checkDay(time.to_day)) return false;
    if (time.from_ms !== null && !checkDay(civilDay(time.from_ms, clock))) return false;
    if (time.to_ms !== null && !checkDay(civilDay(time.to_ms, clock))) return false;
    return true;
  };

  if (req.target.kind === "window" && !checkWindow(req.target.time)) return false;
  if (req.target.kind === "thread" && !checkWindow(req.target.time)) return false;
  if (!checkWindow(res.time)) return false;

  if (res.fullBlocks !== undefined) {
    for (const fb of res.fullBlocks) {
      if (!checkDay(fb.day)) return false;
    }
  }
  for (const block of blocks) {
    if (block.kind === "context" || block.kind === "items") {
      for (const d of block.days) {
        if (!checkDay(d.day)) return false;
      }
    } else if (block.kind === "summary") {
      for (const d of block.days ?? []) {
        if (!checkDay(d.day)) return false;
      }
      for (const w of block.weeks ?? []) {
        if (!checkDay(w.from_day) || !checkDay(w.to_day)) return false;
      }
    } else if (block.kind === "full") {
      for (const r of block.records) {
        if (!checkDay(r.day)) return false;
      }
    }
  }
  return touchedDay;
}

export function toReadDraft(input: {
  readonly req: ParsedReadRequest;
  readonly res: ReadResult;
  readonly hydratedImages: readonly SerializedReadImage[];
  readonly clock: DaySettings;
  readonly nowMs: number;
  readonly defaultMachine: string;
  readonly resolvedHandles: ReadonlyMap<string, V2HandleEntry>;
  readonly threadInfo: (threadKey: string) => ThreadInfo;
  readonly episodeMachine: (episodeId: number) => string | undefined;
  readonly photoBlob?: (record: RecordRef) => string | undefined;
  readonly indexRevision: string;
  readonly withheldBy?: WithheldBy;
  readonly withheldLeast?: boolean;
}): V2Draft<V2ReadWireData> {
  const {
    req,
    res,
    hydratedImages,
    clock,
    nowMs,
    defaultMachine,
    resolvedHandles,
    threadInfo,
    episodeMachine,
    photoBlob,
    indexRevision,
    withheldBy,
    withheldLeast,
  } = input;
  const collector = new DraftCollector();
  const today = civilDay(nowMs, clock);
  const ctx: ReadDraftContext = {
    collector,
    clock,
    today,
    defaultMachine,
    threadInfo,
    episodeMachine,
    ...(photoBlob === undefined ? {} : { photoBlob }),
  };

  const putCursor = (state: ReadCursorState | undefined, target?: string): string | null => {
    if (state === undefined) return null;
    if (target === undefined) {
      return collector.cursor({ tool: "read", state: state as unknown as JsonObject });
    }
    if (isDraftToken(target)) {
      return collector.cursor({ tool: "read", state: state as unknown as JsonObject, targetRefToken: target });
    }
    return collector.cursor({ tool: "read", state: state as unknown as JsonObject, targetId: target });
  };

  let draftImages = hydratedImages;
  const pages: (V2DraftPage | null)[] = [];
  const pageOf = (paging: ReadPaging | undefined, target?: string, ledger?: readonly (V2RowLedger | undefined)[]): V2DraftPage | null => {
    if (paging === undefined) return null;
    const aimed = target === undefined ? {} : isDraftToken(target) ? { targetRefToken: target } : { targetId: target };
    const side = (state: ReadCursorState | undefined): V2PageSide | undefined =>
      state === undefined ? undefined : { state: state as unknown as JsonObject, ...aimed };
    const prev = side(paging.prev);
    const next = side(paging.next);
    return {
      grow: paging.grow,
      ...(paging.anchor === undefined ? {} : { anchor: paging.anchor }),
      ...(paging.earlier === undefined ? {} : { earlier: paging.earlier }),
      ...(paging.later === undefined ? {} : { later: paging.later }),
      ...(paging.total === undefined ? {} : { total: paging.total }),
      rows: paging.rows,
      ...(ledger === undefined || ledger.every((entry) => entry === undefined) ? {} : { ledger }),
      ...(prev === undefined ? {} : { prev }),
      ...(next === undefined ? {} : { next }),
    };
  };

  const finishDraft = (data: V2ReadWireData): V2Draft<V2ReadWireData> => ({
    tool: "read",
    data,
    refs: collector.refs,
    cursors: collector.cursors,
    ...(pages.some((page) => page !== null) ? { pages } : {}),
    ...(draftImages.length === 0 ? {} : { images: draftImages }),
    maxChars: req.max_chars,
    ...(collector.extraCallItems.length === 0 ? {} : { extraCallItems: collector.extraCallItems }),
    ...(collector.extraAudits.length === 0 ? {} : { extraAudits: collector.extraAudits }),
    ...(collector.extraOutboundRefs.length === 0 ? {} : { extraOutboundRefs: collector.extraOutboundRefs }),
    indexRevision,
    ...(withheldBy === undefined ? {} : { withheldBy }),
    ...(withheldLeast === undefined ? {} : { withheldLeast }),
  });

  if (res.arrived !== undefined) {
    const arr = res.arrived;
    const mapArrived = (list: typeof arr.lines) => list.map((line) => {
      const tKey = itemTargetKey(line);
      const cleanText = stripNullBytes(line.text);
      const imageBlob = line.family === "photos" && line.record !== undefined ? photoBlob?.(line.record) : undefined;
      const handle = collector.ref({
        kind: "item",
        targetKey: tKey,
        title: cleanText.slice(0, 80),
        family: line.family,
        source: line.source,
        ...(line.record === undefined ? {} : { record: line.record }),
        ...(line.item === undefined ? {} : { item: line.item }),
        day: line.day,
        ...(line.atMs === null ? {} : { atMs: line.atMs }),
        ...(imageBlob === undefined ? {} : { imageBlob }),
        opensDay: line.day,
      });
      const tStr = hhmmOf(line.atMs, clock.zone);
      const offset = line.atMs === null ? undefined : formatOffset(offsetMinutes(line.atMs, clock.zone));
      return {
        handle,
        day: line.day,
        ...(tStr === undefined ? {} : { time: tStr }),
        ...(offset === undefined ? {} : { offset }),
        family: line.family,
        source: stripNullBytes(line.product),
        text: cleanText,
        ...(line.transcript === undefined ? {} : { transcript: line.transcript }),
      };
    });

    const windowLabel = req.target.kind === "arrived" ? `arrived ${stripNullBytes(req.target.raw)}` : "arrived since cursor";
    const data: V2ReadArrivedData = {
      kind: "arrived",
      window_label: windowLabel,
      as_of: instantIn(arr.asOfMs, clock.zone),
      mark: arr.mark,
      has_more: arr.moreWaiting,
      ...(arr.reset === undefined ? {} : { reset: stripNullBytes(arr.reset) }),
      ...(arr.outsideAccess ? { outside_access: true } : {}),
      lines: mapArrived(arr.lines),
      changed: mapArrived(arr.changed),
      also: arr.also.map((a) => ({
        source: stripNullBytes(a.product),
        count: a.n,
        from: a.fromMs === null ? "unknown" : instantIn(a.fromMs, clock.zone),
        to: a.toMs === null ? "unknown" : instantIn(a.toMs, clock.zone),
      })),
    };
    return finishDraft(data);
  }

  const blocks: V2ReadData[] = [];

  if (res.contextGroups !== undefined && res.contextGroups.length > 0) {
    for (const grp of res.contextGroups) {
      const tm = grp.threadKey === undefined ? undefined : threadInfo(grp.threadKey);
      const firstItemSource = grp.items.find((x) => x.source.includes(":"))?.source;
      const threadSource = firstItemSource ?? tm?.source ?? grp.sourceSlug;
      const epMachine = grp.episodeId === undefined
        ? undefined
        : stripNullBytes(
            episodeMachine(grp.episodeId)
              ?? (grp.items[0]?.source.startsWith("mac-screen:") ? grp.items[0].source.split(":")[1] : undefined)
              ?? defaultMachine,
          );
      const cleanTitle = stripNullBytes(grp.title);
      const cleanSourceSlug = stripNullBytes(grp.sourceSlug);
      const grpHandle = grp.handle ?? (grp.threadKey !== undefined
        ? collector.ref({
            kind: "thread",
            targetKey: threadEntityId(grp.threadKey),
            threadKey: grp.threadKey,
            title: cleanTitle,
            family: tm?.family ?? threadFamilyOf(grp.family),
            source: threadSource,
            ...(tm?.isGroup === undefined ? {} : { isGroup: tm.isGroup }),
            audit: false,
          })
        : grp.episodeId !== undefined
          ? collector.ref({
              kind: "episode",
              episodeId: String(grp.episodeId),
              machine: epMachine!,
              day: grp.items[0]?.day ?? today,
              app: cleanSourceSlug,
              title: cleanTitle,
              startMs: grp.items[0]?.startMs ?? nowMs,
              endMs: grp.items.at(-1)?.endMs ?? nowMs,
              audit: false,
            })
          : undefined);

      const byDay = new Map<string, ReadItemEntry[]>();
      for (const item of grp.items) {
        const list = byDay.get(item.day) ?? [];
        list.push(item);
        byDay.set(item.day, list);
      }

      const days: V2ReadContextDay[] = [];
      const ledger: (V2RowLedger | undefined)[] = [];
      for (const [d, list] of byDay) {
        collector.outbound({ day: d });
        const itemsOut: V2ReadContextItem[] = list.map((item) => {
          const tKey = item.episodeId !== undefined ? `episode:${item.episodeId}` : itemTargetKey(item);
          let handle: string;
          if (item.episodeId !== undefined) {
            handle = item.handle ?? grpHandle ?? collector.ref({
              kind: "episode",
              episodeId: String(item.episodeId),
              machine: epMachine ?? defaultMachine,
              day: item.day,
              app: cleanSourceSlug,
              title: cleanTitle,
              startMs: item.startMs ?? nowMs,
              endMs: item.endMs ?? nowMs,
              audit: false,
            });
            ledger.push({
              audit: {
                kind: "window",
                machine: epMachine ?? defaultMachine,
                day: item.day,
                app: cleanSourceSlug,
                site: "",
                title: cleanTitle,
                startMs: item.startMs,
              },
            });
          } else if (item.handle !== undefined) {
            handle = item.handle;
            ledger.push(item.record !== undefined
              ? { audit: { kind: "record", family: item.family, record: item.record, day: item.day }, outbound: item.record }
              : { audit: { kind: "line", family: item.family, source: item.source, day: item.day, unit: tKey, item: item.item ?? null, keyForSame: tKey } });
          } else {
            ledger.push(undefined);
            const imageBlob = item.family === "photos" && item.record !== undefined ? photoBlob?.(item.record) : undefined;
            handle = collector.ref({
              kind: "item",
              targetKey: tKey,
              title: cleanTitle,
              family: item.family,
              source: item.source,
              ...(item.record === undefined ? {} : { record: item.record }),
              ...(item.item === undefined ? {} : { item: item.item }),
              day: item.day,
              ...(item.startMs === null ? {} : { atMs: item.startMs }),
              ...(item.endMs === null ? {} : { endMs: item.endMs }),
              ...(grp.threadKey === undefined ? {} : { chatKey: grp.threadKey }),
              ...(imageBlob === undefined ? {} : { imageBlob }),
              opensDay: item.day,
            });
          }
          const tStr = item.dateOnly ? "all-day" : hhmmOf(item.startMs, clock.zone);
          const cleanPlace = item.localPlace === undefined ? undefined : stripNullBytes(item.localPlace);
          return {
            handle,
            ...(tStr === undefined ? {} : { time: tStr }),
            offset: item.localOffset,
            ...(cleanPlace === undefined ? {} : { place: cleanPlace }),
            ...(item.isAnchor === true ? { anchor: true } : {}),
            ...(item.sender === undefined ? {} : { speaker: stripNullBytes(item.sender) }),
            text: stripNullBytes(item.text),
            ...(grp.kind === "episode" ? { screen_provenance: "seen on screen" } : {}),
          };
        });
        const first = list[0]!;
        const rawDayPlace = list.find((x) => x.localPlace !== undefined)?.localPlace;
        const dayPlace = rawDayPlace === undefined ? undefined : stripNullBytes(rawDayPlace);
        days.push({
          day: d,
          weekday: weekdayOf(d),
          offset: first.localOffset,
          ...(dayPlace === undefined ? {} : { place: dayPlace }),
          ...(d > today ? { scheduled: true } : {}),
          items: itemsOut,
        });
      }

      const anchorStr = grp.anchorHandles.length > 0 ? ` around ${grp.anchorHandles.map((a) => `[${a}]`).join(", ")}` : "";
      const targetId = grp.anchorHandles.length === 1 ? grp.anchorHandles[0] : grpHandle;
      const prevCur = putCursor(grp.prevCursorState, targetId);
      const nextCur = putCursor(grp.nextCursorState, targetId);
      const handleLabel = grpHandle === undefined ? "" : ` ${grpHandle}`;
      const { earlier, later } = grp.paging;
      const ctxData: V2ReadContextData = {
        kind: "context",
        header_target: `${grp.kind === "episode" ? "screen" : "thread"}${handleLabel} ${JSON.stringify(cleanTitle)} (${cleanSourceSlug})${anchorStr}`,
        showing_label: `showing ${formatInteger(grp.items.length)} of ${formatInteger(grp.paging.total ?? grp.items.length)} items`,
        prev_cursor: prevCur,
        ...(earlier !== undefined && earlier > 0 ? { prev_detail: `${formatInteger(earlier)} earlier` } : {}),
        next_cursor: nextCur,
        ...(later !== undefined && later > 0 ? { next_detail: `${formatInteger(later)} later` } : {}),
        ...(res.outsideAccess ? { outside_access: true } : {}),
        days,
      };
      blocks.push(ctxData);
      pages.push(pageOf(grp.paging, targetId, ledger));
    }
  }

  if (res.fullBlocks !== undefined && res.fullBlocks.length > 0) {
    const lastIdx = res.fullBlocks.length - 1;
    const records: V2ReadFullRecord[] = res.fullBlocks.map((fb, idx) => {
      const entry = resolvedHandles.get(fb.handle);
      if (entry !== undefined && entry.meta.kind === "item" && entry.meta.record !== undefined) {
        collector.audit({ kind: "record", family: fb.family, record: entry.meta.record, day: fb.day });
        collector.outbound(entry.meta.record);
      } else {
        const fallbackUnit = entry?.meta.kind === "item" ? (entry.meta.unit ?? entry.target_key) : (entry?.target_key ?? fb.handle);
        const fallbackItem = entry?.meta.kind === "item" ? (entry.meta.item ?? null) : null;
        collector.audit({ kind: "line", family: fb.family, source: fb.source, day: fb.day, unit: fallbackUnit, item: fallbackItem, keyForSame: entry?.target_key ?? fb.handle });
      }
      if (fb.day !== null) collector.outbound({ day: fb.day });
      const isLast = idx === lastIdx;
      const nextSliceCursor = isLast && res.nextCursorState?.kind === "full_slice"
        ? putCursor(res.nextCursorState, fb.handle)
        : fb.truncated
          ? putCursor({
              kind: "full_slice",
              targetHandle: fb.handle,
              charOffset: fb.charOffset + fb.text.length,
              versionHash: fb.versionHash,
              remainingChars: Math.max(0, fb.totalChars - (fb.charOffset + fb.text.length)),
            }, fb.handle)
          : null;
      const imgNextCursor = isLast && res.omittedImages > 0 && res.nextCursorState?.kind === "images_page"
        ? putCursor(res.nextCursorState, fb.handle)
        : null;
      const attachedForRecord = res.fullBlocks!.length === 1
        ? hydratedImages.length
        : hydratedImages.filter((im, idx) => (im.sourceHandle ?? `img_${idx + 1}`) === fb.handle).length;
      const tStr = fb.startMs === null ? undefined : hhmmOf(fb.startMs, clock.zone);
      return {
        handle: fb.handle,
        family: fb.family,
        source: stripNullBytes(defaultSourceSlug(fb.source)),
        day: fb.day ?? today,
        ...(tStr === undefined ? {} : { time: tStr }),
        ...(fb.startMs === null ? {} : { offset: formatOffset(offsetMinutes(fb.startMs, clock.zone)) }),
        ...(fb.title === undefined ? {} : { header_fields: [stripNullBytes(fb.title)] }),
        total_chars: fb.totalChars,
        ...(fb.truncated || fb.charOffset > 0 ? { slice_start: fb.charOffset, slice_end: fb.charOffset + fb.text.length } : {}),
        text: stripNullBytes(fb.text),
        ...(fb.versionsMeta === undefined ? {} : {
          current_version: {
            at: fb.versionsMeta.currentAtMs === null ? (fb.day ?? today) : instantIn(fb.versionsMeta.currentAtMs, clock.zone).slice(0, 16).replace("T", " "),
            chars: fb.versionsMeta.currentChars,
          },
        }),
        ...(fb.priorVersions === undefined ? {} : {
          prior_versions: fb.priorVersions.map((pv, i) => ({
            version: i + 1,
            at: pv.atMs === null ? (fb.day ?? today) : instantIn(pv.atMs, clock.zone).slice(0, 16).replace("T", " "),
            ...(pv.atMs === null ? {} : { offset: formatOffset(offsetMinutes(pv.atMs, clock.zone)) }),
            chars: pv.chars,
            text: stripNullBytes(pv.text),
          })),
        }),
        ...(nextSliceCursor === null ? {} : { next_cursor: nextSliceCursor }),
        ...(attachedForRecord > 0 ? { images_attached: attachedForRecord } : {}),
        ...(res.omittedImages > 0 ? { images_omitted: res.omittedImages, images_next_cursor: imgNextCursor } : {}),
      };
    });
    const fullData: V2ReadFullData = {
      kind: "full",
      records,
      ...(res.outsideAccess ? { outside_access: true } : {}),
    };
    blocks.push(fullData);
    pages.push(null);
  }

  if (res.entities !== undefined && res.entities.length > 0) {
    for (const ent of res.entities) {
      if (ent.kind === "person") {
        collector.audit({ kind: "person", entityId: ent.entityId, handles: ent.handles.map((h) => `${h.kind}:${h.value}`) });
      } else {
        collector.audit({ kind: "place", placeId: ent.entityId });
      }
      const entDays = ent.recentItems.length > 0
        ? groupTimelineItems(ent.recentItems, ctx)
        : undefined;
      const activity: V2ResolveActivitySpan[] = Object.entries(ent.reach).map(([label, [count, first_day, last_day]]) => ({
        label: stripNullBytes(label),
        count,
        first_day,
        last_day,
      }));
      const entData: V2ReadEntityData = {
        kind: "entity",
        handle: ent.handle,
        entity_type: ent.kind,
        name: stripNullBytes(ent.name),
        ...(ent.subtitle === null ? {} : { subtitle: stripNullBytes(ent.subtitle) }),
        ...(ent.handles.length === 0 ? {} : { contact_handles: ent.handles.map((h) => stripNullBytes(h.value)) }),
        ...(activity.length === 0 ? {} : { activity }),
        ...(entDays === undefined ? {} : { days: entDays }),
        next_cursor: null,
        ...(res.outsideAccess ? { outside_access: true } : {}),
      };
      blocks.push(entData);
      pages.push(null);
    }
  }

  if (blocks.length === 0 && (res.daySummaries !== undefined || res.weekSummaries !== undefined)) {
    const freshnessLine = res.freshness === undefined ? undefined : stripNullBytes(formatFreshnessLine(res.freshness, clock.zone));
    const days: V2ReadSummaryDay[] | undefined = res.daySummaries?.map((ds) => {
      collector.outbound({ day: ds.day });
      let refIdx = 0;
      const bullets: V2ReadSummaryBullet[] = Object.entries(ds.bullets).map(([category, list]) => ({
        category: stripNullBytes(category),
        text: list.map((snippet) => {
          const cleanSnippet = stripNullBytes(snippet);
          const refItem = ds.itemRefs[refIdx++];
          if (refItem === undefined) return cleanSnippet;
          const { handle } = refReadItem(refItem, ctx);
          return `${cleanSnippet} [${handle}]`;
        }).join(" · "),
      }));
      while (refIdx < ds.itemRefs.length) {
        refReadItem(ds.itemRefs[refIdx++]!, ctx);
      }
      if (ds.also.length > 0) bullets.push({ category: "also", text: ds.also.map(stripNullBytes).join(" · ") });
      return {
        day: ds.day,
        weekday: weekdayOf(ds.day),
        offset: ds.offset,
        ...(ds.place === undefined ? {} : { place: stripNullBytes(ds.place) }),
        ...(ds.scheduled ? { scheduled: true } : {}),
        bullets,
      };
    });
    const weeks: V2ReadSummaryWeek[] | undefined = res.weekSummaries?.map((ws) => {
      collector.outbound({ day: ws.fromDay });
      const bullets: V2ReadSummaryBullet[] = [];
      if (ws.places.length > 0) {
        bullets.push({
          category: "where",
          text: ws.places.map((p) => `${stripNullBytes(p.label)} ${p.fromDay}..${p.toDay}`).join(" · "),
        });
      }
      const famSummary = Object.entries(ws.familyCounts).map(([f, n]) => `${stripNullBytes(f)} (${n})`).join(" · ");
      if (famSummary !== "") bullets.push({ category: "activity", text: famSummary });
      if (ws.highlights.length > 0) {
        const hlTexts = ws.highlights.map((h) => {
          const { handle } = refReadItem(h, ctx);
          return `${stripNullBytes(h.text)} [${handle}]`;
        });
        bullets.push({ category: "highlights", text: hlTexts.join(" · ") });
      }
      return {
        from_day: ws.fromDay,
        to_day: ws.toDay,
        ...(ws.scheduled ? { note: "scheduled" } : {}),
        bullets,
      };
    });
    const sumData: V2ReadSummaryData = {
      kind: "summary",
      span_label: res.time === undefined ? "summary" : scopeLabelOfTime(res.time),
      ...(req.families === undefined ? {} : { filter_label: req.families.join(", ") }),
      ...(freshnessLine === undefined ? {} : { freshness: freshnessLine }),
      next_cursor: putCursor(res.nextCursorState),
      ...(res.outsideAccess ? { outside_access: true } : {}),
      ...(days === undefined ? {} : { days }),
      ...(weeks === undefined ? {} : { weeks }),
    };
    blocks.push(sumData);
    pages.push(pageOf(res.paging));
  }

  if (blocks.length === 0) {
    const items = res.items ?? [];
    const timelineDays = groupTimelineItems(items, ctx, res.time?.from_ms ?? undefined);
    const rowHandles = timelineDays.flatMap((day) => day.entries.map((entry) => entry.handle));
    draftImages = hydratedImages.map((img) => (img.row === undefined || rowHandles[img.row] === undefined ? img : { ...img, sourceHandle: rowHandles[img.row]! }));
    const singleGroupId = req.target.kind === "ids" && req.target.ids.length === 1 && resolvedHandles.get(req.target.ids[0]!)?.meta.kind === "group"
      ? req.target.ids[0]!
      : (res.nextCursorState?.kind === "group_items" ? res.nextCursorState.handle : undefined);

    if (singleGroupId !== undefined) {
      const entry = resolvedHandles.get(singleGroupId);
      const title = stripNullBytes(entry?.meta.kind === "group" ? entry.meta.title : singleGroupId);
      const grpData: V2ReadGroupData = {
        kind: "group",
        handle: singleGroupId,
        title,
        shown: items.length,
        next_cursor: putCursor(res.nextCursorState, singleGroupId),
        ...(res.outsideAccess ? { outside_access: true } : {}),
        days: timelineDays,
      };
      blocks.push(grpData);
      pages.push(pageOf(res.paging, singleGroupId));
    } else {
      const freshnessLine = res.freshness === undefined ? undefined : stripNullBytes(formatFreshnessLine(res.freshness, clock.zone));
      const scopeLabel = req.target.kind === "thread"
        ? `thread ${req.target.thread}`
        : res.time === undefined
          ? "items"
          : scopeLabelOfTime(res.time);
      const itemsData: V2ReadItemsData = {
        kind: "items",
        scope_label: scopeLabel,
        ...(freshnessLine === undefined ? {} : { freshness: freshnessLine }),
        ...(res.prevCursorState === undefined ? {} : { prev_cursor: putCursor(res.prevCursorState) }),
        next_cursor: putCursor(res.nextCursorState),
        ...(res.omittedImages > 0 ? { next_detail: `${res.omittedImages} more ${res.omittedImages === 1 ? "image" : "images"}` } : {}),
        ...(res.outsideAccess ? { outside_access: true } : {}),
        days: timelineDays,
      };
      blocks.push(itemsData);
      pages.push(pageOf(res.paging));
    }
  }

  const closed = isClosedRead(req, res, blocks, hydratedImages, clock, today);
  const data: V2ReadWireData = blocks.length === 1
    ? { ...blocks[0]!, ...(closed ? { closed: true as const } : {}) }
    : { blocks, ...(closed ? { closed: true as const } : {}) };
  return finishDraft(data);
}

function countReadItems(res: ReadResult): number {
  if (res.arrived !== undefined) return res.arrived.lines.length + res.arrived.changed.length;
  if (res.contextGroups !== undefined && res.contextGroups.length > 0) {
    return res.contextGroups.reduce((s, g) => s + g.items.length, 0);
  }
  if (res.fullBlocks !== undefined && res.fullBlocks.length > 0) return res.fullBlocks.length;
  if (res.entities !== undefined && res.entities.length > 0) return res.entities.length;
  if (res.daySummaries !== undefined) return res.daySummaries.length;
  if (res.weekSummaries !== undefined) return res.weekSummaries.length;
  return res.items?.length ?? 0;
}

export async function executeV2OnReader(ask: V2ReaderAsk, deps: V2ReaderDeps): Promise<V2ReaderPayload> {
  const { folder, home, blobs, settings, connectors, families, machine, nowMs, readWaitMs, vectorScanner, pictures } = deps;
  const clock = settings().day;
  const work = new Work(READER_WORK_BUDGET, false);
  const ends: (() => void)[] = [];
  let vecMs: number | undefined;
  let activeGate: V2Gate | undefined;

  try {
    const openedView = home.open();
    if (openedView === undefined) {
      v2Error("NOT_NOW", "the home is starting; retry shortly", { retry_after: 5 });
    }
    ends.push(openedView.end);
    const view = openedView.view;

    const indexPath = searchV2FileOf(folder.root, machine);
    const heldIndex = recordV2Hold(folder, indexPath, readWaitMs);
    if (heldIndex === "busy") {
      v2Error("NOT_NOW", "the search index is being written; retry shortly", { retry_after: 5 });
    }
    let indexV2: IndexV2Read | undefined;
    if (heldIndex !== "none") {
      ends.push(heldIndex.end);
      indexV2 = heldIndex.read;
    }

    const screenPath = screenV2FileOf(folder.root, machine);
    let screenDb: Database.Database | undefined;
    try {
      const openedScreen = readScreenV2(folder, screenPath, readWaitMs);
      if (openedScreen !== undefined) {
        ends.push(() => openedScreen.close());
        screenDb = openedScreen;
      }
    } catch (error) {
      if (!busy(error)) throw error;
    }

    const peoplePath = preparedFileOf(preparedDirOf(folder.root, machine, "people"), "people");
    const placesPath = preparedFileOf(preparedDirOf(folder.root, machine, "places"), "places");
    const peopleHeld = openPrepared(folder, peoplePath, PEOPLE.format);
    if (peopleHeld !== undefined) ends.push(peopleHeld.end);
    const placesHeld = openPrepared(folder, placesPath, PLACES.format);
    if (placesHeld !== undefined) ends.push(placesHeld.end);

    const peopleDb = hasEntityDirTable(peopleHeld?.read.db) ? peopleHeld!.read.db : undefined;
    const placesDb = hasEntityDirTable(placesHeld?.read.db) ? placesHeld!.read.db : undefined;
    const placesConfigured = placesDb !== undefined
      || view.sources().some((row) => families.some((f) => f.name === "physical" && readsSource(f, row)));
    const presence = deps.presence ?? loadPresenceFromPlaces(placesHeld?.read, deps.presenceSource);
    const effectiveClock = indexV2?.clock ?? clock;
    const screenAccountsMap = screenAccounts(view, families);
    const handlesMap = new Map<string, V2HandleEntry>(Object.entries(ask.resolvedHandles ?? {}));

    const sealRequiresPeopleDb = ask.sealed !== undefined
      && ask.sealed !== null
      && ("except" in ask.sealed || ask.sealed.people.some((p) => p.trim() !== ""));
    if (sealRequiresPeopleDb && peopleDb === undefined) {
      v2Error("INDEX_BUILDING", "entity directory is still building (people); retry shortly", {
        building: ["people"],
        retry_after: 5,
      });
    }

    const gate: V2Gate = openV2Gate({
      ...(ask.access === undefined ? {} : { access: ask.access }),
      ...(ask.sealed === undefined ? {} : { sealed: ask.sealed as V2SealInput }),
      peopleDb: peopleDb ?? null,
      indexV2: indexV2 ?? null,
      screenAccounts: screenAccountsMap,
      connectors,
      families,
      view,
      nowMs,
      work,
    });
    activeGate = gate;

    const lookup: V2Lookup = openV2Lookup({
      peopleDb: peopleDb ?? null,
      placesDb: placesDb ?? null,
      index: indexV2 ?? null,
      presence: presence ?? null,
      handles: handlesMap,
      gate,
      work,
      clock: effectiveClock,
      nowMs,
      caller: ask.caller,
      placesConfigured,
      sourceSlugOf: defaultSourceSlug,
    });

    for (const [handle, entry] of handlesMap) {
      if (!gate.allowsEntry(entry, { indexV2: indexV2 ?? null, work })) {
        v2Error("OUTSIDE_ACCESS", `handle ${JSON.stringify(handle)} lies outside your access`);
      }
    }

    const withheldByOf = (): WithheldBy | undefined =>
      Object.keys(gate.whyCounts).length > 0 ? { ...gate.whyCounts } : undefined;

    if (ask.tool === "catalog") {
      const { data, collections } = buildCatalogData(view, indexV2, screenDb, families, gate, effectiveClock, nowMs, ask.caller, work);
      return {
        kind: "catalog",
        data,
        collections,
        telemetry: { capped: false, itemsReturned: data.families.length },
      };
    }

    const threadInfoCache = new Map<string, ThreadInfo>();
    const cachedThreadInfo = (threadKey: string): ThreadInfo => {
      let cached = threadInfoCache.get(threadKey);
      if (cached !== undefined) return cached;
      const info = lookup.threadByKey(threadKey)
        ?? (peopleDb !== undefined ? readThreadByKey(peopleDb, threadKey, work) : undefined);
      let source: string | undefined = info?.source_slug;
      let family: "messages" | "callaudio" | "ai" | undefined = info?.kind;
      const isGroup: boolean | undefined = info?.is_group;
      if (indexV2 !== undefined && (source === undefined || !source.includes(":") || family === undefined)) {
        try {
          const { rows } = work.walk<{ source: string; family: string }>(
            indexV2.db.prepare("SELECT source, family FROM search_units INDEXED BY search_units_thread WHERE thread_key = ? ORDER BY day DESC, slot DESC LIMIT ?"),
            [threadKey],
            1,
          );
          if (rows.length > 0) {
            const first = rows[0]!;
            if (source === undefined || !source.includes(":")) {
              source = first.source.includes(":") ? first.source : source ?? first.source;
            }
            family ??= threadFamilyOf(first.family);
          }
        } catch {}
      }
      cached = {
        ...(source === undefined ? {} : { source }),
        ...(family === undefined ? {} : { family }),
        ...(isGroup === undefined ? {} : { isGroup }),
      };
      threadInfoCache.set(threadKey, cached);
      return cached;
    };

    const episodeMachineCache = new Map<number, string | null>();
    const cachedEpisodeMachine = (epId: number): string | undefined => {
      if (episodeMachineCache.has(epId)) return episodeMachineCache.get(epId) ?? undefined;
      if (screenDb === undefined) return undefined;
      const ep = getEpisode(screenDb, epId);
      episodeMachineCache.set(epId, ep?.machine ?? null);
      return ep?.machine;
    };

    const photoBlobOf = (record: RecordRef): string | undefined => {
      const head = view.head(record);
      if (head === undefined || head.version === GONE) return undefined;
      let fallback: string | undefined;
      for (const hash of view.blobsOf(head.version)) {
        if (!SHA256_BLOB_RE.test(hash)) continue;
        if (view.holds(hash) && blobs.has(hash)) {
          try {
            const detected = mediaTypeOf(blobs.prefix(hash, IMAGE_SNIFF_BYTES));
            if (detected !== null && (WEB_IMAGE_TYPES.has(detected) || CONVERTIBLE_IMAGE_TYPES.has(detected))) {
              return hash;
            }
          } catch {}
        }
        fallback ??= hash;
      }
      return fallback;
    };

    if (ask.tool === "resolve") {
      const req = ask.args as ParsedResolveRequest;
      const env: ResolveEnv = {
        peopleDb: peopleDb ?? null,
        placesDb: placesDb ?? null,
        placesConfigured,
        indexV2: indexV2 ?? null,
        clock: effectiveClock,
        nowMs,
        gate,
        lookup,
        work,
        ...(ask.updating === true ? { updating: true } : {}),
      };
      const result = executeResolve(req, env, ask.cursorState as ResolveCursorState | undefined);
      let counting = false;
      try {
        if (peopleHeld !== undefined && !peopleJoined(view, peopleHeld.read, families).same) counting = true;
      } catch {}
      try {
        if (!counting && placesHeld !== undefined && placesJoined(view, settings().unit, placesHeld.read, { now_ms: nowMs, day: effectiveClock }).list().counting === true) counting = true;
      } catch {}
      const resolveCapped = result.nextCursor !== undefined;
      const withheldBy = withheldByOf();
      const draft = toResolveDraft({
        req,
        res: result,
        clock: effectiveClock,
        threadInfo: cachedThreadInfo,
        ...(counting ? { counting: true as const } : {}),
        ...(withheldBy === undefined ? {} : { withheldBy, withheldLeast: resolveCapped }),
      });
      return {
        kind: "draft",
        draft,
        telemetry: { capped: resolveCapped, itemsReturned: result.totalMatches },
      };
    }

    if (ask.tool === "search") {
      const req = ask.args as ParsedSearchRequest;
      const timedScanner: VectorScanner | undefined = vectorScanner === undefined ? undefined : {
        async scan(files, query, k, only) {
          const t0 = performance.now();
          try {
            return await vectorScanner.scan(files, query, k, only);
          } finally {
            vecMs = (vecMs ?? 0) + (performance.now() - t0);
          }
        },
        async search(files, query, k, options) {
          const t0 = performance.now();
          try {
            return await vectorScanner.search(files, query, k, options);
          } finally {
            vecMs = (vecMs ?? 0) + (performance.now() - t0);
          }
        },
        close: () => vectorScanner.close(),
      };
      const pre = ask.preEmbedded;

      const searchEnv: SearchEnv = {
        indexV2: indexV2 ?? null,
        screenDb: screenDb ?? null,
        screenFile: screenPath,
        peopleDb: peopleDb ?? null,
        placesDb: placesDb ?? null,
        presence: presence ?? null,
        vectorScanner: timedScanner ?? null,
        ...(pre === undefined
          ? {}
          : {
              queryVector: pre.vector === null ? null : Float32Array.from(pre.vector),
              semanticDegraded: pre.semanticStatus === "unavailable",
              embedCached: pre.embedCached,
              ...(pre.model === undefined ? {} : { embedModel: pre.model }),
            }),
        caller: ask.caller,
        clock: effectiveClock,
        nowMs,
        gate,
        lookup,
        work,
      };
      const result = await executeSearch(req, searchEnv, ask.cursorState as SearchCursorState | undefined);
      const finalSemantic: SemanticStatus = pre?.semanticStatus === "unavailable"
        ? "unavailable"
        : result.semanticStatus;
      const finalResult: SearchResult = {
        ...result,
        semanticStatus: finalSemantic,
        embedCached: pre?.embedCached ?? result.embedCached,
      };
      const withheldBy = withheldByOf();
      const draft = toSearchDraft({
        req,
        res: finalResult,
        clock: effectiveClock,
        nowMs,
        ...(presence === undefined ? {} : { presence }),
        lookup,
        threadInfo: cachedThreadInfo,
        photoBlob: photoBlobOf,
        indexRevision: indexV2?.revision ?? "screen-only",
        ...(withheldBy === undefined ? {} : { withheldBy, withheldLeast: finalResult.capped || finalResult.hasMore }),
      });
      return {
        kind: "draft",
        draft,
        telemetry: {
          ...(vecMs === undefined ? {} : { vecMs: Math.round(vecMs) }),
          capped: finalResult.capped,
          ...(finalResult.scannedFrom === null ? {} : { scannedFrom: finalResult.scannedFrom }),
          itemsReturned: finalResult.hits.length,
        },
      };
    }

    if (indexV2 === undefined) {
      v2Error("INDEX_BUILDING", "search index is still on initial cold build; retry shortly", {
        building: ["index-v2"],
        retry_after: 5,
      });
    }

    if (ask.tool === "count") {
      const req = ask.args as ParsedCountRequest;
      const countEnv: CountEnv = {
        index: indexV2,
        work,
        clock: effectiveClock,
        nowMs,
        gate,
        lookup,
        ...(presence === undefined ? {} : { presence }),
        peopleDb: peopleDb ?? null,
        placesDb: placesDb ?? null,
        handles: handlesMap,
      };
      const result = executeCount(req, countEnv, ask.cursorState as CountCursorState | undefined);
      const countCapped = result.remainingGroups > 0 || result.nextCursorState !== undefined;
      const withheldBy = withheldByOf();
      const itemsReturned = result.items?.length ?? result.streaks?.length ?? result.rows.length ?? result.totals.length;
      const draft = toCountDraft({
        res: result,
        clock: effectiveClock,
        threadInfo: cachedThreadInfo,
        indexRevision: indexV2.revision,
        ...(withheldBy === undefined ? {} : { withheldBy, withheldLeast: countCapped }),
      });
      return {
        kind: "draft",
        draft,
        telemetry: { capped: countCapped, itemsReturned },
      };
    }

    const req = ask.args as ParsedReadRequest;
    const picturesEngine = getPicturesFor(folder, machine, pictures);
    const eligibleImages = new Map<string, { readonly mediaType: string; readonly needsConvert: boolean }>();

    const inspectBlobImage = (hash: string): { readonly mediaType: string; readonly needsConvert: boolean } | undefined => {
      if (eligibleImages.has(hash)) return eligibleImages.get(hash);
      if (!view.holds(hash) || !blobs.has(hash)) return undefined;
      let head: Uint8Array;
      try {
        head = blobs.prefix(hash, IMAGE_SNIFF_BYTES);
      } catch {
        return undefined;
      }
      const detected = mediaTypeOf(head);
      if (detected === null) return undefined;
      if (WEB_IMAGE_TYPES.has(detected)) {
        const size = typeof blobs.size === "function" ? blobs.size(hash) : undefined;
        if (size !== undefined && size > MAX_IMAGE_BYTES) {
          if (picturesEngine === undefined) return undefined;
          const info = { mediaType: "image/jpeg", needsConvert: true };
          eligibleImages.set(hash, info);
          return info;
        }
        const info = { mediaType: detected, needsConvert: false };
        eligibleImages.set(hash, info);
        return info;
      }
      if (CONVERTIBLE_IMAGE_TYPES.has(detected)) {
        if (picturesEngine === undefined) return undefined;
        const info = { mediaType: "image/jpeg", needsConvert: true };
        eligibleImages.set(hash, info);
        return info;
      }
      return undefined;
    };

    const readEnv: ReadEnv = {
      caller: ask.caller,
      index: indexV2,
      ...(screenDb === undefined ? {} : { screenDb }),
      view,
      work,
      clock: effectiveClock,
      nowMs,
      gate,
      lookup,
      ...(presence === undefined ? {} : { presence }),
      ...(peopleDb === undefined ? {} : { peopleDb }),
      ...(placesDb === undefined ? {} : { placesDb }),
      handles: handlesMap,
      families,
      readDayDoc: (day) => readDayDocument(folder, day),
      listAvailableDays: (fromDay, toDay) => listAvailableDayFiles(folder, fromDay, toDay),
      recordBlobs: (record) => {
        const head = view.head(record);
        if (head === undefined || head.version === GONE) return [];
        const refs: { readonly hash: string; readonly mediaType: string }[] = [];
        for (const hash of view.blobsOf(head.version)) {
          const info = inspectBlobImage(hash);
          if (info !== undefined) refs.push({ hash, mediaType: info.mediaType });
        }
        return refs;
      },
      readBlobImage: (hash) => {
        const info = inspectBlobImage(hash);
        if (info === undefined) return undefined;
        return { hash, mediaType: info.mediaType, data: Buffer.alloc(0) };
      },
    };

    const result = executeRead(req, readEnv, ask.cursorState as ReadCursorState | undefined);

    const hydratedImages: SerializedReadImage[] = [];
    for (const img of result.images) {
      const info = eligibleImages.get(img.hash);
      if (info === undefined) continue;
      if (!info.needsConvert) {
        try {
          const bytes = blobs.bytes(img.hash);
          if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) continue;
          hydratedImages.push({
            hash: img.hash,
            mediaType: info.mediaType,
            dataBase64: bytes.toString("base64"),
            ...(img.caption === undefined ? {} : { caption: img.caption }),
            ...(img.sourceHandle === undefined ? {} : { sourceHandle: img.sourceHandle }),
            ...(img.row === undefined ? {} : { row: img.row }),
          });
        } catch {}
      } else if (picturesEngine !== undefined) {
        try {
          const served = await picturesEngine.picture(img.hash, "screen", fromBlob(blobs, img.hash));
          if (served === null || served.kept === null) continue;
          const bytes = served.kept.read();
          if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) continue;
          hydratedImages.push({
            hash: img.hash,
            mediaType: served.type,
            dataBase64: bytes.toString("base64"),
            ...(img.caption === undefined ? {} : { caption: img.caption }),
            ...(img.sourceHandle === undefined ? {} : { sourceHandle: img.sourceHandle }),
            ...(img.row === undefined ? {} : { row: img.row }),
          });
        } catch {}
      }
    }

    const readCapped = result.omittedImages > 0
      || result.nextCursorState !== undefined
      || result.arrived?.moreWaiting === true
      || result.fullBlocks?.some((b) => b.truncated) === true
      || result.contextGroups?.some((g) => (g.paging.earlier ?? 0) > 0 || (g.paging.later ?? 0) > 0) === true;
    const withheldBy = withheldByOf();
    const itemsReturned = countReadItems(result);
    const draft = toReadDraft({
      req,
      res: result,
      hydratedImages,
      clock: effectiveClock,
      nowMs,
      defaultMachine: machine,
      resolvedHandles: handlesMap,
      threadInfo: cachedThreadInfo,
      episodeMachine: cachedEpisodeMachine,
      photoBlob: photoBlobOf,
      indexRevision: indexV2.revision,
      ...(withheldBy === undefined ? {} : { withheldBy, withheldLeast: readCapped }),
    });

    return {
      kind: "draft",
      draft,
      telemetry: { capped: readCapped, itemsReturned },
    };
  } catch (error) {
    if (isV2Error(error)) {
      const withheldBy = activeGate !== undefined && Object.keys(activeGate.whyCounts).length > 0
        ? { ...activeGate.whyCounts }
        : undefined;
      return {
        kind: "error",
        error: serializeV2Error(error),
        ...(withheldBy === undefined ? {} : { withheldBy }),
        telemetry: {
          ...(vecMs === undefined ? {} : { vecMs: Math.round(vecMs) }),
          capped: false,
          itemsReturned: 0,
        },
      };
    }
    throw error;
  } finally {
    for (let i = ends.length - 1; i >= 0; i--) {
      try {
        ends[i]!();
      } catch {}
    }
  }
}
