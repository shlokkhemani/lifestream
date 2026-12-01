import {
  COLLECTION_CATALOG,
  COLLECTIONS,
  type SearchOrder,
  type V2Collection,
  type V2Error,
  type V2Family,
} from "./contract.js";
import type { V2ReadWireData } from "./draft.js";

export const V2_MAX_CHARS_CEILING = 16_000;
export const V2_INLINE_FULL_CHARS = 300;

export interface V2Image {
  readonly handle: string;
  readonly media_type: string;
  readonly data: string;
  readonly caption?: string;
  readonly day?: string;
  readonly at_ms?: number;
}

export interface V2WireResult<TData = unknown> {
  readonly data: TData;
  readonly text: string;
  readonly images: readonly V2Image[];
}

export function escapeTableCell(value: string): string {
  return value.replace(/\\/gu, "\\\\").replace(/\r?\n|\r/gu, " ").replace(/\|/gu, "\\|");
}

function sanitizeInlineText(value: string): string {
  return value.replace(/\r?\n|\r/gu, " ↵ ");
}

function sanitizeMetaText(value: string): string {
  return value.replace(/\r?\n|\r/gu, " ");
}

export function formatInteger(value: number | bigint): string {
  const str = typeof value === "bigint" ? value.toString() : String(Math.trunc(value));
  const negative = str.startsWith("-");
  const digits = negative ? str.slice(1) : str;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return negative ? `-${grouped}` : grouped;
}

export function formatDecimal(value: number | bigint, decimals = 2, minorUnits = false): string {
  if (minorUnits) {
    const raw = typeof value === "bigint" ? value : BigInt(Math.round(value));
    const negative = raw < 0n;
    const abs = negative ? -raw : raw;
    const factor = 10n ** BigInt(decimals);
    const whole = abs / factor;
    const frac = abs % factor;
    const wholeFormatted = formatInteger(whole);
    const sign = negative ? "-" : "";
    if (decimals === 0) return `${sign}${wholeFormatted}`;
    return `${sign}${wholeFormatted}.${frac.toString().padStart(decimals, "0")}`;
  }
  if (typeof value === "bigint") return formatInteger(value);
  if (!Number.isFinite(value)) return String(value);
  const fixed = value.toFixed(decimals);
  const dot = fixed.indexOf(".");
  if (dot === -1) return formatInteger(Number(fixed));
  const wholePart = fixed.slice(0, dot);
  const fracPart = fixed.slice(dot + 1);
  const negative = wholePart.startsWith("-");
  const digits = negative ? wholePart.slice(1) : wholePart;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/gu, ",");
  return `${negative ? "-" : ""}${grouped}.${fracPart}`;
}

function safeSlice(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

export function enforceMaxChars(text: string, maxChars: number): string {
  const limit = Math.min(Math.max(1, Math.floor(maxChars)), V2_MAX_CHARS_CEILING);
  if (text.length <= limit) return text;
  const marker = "\n…(truncated)";
  if (limit <= marker.length) return safeSlice(text, limit);
  const room = limit - marker.length;
  const prefix = safeSlice(text, room);
  const lastNewline = prefix.lastIndexOf("\n");
  if (lastNewline > 0) {
    return `${prefix.slice(0, lastNewline)}${marker}`;
  }
  return `${prefix}${marker}`;
}

function formatHandleBracket(handle: string): string {
  return handle.startsWith("[") && handle.endsWith("]") ? handle : `[${handle}]`;
}

function formatItemTime(time: string | undefined, itemOffset: string | undefined, hoistedOffset: string | undefined, itemPlace: string | undefined): string {
  if (time === undefined || time === "") return "";
  if (time === "all-day") return "all-day";
  if (itemOffset !== undefined && (hoistedOffset === undefined || itemOffset !== hoistedOffset)) {
    const place = itemPlace ? sanitizeMetaText(itemPlace) : "";
    return `${time}${itemOffset}${place ? ` (${place})` : ""}`;
  }
  return time;
}

function formatMetaParen(parts: readonly (string | undefined)[]): string {
  const clean = parts
    .filter((each): each is string => typeof each === "string" && each.length > 0)
    .map(sanitizeMetaText);
  return clean.length === 0 ? "" : ` (${clean.join(" · ")})`;
}

function formatDayHeading(day: string, weekday: string | undefined, offset: string | undefined, place: string | undefined, scheduled: boolean | undefined): string {
  const dayPart = weekday ? `${day} ${weekday}` : day;
  const metaParts: (string | undefined)[] = [offset];
  if (place) metaParts.push(place);
  if (scheduled) metaParts.push("scheduled");
  return `## ${dayPart}${formatMetaParen(metaParts)}`;
}

export interface V2CatalogFamily {
  readonly family: V2Family;
  readonly first_day?: string;
  readonly last_day?: string;
  readonly sources: readonly string[];
  readonly screen_vectors_ready?: boolean;
}

export interface V2CatalogData {
  readonly snapshot_day: string;
  readonly zone: string;
  readonly day_starts: string;
  readonly families: readonly V2CatalogFamily[];
}

const COLLECTION_NOTES: Readonly<Partial<Record<V2Collection, string>>> = {
  messages: " (person = counterparty; pass `from`/`to` when grouping by `hour`, `place`, or `query` over multi-year spans)",
  callaudio: "unjoined Mac audio calls have call=none",
  stays: "country uses full name e.g. India, Japan, United Kingdom",
};

function formatCatalogKeys(collection: V2Collection): string {
  const entry = COLLECTION_CATALOG[collection];
  return Object.entries(entry.keys)
    .map(([key, spec]) => (spec.kind === "enum" ? `${key}=${spec.values.join("|")}` : key))
    .join(", ");
}

function formatCatalogMeasures(collection: V2Collection): string | null {
  const entry = COLLECTION_CATALOG[collection];
  const entries = Object.entries(entry.measures);
  if (entries.length === 0) return null;
  const note = collection === "callaudio" || collection === "stays" ? COLLECTION_NOTES[collection] : undefined;
  return entries
    .map(([name, spec], index) => {
      const plus = spec.summable ? "+" : "";
      const showOps = !spec.summable && (collection === "payments" || collection === "days");
      const opsDetail = showOps ? `: ${spec.ops.join("/")}` : "";
      const extraNote = index === 0 && note !== undefined ? `; ${note}` : "";
      return `${name}${plus} (${spec.unit}${opsDetail}${extraNote})`;
    })
    .join(", ");
}

export function renderCatalog(data: V2CatalogData): string {
  const activeFamilies = data.families.filter(
    (item) => item.sources.length > 0 || (item.first_day !== undefined && item.last_day !== undefined),
  );
  const accessibleFamilySet = new Set<V2Family>(activeFamilies.map((item) => item.family));
  const lines: string[] = [
    `## Lifestream Data Catalog (catalog snapshot ${data.snapshot_day}; zone ${data.zone}, day starts ${data.day_starts})`,
    "Families (pass in `families`, sources in `sources`):",
  ];

  for (const item of activeFamilies) {
    const span = item.first_day !== undefined && item.last_day !== undefined ? ` (${item.first_day}..${item.last_day})` : "";
    const screenNote = item.family === "screen"
      ? (item.screen_vectors_ready ? " (sittings + window episodes; semantic vectors ready)" : " (sittings + window episodes)")
      : "";
    const sourcesText = item.sources.join(", ");
    lines.push(`- ${item.family}${span}: ${sourcesText}${screenNote}`);
  }

  lines.push("");
  lines.push("Countable Collections (required `collection` in `count`; `+` = summable measure):");

  for (const collection of COLLECTIONS) {
    const spec = COLLECTION_CATALOG[collection];
    if (!accessibleFamilySet.has(spec.family)) continue;
    const keysText = formatCatalogKeys(collection);
    const measuresText = formatCatalogMeasures(collection);
    const keyNote = collection === "messages" ? (COLLECTION_NOTES.messages ?? "") : "";
    const measurePart = measuresText === null ? "" : ` | measures: ${measuresText}`;
    lines.push(`- ${collection}: keys [${keysText}]${keyNote}${measurePart}`);
  }

  return lines.join("\n");
}

export interface V2ResolveActivitySpan {
  readonly label: string;
  readonly count: number;
  readonly first_day?: string;
  readonly last_day?: string;
}

export interface V2ResolveWindowCount {
  readonly label: string;
  readonly count: number;
  readonly more?: boolean;
}

export interface V2ResolveInWindow {
  readonly span: string;
  readonly counts: readonly V2ResolveWindowCount[];
  readonly last_day?: string;
  readonly partial?: boolean;
  readonly uncounted?: boolean;
}

export interface V2ResolveThreadSummary {
  readonly handle: string;
  readonly title: string;
  readonly source: string;
  readonly is_group?: boolean;
  readonly count: number;
  readonly unit_label?: string;
  readonly last_day?: string;
}

export interface V2ResolvePersonMatch {
  readonly type: "person";
  readonly handle: string;
  readonly name: string;
  readonly role?: "person" | "bot" | "business";
  readonly subtitle?: string;
  readonly contact_handles?: readonly string[];
  readonly activity?: readonly V2ResolveActivitySpan[];
  readonly in_window?: V2ResolveInWindow;
  readonly threads?: readonly V2ResolveThreadSummary[];
  readonly total_threads?: number;
  readonly call_transcripts?: readonly V2ResolveThreadSummary[];
  readonly ai_threads?: readonly V2ResolveThreadSummary[];
}

export interface V2ResolveThreadMatch {
  readonly type: "thread";
  readonly handle: string;
  readonly title: string;
  readonly source: string;
  readonly is_group?: boolean;
  readonly count: number;
  readonly unit_label?: string;
  readonly first_day?: string;
  readonly last_day?: string;
  readonly in_window?: V2ResolveInWindow;
}

export interface V2ResolvePlaceMatch {
  readonly type: "place";
  readonly handle: string;
  readonly name: string;
  readonly kind_label?: string;
  readonly subtitle?: string;
  readonly stays?: number;
  readonly first_day?: string;
  readonly last_day?: string;
}

export type V2ResolveMatch = V2ResolvePersonMatch | V2ResolveThreadMatch | V2ResolvePlaceMatch;

export interface V2ResolveSection {
  readonly label: string;
  readonly kind?: "query" | "id";
  readonly matches: readonly V2ResolveMatch[];
  readonly total?: number;
  readonly withheld?: boolean;
}

export interface V2ResolveData {
  readonly mode: "queries" | "ids";
  readonly count: number;
  readonly total_matches?: number;
  readonly updating?: boolean;
  readonly next_cursor?: string | null;
  readonly outside_access?: boolean;
  readonly sections: readonly V2ResolveSection[];
}

function sectionCountLabel(section: V2ResolveSection): string {
  const { matches } = section;
  if (section.withheld === true) return "withheld for privacy: not searched";
  const n = matches.length;
  if (n === 0) return "0 matches";
  const total = section.total ?? n;
  const count = total > n ? `${n} of ${formatInteger(total)}` : `${n}`;
  const many = total !== 1;
  if (matches.every((m) => m.type === "person")) return `${count} ${many ? "people" : "person"}`;
  if (matches.every((m) => m.type === "place")) return `${count} ${many ? "places" : "place"}`;
  if (matches.every((m) => m.type === "thread")) return `${count} ${many ? "threads" : "thread"}`;
  return `${count} ${many ? "matches" : "match"}`;
}

function formatResolveThreadItem(thread: V2ResolveThreadSummary, defaultSingular: string, defaultPlural: string): string {
  const sourcePart = thread.is_group ? `${thread.source} group` : thread.source;
  const unit = thread.unit_label ?? (thread.count === 1 ? defaultSingular : defaultPlural);
  const parts: string[] = [sourcePart, `${formatInteger(thread.count)} ${unit}`];
  if (thread.last_day) parts.push(`last ${thread.last_day}`);
  return `${formatHandleBracket(thread.handle)} ${JSON.stringify(thread.title)} (${parts.join(" · ")})`;
}

function inWindowLine(window: V2ResolveInWindow): string {
  if (window.uncounted) return `  in ${window.span}: not counted`;
  const counted = window.counts.filter((each) => each.count > 0 || each.more === true);
  const body = counted.length === 0
    ? `no activity${window.last_day ? ` (last ${window.last_day})` : ""}`
    : counted.map((each) => `${formatInteger(each.count)}${each.more ? "+" : ""} ${sanitizeMetaText(each.label)}`).join(", ");
  return `  in ${window.span}: ${body}${window.partial ? " (count stopped early)" : ""}`;
}

export function renderResolve(data: V2ResolveData): string {
  const totalMatches = data.total_matches ?? data.sections.reduce((acc, section) => acc + section.matches.length, 0);
  const inputWord = data.mode === "ids"
    ? (data.count === 1 ? "id" : "ids")
    : (data.count === 1 ? "query" : "queries");
  const headerParts = [
    "resolve",
    `${formatInteger(data.count)} ${inputWord}`,
    `${formatInteger(totalMatches)} ${totalMatches === 1 ? "match" : "matches"}`,
  ];
  if (data.updating) headerParts.push("updating: true");
  if (data.next_cursor) headerParts.push(`next_cursor: ${data.next_cursor}`);

  const lines: string[] = [headerParts.join(" | ")];
  if (data.outside_access) lines.push("notice: more matched outside your access");

  for (const section of data.sections) {
    lines.push("");
    const sectionTitle = (section.kind ?? (data.mode === "ids" ? "id" : "query")) === "query"
      ? JSON.stringify(section.label)
      : sanitizeMetaText(section.label);
    lines.push(`### ${sectionTitle} (${sectionCountLabel(section)})`);

    for (const match of section.matches) {
      if (match.type === "person") {
        const role = match.role ?? "person";
        const paren = formatMetaParen([role, match.subtitle]);
        const contacts = match.contact_handles && match.contact_handles.length > 0
          ? ` | ${match.contact_handles.map(sanitizeMetaText).join(", ")}`
          : "";
        lines.push(`- ${formatHandleBracket(match.handle)} ${sanitizeMetaText(match.name)}${paren}${contacts}`);

        if (match.activity && match.activity.length > 0) {
          const activityText = match.activity
            .map((a) => {
              const span = a.first_day && a.last_day ? ` (${a.first_day}..${a.last_day})` : "";
              return `${formatInteger(a.count)} ${sanitizeMetaText(a.label)}${span}`;
            })
            .join(", ");
          lines.push(`  activity: ${activityText}`);
        }
        if (match.in_window !== undefined) lines.push(inWindowLine(match.in_window));
        if (match.threads && match.threads.length > 0) {
          const total = match.total_threads;
          const label = total !== undefined && (total > 1 || total > match.threads.length)
            ? `threads (top ${match.threads.length} of ${total})`
            : `threads (${match.threads.length})`;
          const rendered = match.threads.map((t) => formatResolveThreadItem(t, "msg", "msgs")).join(" | ");
          lines.push(`  ${label}: ${rendered}`);
        }
        if (match.call_transcripts && match.call_transcripts.length > 0) {
          const rendered = match.call_transcripts.map((t) => formatResolveThreadItem(t, "call", "calls")).join(" | ");
          lines.push(`  call transcripts (${match.call_transcripts.length}): ${rendered}`);
        }
        if (match.ai_threads && match.ai_threads.length > 0) {
          const rendered = match.ai_threads.map((t) => formatResolveThreadItem(t, "turn", "turns")).join(" | ");
          lines.push(`  ai threads (${match.ai_threads.length}): ${rendered}`);
        }
      } else if (match.type === "thread") {
        const sourcePart = match.is_group ? `${sanitizeMetaText(match.source)} group` : sanitizeMetaText(match.source);
        const unit = match.unit_label ? sanitizeMetaText(match.unit_label) : (match.count === 1 ? "msg" : "msgs");
        const span = match.first_day && match.last_day
          ? `${match.first_day}..${match.last_day}`
          : (match.last_day ? `last ${match.last_day}` : undefined);
        const parts = [sourcePart, `${formatInteger(match.count)} ${unit}`, span].filter(Boolean);
        lines.push(`- ${formatHandleBracket(match.handle)} ${JSON.stringify(match.title)} (${parts.join(" · ")})`);
        if (match.in_window !== undefined) lines.push(inWindowLine(match.in_window));
      } else {
        const kindLabel = match.kind_label ?? "named place";
        const paren = formatMetaParen([kindLabel, match.subtitle]);
        let staysPart = "";
        if (match.stays !== undefined) {
          const span = match.first_day && match.last_day ? ` (${match.first_day}..${match.last_day})` : "";
          staysPart = ` | ${formatInteger(match.stays)} ${match.stays === 1 ? "stay" : "stays"}${span}`;
        }
        lines.push(`- ${formatHandleBracket(match.handle)} ${sanitizeMetaText(match.name)}${paren}${staysPart}`);
      }
    }
  }

  return lines.join("\n");
}

export interface V2SearchThreadItem {
  readonly handle: string;
  readonly time?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly speaker?: string;
  readonly text: string;
  readonly full?: boolean;
  readonly total_chars?: number;
}

export interface V2SearchThreadHit {
  readonly kind: "thread";
  readonly handle: string;
  readonly title: string;
  readonly source: string;
  readonly family: string;
  readonly day: string;
  readonly offset?: string;
  readonly place?: string;
  readonly scheduled?: boolean;
  readonly items: readonly V2SearchThreadItem[];
}

export interface V2SearchItemHit {
  readonly kind: "item";
  readonly handle: string;
  readonly family: string;
  readonly source: string;
  readonly day: string;
  readonly time?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly scheduled?: boolean;
  readonly header_fields?: readonly string[];
  readonly text?: string;
  readonly full?: boolean;
  readonly total_chars?: number;
}

export interface V2SearchScreenLine {
  readonly time?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly text: string;
}

export interface V2SearchScreenHit {
  readonly kind: "screen";
  readonly handle: string;
  readonly app: string;
  readonly title: string;
  readonly machine: string;
  readonly day: string;
  readonly time_span: string;
  readonly offset?: string;
  readonly place?: string;
  readonly lines: readonly V2SearchScreenLine[];
}

export type V2SearchHit = V2SearchThreadHit | V2SearchItemHit | V2SearchScreenHit;

export interface V2SearchUnscanned {
  readonly from?: string;
  readonly to?: string;
  readonly days?: number;
}

export interface V2SearchData {
  readonly query?: string;
  readonly order: SearchOrder;
  readonly group_by?: "thread" | "none";
  readonly matched_items?: number;
  readonly scope_label?: string;
  readonly next_cursor?: string | null;
  readonly next_cursor_more?: number;
  readonly scanned_from?: string;
  readonly unscanned?: V2SearchUnscanned;
  readonly semantic_unavailable?: boolean;
  readonly clamped_limit?: number;
  readonly outside_access?: boolean;
  readonly hits: readonly V2SearchHit[];
}

function sizeSuffix(full: boolean | undefined, textLength: number, totalChars: number | undefined): string {
  const effectiveChars = totalChars ?? textLength;
  if (full === true && effectiveChars <= V2_INLINE_FULL_CHARS) return " (full)";
  if (totalChars !== undefined) return ` (${formatInteger(totalChars)} chars)`;
  return "";
}

function searchCapNote(data: V2SearchData): string | undefined {
  const later = data.order === "oldest";
  const next = data.next_cursor ? "next_cursor continues" : "narrow from/to or add a rarer term";
  if (data.unscanned === undefined) {
    if (!data.scanned_from) return undefined;
    return `scan stopped early: matches ${later ? "after" : "before"} ${data.scanned_from} may be missing; ${next}`;
  }
  const read = data.scanned_from;
  const reach = read ? `searched ${later ? "forward" : "back"} to ${read} only` : "scan stopped early";
  const { from, to, days } = data.unscanned;
  const open = later ? from : to;
  const rest = from !== undefined && to !== undefined
    ? days === 0
      ? `the rest of ${read ?? from} not searched`
      : `${from === to ? from : `${from}..${to}`} (${formatInteger(days ?? 0)} ${read ? "more " : ""}${days === 1 ? "day" : "days"}) not searched`
    : read
      ? `${later ? "later" : "earlier"} days not searched`
      : open === undefined
        ? "no day searched"
        : `${open} and ${later ? "later" : "earlier"} days not searched`;
  return `${reach}; ${rest}; ${next}`;
}

export function renderSearch(data: V2SearchData): string {
  const queryPart = data.query !== undefined && data.query.length > 0
    ? `search ${JSON.stringify(data.query)}`
    : "search";
  const matchedItems = data.matched_items ?? data.hits.reduce((sum, hit) => {
    if (hit.kind === "thread") return sum + hit.items.length;
    if (hit.kind === "screen") return sum + Math.max(1, hit.lines.length);
    return sum + 1;
  }, 0);
  const unitWord = data.group_by === "none" ? "items" : "threads/items";
  const matchedDetail = `${formatInteger(matchedItems)} matched ${matchedItems === 1 ? "item" : "items"}${data.scope_label ? `, ${data.scope_label}` : ""}`;
  const cursorPart = data.next_cursor
    ? `${data.next_cursor}${data.next_cursor_more !== undefined ? ` (${formatInteger(data.next_cursor_more)} more)` : ""}`
    : "none";

  const headerParts = [
    queryPart,
    `order: ${data.order}`,
    `showing ${formatInteger(data.hits.length)} ${unitWord} (${matchedDetail})`,
    `next_cursor: ${cursorPart}`,
  ];
  const capNote = searchCapNote(data);
  if (capNote !== undefined) headerParts.push(capNote);
  if (data.semantic_unavailable) {
    headerParts.push("semantic: unavailable");
  }
  if (data.clamped_limit !== undefined) {
    headerParts.push(`clamped_limit: ${data.clamped_limit}`);
  }

  const blocks: string[] = [headerParts.join(" | ")];
  if (data.outside_access) {
    blocks[0] = `${blocks[0]}\nnotice: more matched outside your access`;
  }

  data.hits.forEach((hit, index) => {
    const num = index + 1;
    if (hit.kind === "thread") {
      const meta = formatMetaParen([hit.offset, hit.place, hit.scheduled ? "scheduled" : undefined]);
      const matchWord = hit.items.length === 1 ? "match" : "matches";
      const lines = [
        `${num}. ${formatHandleBracket(hit.handle)} thread ${JSON.stringify(hit.title)} (${sanitizeMetaText(hit.source)} · ${sanitizeMetaText(hit.family)}) — ${hit.items.length} ${matchWord} on ${hit.day}${meta}`,
      ];
      for (const item of hit.items) {
        const t = formatItemTime(item.time, item.offset, hit.offset, item.place);
        const timePrefix = t ? `${t} ` : "";
        const speakerPrefix = item.speaker ? `${sanitizeMetaText(item.speaker)}: ` : "";
        const suffix = sizeSuffix(item.full, item.text.length, item.total_chars);
        lines.push(`   ${timePrefix}${formatHandleBracket(item.handle)} ${speakerPrefix}${sanitizeInlineText(item.text)}${suffix}`);
      }
      blocks.push(lines.join("\n"));
    } else if (hit.kind === "item") {
      const dateTime = hit.time ? `${hit.day} ${hit.time}` : hit.day;
      const meta = formatMetaParen([hit.offset, hit.place, hit.scheduled ? "scheduled" : undefined]);
      const suffix = sizeSuffix(hit.full, hit.text?.length ?? 0, hit.total_chars);
      const lines: string[] = [];
      if (hit.header_fields && hit.header_fields.length > 0) {
        lines.push(`${num}. ${formatHandleBracket(hit.handle)} ${sanitizeMetaText(hit.family)} · ${sanitizeMetaText(hit.source)} · ${dateTime}${meta} | ${hit.header_fields.map(sanitizeMetaText).join(" | ")}${suffix}`);
        if (hit.text !== undefined && hit.text.length > 0) {
          for (const subline of hit.text.split(/\r?\n|\r/u)) {
            lines.push(`   ${subline}`);
          }
        }
      } else if (hit.text !== undefined && hit.text.length > 0 && !/[\r\n]/u.test(hit.text) && hit.full === true && (hit.total_chars ?? hit.text.length) <= V2_INLINE_FULL_CHARS) {
        lines.push(`${num}. ${formatHandleBracket(hit.handle)} ${sanitizeMetaText(hit.family)} · ${sanitizeMetaText(hit.source)} · ${dateTime}${meta} | ${hit.text}${suffix}`);
      } else {
        lines.push(`${num}. ${formatHandleBracket(hit.handle)} ${sanitizeMetaText(hit.family)} · ${sanitizeMetaText(hit.source)} · ${dateTime}${meta}${suffix}`);
        if (hit.text !== undefined && hit.text.length > 0) {
          for (const subline of hit.text.split(/\r?\n|\r/u)) {
            lines.push(`   ${subline}`);
          }
        }
      }
      blocks.push(lines.join("\n"));
    } else {
      const meta = formatMetaParen([hit.offset, hit.place, "seen on screen"]);
      const lines = [
        `${num}. ${formatHandleBracket(hit.handle)} screen · ${sanitizeMetaText(hit.app)} ${JSON.stringify(hit.title)} (${sanitizeMetaText(hit.machine)}) — ${hit.day} ${hit.time_span}${meta}`,
      ];
      for (const line of hit.lines) {
        const t = formatItemTime(line.time, line.offset, hit.offset, line.place);
        const timePrefix = t ? `${t} ` : "";
        lines.push(`   ${timePrefix}${sanitizeInlineText(line.text)}`);
      }
      blocks.push(lines.join("\n"));
    }
  });

  return blocks.join("\n\n");
}

export interface V2CountTotalEntry {
  readonly value: string;
  readonly partition?: string;
  readonly facts: number;
  readonly handle: string;
}

export interface V2CountGroupRow {
  readonly cells: readonly string[];
  readonly handle: string;
}

export interface V2CountStreakRow {
  readonly from_day: string;
  readonly to_day: string;
  readonly days: number;
  readonly top_place: string;
  readonly handle: string;
}

export interface V2CountItemRow {
  readonly day: string;
  readonly time: string;
  readonly keys: readonly string[];
  readonly measures: readonly string[];
  readonly handle: string;
}

export type V2CountTable =
  | { readonly kind: "groups"; readonly columns: readonly string[]; readonly rows: readonly V2CountGroupRow[] }
  | { readonly kind: "streak"; readonly rows: readonly V2CountStreakRow[] }
  | { readonly kind: "item"; readonly key_columns: readonly string[]; readonly measure_columns: readonly string[]; readonly rows: readonly V2CountItemRow[] };

export interface V2CountData {
  readonly collection: V2Collection;
  readonly op_spec: string;
  readonly scope_label: string;
  readonly matched_total: number;
  readonly matched_valued?: number;
  readonly matched_missing?: number;
  readonly scanned_from?: string;
  readonly totals?: readonly V2CountTotalEntry[];
  readonly table?: V2CountTable;
  readonly next_cursor?: string | null;
  readonly more_groups?: number;
  readonly more_label?: string;
  readonly outside_access?: boolean;
}

export function renderCount(data: V2CountData): string {
  const matchedPart = data.matched_valued !== undefined
    ? `matched: ${formatInteger(data.matched_valued)} of ${formatInteger(data.matched_total)} valued facts (${formatInteger(data.matched_missing ?? Math.max(0, data.matched_total - data.matched_valued))} missing)`
    : `matched: ${formatInteger(data.matched_total)} ${data.matched_total === 1 ? "fact" : "facts"}`;

  const headerParts = [
    `count ${data.collection}`,
    data.op_spec,
    data.scope_label,
    matchedPart,
  ];
  if (data.scanned_from) {
    headerParts.push(`scanned_from: ${data.scanned_from} (capped)`);
  }

  const lines: string[] = [headerParts.join(" | ")];

  if (data.totals && data.totals.length > 0) {
    const renderedTotals = data.totals
      .map((entry) => {
        const part = entry.partition ? ` ${entry.partition}` : "";
        const factWord = entry.facts === 1 ? "fact" : "facts";
        return `${entry.value}${part} (${formatInteger(entry.facts)} ${factWord}) ${formatHandleBracket(entry.handle)}`;
      })
      .join(" | ");
    lines.push(`totals: ${renderedTotals}`);
  }

  if (data.table !== undefined) {
    lines.push("");
    if (data.table.kind === "groups") {
      const headers = [...data.table.columns, "handle"].map(escapeTableCell);
      lines.push(headers.join(" | "));
      for (const row of data.table.rows) {
        const cells = [...row.cells.map(escapeTableCell), formatHandleBracket(row.handle)];
        lines.push(cells.join(" | "));
      }
    } else if (data.table.kind === "streak") {
      lines.push("from_day | to_day | days | top_place | handle");
      for (const row of data.table.rows) {
        lines.push([
          escapeTableCell(row.from_day),
          escapeTableCell(row.to_day),
          formatInteger(row.days),
          escapeTableCell(row.top_place),
          formatHandleBracket(row.handle),
        ].join(" | "));
      }
    } else {
      const headers = ["day", "time", ...data.table.key_columns, ...data.table.measure_columns, "handle"].map(escapeTableCell);
      lines.push(headers.join(" | "));
      for (const row of data.table.rows) {
        const cells = [
          escapeTableCell(row.day),
          escapeTableCell(row.time),
          ...row.keys.map(escapeTableCell),
          ...row.measures.map(escapeTableCell),
          formatHandleBracket(row.handle),
        ];
        lines.push(cells.join(" | "));
      }
    }
  }

  const moreLabel = data.more_label ?? (data.table?.kind === "item" ? "items" : "groups");
  const cursorText = data.next_cursor
    ? `${data.next_cursor}${data.more_groups !== undefined ? ` (${formatInteger(data.more_groups)} more ${moreLabel})` : ""}`
    : "none";
  lines.push(`next_cursor: ${cursorText}`);

  if (data.outside_access) {
    lines.push("notice: more matched outside your access");
  }

  return lines.join("\n");
}

export interface V2ReadContextItem {
  readonly handle: string;
  readonly time?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly anchor?: boolean;
  readonly speaker?: string;
  readonly text: string;
  readonly screen_provenance?: string;
}

export interface V2ReadContextDay {
  readonly day: string;
  readonly weekday?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly scheduled?: boolean;
  readonly items: readonly V2ReadContextItem[];
}

export interface V2ReadContextData {
  readonly kind: "context";
  readonly header_target: string;
  readonly span_label?: string;
  readonly showing_label: string;
  readonly prev_cursor?: string | null;
  readonly prev_detail?: string;
  readonly next_cursor?: string | null;
  readonly next_detail?: string;
  readonly outside_access?: boolean;
  readonly days: readonly V2ReadContextDay[];
}

export interface V2ReadSummaryBullet {
  readonly category: string;
  readonly text: string;
}

export interface V2ReadSummaryDay {
  readonly day: string;
  readonly weekday?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly scheduled?: boolean;
  readonly bullets: readonly V2ReadSummaryBullet[];
}

export interface V2ReadSummaryWeek {
  readonly from_day: string;
  readonly to_day: string;
  readonly note?: string;
  readonly bullets: readonly V2ReadSummaryBullet[];
}

export interface V2ReadSummaryData {
  readonly kind: "summary";
  readonly span_label: string;
  readonly filter_label?: string;
  readonly freshness?: string;
  readonly next_cursor?: string | null;
  readonly next_detail?: string;
  readonly outside_access?: boolean;
  readonly days?: readonly V2ReadSummaryDay[];
  readonly weeks?: readonly V2ReadSummaryWeek[];
}

export interface V2ReadTimelineItem {
  readonly kind: "item";
  readonly handle: string;
  readonly time?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly family?: string;
  readonly source?: string;
  readonly thread_handle?: string;
  readonly speaker?: string;
  readonly text: string;
  readonly transcript?: "pending" | "none";
}

export interface V2ReadTimelineScreen {
  readonly kind: "screen";
  readonly handle: string;
  readonly time_span: string;
  readonly offset?: string;
  readonly place?: string;
  readonly app: string;
  readonly title: string;
  readonly machine: string;
  readonly active_tenths: number;
}

export interface V2ReadTimelineDigest {
  readonly kind: "digest";
  readonly handle?: string;
  readonly time_span?: string;
  readonly offset?: string;
  readonly family: string;
  readonly source: string;
  readonly text: string;
  readonly open_families?: readonly string[];
  readonly open_sources?: readonly string[];
}

export type V2ReadTimelineEntry = V2ReadTimelineItem | V2ReadTimelineScreen | V2ReadTimelineDigest;

export interface V2ReadTimelineDay {
  readonly day: string;
  readonly weekday?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly scheduled?: boolean;
  readonly entries: readonly V2ReadTimelineEntry[];
}

export interface V2ReadItemsData {
  readonly kind: "items";
  readonly scope_label: string;
  readonly freshness?: string;
  readonly prev_cursor?: string | null;
  readonly prev_detail?: string;
  readonly next_cursor?: string | null;
  readonly next_detail?: string;
  readonly outside_access?: boolean;
  readonly days: readonly V2ReadTimelineDay[];
}

export interface V2ReadPriorVersion {
  readonly version: number;
  readonly at: string;
  readonly offset?: string;
  readonly chars: number;
  readonly text: string;
}

export interface V2ReadFullRecord {
  readonly handle: string;
  readonly family: string;
  readonly source: string;
  readonly day: string;
  readonly time?: string;
  readonly offset?: string;
  readonly place?: string;
  readonly header_fields?: readonly string[];
  readonly total_chars: number;
  readonly slice_start?: number;
  readonly slice_end?: number;
  readonly text: string;
  readonly current_version?: { readonly at: string; readonly chars: number };
  readonly prior_versions?: readonly V2ReadPriorVersion[];
  readonly next_cursor?: string | null;
  readonly images_attached?: number;
  readonly images_omitted?: number;
  readonly images_next_cursor?: string | null;
}

export interface V2ReadFullData {
  readonly kind: "full";
  readonly records: readonly V2ReadFullRecord[];
  readonly outside_access?: boolean;
}

export interface V2ReadEntityData {
  readonly kind: "entity";
  readonly handle: string;
  readonly entity_type: "person" | "place";
  readonly name: string;
  readonly subtitle?: string;
  readonly contact_handles?: readonly string[];
  readonly activity?: readonly V2ResolveActivitySpan[];
  readonly summary_bullets?: readonly V2ReadSummaryBullet[];
  readonly days?: readonly V2ReadTimelineDay[];
  readonly next_cursor?: string | null;
  readonly outside_access?: boolean;
}

export interface V2ReadGroupData {
  readonly kind: "group";
  readonly handle: string;
  readonly title: string;
  readonly total?: number;
  readonly shown: number;
  readonly next_cursor?: string | null;
  readonly next_detail?: string;
  readonly outside_access?: boolean;
  readonly days: readonly V2ReadTimelineDay[];
}

export interface V2ReadArrivedLine {
  readonly handle: string;
  readonly day: string;
  readonly time?: string;
  readonly offset?: string;
  readonly family: string;
  readonly source?: string;
  readonly text: string;
  readonly transcript?: "pending" | "none";
}

export interface V2ReadArrivedAlso {
  readonly source: string;
  readonly count: number;
  readonly from: string;
  readonly to: string;
}

export interface V2ReadArrivedData {
  readonly kind: "arrived";
  readonly window_label: string;
  readonly as_of: string;
  readonly mark: string;
  readonly has_more: boolean;
  readonly reset?: string;
  readonly outside_access?: boolean;
  readonly include_mark_guidance?: boolean;
  readonly lines: readonly V2ReadArrivedLine[];
  readonly changed: readonly V2ReadArrivedLine[];
  readonly also: readonly V2ReadArrivedAlso[];
}

export type V2ReadData =
  | V2ReadContextData
  | V2ReadSummaryData
  | V2ReadItemsData
  | V2ReadFullData
  | V2ReadEntityData
  | V2ReadGroupData
  | V2ReadArrivedData;

const SUMMARY_CATEGORY_ORDER: readonly string[] = [
  "where",
  "health",
  "calendar",
  "messages",
  "calls",
  "mail",
  "money",
  "screen",
  "photos",
  "also",
];

function orderSummaryBullets(bullets: readonly V2ReadSummaryBullet[]): V2ReadSummaryBullet[] {
  const rank = (category: string): number => {
    const idx = SUMMARY_CATEGORY_ORDER.indexOf(category);
    return idx === -1 ? SUMMARY_CATEGORY_ORDER.length - 0.5 : idx;
  };
  return [...bullets].sort((a, b) => rank(a.category) - rank(b.category));
}

function formatCursorWithDetail(cursor: string | null | undefined, detail: string | undefined): string {
  if (!cursor) return "none";
  return detail ? `${cursor} (${detail})` : cursor;
}

export function formatScreenActivity(activeTenths: number): string {
  if (activeTenths <= 0) return "no active time";
  const minutes = Math.round(activeTenths / 600);
  return minutes < 1 ? "under 1 min active" : `${formatInteger(minutes)} min active`;
}

function digestOpen(entry: V2ReadTimelineDigest): string {
  const named = [
    ...(entry.open_families === undefined ? [] : [`families ${JSON.stringify(entry.open_families.map(sanitizeMetaText))}`]),
    ...(entry.open_sources === undefined ? [] : [`sources ${JSON.stringify(entry.open_sources.map(sanitizeMetaText))}`]),
  ];
  return named.length === 0 ? "" : ` (read this day with ${named.join(" and ")})`;
}

function timelineEntryLine(entry: V2ReadTimelineEntry, day: V2ReadTimelineDay): string {
  if (entry.kind === "digest") {
    const t = formatItemTime(entry.time_span, entry.offset, day.offset, undefined);
    const handlePart = entry.handle === undefined ? "" : `${formatHandleBracket(entry.handle)} `;
    return `${t ? `${t} ` : ""}${handlePart}${sanitizeMetaText(entry.family)} · ${sanitizeMetaText(entry.source)}: ${sanitizeInlineText(entry.text)}${digestOpen(entry)}`;
  }
  if (entry.kind === "screen") {
    const t = formatItemTime(entry.time_span, entry.offset, day.offset, entry.place);
    return `${t} ${formatHandleBracket(entry.handle)} screen · ${sanitizeMetaText(entry.app)} ${JSON.stringify(entry.title)} (${sanitizeMetaText(entry.machine)} · ${formatScreenActivity(entry.active_tenths)})`;
  }
  const t = formatItemTime(entry.time, entry.offset, day.offset, entry.place);
  const timePart = t ? `${t} ` : "";
  const famSource = entry.family && entry.source
    ? `${sanitizeMetaText(entry.family)} · ${sanitizeMetaText(entry.source)}`
    : sanitizeMetaText(entry.family ?? entry.source ?? "");
  const threadPart = entry.thread_handle ? ` ${formatHandleBracket(entry.thread_handle)}` : "";
  const speakerPart = entry.speaker ? ` ${sanitizeMetaText(entry.speaker)}` : "";
  const prefixHead = `${famSource}${threadPart}${speakerPart}`.trim();
  const prefix = prefixHead.length > 0 ? `${prefixHead}: ` : "";
  const badge = entry.transcript ? ` [transcript: ${entry.transcript}]` : "";
  return `${timePart}${formatHandleBracket(entry.handle)} ${prefix}${sanitizeInlineText(entry.text)}${badge}`;
}

function renderArrivedLine(item: V2ReadArrivedLine): string {
  const timePart = item.time ? `${item.day} ${item.time}${item.offset ?? ""}` : item.day;
  const sourcePart = item.source ? ` · ${sanitizeMetaText(item.source)}` : "";
  const badge = item.transcript ? ` [transcript: ${item.transcript}]` : "";
  return `- ${timePart} ${formatHandleBracket(item.handle)} ${sanitizeMetaText(item.family)}${sourcePart}: ${sanitizeInlineText(item.text)}${badge}`;
}

export interface V2ReadPage {
  readonly grow: "forward" | "backward" | "around";
  readonly anchor?: readonly [number, number];
  readonly earlier?: number;
  readonly later?: number;
  readonly total?: number;
}

export interface V2PageCursors {
  readonly prev?: (row: number) => string;
  readonly next?: (row: number) => string;
}

export type V2ReadPaper = (block: number) => { readonly page: V2ReadPage; readonly cursors: V2PageCursors } | undefined;

export type V2KeptRows = readonly (readonly [number, number] | null)[];

export interface V2PrintOptions {
  readonly maxChars: number;
  readonly paper?: V2ReadPaper;
  readonly bind?: (block: V2ReadData) => V2ReadData;
  readonly kept?: V2KeptRows;
}

export interface V2PrintedRead {
  readonly data: V2ReadWireData;
  readonly text: string;
  readonly kept: V2KeptRows;
}

interface PrintRow {
  readonly group?: string;
  readonly lines: readonly string[];
  readonly handle?: string;
}

interface PageCut {
  readonly shown: number;
  readonly total?: number;
  readonly earlier?: number;
  readonly later?: number;
  readonly prev?: string | null;
  readonly next: string | null;
  readonly unreached: number;
}

interface PagedBlock {
  readonly rows: readonly PrintRow[];
  readonly prev?: string | null;
  readonly next: string | null;
  readonly head: (cut: PageCut) => string[];
}

type PagedReadData = Exclude<V2ReadData, V2ReadFullData | V2ReadArrivedData>;

const CURSOR_ROOM = "cur_9999999999999999";
const FORWARD: V2ReadPage = { grow: "forward" };
const CLIP_KEEP_MIN = 40;

function joinedLength(lines: readonly string[]): number {
  return lines.reduce((sum, line) => sum + line.length, 0) + Math.max(0, lines.length - 1);
}

function unreachedLine(count: number): string {
  return `(${formatInteger(count)} more not shown)`;
}

function rowsCost(rows: readonly PrintRow[], lo: number, hi: number): number {
  let cost = 0;
  let group: string | undefined;
  for (let i = lo; i <= hi; i++) {
    const row = rows[i]!;
    if (row.group !== undefined && row.group !== group) cost += 2 + row.group.length;
    group = row.group;
    for (const line of row.lines) cost += 1 + line.length;
  }
  return cost;
}

function assembleBlock(head: readonly string[], rows: readonly PrintRow[], unreached: number): string {
  const out = [...head];
  let group: string | undefined;
  for (const row of rows) {
    if (row.group !== undefined && row.group !== group) out.push("", row.group);
    group = row.group;
    out.push(...row.lines);
  }
  if (unreached > 0) out.push("", unreachedLine(unreached));
  return out.join("\n");
}

function clipRow(row: PrintRow, room: number): PrintRow {
  const suffix = row.handle === undefined ? " …(clipped)" : ` …(clipped; read ${formatHandleBracket(row.handle)} for all of it)`;
  const lines: string[] = [];
  let used = row.group === undefined ? 0 : 2 + row.group.length;
  for (const line of row.lines) {
    if (used + 1 + line.length <= room) {
      lines.push(line);
      used += 1 + line.length;
      continue;
    }
    lines.push(`${safeSlice(line, Math.max(CLIP_KEEP_MIN, room - used - 1 - suffix.length))}${suffix}`);
    break;
  }
  return { ...row, lines };
}

function sliceNested<T, K extends keyof T>(groups: readonly T[], key: K, lo: number, hi: number): T[] {
  const out: T[] = [];
  let at = 0;
  for (const group of groups) {
    const list = group[key] as unknown as readonly unknown[];
    const kept = list.filter((_, i) => at + i >= lo && at + i <= hi);
    at += list.length;
    if (kept.length > 0) out.push({ ...group, [key]: kept });
  }
  return out;
}

const DIGEST_HEAD = "summarised (open a line's handle, or read this day again with what it names):";
const FRAME_HEAD = "timeline:";

function timelineRows(days: readonly V2ReadTimelineDay[]): PrintRow[] {
  const rows: PrintRow[] = [];
  for (const day of days) {
    const heading = formatDayHeading(day.day, day.weekday, day.offset, day.place, day.scheduled);
    const digested = day.entries.some((entry) => entry.kind === "digest");
    for (const entry of day.entries) {
      const group = !digested ? heading : entry.kind === "digest" ? `${heading}\n${DIGEST_HEAD}` : FRAME_HEAD;
      rows.push({ group, lines: [timelineEntryLine(entry, day)], ...(entry.handle === undefined ? {} : { handle: entry.handle }) });
    }
  }
  return rows;
}

function contextRows(days: readonly V2ReadContextDay[]): PrintRow[] {
  const rows: PrintRow[] = [];
  for (const day of days) {
    const heading = formatDayHeading(day.day, day.weekday, day.offset, day.place, day.scheduled);
    for (const item of day.items) {
      const t = formatItemTime(item.time, item.offset, day.offset, item.place);
      const timePart = t ? `${t} ` : "";
      const star = item.anchor ? "★ " : "";
      const speaker = item.speaker ? `${sanitizeMetaText(item.speaker)}: ` : "";
      const provenance = item.screen_provenance ? ` (${sanitizeMetaText(item.screen_provenance)})` : "";
      rows.push({
        group: heading,
        lines: [`${timePart}${formatHandleBracket(item.handle)} ${star}${speaker}${sanitizeInlineText(item.text)}${provenance}`],
        handle: item.handle,
      });
    }
  }
  return rows;
}

function summaryBulletLine(bullet: V2ReadSummaryBullet): string {
  return `- ${sanitizeMetaText(bullet.category)}: ${sanitizeInlineText(bullet.text)}`;
}

function earlierLater(count: number | undefined, word: string, fallback: string | undefined): string | undefined {
  if (count === undefined) return fallback;
  return count > 0 ? `${formatInteger(count)} ${word}` : undefined;
}

function contextShowing(data: V2ReadContextData, cut: PageCut): string {
  return cut.total === undefined ? data.showing_label : `showing ${formatInteger(cut.shown)} of ${formatInteger(cut.total)} items`;
}

function isWeekly(data: V2ReadSummaryData): boolean {
  return data.weeks !== undefined && data.weeks.length > 0;
}

function contextBlock(data: V2ReadContextData): PagedBlock {
  return {
    rows: contextRows(data.days),
    prev: data.prev_cursor ?? null,
    next: data.next_cursor ?? null,
    head: (cut) => {
      const headerParts = ["read context", sanitizeMetaText(data.header_target)];
      if (data.span_label) headerParts.push(sanitizeMetaText(data.span_label));
      headerParts.push(sanitizeMetaText(contextShowing(data, cut)));
      const lines = [
        headerParts.join(" | "),
        `prev_cursor: ${formatCursorWithDetail(cut.prev, earlierLater(cut.earlier, "earlier", data.prev_detail))} | next_cursor: ${formatCursorWithDetail(cut.next, earlierLater(cut.later, "later", data.next_detail))}`,
      ];
      if (data.outside_access) lines.push("notice: more matched outside your access");
      return lines;
    },
  };
}

function summaryBlock(data: V2ReadSummaryData): PagedBlock {
  const rows: PrintRow[] = isWeekly(data)
    ? data.weeks!.map((week) => ({
        lines: ["", `## Week ${week.from_day}..${week.to_day}${week.note ? ` (${sanitizeMetaText(week.note)})` : ""}`, ...week.bullets.map(summaryBulletLine)],
      }))
    : (data.days ?? []).map((day) => ({
        lines: ["", formatDayHeading(day.day, day.weekday, day.offset, day.place, day.scheduled), ...orderSummaryBullets(day.bullets).map(summaryBulletLine)],
      }));
  return {
    rows,
    next: data.next_cursor ?? null,
    head: (cut) => {
      const lines = [[
        "read summary",
        sanitizeMetaText(data.span_label),
        sanitizeMetaText(data.filter_label ?? "all families"),
        `next_cursor: ${formatCursorWithDetail(cut.next, data.next_detail)}`,
      ].join(" | ")];
      if (data.freshness) lines.push(`freshness: ${sanitizeMetaText(data.freshness)}`);
      if (data.outside_access) lines.push("notice: more matched outside your access");
      return lines;
    },
  };
}

function itemsBlock(data: V2ReadItemsData): PagedBlock {
  return {
    rows: timelineRows(data.days),
    ...(data.prev_cursor === undefined ? {} : { prev: data.prev_cursor }),
    next: data.next_cursor ?? null,
    head: (cut) => {
      const headerParts = ["read items", sanitizeMetaText(data.scope_label)];
      if (cut.prev === undefined) headerParts.push(`next_cursor: ${formatCursorWithDetail(cut.next, data.next_detail)}`);
      const lines = [headerParts.join(" | ")];
      if (cut.prev !== undefined) {
        lines.push(`prev_cursor: ${formatCursorWithDetail(cut.prev, data.prev_detail)} | next_cursor: ${formatCursorWithDetail(cut.next, data.next_detail)}`);
      }
      if (data.freshness) lines.push(`freshness: ${sanitizeMetaText(data.freshness)}`);
      if (data.outside_access) lines.push("notice: more matched outside your access");
      return lines;
    },
  };
}

function entityBlock(data: V2ReadEntityData): PagedBlock {
  return {
    rows: timelineRows(data.days ?? []),
    next: data.next_cursor ?? null,
    head: (cut) => {
      const lines = [[
        "read entity",
        `${formatHandleBracket(data.handle)} ${sanitizeMetaText(data.name)}${formatMetaParen([data.entity_type, data.subtitle])}`,
        `next_cursor: ${cut.next ?? "none"}`,
      ].join(" | ")];
      if (data.outside_access) lines.push("notice: more matched outside your access");
      if (data.contact_handles && data.contact_handles.length > 0) {
        lines.push(`handles: ${data.contact_handles.map(sanitizeMetaText).join(", ")}`);
      }
      if (data.activity && data.activity.length > 0) {
        const activityText = data.activity
          .map((a) => `${formatInteger(a.count)} ${sanitizeMetaText(a.label)}${a.first_day && a.last_day ? ` (${a.first_day}..${a.last_day})` : ""}`)
          .join(", ");
        lines.push(`activity: ${activityText}`);
      }
      if (data.summary_bullets && data.summary_bullets.length > 0) {
        lines.push("");
        for (const bullet of orderSummaryBullets(data.summary_bullets)) lines.push(summaryBulletLine(bullet));
      }
      return lines;
    },
  };
}

function groupBlock(data: V2ReadGroupData): PagedBlock {
  return {
    rows: timelineRows(data.days),
    next: data.next_cursor ?? null,
    head: (cut) => {
      const countPart = data.total !== undefined
        ? `showing ${formatInteger(cut.shown)} of ${formatInteger(data.total)} items`
        : `showing ${formatInteger(cut.shown)} ${cut.shown === 1 ? "item" : "items"}`;
      const lines = [[
        "read group",
        `${formatHandleBracket(data.handle)} ${sanitizeMetaText(data.title)}`,
        countPart,
        `next_cursor: ${formatCursorWithDetail(cut.next, data.next_detail)}`,
      ].join(" | ")];
      if (data.outside_access) lines.push("notice: more matched outside your access");
      return lines;
    },
  };
}

function pagedBlockOf(data: PagedReadData): PagedBlock {
  switch (data.kind) {
    case "context":
      return contextBlock(data);
    case "summary":
      return summaryBlock(data);
    case "items":
      return itemsBlock(data);
    case "entity":
      return entityBlock(data);
    case "group":
      return groupBlock(data);
  }
}

function keptBlock(data: PagedReadData, cut: PageCut, lo: number, hi: number): V2ReadData {
  switch (data.kind) {
    case "context": {
      const prevDetail = earlierLater(cut.earlier, "earlier", data.prev_detail);
      const nextDetail = earlierLater(cut.later, "later", data.next_detail);
      const { prev_detail: _prev, next_detail: _next, ...rest } = data;
      return {
        ...rest,
        showing_label: contextShowing(data, cut),
        prev_cursor: cut.prev ?? null,
        ...(prevDetail === undefined ? {} : { prev_detail: prevDetail }),
        next_cursor: cut.next,
        ...(nextDetail === undefined ? {} : { next_detail: nextDetail }),
        days: sliceNested(data.days, "items", lo, hi),
      };
    }
    case "summary":
      return {
        ...data,
        next_cursor: cut.next,
        ...(isWeekly(data) ? { weeks: data.weeks!.slice(lo, hi + 1) } : data.days === undefined ? {} : { days: data.days.slice(lo, hi + 1) }),
      };
    case "items":
      return {
        ...data,
        ...(cut.prev === undefined ? {} : { prev_cursor: cut.prev }),
        next_cursor: cut.next,
        days: sliceNested(data.days, "entries", lo, hi),
      };
    case "entity":
      return {
        ...data,
        next_cursor: cut.next,
        ...(data.days === undefined ? {} : { days: sliceNested(data.days, "entries", lo, hi) }),
      };
    case "group":
      return { ...data, shown: cut.shown, next_cursor: cut.next, days: sliceNested(data.days, "entries", lo, hi) };
  }
}

function growRows(block: PagedBlock, page: V2ReadPage, fits: (lo: number, hi: number) => boolean): readonly [number, number] {
  const n = block.rows.length;
  const seed = page.grow === "backward" ? n - 1 : page.grow === "around" ? Math.min(n - 1, Math.max(0, page.anchor?.[0] ?? 0)) : 0;
  let lo = seed;
  let hi = seed;
  if (!fits(lo, hi)) return [lo, hi];
  if (page.grow === "forward") {
    while (hi + 1 < n && fits(lo, hi + 1)) hi += 1;
  } else if (page.grow === "backward") {
    while (lo > 0 && fits(lo - 1, hi)) lo -= 1;
  } else {
    const anchorEnd = Math.min(n - 1, Math.max(seed, page.anchor?.[1] ?? seed));
    while (hi < anchorEnd && fits(lo, hi + 1)) hi += 1;
    let up = true;
    let down = true;
    while (up || down) {
      if (up) {
        if (lo > 0 && fits(lo - 1, hi)) lo -= 1;
        else up = false;
      }
      for (let step = 0; step < 2 && down; step++) {
        if (hi + 1 < n && fits(lo, hi + 1)) hi += 1;
        else down = false;
      }
    }
  }
  return [lo, hi];
}

function printBlock(
  block: PagedBlock,
  page: V2ReadPage,
  cursors: V2PageCursors,
  budget: number,
  fixed: readonly [number, number] | null | undefined,
): { readonly text: string; readonly cut: PageCut; readonly lo: number; readonly hi: number } {
  const n = block.rows.length;
  const prevApplies = block.prev !== undefined || cursors.prev !== undefined;
  const widest: PageCut = {
    shown: n,
    ...(page.total === undefined ? {} : { total: page.total }),
    ...(page.earlier === undefined ? {} : { earlier: page.earlier + n }),
    ...(page.later === undefined ? {} : { later: page.later + n }),
    ...(prevApplies ? { prev: CURSOR_ROOM } : {}),
    next: CURSOR_ROOM,
    unreached: n,
  };
  const mayLeaveRows = (page.grow !== "backward" && cursors.next === undefined) || (page.grow !== "forward" && cursors.prev === undefined);
  const fixedCost = joinedLength(block.head(widest)) + (mayLeaveRows ? 2 + unreachedLine(n).length : 0);
  let rows = block.rows;
  let lo = 0;
  let hi = n - 1;
  if (n > 0) {
    const fits = (from: number, to: number): boolean => fixedCost + rowsCost(rows, from, to) <= budget;
    [lo, hi] = fixed ?? growRows(block, page, fits);
    if (!fits(lo, hi)) {
      const room = budget - fixedCost - rowsCost(rows, lo, hi - 1);
      rows = rows.map((row, i) => (i === hi ? clipRow(row, room) : row));
    }
  }
  const unreachedBelow = hi < n - 1 && cursors.next === undefined ? n - 1 - hi : 0;
  const unreachedAbove = lo > 0 && cursors.prev === undefined ? lo : 0;
  const cut: PageCut = {
    shown: Math.max(0, hi - lo + 1),
    ...(page.total === undefined ? {} : { total: page.total }),
    ...(page.earlier === undefined ? {} : { earlier: page.earlier + lo }),
    ...(page.later === undefined ? {} : { later: page.later + Math.max(0, n - 1 - hi) }),
    ...(prevApplies ? { prev: lo > 0 && cursors.prev !== undefined ? cursors.prev(lo) : (block.prev ?? null) } : {}),
    next: hi < n - 1 && cursors.next !== undefined ? cursors.next(hi) : block.next,
    unreached: unreachedAbove + unreachedBelow,
  };
  return { text: assembleBlock(block.head(cut), rows.slice(lo, hi + 1), cut.unreached), cut, lo, hi };
}

function isPaged(data: V2ReadData): data is PagedReadData {
  return data.kind !== "full" && data.kind !== "arrived";
}

function renderWhole(data: V2ReadFullData | V2ReadArrivedData, limit: number): string {
  return enforceMaxChars(data.kind === "full" ? renderFull(data) : renderArrived(data), limit);
}

export function printRead(data: V2ReadWireData, options: V2PrintOptions): V2PrintedRead {
  const limit = Math.min(Math.max(1, Math.floor(options.maxChars)), V2_MAX_CHARS_CEILING);
  const bind = options.bind ?? ((block: V2ReadData) => block);
  const blocks = "blocks" in data ? data.blocks : [data];
  const bound = blocks.map(bind);
  const whole = bound.map((block) => (isPaged(block) ? undefined : renderWhole(block, limit)));
  let left = limit - 2 * (blocks.length - 1) - whole.reduce((sum, text) => sum + (text?.length ?? 0), 0);
  let pagedLeft = whole.filter((text) => text === undefined).length;
  const printed = blocks.map((block, i) => {
    const shown = bound[i]!;
    if (!isPaged(block) || !isPaged(shown)) return { text: whole[i]!, data: block, kept: null };
    const share = Math.max(0, Math.floor(left / pagedLeft));
    pagedLeft -= 1;
    const given = options.paper?.(i);
    const out = printBlock(pagedBlockOf(shown), given?.page ?? FORWARD, given?.cursors ?? {}, share, options.kept?.[i]);
    left -= out.text.length;
    const range: readonly [number, number] | null = out.hi < out.lo ? null : [out.lo, out.hi];
    return { text: out.text, data: keptBlock(block, out.cut, out.lo, out.hi), kept: range };
  });
  const text = printed.map((each) => each.text).join("\n\n");
  const kept = printed.map((each) => each.kept);
  if ("blocks" in data) return { data: { ...data, blocks: printed.map((each) => each.data) }, text, kept };
  return { data: printed[0]!.data as V2ReadWireData, text, kept };
}

function renderFull(data: V2ReadFullData): string {
  const blocks: string[] = [];
  for (const rec of data.records) {
    const dateTime = rec.time ? `${rec.day} ${rec.time}` : rec.day;
    const meta = formatMetaParen([rec.offset, rec.place]);
    const slicePart = rec.slice_start !== undefined && rec.slice_end !== undefined
      ? `chars ${formatInteger(rec.slice_start)}..${formatInteger(rec.slice_end)} of ${formatInteger(rec.total_chars)}`
      : `${formatInteger(rec.total_chars)} chars`;
    const headerParts = [
      "read full",
      `${formatHandleBracket(rec.handle)} ${sanitizeMetaText(rec.family)} · ${sanitizeMetaText(rec.source)} · ${dateTime}${meta}`,
      slicePart,
    ];
    if (rec.next_cursor) headerParts.push(`next_cursor: ${rec.next_cursor}`);
    const lines: string[] = [headerParts.join(" | ")];
    if (rec.header_fields && rec.header_fields.length > 0) {
      lines.push(rec.header_fields.map(sanitizeMetaText).join(" | "));
    }
    if (rec.current_version && rec.prior_versions && rec.prior_versions.length > 0) {
      lines.push(
        `versions: current (${rec.current_version.at}, ${formatInteger(rec.current_version.chars)} chars) + ${rec.prior_versions.length} prior`,
      );
    }
    lines.push("");
    lines.push(rec.text);
    if (rec.prior_versions && rec.prior_versions.length > 0) {
      for (const prior of rec.prior_versions) {
        const offsetPart = prior.offset ? ` ${prior.offset}` : "";
        lines.push("");
        lines.push(`--- prior version ${prior.version} (${prior.at}${offsetPart} · ${formatInteger(prior.chars)} chars) ---`);
        lines.push(prior.text);
      }
    }
    if (rec.images_attached !== undefined && rec.images_attached > 0) {
      const omittedPart = rec.images_omitted && rec.images_omitted > 0
        ? ` (${formatInteger(rec.images_omitted)} omitted)`
        : "";
      lines.push(`images: ${formatInteger(rec.images_attached)} attached${omittedPart}`);
    }
    if (rec.images_omitted && rec.images_omitted > 0 && rec.images_next_cursor) {
      const imgWord = rec.images_omitted === 1 ? "image" : "images";
      lines.push(`next_cursor: ${rec.images_next_cursor} (${formatInteger(rec.images_omitted)} more ${imgWord})`);
    }
    blocks.push(lines.join("\n"));
  }
  if (data.outside_access) blocks.push("notice: more matched outside your access");
  return blocks.join("\n\n");
}

function renderArrived(data: V2ReadArrivedData): string {
  const cursorTail = data.has_more
    ? `next_cursor: ${data.mark} (more waiting)`
    : `next_cursor: none | mark: ${data.mark}`;
  const lines: string[] = [
    `read arrived | ${sanitizeMetaText(data.window_label)} | as_of: ${data.as_of} | ${cursorTail}`,
  ];
  if (data.reset) lines.push(`reset: ${sanitizeMetaText(data.reset)}`);
  if (data.outside_access) lines.push("notice: more arrived outside your access");

  const hasAny = data.lines.length > 0 || data.changed.length > 0 || data.also.length > 0;
  if (!hasAny) {
    lines.push("");
    lines.push("(nothing new arrived)");
  } else {
    if (data.lines.length > 0) {
      lines.push("");
      lines.push(`### New (${formatInteger(data.lines.length)})`);
      for (const item of data.lines) lines.push(renderArrivedLine(item));
    }
    if (data.changed.length > 0) {
      lines.push("");
      lines.push(`### Changed (${formatInteger(data.changed.length)})`);
      for (const item of data.changed) lines.push(renderArrivedLine(item));
    }
    if (data.also.length > 0) {
      const srcWord = data.also.length === 1 ? "source" : "sources";
      lines.push("");
      lines.push(`### Also arrived (${formatInteger(data.also.length)} ${srcWord})`);
      for (const item of data.also) {
        lines.push(`- ${sanitizeMetaText(item.source)}: ${formatInteger(item.count)} (${item.from}..${item.to})`);
      }
    }
  }

  if (data.include_mark_guidance) {
    lines.push("");
    lines.push(`keep mark: pass cursor: ${JSON.stringify(data.mark)} alone on your next look`);
  }
  return lines.join("\n");
}

export function renderV2Error(err: V2Error): string {
  const lines: string[] = [`error ${err.code} (${err.status}): ${err.message}`];
  if (err.details.field) {
    lines.push(`field: ${err.details.field}`);
  }
  if (err.details.valid && err.details.valid.length > 0) {
    lines.push(`valid: ${err.details.valid.join(", ")}`);
  }
  if (err.details.example) {
    lines.push(`example: ${err.details.example}`);
  }
  if (err.details.candidates && err.details.candidates.length > 0) {
    lines.push("candidates:");
    for (const candidate of err.details.candidates) {
      const paren = formatMetaParen([candidate.type, candidate.subtitle]);
      const span = candidate.span ? ` | ${candidate.span}` : "";
      lines.push(`- ${formatHandleBracket(candidate.handle)} ${candidate.name}${paren}${span}`);
    }
  }
  if (err.details.fits) {
    lines.push(`fits: ${err.details.fits.from}..${err.details.fits.to}`);
  }
  if (err.details.building && err.details.building.length > 0) {
    const progress = err.details.progress
      ? ` (${formatInteger(err.details.progress.done)}/${formatInteger(err.details.progress.of)})`
      : "";
    lines.push(`building: ${err.details.building.join(", ")}${progress}`);
  }
  if (err.retryAfter !== undefined) {
    lines.push(`retry_after: ${err.retryAfter}s`);
  }
  return lines.join("\n");
}
