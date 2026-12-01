import type Database from "better-sqlite3";
import { addDays, civilDay, dayBounds, type DaySettings } from "@lifestreamprotocol/core";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import {
  areasKept,
  placesKept,
  placeStretches,
  placeTermsOf,
  type PlaceStretches,
  type Presence,
  type TimeStretch,
} from "../presence.js";
import {
  nearestSearch,
  scopeOf,
  sliceAndNormalize,
  type VectorScanner,
} from "../screen-vectors.js";
import { MAX_MS, MIN_MS, slotMs, TIMED, UNTIMED } from "../search-scan.js";
import { Work } from "../work.js";
import {
  v2Error,
  type ParsedSearchRequest,
  type SearchGroupBy,
  type SearchOrder,
  type TimeWindow,
  type V2Family,
} from "./contract.js";
import { openFullV2Gate, type V2Gate } from "./gate.js";
import {
  accountsRestedOn,
  canonicalHandle,
  familyTagV2,
  handleTagV2,
  INDEX_V2_VECTOR_DIM,
  MAX_BURST_SPAN_MS,
  SCAN_BUDGET,
  threadTagV2,
  vectorConfigOf,
  type IndexV2Read,
  type LexicalUnitHit,
  type SearchUnitRow,
  type UnitItemSlice,
} from "./index-db.js";
import { openV2Lookup, type V2Lookup } from "./lookup.js";
import {
  EPISODES_BY_HASH_SQL,
  EPISODES_BY_RANGE_ASC_SQL,
  EPISODES_BY_RANGE_DESC_SQL,
  getEpisode,
  MAX_EPISODE_SPAN_MS,
  SCREEN_V2_VECTOR_CONFIG,
  SCREEN_V2_VECTOR_DIM,
  screenV2VectorsDirOf,
  searchEpisodes,
  type EpisodeLine,
  type ScreenEpisodeRow,
} from "./screen-db.js";
import {
  backoffDiscount,
  buildRareTermBackoff,
  compileFtsQuery,
  foldText,
  formatTagsAnchor,
  isSkeletonTrackable,
  matchesParsedQuery,
  matchesTermInText,
  openSkeletons,
  parseQuery,
  stripForEmbedding,
  tokenizeWords,
  wordSpans,
  type ParsedQuery,
} from "./tokens.js";

const DEFAULT_WORK_BUDGET = 40_000;
const LEXICAL_POOL_CAP = 150;
const VECTOR_POOL_CAP = 150;
const VECTOR_MIN_SCORE = 0.38;
const RRF_K = 60;
const DAY_MS = 86_400_000;
const FUTURE_GRACE_DAYS = 14;
const RECENCY_HALF_LIFE_DAYS = 30;
const RECENCY_BOOST = 0.6;
const ECHO_WINDOW_MS = 30 * 60_000;
const FULL_BODY_THRESHOLD = 300;
const SNIPPET_WINDOW_CHARS = 240;
const CLUSTER_INLINE_LIMIT = 4;
const DEFAULT_EMBED_DEADLINE_MS = 100;
const DEFAULT_EMBED_CACHE_MAX = 256;
const MAX_LIMIT = 100;
const MAX_SKELETON_VARIANTS = 3;
const BROWSE_CHUNK_SIZE = 200;
const BROWSE_MAX_CHUNKS = 20;
const STRICT_BACKOFF_THRESHOLD = 5;

const PASSIVE_FAMILIES: ReadonlySet<string> = new Set(["web", "listening"]);
const PRIMARY_UNIT_FAMILIES: readonly string[] = [
  "messages", "mail", "calls", "callaudio", "calendar", "notes",
  "ai", "photos", "health", "money", "physical", "voice", "social",
];

const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "can", "could", "did", "do",
  "does", "for", "from", "had", "has", "have", "he", "her", "him", "his", "how", "i", "if",
  "in", "into", "is", "it", "its", "just", "me", "my", "no", "not", "of", "on", "or", "our",
  "out", "she", "so", "some", "that", "the", "their", "them", "then", "there", "these", "they",
  "this", "to", "up", "us", "was", "we", "were", "what", "when", "where", "which", "who", "will",
  "with", "would", "you", "your",
]);

export const SEARCH_SQL = {
  unitsBySlotDesc: "SELECT * FROM search_units WHERE slot >= ? AND slot <= ? ORDER BY slot DESC LIMIT ?",
  unitsBySlotAsc: "SELECT * FROM search_units WHERE slot >= ? AND slot <= ? ORDER BY slot ASC LIMIT ?",
  unitsByThreadDesc: "SELECT * FROM search_units INDEXED BY search_units_thread WHERE thread_key = ? AND day >= ? AND day <= ? AND slot >= ? AND slot <= ? ORDER BY day DESC, slot DESC LIMIT ?",
  unitsByThreadAsc: "SELECT * FROM search_units INDEXED BY search_units_thread WHERE thread_key = ? AND day >= ? AND day <= ? AND slot >= ? AND slot <= ? ORDER BY day ASC, slot ASC LIMIT ?",
  unitsByHash: "SELECT * FROM search_units INDEXED BY search_units_hash WHERE text_hash = ? LIMIT ?",
} as const;

export type SemanticStatus = "used" | "unavailable" | "skipped";

export interface SearchEnv {
  readonly indexV2?: IndexV2Read | null;
  readonly screenDb?: Database.Database | null;
  readonly screenFile?: string | null;
  readonly peopleDb?: Database.Database | null;
  readonly placesDb?: Database.Database | null;
  readonly presence?: Presence | null;
  readonly handles?: ReadonlyMap<string, V2HandleEntry>;
  readonly vectorScanner?: VectorScanner | null;
  readonly queryVector?: Float32Array | null;
  readonly semanticDegraded?: boolean;
  readonly embedCached?: boolean;
  readonly embedQuery?: (text: string, signal?: AbortSignal) => Promise<Float32Array | readonly number[] | null>;
  readonly embedModel?: string | null;
  readonly embedCache?: QueryEmbedCache;
  readonly embedDeadlineMs?: number;
  readonly caller?: "chat" | "mcp" | "cli" | "internal";
  readonly clock: DaySettings;
  readonly nowMs: number;
  readonly gate?: V2Gate;
  readonly lookup?: V2Lookup;
  readonly work?: Work;
  readonly vectorMaxRows?: number;
  readonly ftsBudget?: number;
  readonly screenFtsBudget?: number;
  readonly building?: readonly string[];
}

export interface SearchCursorState {
  readonly offset: number;
  readonly page: number;
  readonly order: SearchOrder;
  readonly groupBy: SearchGroupBy;
  readonly revision: string;
  readonly cursorUnitSlot?: number;
  readonly cursorScreenId?: number;
}

export interface SearchInlineItem {
  readonly slot: number;
  readonly itemIdx: number;
  readonly slice: UnitItemSlice;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly full: boolean;
  readonly snippet: string;
  readonly charLen: number;
  readonly score: number;
}

export interface SearchThreadClusterHit {
  readonly kind: "thread";
  readonly threadKey: string;
  readonly family: string;
  readonly source: string;
  readonly day: string;
  readonly title: string;
  readonly score: number;
  readonly sortMs: number;
  readonly totalMatchedItems: number;
  readonly items: readonly SearchInlineItem[];
  readonly unitSlots: readonly number[];
}

export interface SearchItemHit {
  readonly kind: "item";
  readonly slot: number;
  readonly itemIdx: number;
  readonly unit: SearchUnitRow;
  readonly slice?: UnitItemSlice;
  readonly family: string;
  readonly source: string;
  readonly threadKey: string | null;
  readonly day: string;
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly title: string;
  readonly highlightedTitle: string;
  readonly full: boolean;
  readonly snippet: string;
  readonly charLen: number;
  readonly score: number;
  readonly sortMs: number;
}

export interface SearchScreenHit {
  readonly kind: "screen";
  readonly episodeId: number;
  readonly episode: ScreenEpisodeRow;
  readonly matchedAtMs: number;
  readonly titles: readonly string[];
  readonly snippetLines: readonly { readonly firstSeenMs: number; readonly text: string }[];
  readonly snippet: string;
  readonly charLen: number;
  readonly provenance: "seen on screen";
  readonly score: number;
  readonly sortMs: number;
}

export type SearchHit = SearchThreadClusterHit | SearchItemHit | SearchScreenHit;

export interface SearchUnscanned {
  readonly from?: string;
  readonly to?: string;
  readonly days?: number;
}

export interface SearchResult {
  readonly hits: readonly SearchHit[];
  readonly totalMatchedItems: number;
  readonly hasMore: boolean;
  readonly nextCursor?: SearchCursorState;
  readonly order: SearchOrder;
  readonly groupBy: SearchGroupBy;
  readonly limit: number;
  readonly clampedLimit: boolean;
  readonly scope?: "through now";
  readonly semanticStatus: SemanticStatus;
  readonly embedCached: boolean;
  readonly capped: boolean;
  readonly scannedFrom: string | null;
  readonly unscanned?: SearchUnscanned;
  readonly withheld: boolean;
  readonly notes: readonly string[];
}

export class QueryEmbedCache {
  readonly #entries = new Map<string, Float32Array>();
  readonly #maxEntries: number;

  constructor(maxEntries = DEFAULT_EMBED_CACHE_MAX) {
    this.#maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  get size(): number {
    return this.#entries.size;
  }

  get(model: string, strippedQuery: string): Float32Array | undefined {
    const key = `${model}\0${strippedQuery}`;
    const hit = this.#entries.get(key);
    if (hit === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, hit);
    return hit;
  }

  set(model: string, strippedQuery: string, vector: Float32Array): void {
    const key = `${model}\0${strippedQuery}`;
    if (this.#entries.has(key)) {
      this.#entries.delete(key);
    } else if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest !== undefined) this.#entries.delete(oldest);
    }
    this.#entries.set(key, vector);
  }

  clear(): void {
    this.#entries.clear();
  }
}

export async function embedWithSoftDeadline(
  embedFn: (text: string, signal?: AbortSignal) => Promise<Float32Array | readonly number[] | null>,
  text: string,
  deadlineMs = DEFAULT_EMBED_DEADLINE_MS,
  onLateResolve?: (vector: Float32Array) => void,
): Promise<{ readonly vector: Float32Array | null; readonly timedOut: boolean; readonly failed: boolean }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;

  const embedPromise = Promise.resolve()
    .then(() => embedFn(text, controller.signal))
    .then((raw) => {
      if (raw === null || raw.length === 0) {
        return { vector: null, timedOut: false, failed: false } as const;
      }
      const vec = raw instanceof Float32Array ? raw : Float32Array.from(raw);
      return { vector: vec, timedOut: false, failed: false } as const;
    })
    .catch(() => ({ vector: null, timedOut: false, failed: true } as const));

  const timeoutPromise = new Promise<{ readonly vector: null; readonly timedOut: true; readonly failed: false }>((resolve) => {
    timer = setTimeout(() => {
      if (!settled) controller.abort();
      resolve({ vector: null, timedOut: true, failed: false });
    }, Math.max(1, deadlineMs));
    timer.unref?.();
  });

  try {
    const result = await Promise.race([embedPromise, timeoutPromise]);
    settled = true;
    if (result.timedOut && onLateResolve !== undefined) {
      void embedPromise.then(
        (late) => {
          if (late.vector !== null) onLateResolve(late.vector);
        },
        () => {},
      );
    }
    return result;
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function recencyMultiplier(itemTimeMs: number, nowMs: number, hasTimeFilter: boolean): number {
  if (hasTimeFilter) return 1.0;
  const ageDays = (nowMs - itemTimeMs) / DAY_MS;
  const effDays = ageDays >= 0 ? ageDays : Math.max(0, -ageDays - FUTURE_GRACE_DAYS);
  return 1 + RECENCY_BOOST / (1 + effDays / RECENCY_HALF_LIFE_DAYS);
}

export function unitPriorOf(unit: SearchUnitRow, slices?: readonly UnitItemSlice[]): number {
  if (unit.family === "mail") return unit.bulk === 1 ? 0.75 : 1.15;
  if (unit.family === "notes" || unit.family === "calendar") return 1.15;
  if (unit.family === "web" || unit.family === "listening") return 0.8;
  if (unit.family === "messages" || unit.family === "callaudio") {
    const parsed = slices ?? parseSlices(unit);
    const senders = new Set<string>();
    const participants = new Set<string>();
    let isGroup = false;
    for (const slice of parsed) {
      if (slice.is_group === true) isGroup = true;
      for (const s of slice.sender ?? []) if (s !== "") senders.add(canonicalHandle(s));
      for (const w of slice.who ?? []) if (w !== "") participants.add(canonicalHandle(w));
    }
    if (senders.size >= 2) return 1.15;
    if (senders.size === 0 && !isGroup && participants.size >= 2) return 1.15;
    if (unit.family === "callaudio" && parsed.length >= 2) return 1.15;
    return 1.0;
  }
  return 1.0;
}

export function screenPriorOf(explicitScreen: boolean): number {
  return explicitScreen ? 1.0 : 0.7;
}

function sourceSlugOf(source: string): string {
  const cut = source.indexOf(":");
  return (cut < 0 ? source : source.slice(0, cut)).toLowerCase();
}

function isAskSource(source: string): boolean {
  return sourceSlugOf(source) === "ask";
}

function parseSlices(unit: SearchUnitRow): UnitItemSlice[] {
  try {
    const parsed = JSON.parse(unit.items_json) as UnitItemSlice[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function expandFamilies(families: readonly V2Family[] | undefined): Set<string> | null {
  if (families === undefined || families.length === 0) return null;
  const out = new Set<string>();
  for (const fam of families) {
    if (fam === "phone") {
      out.add("calls");
      out.add("callaudio");
    } else {
      out.add(fam);
    }
  }
  return out;
}

function matchesSources(source: string, requested: readonly string[] | undefined): boolean {
  if (requested === undefined || requested.length === 0) return true;
  const slug = sourceSlugOf(source);
  const lower = source.toLowerCase();
  return requested.some((req) => {
    const r = req.toLowerCase();
    return r === lower || r === slug;
  });
}

function overlapsStretches(startMs: number, endMs: number, stretches: readonly TimeStretch[]): boolean {
  for (const [lo, hi] of stretches) {
    const fromOk = lo === null || endMs >= lo;
    const toOk = hi === null || startMs < hi;
    if (fromOk && toOk) return true;
  }
  return false;
}

function unitMatchesPlace(unit: SearchUnitRow, stretches: PlaceStretches, clock: DaySettings): boolean {
  if (unit.dated === 1) {
    const bounds = dayBounds(unit.day, clock);
    return overlapsStretches(bounds.start_ms, bounds.end_ms - 1, stretches.date);
  }
  const startMs = unit.start_ms ?? dayBounds(unit.day, clock).start_ms;
  const endMs = unit.end_ms ?? startMs;
  return overlapsStretches(startMs, endMs, stretches.clock);
}

function episodeMatchesPlace(ep: ScreenEpisodeRow, stretches: PlaceStretches): boolean {
  return overlapsStretches(ep.start_ms, ep.end_ms, stretches.clock);
}

function isScreenSource(source: string): boolean {
  const slug = sourceSlugOf(source);
  return slug === "mac-screen" || slug === "screen";
}

function sliceMatchesTime(
  slice: UnitItemSlice,
  unit: SearchUnitRow,
  req: ParsedSearchRequest,
  clock: DaySettings,
): boolean {
  const fromMs = req.time.from_ms;
  const toMs = req.time.to_ms;
  if (fromMs === null && toMs === null) return true;
  if (slice.dated === true || (slice.start_ms === null && unit.dated === 1)) {
    const bounds = dayBounds(slice.day ?? unit.day, clock);
    if (fromMs !== null && bounds.end_ms - 1 < fromMs) return false;
    if (toMs !== null && bounds.start_ms > toMs) return false;
    return true;
  }
  const startMs = slice.start_ms ?? unit.start_ms;
  const endMs = slice.end_ms ?? startMs;
  if (startMs === null) return true;
  if (fromMs !== null && (endMs ?? startMs) < fromMs) return false;
  if (toMs !== null && startMs > toMs) return false;
  return true;
}

function unitMatchesTime(unit: SearchUnitRow, req: ParsedSearchRequest, clock: DaySettings): boolean {
  const fromMs = req.time.from_ms;
  const toMs = req.time.to_ms;
  if (fromMs === null && toMs === null) return true;
  if (unit.dated === 1) {
    const bounds = dayBounds(unit.day, clock);
    if (fromMs !== null && bounds.end_ms - 1 < fromMs) return false;
    if (toMs !== null && bounds.start_ms > toMs) return false;
    return true;
  }
  const startMs = unit.start_ms ?? dayBounds(unit.day, clock).start_ms;
  const endMs = unit.end_ms ?? startMs;
  if (fromMs !== null && endMs < fromMs) return false;
  if (toMs !== null && startMs > toMs) return false;
  return true;
}

function episodeMatchesTime(ep: ScreenEpisodeRow, req: ParsedSearchRequest): boolean {
  const fromMs = req.time.from_ms;
  const toMs = req.time.to_ms;
  if (fromMs !== null && ep.end_ms < fromMs) return false;
  if (toMs !== null && ep.start_ms > toMs) return false;
  return true;
}

interface CompiledPersonFilter {
  readonly entityId: string;
  readonly canonicalHandles: ReadonlySet<string>;
  readonly handleTags: ReadonlySet<string>;
  readonly dmThreadKeys: ReadonlySet<string>;
}

function unitMatchesPerson(unit: SearchUnitRow, unitTags: ReadonlySet<string>, slices: readonly UnitItemSlice[], person: CompiledPersonFilter): boolean {
  if (unit.thread_key !== null && person.dmThreadKeys.has(unit.thread_key)) return true;
  for (const tag of person.handleTags) {
    if (unitTags.has(tag)) return true;
  }
  for (const slice of slices) {
    for (const s of slice.sender ?? []) {
      if (person.canonicalHandles.has(canonicalHandle(s))) return true;
    }
    if (slice.is_group !== true) {
      for (const w of slice.who ?? []) {
        if (person.canonicalHandles.has(canonicalHandle(w))) return true;
      }
    }
  }
  return false;
}

function unitMatchesPeople(
  unit: SearchUnitRow,
  slices: readonly UnitItemSlice[],
  people: readonly CompiledPersonFilter[],
  mode: "any" | "all",
): boolean {
  if (people.length === 0) return true;
  const unitTags = new Set(unit.tags.split(/\s+/u).filter(Boolean));
  if (mode === "all") {
    return people.every((p) => unitMatchesPerson(unit, unitTags, slices, p));
  }
  return people.some((p) => unitMatchesPerson(unit, unitTags, slices, p));
}

function unitIsSealedByGate(
  unit: SearchUnitRow,
  slices: readonly UnitItemSlice[],
  gate: V2Gate,
  sealedHandleTags: ReadonlySet<string>,
): boolean {
  if (!gate.hasSeal) return false;
  const isGroup = slices.some((s) => s.is_group === true);
  if (unit.thread_key !== null && gate.isThreadSealed(unit.thread_key, { isGroup })) {
    gate.noteWithheld("seal");
    return true;
  }
  if (sealedHandleTags.size > 0 && unit.tags !== "") {
    for (const tag of unit.tags.split(/\s+/u)) {
      if (sealedHandleTags.has(tag)) {
        gate.noteWithheld("seal");
        return true;
      }
    }
  }
  const rawHandles: string[] = [];
  for (const slice of slices) {
    for (const s of slice.sender ?? []) {
      if (s !== "") rawHandles.push(s);
    }
    for (const w of slice.who ?? []) {
      if (w !== "") rawHandles.push(w);
    }
  }
  return rawHandles.length > 0 && !gate.allowsHandles(rawHandles);
}

function unitAllowedByGrant(unit: SearchUnitRow, gate: V2Gate): boolean {
  if (!gate.isNarrowed) return true;
  if (!gate.allowsFamily(unit.family)) {
    gate.noteWithheld("grant");
    return false;
  }
  return gate.allowsAccounts(accountsRestedOn(unit), unit.end_ms ?? unit.start_ms);
}

function buildSkeletonVariants(
  parsed: ParsedQuery,
  stores: readonly { docFreq(w: string, work?: Work): number; lookup(w: string, opts?: { limit?: number; work?: Work }): { word: string; doc_freq: number }[] }[],
  work: Work,
): Record<string, string[]> | undefined {
  if (stores.length === 0) return undefined;
  const variants: Record<string, string[]> = {};
  for (const group of parsed.positiveGroups) {
    for (const term of group) {
      if (term.quoted || term.negated || term.fusedKind !== undefined || term.words.length !== 1) continue;
      const word = term.words[0]!;
      if (!isSkeletonTrackable(word) || Object.hasOwn(variants, word)) continue;
      let totalDf = 0;
      for (const store of stores) totalDf += store.docFreq(word, work);
      if (totalDf > 0) continue;
      const candidateFreq = new Map<string, number>();
      for (const store of stores) {
        for (const cand of store.lookup(word, { limit: 10, work })) {
          candidateFreq.set(cand.word, (candidateFreq.get(cand.word) ?? 0) + cand.doc_freq);
        }
      }
      const picked = [...candidateFreq.entries()]
        .filter(([w]) => Math.abs(w.length - word.length) <= 4)
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(0, MAX_SKELETON_VARIANTS)
        .map(([w]) => w);
      if (picked.length > 0) variants[word] = picked;
    }
  }
  return Object.keys(variants).length === 0 ? undefined : variants;
}

function combineTagsFilters(parts: readonly string[]): string | undefined {
  const nonEmpty = parts.map((p) => p.trim()).filter((p) => p !== "");
  if (nonEmpty.length === 0) return undefined;
  if (nonEmpty.length === 1) return nonEmpty[0]!;
  return nonEmpty.map((p) => `(${p})`).join(" AND ");
}

function buildPeopleTagsExpr(people: readonly CompiledPersonFilter[], mode: "any" | "all"): string | undefined {
  if (people.length === 0) return undefined;
  const personClauses: string[] = [];
  for (const person of people) {
    const tokens: string[] = [];
    for (const tag of person.handleTags) tokens.push(tag);
    for (const key of person.dmThreadKeys) tokens.push(threadTagV2(key));
    if (tokens.length === 0) return undefined;
    personClauses.push(tokens.length === 1 ? tokens[0]! : `(${tokens.join(" OR ")})`);
  }
  if (personClauses.length === 1) return personClauses[0]!;
  return personClauses.join(mode === "all" ? " AND " : " OR ");
}

function extractHighlightTerms(parsed: ParsedQuery | null, variants?: Readonly<Record<string, readonly string[]>>): { phrases: string[][]; words: Set<string> } {
  const phrases: string[][] = [];
  const words = new Set<string>();
  if (parsed === null) return { phrases, words };
  for (const group of parsed.positiveGroups) {
    for (const term of group) {
      if (term.negated) continue;
      if (term.fusedParts !== undefined) {
        const [left, right] = term.fusedParts;
        words.add(`${left}${right}`);
        words.add(left);
        words.add(right);
        phrases.push([left, right]);
      } else if (term.words.length > 1) {
        phrases.push([...term.words]);
        for (const w of term.words) words.add(w);
      } else if (term.words.length === 1) {
        const w = term.words[0]!;
        words.add(w);
        const extras = variants !== undefined && Object.hasOwn(variants, w) ? variants[w] : undefined;
        if (extras !== undefined) {
          for (const ex of extras) {
            for (const ew of tokenizeWords(ex)) words.add(ew);
          }
        }
      }
    }
  }
  return { phrases, words };
}

function matchSpansInText(
  text: string,
  highlights: { phrases: readonly (readonly string[])[]; words: ReadonlySet<string> },
): { start: number; end: number }[] {
  if (text === "" || (highlights.words.size === 0 && highlights.phrases.length === 0)) return [];
  const spans = wordSpans(text);
  if (spans.length === 0) return [];
  const raw: { start: number; end: number }[] = [];

  for (const phrase of highlights.phrases) {
    for (let i = 0; i <= spans.length - phrase.length; i++) {
      let ok = true;
      for (let j = 0; j < phrase.length; j++) {
        if (spans[i + j]!.word !== phrase[j]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        raw.push({ start: spans[i]!.start, end: spans[i + phrase.length - 1]!.end });
      }
    }
  }

  for (const span of spans) {
    if (highlights.words.has(span.word)) {
      raw.push({ start: span.start, end: span.end });
      continue;
    }
    if (span.word.length >= 4) {
      for (const target of highlights.words) {
        if (target.length >= 3 && span.word.startsWith(target)) {
          raw.push({ start: span.start, end: span.end });
          break;
        }
      }
    }
  }

  if (raw.length === 0) return [];
  raw.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: { start: number; end: number }[] = [];
  for (const seg of raw) {
    const prev = merged.at(-1);
    if (prev !== undefined && seg.start <= prev.end) {
      if (seg.end > prev.end) prev.end = seg.end;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

export function highlightText(
  text: string,
  highlights: { phrases: readonly (readonly string[])[]; words: ReadonlySet<string> },
): string {
  const spans = matchSpansInText(text, highlights);
  if (spans.length === 0) return text;
  let out = "";
  let pos = 0;
  for (const span of spans) {
    out += text.slice(pos, span.start);
    out += `«${text.slice(span.start, span.end)}»`;
    pos = span.end;
  }
  out += text.slice(pos);
  return out;
}

export function extractSnippet(
  text: string,
  highlights: { phrases: readonly (readonly string[])[]; words: ReadonlySet<string> },
  hasQuery: boolean,
): { readonly full: boolean; readonly snippet: string; readonly charLen: number } {
  const charLen = text.length;
  if (charLen <= FULL_BODY_THRESHOLD) {
    return {
      full: true,
      snippet: hasQuery ? highlightText(text, highlights) : text,
      charLen,
    };
  }

  if (!hasQuery) {
    const cut = snapEnd(text, SNIPPET_WINDOW_CHARS);
    return { full: false, snippet: `${text.slice(0, cut).trimEnd()}…`, charLen };
  }

  const matches = matchSpansInText(text, highlights);
  if (matches.length === 0) {
    const cut = snapEnd(text, SNIPPET_WINDOW_CHARS);
    return { full: false, snippet: `${text.slice(0, cut).trimEnd()}…`, charLen };
  }

  let bestStart = 0;
  let bestCount = -1;
  let right = 0;
  for (let left = 0; left < matches.length; left++) {
    const anchor = matches[left]!.start;
    while (right < matches.length && matches[right]!.end - anchor <= SNIPPET_WINDOW_CHARS) {
      right++;
    }
    const count = right - left;
    if (count > bestCount) {
      bestCount = count;
      const clusterEnd = matches[Math.max(left, right - 1)]!.end;
      const center = Math.floor((anchor + clusterEnd) / 2);
      bestStart = Math.max(0, Math.min(charLen - SNIPPET_WINDOW_CHARS, center - Math.floor(SNIPPET_WINDOW_CHARS / 2)));
    }
  }

  const winStart = bestStart > 0 ? snapStart(text, bestStart) : 0;
  const winEnd = winStart + SNIPPET_WINDOW_CHARS < charLen ? snapEnd(text, winStart + SNIPPET_WINDOW_CHARS) : charLen;
  const slice = text.slice(winStart, winEnd).trim();
  const highlighted = highlightText(slice, highlights);
  const prefix = winStart > 0 ? "…" : "";
  const suffix = winEnd < charLen ? "…" : "";
  return { full: false, snippet: `${prefix}${highlighted}${suffix}`, charLen };
}

function snapStart(text: string, pos: number): number {
  const nextSpace = text.indexOf(" ", pos);
  if (nextSpace >= 0 && nextSpace - pos <= 20) return nextSpace + 1;
  return pos;
}

function snapEnd(text: string, pos: number): number {
  const clamped = Math.min(text.length, pos);
  const prevSpace = text.lastIndexOf(" ", clamped);
  if (prevSpace > clamped - 24 && prevSpace > 0) return prevSpace;
  return clamped;
}

function buildConstraintQuery(parsed: ParsedQuery): ParsedQuery | null {
  const requiredQuoted = parsed.positiveGroups.filter((group) => group.length > 0 && group.every((t) => t.quoted));
  if (parsed.negatedTerms.length === 0 && requiredQuoted.length === 0) return null;
  return {
    terms: parsed.terms,
    positiveGroups: requiredQuoted,
    negatedTerms: parsed.negatedTerms,
    hasQuotes: requiredQuoted.length > 0,
    hasDigits: parsed.hasDigits,
    hasCodeOrUnit: parsed.hasCodeOrUnit,
  };
}

function countMatchedGroups(text: string, parsed: ParsedQuery, variants?: Readonly<Record<string, readonly string[]>>): number {
  const folded = foldText(text);
  const foldedWords = tokenizeWords(text);
  let matched = 0;
  for (const group of parsed.positiveGroups) {
    if (group.some((term) => matchesTermInText(folded, foldedWords, term, variants))) matched++;
  }
  return matched;
}

function nonStopwordTokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of tokenizeWords(text)) {
    if (word.length >= 2 && !STOPWORDS.has(word)) out.add(word);
  }
  return out;
}

function shardStartDay(shard: string): string {
  const qMatch = /^(\d{4})-q([1-4])$/u.exec(shard);
  if (qMatch !== null) {
    const month = String((Number(qMatch[2]) - 1) * 3 + 1).padStart(2, "0");
    return `${qMatch[1]}-${month}-01`;
  }
  if (/^\d{4}$/u.test(shard)) return `${shard}-01-01`;
  return `${shard.slice(0, 4)}-01-01`;
}

function minDate(a: string | null, b: string | null): string | null {
  if (a === null) return b;
  if (b === null) return a;
  return a < b ? a : b;
}

interface SideStop {
  readonly read: string | null;
  readonly edge: string | null;
}

function unscannedOf(
  stops: readonly SideStop[],
  time: TimeWindow,
  order: "newest" | "oldest",
  clock: DaySettings,
): { readonly scannedFrom: string | null; readonly unscanned: SearchUnscanned } {
  const newest = order === "newest";
  const reachOf = (stop: SideStop): string | null => stop.read ?? stop.edge;
  const behind = (a: SideStop, b: SideStop): boolean => {
    const ra = reachOf(a);
    const rb = reachOf(b);
    if (ra === rb) return a.read === null && b.read !== null;
    if (ra === null || rb === null) return ra === null;
    return newest ? ra > rb : ra < rb;
  };
  const least = stops.reduce((held, each) => (behind(each, held) ? each : held));
  const first = time.from_day ?? (time.from_ms === null ? undefined : civilDay(time.from_ms, clock));
  const last = time.to_day ?? (time.to_ms === null ? undefined : civilDay(time.to_ms, clock));
  const reach = reachOf(least) ?? undefined;
  const partial = least.read !== null;
  const from = newest ? first : reach === undefined ? first : partial ? addDays(reach, 1) : reach;
  const to = newest ? (reach === undefined ? last : partial ? addDays(reach, -1) : reach) : last;
  const days = from === undefined || to === undefined ? undefined : Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1);
  return {
    scannedFrom: least.read,
    unscanned: {
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      ...(days === undefined ? {} : { days }),
    },
  };
}

function readMeta(db: Database.Database, name: string): string | undefined {
  const row = db.prepare("SELECT value FROM meta WHERE name = ?").get(name) as { value: string } | undefined;
  return row?.value;
}

interface RawCandidate {
  readonly key: string;
  readonly kind: "unit" | "screen";
  readonly unit?: SearchUnitRow;
  readonly slices?: readonly UnitItemSlice[];
  readonly episode?: ScreenEpisodeRow;
  readonly episodeTitles?: readonly string[];
  readonly episodeLines?: readonly EpisodeLine[];
  readonly matchedAtMs?: number;
  readonly snippetLines?: readonly EpisodeLine[];
  readonly startMs: number;
  readonly endMs: number;
  readonly sortMs: number;
  lexBm25: number | null;
  fromBackoffOnly: boolean;
  backoffDiscountVal: number;
  semScore: number | null;
  lexRank: number | null;
  semRank: number | null;
  finalScore: number;
}

const ECHO_SURFACE_KEYWORDS: Readonly<Record<string, readonly string[]>> = {
  messages: ["whatsapp", "messages", "imessage", "telegram", "signal", "slack", "discord"],
  mail: ["mail", "gmail", "superhuman", "outlook", "hey", "fastmail", "thunderbird", "spark", "mimestream"],
  notes: ["notes", "apple notes", "obsidian", "notion", "bear", "roam", "logseq"],
  ai: ["claude", "chatgpt", "openai", "perplexity", "gemini", "cursor"],
  calendar: ["calendar", "fantastical", "cron", "notion calendar"],
  social: ["instagram", "twitter", "threads", "facebook"],
};

interface KeptPrimaryEchoInfo {
  readonly startMs: number;
  readonly endMs: number;
  readonly family: string;
  readonly source: string;
  readonly tokens: ReadonlySet<string>;
}

function episodeMatchesPrimarySurface(epCand: RawCandidate, primary: KeptPrimaryEchoInfo): boolean {
  const ep = epCand.episode;
  if (ep === undefined) return false;
  const surfaceText = foldText(`${ep.app} ${ep.site} ${ep.name} ${(epCand.episodeTitles ?? []).join(" ")}`);
  const surfaceWords = new Set(tokenizeWords(surfaceText));
  const keywords = new Set<string>(ECHO_SURFACE_KEYWORDS[primary.family] ?? []);
  const slug = sourceSlugOf(primary.source);
  if (slug.length >= 3) keywords.add(slug);
  for (const kw of keywords) {
    if (kw.includes(" ")) {
      if (surfaceText.includes(kw)) return true;
    } else if (surfaceWords.has(kw)) {
      return true;
    }
  }
  return false;
}

function isEchoOfPrimary(
  epCand: RawCandidate,
  keptPrimaries: readonly KeptPrimaryEchoInfo[],
  positiveQueryNonStop: readonly string[],
): boolean {
  const epText = [
    epCand.episode?.app ?? "",
    epCand.episode?.name ?? "",
    ...(epCand.episodeTitles ?? []),
    ...(epCand.snippetLines ?? epCand.episodeLines?.slice(0, 10) ?? []).map((l) => l.text),
  ].join(" ");
  const epTokens = nonStopwordTokens(epText);
  if (epTokens.size === 0) return false;

  for (const primary of keptPrimaries) {
    if (primary.endMs < epCand.startMs - ECHO_WINDOW_MS || primary.startMs > epCand.endMs + ECHO_WINDOW_MS) {
      continue;
    }
    let shared = 0;
    for (const tok of epTokens) {
      if (primary.tokens.has(tok)) shared++;
    }
    if (shared >= 4 && primary.tokens.size > 0 && shared / primary.tokens.size >= 0.6) {
      return true;
    }
    if (episodeMatchesPrimarySurface(epCand, primary)) {
      if (positiveQueryNonStop.length > 0) {
        if (positiveQueryNonStop.some((q) => epTokens.has(q) && primary.tokens.has(q))) return true;
      } else if (shared >= 2) {
        return true;
      }
    }
  }
  return false;
}

function suppressScreenEchoes(candidates: readonly RawCandidate[], parsed: ParsedQuery): RawCandidate[] {
  const positiveQueryNonStop = [...new Set(
    parsed.positiveGroups.flatMap((g) => g.flatMap((t) => t.words)).filter((w) => w.length >= 2 && !STOPWORDS.has(w)),
  )];
  const keptCandidates: RawCandidate[] = [];
  const keptPrimaries: KeptPrimaryEchoInfo[] = [];
  for (const cand of candidates) {
    if (cand.kind === "unit") {
      keptCandidates.push(cand);
      const u = cand.unit!;
      keptPrimaries.push({
        startMs: cand.startMs,
        endMs: cand.endMs,
        family: u.family,
        source: u.source,
        tokens: nonStopwordTokens(`${u.title} ${u.body}`),
      });
    } else if (!isEchoOfPrimary(cand, keptPrimaries, positiveQueryNonStop)) {
      keptCandidates.push(cand);
    }
  }
  return keptCandidates;
}

function unitTimeMs(unit: SearchUnitRow, clock: DaySettings): { startMs: number; endMs: number } {
  const fallback = dayBounds(unit.day, clock);
  const startMs = unit.start_ms ?? fallback.start_ms;
  const endMs = unit.end_ms ?? startMs;
  return { startMs, endMs };
}

function buildScreenHit(
  cand: RawCandidate,
  hasQuery: boolean,
  highlights: { phrases: readonly (readonly string[])[]; words: ReadonlySet<string> },
): SearchScreenHit {
  const ep = cand.episode!;
  const lines = cand.snippetLines ?? cand.episodeLines?.slice(0, 3) ?? [];
  const renderedLines = lines.map((line) => ({
    firstSeenMs: line.first_seen_ms,
    text: hasQuery ? highlightText(line.text, highlights) : line.text,
  }));
  return {
    kind: "screen",
    episodeId: ep.episode_id,
    episode: ep,
    matchedAtMs: cand.matchedAtMs ?? ep.start_ms,
    titles: cand.episodeTitles ?? [ep.name],
    snippetLines: renderedLines,
    snippet: renderedLines.map((l) => l.text).join("\n"),
    charLen: ep.char_len,
    provenance: "seen on screen",
    score: cand.finalScore,
    sortMs: cand.sortMs,
  };
}

function buildItemHit(
  unit: SearchUnitRow,
  itemIdx: number,
  slice: UnitItemSlice | undefined,
  cand: RawCandidate,
  hasQuery: boolean,
  highlights: { phrases: readonly (readonly string[])[]; words: ReadonlySet<string> },
  opts?: { readonly threadKey?: string | null; readonly useSliceMeta?: boolean },
): SearchItemHit {
  const useSlice = opts?.useSliceMeta === true && slice !== undefined;
  const title = useSlice ? (slice.title ?? unit.title) : unit.title;
  const bodyText = slice?.text ?? unit.body;
  const snip = extractSnippet(bodyText, highlights, hasQuery);
  return {
    kind: "item",
    slot: unit.slot,
    itemIdx,
    unit,
    ...(slice === undefined ? {} : { slice }),
    family: unit.family,
    source: unit.source,
    threadKey: opts?.threadKey !== undefined ? opts.threadKey : unit.thread_key,
    day: unit.day,
    startMs: useSlice ? slice.start_ms : unit.start_ms,
    endMs: useSlice ? slice.end_ms : unit.end_ms,
    title,
    highlightedTitle: hasQuery ? highlightText(title, highlights) : title,
    full: snip.full,
    snippet: snip.snippet,
    charLen: snip.charLen,
    score: cand.finalScore,
    sortMs: useSlice ? (slice.start_ms ?? cand.sortMs) : cand.sortMs,
  };
}

function buildSearchHits(
  candidates: readonly RawCandidate[],
  groupBy: SearchGroupBy,
  order: SearchOrder,
  parsed: ParsedQuery | null,
  variants: Readonly<Record<string, readonly string[]>> | undefined,
  highlights: { phrases: readonly (readonly string[])[]; words: ReadonlySet<string> },
  req: ParsedSearchRequest,
  clock: DaySettings,
): { hits: SearchHit[]; totalMatchedItems: number } {
  const hasQuery = parsed !== null && parsed.positiveGroups.length > 0;
  const hasTimeBounds = req.time.from_ms !== null || req.time.to_ms !== null;
  const hits: SearchHit[] = [];
  let totalMatchedItems = 0;

  if (groupBy === "thread") {
    const clusterByKey = new Map<string, {
      threadKey: string;
      family: string;
      source: string;
      day: string;
      title: string;
      bestScore: number;
      bestSortMs: number;
      items: SearchInlineItem[];
      seenItemKeys: Set<string>;
      unitSlots: Set<number>;
    }>();
    const seenDocRecords = new Set<string>();

    for (const cand of candidates) {
      if (cand.kind === "screen") {
        hits.push(buildScreenHit(cand, hasQuery, highlights));
        totalMatchedItems += 1;
        continue;
      }

      const unit = cand.unit!;
      const slices = cand.slices ?? parseSlices(unit);

      if (unit.thread_key !== null && unit.thread_key !== "") {
        const indexedSlices = slices
          .map((slice, idx) => ({ idx, slice }))
          .filter(({ slice }) => !hasTimeBounds || sliceMatchesTime(slice, unit, req, clock));
        if (indexedSlices.length === 0) continue;

        const clusterKey = `${unit.thread_key}\0${unit.day}`;
        let cluster = clusterByKey.get(clusterKey);
        if (cluster === undefined) {
          cluster = {
            threadKey: unit.thread_key,
            family: unit.family,
            source: unit.source,
            day: unit.day,
            title: unit.title,
            bestScore: cand.finalScore,
            bestSortMs: cand.sortMs,
            items: [],
            seenItemKeys: new Set(),
            unitSlots: new Set(),
          };
          clusterByKey.set(clusterKey, cluster);
        } else {
          if (cand.finalScore > cluster.bestScore) cluster.bestScore = cand.finalScore;
          if (order === "oldest" ? cand.sortMs < cluster.bestSortMs : cand.sortMs > cluster.bestSortMs) {
            cluster.bestSortMs = cand.sortMs;
          }
          if (cluster.title === "" && unit.title !== "") cluster.title = unit.title;
        }
        cluster.unitSlots.add(unit.slot);

        const matchedSlices: { idx: number; slice: UnitItemSlice; matchScore: number }[] = [];
        for (const { idx, slice } of indexedSlices) {
          const m = hasQuery ? countMatchedGroups(`${slice.title ?? ""} ${slice.text}`, parsed!, variants) : 1;
          if (m > 0) matchedSlices.push({ idx, slice, matchScore: m });
        }
        const chosenSlices = matchedSlices.length > 0
          ? matchedSlices
          : indexedSlices.map(({ idx, slice }) => ({ idx, slice, matchScore: 0 }));

        for (const { idx, slice, matchScore } of chosenSlices) {
          const itemKey = `${unit.slot}:${idx}`;
          if (cluster.seenItemKeys.has(itemKey)) continue;
          cluster.seenItemKeys.add(itemKey);
          const snip = extractSnippet(slice.text, highlights, hasQuery);
          cluster.items.push({
            slot: unit.slot,
            itemIdx: idx,
            slice,
            startMs: slice.start_ms,
            endMs: slice.end_ms,
            full: snip.full,
            snippet: snip.snippet,
            charLen: snip.charLen,
            score: cand.finalScore + matchScore * 1e-6,
          });
        }
        continue;
      }

      const firstSlice = slices[0];
      if (unit.unit_kind === "chunk" && firstSlice?.record !== undefined) {
        const docKey = `${firstSlice.record.source}\0${firstSlice.record.kind}\0${firstSlice.record.key}`;
        if (seenDocRecords.has(docKey)) continue;
        seenDocRecords.add(docKey);
      }

      hits.push(buildItemHit(unit, 0, firstSlice, cand, hasQuery, highlights, { threadKey: null }));
      totalMatchedItems += 1;
    }

    for (const cluster of clusterByKey.values()) {
      if (cluster.items.length === 0) continue;
      const total = cluster.items.length;
      totalMatchedItems += total;
      const picked = cluster.items.length <= CLUSTER_INLINE_LIMIT
        ? [...cluster.items]
        : [...cluster.items]
            .sort((a, b) => b.score - a.score || (a.startMs ?? 0) - (b.startMs ?? 0))
            .slice(0, CLUSTER_INLINE_LIMIT);
      picked.sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0) || a.slot - b.slot || a.itemIdx - b.itemIdx);
      hits.push({
        kind: "thread",
        threadKey: cluster.threadKey,
        family: cluster.family,
        source: cluster.source,
        day: cluster.day,
        title: cluster.title,
        score: cluster.bestScore,
        sortMs: cluster.bestSortMs,
        totalMatchedItems: total,
        items: picked,
        unitSlots: [...cluster.unitSlots].sort((a, b) => a - b),
      });
    }
  } else {
    for (const cand of candidates) {
      if (cand.kind === "screen") {
        hits.push(buildScreenHit(cand, hasQuery, highlights));
        totalMatchedItems += 1;
        continue;
      }

      const unit = cand.unit!;
      const slices = cand.slices ?? parseSlices(unit);
      if (slices.length > 1 && unit.unit_kind === "burst") {
        const inWindow = slices
          .map((slice, idx) => ({ idx, slice }))
          .filter(({ slice }) => !hasTimeBounds || sliceMatchesTime(slice, unit, req, clock));
        if (inWindow.length === 0) continue;
        const matched = hasQuery
          ? inWindow.map(({ idx, slice }) => ({ idx, slice, m: countMatchedGroups(`${slice.title ?? ""} ${slice.text}`, parsed!, variants) })).filter((each) => each.m > 0)
          : inWindow.map(({ idx, slice }) => ({ idx, slice, m: 1 }));
        const emit = matched.length > 0 ? matched : inWindow.map(({ idx, slice }) => ({ idx, slice, m: 0 }));
        for (const { idx, slice } of emit) {
          hits.push(buildItemHit(unit, idx, slice, cand, hasQuery, highlights, { useSliceMeta: true }));
          totalMatchedItems += 1;
        }
        continue;
      }

      const firstSlice = slices[0];
      if (firstSlice !== undefined && hasTimeBounds && !sliceMatchesTime(firstSlice, unit, req, clock)) {
        continue;
      }
      hits.push(buildItemHit(unit, 0, firstSlice, cand, hasQuery, highlights));
      totalMatchedItems += 1;
    }
  }

  hits.sort((a, b) => {
    if (order === "relevance") {
      return b.score - a.score || b.sortMs - a.sortMs || hitTieKey(a).localeCompare(hitTieKey(b));
    }
    if (order === "oldest") {
      return a.sortMs - b.sortMs || hitTieKey(a).localeCompare(hitTieKey(b));
    }
    return b.sortMs - a.sortMs || hitTieKey(a).localeCompare(hitTieKey(b));
  });

  return { hits, totalMatchedItems };
}

function hitTieKey(hit: SearchHit): string {
  if (hit.kind === "screen") return `w:${hit.episodeId}`;
  if (hit.kind === "thread") return `c:${hit.threadKey}:${hit.day}`;
  return `i:${hit.slot}:${hit.itemIdx}`;
}

function applyScreenCapAndPaginate(
  orderedHits: readonly SearchHit[],
  limit: number,
  offset: number,
  pageIndex: number,
  explicitScreen: boolean,
): { page: SearchHit[]; remaining: SearchHit[]; hasMore: boolean } {
  if (explicitScreen) {
    const page = orderedHits.slice(offset, offset + limit);
    const remaining = orderedHits.slice(offset + page.length);
    return {
      page,
      remaining,
      hasMore: remaining.length > 0,
    };
  }
  const maxScreenPerPage = Math.ceil(0.35 * limit);
  const pages: SearchHit[][] = [];
  const remainders: SearchHit[][] = [];
  let remaining = [...orderedHits];
  while (remaining.length > 0 && pages.length <= pageIndex + 1) {
    const page: SearchHit[] = [];
    let screenCount = 0;
    const deferred: SearchHit[] = [];
    for (const hit of remaining) {
      if (page.length >= limit) {
        deferred.push(hit);
        continue;
      }
      if (hit.kind === "screen") {
        if (screenCount < maxScreenPerPage) {
          page.push(hit);
          screenCount++;
        } else {
          deferred.push(hit);
        }
      } else {
        page.push(hit);
      }
    }
    if (page.length === 0) break;
    pages.push(page);
    remainders.push(deferred);
    remaining = deferred;
  }

  const page = pages[pageIndex] ?? [];
  const afterPage = remainders[pageIndex] ?? [];
  const hasMore = (pages[pageIndex + 1]?.length ?? 0) > 0;
  return { page, remaining: afterPage, hasMore };
}

function hitUnitSlots(hit: SearchHit): readonly number[] {
  if (hit.kind === "item") return [hit.slot];
  if (hit.kind === "thread") return hit.unitSlots;
  return [];
}

function buildChronologicalCursor(
  page: readonly SearchHit[],
  remaining: readonly SearchHit[],
  order: "newest" | "oldest",
  groupBy: SearchGroupBy,
  offset: number,
  pageIndex: number,
  revision: string,
  prevUnitSlot: number | undefined,
  prevScreenId: number | undefined,
): SearchCursorState {
  const emittedUnitSlots: number[] = [];
  const emittedScreenIds: number[] = [];
  for (const hit of page) {
    if (hit.kind === "screen") emittedScreenIds.push(hit.episodeId);
    else emittedUnitSlots.push(...hitUnitSlots(hit));
  }
  const remUnitSlots: number[] = [];
  const remScreenIds: number[] = [];
  for (const hit of remaining) {
    if (hit.kind === "screen") remScreenIds.push(hit.episodeId);
    else remUnitSlots.push(...hitUnitSlots(hit));
  }

  let nextUnitSlot = prevUnitSlot;
  let unitAdvanced = emittedUnitSlots.length === 0;
  if (emittedUnitSlots.length > 0) {
    if (order === "newest") {
      const boundary = Math.min(...emittedUnitSlots);
      if (!remUnitSlots.some((slot) => slot >= boundary)) {
        nextUnitSlot = boundary;
        unitAdvanced = true;
      }
    } else {
      const boundary = Math.max(...emittedUnitSlots);
      if (!remUnitSlots.some((slot) => slot <= boundary)) {
        nextUnitSlot = boundary;
        unitAdvanced = true;
      }
    }
  }

  let nextScreenId = prevScreenId;
  let screenAdvanced = emittedScreenIds.length === 0;
  if (emittedScreenIds.length > 0) {
    if (order === "newest") {
      const boundary = Math.min(...emittedScreenIds);
      if (!remScreenIds.some((id) => id >= boundary)) {
        nextScreenId = boundary;
        screenAdvanced = true;
      }
    } else {
      const boundary = Math.max(...emittedScreenIds);
      if (!remScreenIds.some((id) => id <= boundary)) {
        nextScreenId = boundary;
        screenAdvanced = true;
      }
    }
  }

  if (page.length > 0 && unitAdvanced && screenAdvanced) {
    return {
      offset: 0,
      page: 0,
      order,
      groupBy,
      revision,
      ...(nextUnitSlot === undefined ? {} : { cursorUnitSlot: nextUnitSlot }),
      ...(nextScreenId === undefined ? {} : { cursorScreenId: nextScreenId }),
    };
  }

  return {
    offset: offset + page.length,
    page: pageIndex + 1,
    order,
    groupBy,
    revision,
    ...(prevUnitSlot === undefined ? {} : { cursorUnitSlot: prevUnitSlot }),
    ...(prevScreenId === undefined ? {} : { cursorScreenId: prevScreenId }),
  };
}

interface RawScreenWalkRow {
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

function toScreenEpisodeRow(row: RawScreenWalkRow): ScreenEpisodeRow {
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

function buildScreenBackoffQueryString(parsed: ParsedQuery, keptTerms: readonly string[]): string {
  const parts: string[] = [];
  for (const group of parsed.positiveGroups) {
    if (group.length === 1 && group[0]!.quoted) {
      parts.push(`"${group[0]!.raw.replace(/"/gu, "")}"`);
    }
  }
  if (keptTerms.length > 0) {
    parts.push(keptTerms.join(" OR "));
  }
  for (const neg of parsed.negatedTerms) {
    const clean = neg.raw.replace(/"/gu, "");
    parts.push(neg.quoted || neg.words.length > 1 ? `-"${clean}"` : `-${clean}`);
  }
  return parts.join(" ");
}

type UnitChunkWalk = (lo: number, hi: number, limit: number) => { rows: SearchUnitRow[]; more: boolean };

function civilDayOfSlot(slot: number, clock: DaySettings): string | null {
  if (slot < TIMED || slot > slotMs(MAX_MS)) return null;
  return civilDay(Math.floor(slot / 1000), clock);
}

function browseWalker(
  index: IndexV2Read,
  work: Work,
  newest: boolean,
  threadKey: string | undefined,
  tagged: string | undefined,
  clock: DaySettings,
): UnitChunkWalk {
  if (threadKey !== undefined) {
    const stmt = index.db.prepare(newest ? SEARCH_SQL.unitsByThreadDesc : SEARCH_SQL.unitsByThreadAsc);
    return (lo, hi, limit) => work.walk<SearchUnitRow>(stmt, [
      threadKey,
      civilDayOfSlot(lo, clock) ?? "0000-01-01",
      civilDayOfSlot(hi, clock) ?? "9999-12-31",
      lo,
      hi,
    ], limit);
  }
  if (tagged !== undefined) {
    const match = formatTagsAnchor(tagged);
    return (lo, hi, limit) => index.walkUnitsMatching({ match, fromSlot: lo, toSlot: hi, newest, limit }, work);
  }
  const stmt = index.db.prepare(newest ? SEARCH_SQL.unitsBySlotDesc : SEARCH_SQL.unitsBySlotAsc);
  return (lo, hi, limit) => work.walk<SearchUnitRow>(stmt, [lo, hi], limit);
}

export interface OrderedScanStop {
  readonly short: boolean;
  readonly edge: number;
  readonly day: string | null;
}

export function scanInOrder<T extends { readonly day: string }>(
  walkChunk: (lo: number, hi: number, limit: number) => { rows: T[]; more: boolean },
  keyOf: (row: T) => number,
  range: { readonly lo: number; readonly hi: number; readonly newest: boolean },
  maxChunks: number,
  want: number,
  keep: (row: T) => boolean,
): { kept: number; stopped: OrderedScanStop | null } {
  const { newest } = range;
  let { lo, hi } = range;
  let kept = 0;
  let last: T | undefined;
  const stop = (short: boolean): OrderedScanStop => ({ short, edge: newest ? hi + 1 : lo - 1, day: last?.day ?? null });
  for (let chunk = 0; chunk < maxChunks; chunk++) {
    if (lo > hi) return { kept, stopped: null };
    if (kept >= want) return { kept, stopped: stop(false) };
    const { rows, more } = walkChunk(lo, hi, BROWSE_CHUNK_SIZE);
    for (const row of rows) {
      if (keep(row)) kept++;
    }
    if (!more) return { kept, stopped: null };
    if (rows.length === 0) break;
    last = rows.at(-1)!;
    if (newest) hi = keyOf(last) - 1;
    else lo = keyOf(last) + 1;
  }
  if (lo > hi) return { kept, stopped: null };
  return { kept, stopped: stop(kept < want) };
}

export async function executeSearch(
  req: ParsedSearchRequest,
  env: SearchEnv,
  cursorState?: SearchCursorState,
): Promise<SearchResult> {
  const work = env.work ?? new Work(DEFAULT_WORK_BUDGET, false);
  const gate = env.gate ?? openFullV2Gate();
  const lookup = env.lookup ?? openV2Lookup({
    ...(env.peopleDb === undefined ? {} : { peopleDb: env.peopleDb }),
    ...(env.placesDb === undefined ? {} : { placesDb: env.placesDb }),
    ...(env.indexV2 === undefined ? {} : { index: env.indexV2 }),
    ...(env.presence === undefined ? {} : { presence: env.presence }),
    ...(env.handles === undefined ? {} : { handles: env.handles }),
    gate,
    work,
    clock: env.clock,
    nowMs: env.nowMs,
    ...(env.caller === undefined ? {} : { caller: env.caller }),
    ...(env.building === undefined ? {} : { building: env.building }),
  });

  const notes = [...req.notes];
  let limit = req.limit;
  let clampedLimit = req.limit_clamped_from !== undefined;
  if (limit > MAX_LIMIT) {
    notes.push(`limit clamped from ${limit} to ${MAX_LIMIT}`);
    limit = MAX_LIMIT;
    clampedLimit = true;
  }

  const order: SearchOrder = cursorState?.order ?? req.order;
  const groupBy: SearchGroupBy = cursorState?.groupBy ?? req.group_by;
  const offset = cursorState?.offset ?? 0;
  const pageIndex = cursorState?.page ?? 0;

  const allowedFamilies = expandFamilies(req.families);
  const screenOnlySources = req.sources !== undefined && req.sources.length > 0 && req.sources.every(isScreenSource);
  const explicitScreen = (allowedFamilies !== null && allowedFamilies.has("screen")) || screenOnlySources;

  let targetThreadKey: string | undefined;
  let targetThreadSourceSlug: string | undefined;
  let targetScreenEpisodeId: number | undefined;

  if (req.thread !== undefined) {
    const resolved = lookup.thread(req.thread, "thread");
    if (resolved.kind === "screen") {
      targetScreenEpisodeId = resolved.episodeId;
    } else {
      targetThreadKey = resolved.threadKey;
      targetThreadSourceSlug = resolved.sourceSlug;
    }
  }

  const nonScreenRequested = targetScreenEpisodeId === undefined
    && !screenOnlySources
    && (allowedFamilies === null || [...allowedFamilies].some((f) => f !== "screen"));
  const screenRequested = targetThreadKey === undefined
    && (req.people === undefined || req.people.length === 0)
    && (allowedFamilies === null || allowedFamilies.has("screen"))
    && (req.sources === undefined || req.sources.some(isScreenSource));

  if (nonScreenRequested && (env.indexV2 === null || env.indexV2 === undefined)) {
    const building = [...new Set(["index-v2", ...(env.building ?? [])])];
    v2Error("INDEX_BUILDING", "search index is still on initial cold build; retry shortly", { building, retry_after: 5 });
  }
  if (!nonScreenRequested && screenRequested && (env.screenDb === null || env.screenDb === undefined)) {
    const building = [...new Set(["screen-v2", ...(env.building ?? [])])];
    v2Error("INDEX_BUILDING", "screen index is still on initial cold build; retry shortly", { building, retry_after: 5 });
  }

  const sealedHandleTags = new Set<string>();
  for (const h of gate.sealedHandles) sealedHandleTags.add(handleTagV2(h));

  const compiledPeople: CompiledPersonFilter[] = [];
  if (req.people !== undefined && req.people.length > 0) {
    for (const rawPerson of req.people) {
      const resolved = lookup.person(rawPerson, "people");
      const handleTags = new Set<string>();
      for (const h of resolved.entity.handles) {
        if (h.id.trim() !== "") handleTags.add(handleTagV2(h.id));
        if (h.value.trim() !== "") handleTags.add(handleTagV2(h.value));
      }
      compiledPeople.push({
        entityId: resolved.entity.entity_id,
        canonicalHandles: resolved.canonicalHandles,
        handleTags,
        dmThreadKeys: resolved.dmThreadKeys,
      });
    }
  }

  let placeStretchesFilter: PlaceStretches | null = null;
  let emptyPlace = false;
  if (req.place !== undefined) {
    const resolvedPlace = lookup.place(req.place, "place");
    const presence = env.presence;
    if (presence === null || presence === undefined) {
      emptyPlace = true;
    } else {
      const terms = resolvedPlace.kind === "entity"
        ? placeTermsOf(resolvedPlace.entity.name)
        : resolvedPlace.terms;
      const kept = placesKept(presence.areas, terms);
      const areas = areasKept(presence.areas, kept);
      if (areas.in !== undefined && areas.in.length === 0) {
        emptyPlace = true;
      } else {
        placeStretchesFilter = placeStretches(presence, areas, env.clock);
        if (placeStretchesFilter.clock.length === 0 && placeStretchesFilter.date.length === 0) {
          emptyPlace = true;
        }
      }
    }
  }

  const excludeAsk = env.caller === "chat"
    && !(req.sources?.some((s) => isAskSource(s)) ?? false)
    && !(targetThreadSourceSlug === "ask" || (targetThreadKey?.startsWith("ask:") ?? false));

  const scope = req.time.source === "through_now" ? ("through now" as const) : undefined;
  const revision = env.indexV2?.revision ?? "screen-only";

  if (emptyPlace) {
    return {
      hits: [],
      totalMatchedItems: 0,
      hasMore: false,
      order,
      groupBy,
      limit,
      clampedLimit,
      ...(scope === undefined ? {} : { scope }),
      semanticStatus: "skipped",
      embedCached: false,
      capped: false,
      scannedFrom: null,
      withheld: false,
      notes,
    };
  }

  let withheld = false;
  let capped = false;
  let scannedFrom: string | null = null;
  const hasTimeBounds = req.time.from_ms !== null || req.time.to_ms !== null;

  const unitPassesFilters = (unit: SearchUnitRow, slices: readonly UnitItemSlice[]): boolean => {
    if (excludeAsk && isAskSource(unit.source)) return false;
    if (allowedFamilies !== null && !allowedFamilies.has(unit.family)) return false;
    if (!matchesSources(unit.source, req.sources)) return false;
    if (targetThreadKey !== undefined && unit.thread_key !== targetThreadKey) return false;
    if (!unitMatchesTime(unit, req, env.clock)) return false;
    if (hasTimeBounds && unit.unit_kind === "burst" && slices.length > 0 && !slices.some((s) => sliceMatchesTime(s, unit, req, env.clock))) {
      return false;
    }
    if (compiledPeople.length > 0 && !unitMatchesPeople(unit, slices, compiledPeople, req.people_mode)) return false;
    if (placeStretchesFilter !== null && !unitMatchesPlace(unit, placeStretchesFilter, env.clock)) return false;
    if (unitIsSealedByGate(unit, slices, gate, sealedHandleTags)) return false;
    if (!unitAllowedByGrant(unit, gate)) {
      withheld = true;
      return false;
    }
    return true;
  };

  const episodePassesFilters = (ep: ScreenEpisodeRow): boolean => {
    if (targetScreenEpisodeId !== undefined && ep.episode_id !== targetScreenEpisodeId) return false;
    if (!episodeMatchesTime(ep, req)) return false;
    if (placeStretchesFilter !== null && !episodeMatchesPlace(ep, placeStretchesFilter)) return false;
    if (!gate.allowsScreen(ep.machine, ep.start_ms)) {
      withheld = true;
      return false;
    }
    return true;
  };

  const queryText = req.query?.trim() ?? "";
  const hasQuery = queryText !== "";

  if (!hasQuery) {
    const browseOrder = order === "oldest" ? "oldest" : "newest";
    const candidates: RawCandidate[] = [];
    const targetPool = Math.max(offset + limit * 3 + 40, limit * 3 + 40);
    const maxChunks = Math.max(BROWSE_MAX_CHUNKS, Math.ceil((targetPool * 2) / BROWSE_CHUNK_SIZE) + 10);
    let unitsTruncated = false;
    let screenTruncated = false;

    let unitEdge: number | undefined;
    let screenEdge: number | undefined;
    const stops: SideStop[] = [];
    const sideStop = (stopped: OrderedScanStop, newest: boolean): SideStop => ({
      read: stopped.day,
      edge: civilDayOfSlot(newest ? stopped.edge - 1 : stopped.edge + 1, env.clock),
    });
    if (nonScreenRequested && env.indexV2 !== null && env.indexV2 !== undefined) {
      const index = env.indexV2;
      const newest = browseOrder === "newest";
      const fromSlot = req.time.from_ms !== null ? slotMs(req.time.from_ms - MAX_BURST_SPAN_MS) : UNTIMED;
      const toSlot = req.time.to_ms !== null ? slotMs(req.time.to_ms) + 999 : Number.MAX_SAFE_INTEGER;
      let lo = fromSlot;
      let hi = toSlot;
      if (cursorState?.cursorUnitSlot !== undefined) {
        if (newest) hi = Math.min(hi, cursorState.cursorUnitSlot - 1);
        else lo = Math.max(lo, cursorState.cursorUnitSlot + 1);
      }
      const peopleTags = buildPeopleTagsExpr(compiledPeople, req.people_mode);
      const tagged = combineTagsFilters([
        ...(allowedFamilies === null ? [] : [[...allowedFamilies].filter((f) => f !== "screen").map((f) => familyTagV2(f)).join(" OR ")]),
        ...(peopleTags === undefined ? [] : [peopleTags]),
      ]);
      const walkChunk = browseWalker(index, work, newest, targetThreadKey, tagged, env.clock);
      const scan = scanInOrder(walkChunk, (unit) => unit.slot, { lo, hi, newest }, maxChunks, targetPool, (unit) => {
        const slices = parseSlices(unit);
        if (!unitPassesFilters(unit, slices)) return false;
        const { startMs, endMs } = unitTimeMs(unit, env.clock);
        candidates.push({
          key: `u:${unit.slot}`,
          kind: "unit",
          unit,
          slices,
          startMs,
          endMs,
          sortMs: newest ? endMs : startMs,
          lexBm25: null,
          fromBackoffOnly: false,
          backoffDiscountVal: 1,
          semScore: null,
          lexRank: null,
          semRank: null,
          finalScore: 0,
        });
        return true;
      });
      if (scan.stopped === null) {
        unitEdge = newest ? fromSlot : toSlot;
      } else {
        unitsTruncated = true;
        unitEdge = scan.stopped.edge;
        stops.push(sideStop(scan.stopped, newest));
        if (scan.stopped.short) capped = true;
      }
    }

    if (screenRequested && env.screenDb !== null && env.screenDb !== undefined) {
      if (targetScreenEpisodeId !== undefined) {
        const detail = getEpisode(env.screenDb, targetScreenEpisodeId, work);
        if (detail !== undefined && episodePassesFilters(detail)) {
          candidates.push({
            key: `w:${detail.episode_id}`,
            kind: "screen",
            episode: detail,
            episodeTitles: detail.titles,
            episodeLines: detail.lines,
            matchedAtMs: detail.start_ms,
            snippetLines: detail.lines.slice(0, 3),
            startMs: detail.start_ms,
            endMs: detail.end_ms,
            sortMs: browseOrder === "oldest" ? detail.start_ms : detail.end_ms,
            lexBm25: null,
            fromBackoffOnly: false,
            backoffDiscountVal: 1,
            semScore: null,
            lexRank: null,
            semRank: null,
            finalScore: 0,
          });
        }
      } else {
        const newest = browseOrder === "newest";
        const minRow = req.time.from_ms !== null ? Math.max(0, slotMs(req.time.from_ms - MAX_EPISODE_SPAN_MS)) : 0;
        const maxRow = req.time.to_ms !== null ? slotMs(req.time.to_ms) + 999 : Number.MAX_SAFE_INTEGER;
        let lo = minRow;
        let hi = maxRow;
        if (cursorState?.cursorScreenId !== undefined) {
          if (newest) hi = Math.min(hi, cursorState.cursorScreenId - 1);
          else lo = Math.max(lo, cursorState.cursorScreenId + 1);
        }
        const screenDb = env.screenDb;
        const stmt = screenDb.prepare(newest ? EPISODES_BY_RANGE_DESC_SQL : EPISODES_BY_RANGE_ASC_SQL);
        const scan = scanInOrder(
          (from, to, size) => work.walk<RawScreenWalkRow>(stmt, [from, to], size),
          (row) => row.episode_id,
          { lo, hi, newest },
          maxChunks,
          targetPool,
          (rawRow) => {
            const ep = toScreenEpisodeRow(rawRow);
            if (!episodePassesFilters(ep)) return false;
            const detail = work.left > 0 ? getEpisode(screenDb, ep.episode_id, work) : undefined;
            candidates.push({
              key: `w:${ep.episode_id}`,
              kind: "screen",
              episode: ep,
              episodeTitles: detail?.titles ?? [ep.name],
              episodeLines: detail?.lines ?? [],
              matchedAtMs: ep.start_ms,
              snippetLines: detail?.lines.slice(0, 3) ?? [],
              startMs: ep.start_ms,
              endMs: ep.end_ms,
              sortMs: newest ? ep.end_ms : ep.start_ms,
              lexBm25: null,
              fromBackoffOnly: false,
              backoffDiscountVal: 1,
              semScore: null,
              lexRank: null,
              semRank: null,
              finalScore: 0,
            });
            return true;
          },
        );
        if (scan.stopped === null) {
          screenEdge = newest ? minRow : maxRow;
        } else {
          screenTruncated = true;
          screenEdge = scan.stopped.edge;
          stops.push(sideStop(scan.stopped, newest));
          if (scan.stopped.short) capped = true;
        }
      }
    }

    const emptyHighlights = { phrases: [], words: new Set<string>() };
    const { hits, totalMatchedItems } = buildSearchHits(candidates, groupBy, browseOrder, null, undefined, emptyHighlights, req, env.clock);
    const { page, remaining, hasMore } = applyScreenCapAndPaginate(hits, limit, offset, pageIndex, explicitScreen);
    const effectiveHasMore = hasMore || capped || (page.length > 0 && (unitsTruncated || screenTruncated));
    const nextCursor: SearchCursorState | undefined = !effectiveHasMore
      ? undefined
      : capped && remaining.length === 0
        ? {
            offset: 0,
            page: 0,
            order: browseOrder,
            groupBy,
            revision,
            ...(unitEdge === undefined ? {} : { cursorUnitSlot: unitEdge }),
            ...(screenEdge === undefined ? {} : { cursorScreenId: screenEdge }),
          }
        : buildChronologicalCursor(
            page,
            remaining,
            browseOrder,
            groupBy,
            offset,
            pageIndex,
            revision,
            cursorState?.cursorUnitSlot,
            cursorState?.cursorScreenId,
          );
    const cap = capped ? unscannedOf(stops, req.time, browseOrder, env.clock) : undefined;

    return {
      hits: page,
      totalMatchedItems,
      hasMore: effectiveHasMore,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      order: browseOrder,
      groupBy,
      limit,
      clampedLimit,
      ...(scope === undefined ? {} : { scope }),
      semanticStatus: "skipped",
      embedCached: false,
      capped,
      scannedFrom: cap?.scannedFrom ?? null,
      ...(cap === undefined ? {} : { unscanned: cap.unscanned }),
      withheld,
      notes,
    };
  }

  const parsed = parseQuery(queryText);
  const constraintQuery = buildConstraintQuery(parsed);
  const satisfiesConstraints = (text: string): boolean =>
    constraintQuery === null || matchesParsedQuery(text, constraintQuery);

  const skeletonStores = [
    ...(nonScreenRequested && env.indexV2 !== null && env.indexV2 !== undefined ? [env.indexV2.skeletons()] : []),
    ...(screenRequested && env.screenDb !== null && env.screenDb !== undefined ? [openSkeletons(env.screenDb)] : []),
  ];
  const variants = buildSkeletonVariants(parsed, skeletonStores, work);

  const peopleTagsExpr = buildPeopleTagsExpr(compiledPeople, req.people_mode);
  const threadTagsExpr = targetThreadKey !== undefined ? threadTagV2(targetThreadKey) : undefined;
  const baseUnitTags = combineTagsFilters([
    ...(threadTagsExpr === undefined ? [] : [threadTagsExpr]),
    ...(peopleTagsExpr === undefined ? [] : [peopleTagsExpr]),
  ]);

  const isChronological = order === "newest" || order === "oldest";
  let fromSlot = req.time.from_ms !== null ? slotMs(req.time.from_ms - MAX_BURST_SPAN_MS) : undefined;
  let toSlot = req.time.to_ms !== null ? slotMs(req.time.to_ms) + 999 : undefined;
  if (isChronological && cursorState?.cursorUnitSlot !== undefined) {
    if (order === "oldest") {
      fromSlot = Math.max(fromSlot ?? UNTIMED, cursorState.cursorUnitSlot + 1);
    } else {
      toSlot = Math.min(toSlot ?? Number.MAX_SAFE_INTEGER, cursorState.cursorUnitSlot - 1);
    }
  }
  const fromYear = fromSlot !== undefined && fromSlot >= 0
    ? civilDay(Math.min(MAX_MS, Math.max(MIN_MS, Math.floor(fromSlot / 1000))), env.clock).slice(0, 4)
    : undefined;
  const toYear = toSlot !== undefined && toSlot < Number.MAX_SAFE_INTEGER && toSlot >= 0
    ? civilDay(Math.min(MAX_MS, Math.max(MIN_MS, Math.floor(toSlot / 1000))), env.clock).slice(0, 4)
    : undefined;
  const scanNewest = order !== "oldest";

  const candidateMap = new Map<string, RawCandidate>();

  const registerUnitHit = (hit: LexicalUnitHit, fromBackoff: boolean, discount: number): boolean => {
    const slices = parseSlices(hit.unit);
    if (!unitPassesFilters(hit.unit, slices)) return false;
    const key = `u:${hit.slot}`;
    const existing = candidateMap.get(key);
    if (existing !== undefined) {
      if (!fromBackoff) {
        if (existing.lexBm25 === null || hit.rank < existing.lexBm25) existing.lexBm25 = hit.rank;
        existing.fromBackoffOnly = false;
        existing.backoffDiscountVal = 1;
      }
      return true;
    }
    const { startMs, endMs } = unitTimeMs(hit.unit, env.clock);
    candidateMap.set(key, {
      key,
      kind: "unit",
      unit: hit.unit,
      slices,
      startMs,
      endMs,
      sortMs: order === "oldest" ? startMs : endMs,
      lexBm25: hit.rank,
      fromBackoffOnly: fromBackoff,
      backoffDiscountVal: discount,
      semScore: null,
      lexRank: null,
      semRank: null,
      finalScore: 0,
    });
    return true;
  };

  const runUnitLexicalScan = (
    matchExpr: string,
    budget: number,
    newestYearBudget?: number,
  ): { hits: LexicalUnitHit[]; capped: boolean; scannedFrom: string | null } => {
    if (env.indexV2 === null || env.indexV2 === undefined) {
      return { hits: [], capped: false, scannedFrom: null };
    }
    if (fromSlot !== undefined && toSlot !== undefined && fromSlot > toSlot) {
      return { hits: [], capped: false, scannedFrom: null };
    }
    const res = env.indexV2.scanUnits({
      match: matchExpr,
      ...(fromSlot === undefined ? {} : { fromSlot }),
      ...(toSlot === undefined ? {} : { toSlot }),
      ...(fromYear === undefined ? {} : { fromYear }),
      ...(toYear === undefined ? {} : { toYear }),
      newest: scanNewest,
      budget,
      ...(newestYearBudget === undefined ? {} : { newestYearBudget }),
    }, work);
    if (res.capped) {
      capped = true;
      scannedFrom = minDate(scannedFrom, res.scannedFrom);
    }
    return { hits: res.hits, capped: res.capped, scannedFrom: res.scannedFrom };
  };

  let strictHitCount = 0;
  let unitsTruncated = false;
  let screenTruncated = false;
  const totalFtsBudget = env.ftsBudget ?? SCAN_BUDGET;
  const lexicalPoolCap = Math.min(totalFtsBudget, Math.max(LEXICAL_POOL_CAP, offset + limit * 3 + 40));
  const vectorPoolCap = Math.max(VECTOR_POOL_CAP, offset + limit * 3 + 40);

  if (isChronological) {
    const chronPoolTarget = Math.max(offset + limit * 4 + 40, 200);

    if (nonScreenRequested && env.indexV2 !== null && env.indexV2 !== undefined) {
      const famTags = allowedFamilies === null
        ? baseUnitTags
        : combineTagsFilters([
            [...allowedFamilies].filter((f) => f !== "screen").map((f) => familyTagV2(f)).join(" OR "),
            ...(baseUnitTags === undefined ? [] : [baseUnitTags]),
          ]);
      const compiled = compileFtsQuery(queryText, {
        ...(famTags === undefined ? {} : { tagsFilter: famTags }),
        ...(variants === undefined ? {} : { variants }),
      });
      if (compiled.match !== null) {
        const scanRes = runUnitLexicalScan(
          compiled.match,
          totalFtsBudget,
          Math.min(totalFtsBudget, Math.max(chronPoolTarget * 2, 1_500)),
        );
        if (scanRes.capped) unitsTruncated = true;
        const sorted = [...scanRes.hits].sort((a, b) => (order === "oldest" ? a.slot - b.slot : b.slot - a.slot));
        let keptUnits = 0;
        for (const hit of sorted) {
          if (keptUnits >= chronPoolTarget) {
            unitsTruncated = true;
            break;
          }
          if (registerUnitHit(hit, false, 1)) {
            keptUnits++;
            strictHitCount++;
          }
        }
      }
    }

    if (screenRequested && env.screenDb !== null && env.screenDb !== undefined) {
      let effFromMs = req.time.from_ms ?? undefined;
      let effToMs = req.time.to_ms ?? undefined;
      if (cursorState?.cursorScreenId !== undefined) {
        const cursorSecMs = Math.floor(cursorState.cursorScreenId / 1000);
        if (order === "oldest") effFromMs = effFromMs === undefined ? cursorSecMs : Math.max(effFromMs, cursorSecMs);
        else effToMs = effToMs === undefined ? cursorSecMs : Math.min(effToMs, cursorSecMs);
      }
      if (effFromMs === undefined || effToMs === undefined || effFromMs <= effToMs) {
        const perShardLimit = env.screenFtsBudget ?? Math.max(chronPoolTarget * 2, 200);
        const screenRes = searchEpisodes(env.screenDb, {
          query: queryText,
          ...(effFromMs === undefined ? {} : { from_ms: effFromMs }),
          ...(effToMs === undefined ? {} : { to_ms: effToMs }),
          order,
          limit: Math.max(chronPoolTarget * 4, perShardLimit * 4),
          per_shard_limit: perShardLimit,
          ...(variants === undefined ? {} : { variants }),
        }, work);
        if (screenRes.capped) {
          screenTruncated = true;
          capped = true;
          const oldestShard = screenRes.shards_walked.length > 0 ? [...screenRes.shards_walked].sort()[0]! : null;
          const oldestHitDay = screenRes.hits.reduce<string | null>((acc, h) => minDate(acc, h.day), null);
          scannedFrom = minDate(scannedFrom, oldestHitDay ?? (oldestShard === null ? null : shardStartDay(oldestShard)));
        }
        const orderedScreen = [...screenRes.hits].sort((a, b) =>
          order === "oldest" ? a.episode_id - b.episode_id : b.episode_id - a.episode_id,
        );
        let keptScreen = 0;
        for (const hit of orderedScreen) {
          if (cursorState?.cursorScreenId !== undefined) {
            if (order === "oldest" ? hit.episode_id <= cursorState.cursorScreenId : hit.episode_id >= cursorState.cursorScreenId) {
              continue;
            }
          }
          if (keptScreen >= chronPoolTarget) {
            screenTruncated = true;
            break;
          }
          if (!episodePassesFilters(hit)) continue;
          const key = `w:${hit.episode_id}`;
          if (candidateMap.has(key)) continue;
          const detail = getEpisode(env.screenDb, hit.episode_id, work);
          candidateMap.set(key, {
            key,
            kind: "screen",
            episode: hit,
            episodeTitles: detail?.titles ?? [hit.name],
            episodeLines: detail?.lines ?? hit.snippet_lines,
            matchedAtMs: hit.matched_at_ms,
            snippetLines: hit.snippet_lines,
            startMs: hit.start_ms,
            endMs: hit.end_ms,
            sortMs: order === "oldest" ? hit.start_ms : hit.end_ms,
            lexBm25: hit.bm25_score,
            fromBackoffOnly: false,
            backoffDiscountVal: 1,
            semScore: null,
            lexRank: null,
            semRank: null,
            finalScore: 0,
          });
          keptScreen++;
          strictHitCount++;
        }
      }
    }

    const chronCandidates = [...candidateMap.values()].sort((a, b) =>
      order === "oldest"
        ? a.sortMs - b.sortMs || a.key.localeCompare(b.key)
        : b.sortMs - a.sortMs || a.key.localeCompare(b.key),
    );
    const keptCandidates = suppressScreenEchoes(chronCandidates, parsed);

    const highlights = extractHighlightTerms(parsed, variants);
    const { hits, totalMatchedItems } = buildSearchHits(keptCandidates, groupBy, order, parsed, variants, highlights, req, env.clock);
    const { page, remaining, hasMore } = applyScreenCapAndPaginate(hits, limit, offset, pageIndex, explicitScreen);
    const effectiveHasMore = hasMore || (page.length > 0 && (unitsTruncated || screenTruncated));
    const nextCursor = effectiveHasMore
      ? buildChronologicalCursor(
          page,
          remaining,
          order,
          groupBy,
          offset,
          pageIndex,
          revision,
          cursorState?.cursorUnitSlot,
          cursorState?.cursorScreenId,
        )
      : undefined;

    return {
      hits: page,
      totalMatchedItems,
      hasMore: effectiveHasMore,
      ...(nextCursor === undefined ? {} : { nextCursor }),
      order,
      groupBy,
      limit,
      clampedLimit,
      ...(scope === undefined ? {} : { scope }),
      semanticStatus: "skipped",
      embedCached: false,
      capped,
      scannedFrom: capped ? scannedFrom : null,
      withheld,
      notes,
    };
  }

  if (nonScreenRequested && env.indexV2 !== null && env.indexV2 !== undefined) {
    const collected: LexicalUnitHit[] = [];
    if (allowedFamilies === null) {
      const primaryTags = combineTagsFilters([
        PRIMARY_UNIT_FAMILIES.map((f) => familyTagV2(f)).join(" OR "),
        ...(baseUnitTags === undefined ? [] : [baseUnitTags]),
      ]);
      const passiveTags = combineTagsFilters([
        [...PASSIVE_FAMILIES].map((f) => familyTagV2(f)).join(" OR "),
        ...(baseUnitTags === undefined ? [] : [baseUnitTags]),
      ]);
      const primaryBudget = Math.max(1, Math.floor(totalFtsBudget * 0.7));
      const passiveBudget = Math.max(1, totalFtsBudget - primaryBudget);
      const primaryCompiled = compileFtsQuery(queryText, {
        ...(primaryTags === undefined ? {} : { tagsFilter: primaryTags }),
        ...(variants === undefined ? {} : { variants }),
      });
      const passiveCompiled = compileFtsQuery(queryText, {
        ...(passiveTags === undefined ? {} : { tagsFilter: passiveTags }),
        ...(variants === undefined ? {} : { variants }),
      });
      if (primaryCompiled.match !== null) collected.push(...runUnitLexicalScan(primaryCompiled.match, primaryBudget).hits);
      if (passiveCompiled.match !== null) collected.push(...runUnitLexicalScan(passiveCompiled.match, passiveBudget).hits);
    } else {
      const nonScreenFams = [...allowedFamilies].filter((f) => f !== "screen");
      const famTags = combineTagsFilters([
        nonScreenFams.map((f) => familyTagV2(f)).join(" OR "),
        ...(baseUnitTags === undefined ? [] : [baseUnitTags]),
      ]);
      const compiled = compileFtsQuery(queryText, {
        ...(famTags === undefined ? {} : { tagsFilter: famTags }),
        ...(variants === undefined ? {} : { variants }),
      });
      if (compiled.match !== null) collected.push(...runUnitLexicalScan(compiled.match, totalFtsBudget).hits);
    }

    collected.sort((a, b) => a.rank - b.rank || b.slot - a.slot);
    let keptUnits = 0;
    let oldestKeptDay: string | null = null;
    for (let idx = 0; idx < collected.length; idx++) {
      const hit = collected[idx]!;
      if (keptUnits >= lexicalPoolCap) {
        capped = true;
        const truncatedOldest = collected.slice(idx).reduce<string | null>((acc, h) => minDate(acc, h.unit.day), oldestKeptDay);
        scannedFrom = minDate(scannedFrom, truncatedOldest);
        break;
      }
      if (registerUnitHit(hit, false, 1)) {
        keptUnits++;
        strictHitCount++;
        oldestKeptDay = minDate(oldestKeptDay, hit.unit.day);
      }
    }
  }

  if (screenRequested && env.screenDb !== null && env.screenDb !== undefined) {
    const screenRes = searchEpisodes(env.screenDb, {
      query: queryText,
      ...(req.time.from_ms === null ? {} : { from_ms: req.time.from_ms }),
      ...(req.time.to_ms === null ? {} : { to_ms: req.time.to_ms }),
      order: "newest",
      limit: lexicalPoolCap,
      ...(env.screenFtsBudget === undefined ? {} : { per_shard_limit: env.screenFtsBudget }),
      ...(variants === undefined ? {} : { variants }),
    }, work);
    if (screenRes.capped || screenRes.hits.length >= lexicalPoolCap) {
      capped = true;
      const oldestShard = screenRes.shards_walked.length > 0
        ? [...screenRes.shards_walked].sort()[0]!
        : null;
      const oldestHitDay = screenRes.hits.reduce<string | null>((acc, h) => minDate(acc, h.day), null);
      scannedFrom = minDate(scannedFrom, oldestHitDay ?? (oldestShard === null ? null : shardStartDay(oldestShard)));
    }
    for (const hit of screenRes.hits) {
      if (!episodePassesFilters(hit)) continue;
      const detail = getEpisode(env.screenDb, hit.episode_id, work);
      const key = `w:${hit.episode_id}`;
      if (!candidateMap.has(key)) {
        candidateMap.set(key, {
          key,
          kind: "screen",
          episode: hit,
          episodeTitles: detail?.titles ?? [hit.name],
          episodeLines: detail?.lines ?? hit.snippet_lines,
          matchedAtMs: hit.matched_at_ms,
          snippetLines: hit.snippet_lines,
          startMs: hit.start_ms,
          endMs: hit.end_ms,
          sortMs: hit.end_ms,
          lexBm25: hit.bm25_score,
          fromBackoffOnly: false,
          backoffDiscountVal: 1,
          semScore: null,
          lexRank: null,
          semRank: null,
          finalScore: 0,
        });
        strictHitCount++;
      }
    }
  }

  if (strictHitCount < STRICT_BACKOFF_THRESHOLD && parsed.positiveGroups.length >= 3) {
    const docFreqOf = (word: string): number => {
      let sum = 0;
      for (const store of skeletonStores) sum += store.docFreq(word, work);
      return sum;
    };

    if (nonScreenRequested && env.indexV2 !== null && env.indexV2 !== undefined) {
      const famTag = allowedFamilies === null
        ? undefined
        : [...allowedFamilies].filter((f) => f !== "screen").map((f) => familyTagV2(f)).join(" OR ");
      const backoffTags = combineTagsFilters([
        ...(famTag === undefined ? [] : [famTag]),
        ...(baseUnitTags === undefined ? [] : [baseUnitTags]),
      ]);
      const backoff = buildRareTermBackoff(parsed, docFreqOf, {
        ...(backoffTags === undefined ? {} : { tagsFilter: backoffTags }),
        ...(variants === undefined ? {} : { variants }),
      });
      if (backoff !== null) {
        const hits = runUnitLexicalScan(backoff.match, Math.min(totalFtsBudget, 1_500)).hits;
        hits.sort((a, b) => a.rank - b.rank || b.slot - a.slot);
        let added = 0;
        for (const hit of hits) {
          if (added >= lexicalPoolCap) {
            capped = true;
            scannedFrom = minDate(scannedFrom, hit.unit.day);
            break;
          }
          if (candidateMap.has(`u:${hit.slot}`)) continue;
          const unitText = `${hit.unit.title} ${hit.unit.meta} ${hit.unit.body}`;
          if (!satisfiesConstraints(unitText)) continue;
          const matchedTerms = countMatchedGroups(unitText, parsed, variants);
          const discount = backoffDiscount(matchedTerms, backoff.totalTerms);
          if (registerUnitHit(hit, true, discount)) added++;
        }
      }
    }

    if (screenRequested && env.screenDb !== null && env.screenDb !== undefined) {
      const backoff = buildRareTermBackoff(parsed, docFreqOf, {
        ...(variants === undefined ? {} : { variants }),
      });
      if (backoff !== null && backoff.keptTerms.length > 0) {
        const screenBackoffQuery = buildScreenBackoffQueryString(parsed, backoff.keptTerms);
        const screenRes = searchEpisodes(env.screenDb, {
          query: screenBackoffQuery,
          ...(req.time.from_ms === null ? {} : { from_ms: req.time.from_ms }),
          ...(req.time.to_ms === null ? {} : { to_ms: req.time.to_ms }),
          order: "newest",
          limit: 50,
          ...(variants === undefined ? {} : { variants }),
        }, work);
        for (const hit of screenRes.hits) {
          const key = `w:${hit.episode_id}`;
          if (candidateMap.has(key) || !episodePassesFilters(hit)) continue;
          const detail = getEpisode(env.screenDb, hit.episode_id, work);
          const epText = `${hit.app} ${hit.site} ${hit.name} ${(detail?.titles ?? []).join(" ")} ${(detail?.lines ?? hit.snippet_lines).map((l) => l.text).join(" ")}`;
          if (!satisfiesConstraints(epText)) continue;
          const matchedTerms = countMatchedGroups(epText, parsed, variants);
          if (matchedTerms === 0) continue;
          const discount = backoffDiscount(matchedTerms, backoff.totalTerms);
          candidateMap.set(key, {
            key,
            kind: "screen",
            episode: hit,
            episodeTitles: detail?.titles ?? [hit.name],
            episodeLines: detail?.lines ?? hit.snippet_lines,
            matchedAtMs: hit.matched_at_ms,
            snippetLines: hit.snippet_lines,
            startMs: hit.start_ms,
            endMs: hit.end_ms,
            sortMs: hit.end_ms,
            lexBm25: hit.bm25_score,
            fromBackoffOnly: true,
            backoffDiscountVal: discount,
            semScore: null,
            lexRank: null,
            semRank: null,
            finalScore: 0,
          });
        }
      }
    }
  }

  let semanticStatus: SemanticStatus = "skipped";
  let embedCached = env.embedCached === true;
  let queryVector: Float32Array | null = null;

  if (order === "relevance" && env.vectorScanner !== null && env.vectorScanner !== undefined) {
    const stripped = stripForEmbedding(queryText);
    if (stripped !== "") {
      if (env.queryVector !== undefined) {
        if (env.queryVector !== null && env.queryVector.length > 0) {
          queryVector = env.queryVector;
          semanticStatus = "used";
        } else if (env.semanticDegraded === true) {
          semanticStatus = "unavailable";
        }
      } else if (env.semanticDegraded === true) {
        semanticStatus = "unavailable";
      } else if (env.embedQuery !== undefined) {
        const cacheModel = env.embedModel ?? env.indexV2?.vectorModel ?? "default";
        const cached = env.embedCache?.get(cacheModel, stripped);
        if (cached !== undefined) {
          queryVector = cached;
          embedCached = true;
          semanticStatus = "used";
        } else {
          const embedded = await embedWithSoftDeadline(
            env.embedQuery,
            stripped,
            env.embedDeadlineMs ?? DEFAULT_EMBED_DEADLINE_MS,
            env.embedCache === undefined
              ? undefined
              : (lateVec) => {
                  env.embedCache!.set(cacheModel, stripped, lateVec);
                },
          );
          if (embedded.vector !== null) {
            queryVector = embedded.vector;
            env.embedCache?.set(cacheModel, stripped, embedded.vector);
            semanticStatus = "used";
          } else {
            semanticStatus = "unavailable";
          }
        }
      }
    }
  }

  if (queryVector !== null && env.vectorScanner !== null && env.vectorScanner !== undefined) {
    const dayRange = req.time.from_ms !== null || req.time.to_ms !== null
      ? {
          from: req.time.from_ms !== null ? civilDay(Math.max(MIN_MS, req.time.from_ms - MAX_BURST_SPAN_MS), env.clock) : "0000-01-01",
          to: req.time.to_ms !== null ? civilDay(Math.min(MAX_MS, req.time.to_ms), env.clock) : "9999-12-31",
        }
      : undefined;

    if (nonScreenRequested && env.indexV2 !== null && env.indexV2 !== undefined && env.indexV2.vectorModel !== null) {
      const scope = env.indexV2.vectorScope(dayRange);
      if (scope !== null && scope.files.length > 0 && queryVector.length >= INDEX_V2_VECTOR_DIM) {
        const ask = sliceAndNormalize(queryVector, INDEX_V2_VECTOR_DIM);
        const vecCfg = vectorConfigOf(env.indexV2.clock.zone);
        const vecRes = await nearestSearch(
          env.indexV2.db,
          env.vectorScanner,
          env.indexV2.vectorModel,
          scope,
          ask,
          vectorPoolCap,
          vecCfg,
          {
            sketch: true,
            minScore: VECTOR_MIN_SCORE,
            ...(env.vectorMaxRows === undefined ? {} : { maxRows: env.vectorMaxRows }),
          },
        );
        if (vecRes.capped || vecRes.hits.length >= vectorPoolCap) {
          capped = true;
          if (vecRes.oldestShard !== undefined) {
            scannedFrom = minDate(scannedFrom, shardStartDay(vecRes.oldestShard));
          }
        }
        const byHashStmt = env.indexV2.db.prepare(SEARCH_SQL.unitsByHash);
        for (const hit of vecRes.hits) {
          const { rows } = work.walk<SearchUnitRow>(byHashStmt, [hit.textHash], 8);
          for (const unit of rows) {
            if (unit.closed === 0) continue;
            const slices = parseSlices(unit);
            if (!unitPassesFilters(unit, slices)) continue;
            const unitText = `${unit.title} ${unit.meta} ${unit.body}`;
            if (!satisfiesConstraints(unitText)) continue;
            const key = `u:${unit.slot}`;
            const existing = candidateMap.get(key);
            if (existing !== undefined) {
              if (existing.semScore === null || hit.score > existing.semScore) existing.semScore = hit.score;
            } else {
              const { startMs, endMs } = unitTimeMs(unit, env.clock);
              candidateMap.set(key, {
                key,
                kind: "unit",
                unit,
                slices,
                startMs,
                endMs,
                sortMs: endMs,
                lexBm25: null,
                fromBackoffOnly: false,
                backoffDiscountVal: 1,
                semScore: hit.score,
                lexRank: null,
                semRank: null,
                finalScore: 0,
              });
            }
          }
        }
      }
    }

    if (
      screenRequested
      && env.screenDb !== null
      && env.screenDb !== undefined
      && env.screenFile !== null
      && env.screenFile !== undefined
      && queryVector.length >= SCREEN_V2_VECTOR_DIM
    ) {
      const meaningOn = readMeta(env.screenDb, "meaning") === "true";
      const screenModel = readMeta(env.screenDb, "vector_model");
      const generation = readMeta(env.screenDb, "generation");
      if (meaningOn && screenModel !== undefined && generation !== undefined) {
        const screenScope = scopeOf(
          env.screenDb,
          screenV2VectorsDirOf(env.screenFile, generation),
          screenModel,
          dayRange,
          SCREEN_V2_VECTOR_CONFIG,
        );
        if (screenScope.files.length > 0) {
          const ask = sliceAndNormalize(queryVector, SCREEN_V2_VECTOR_DIM);
          const vecRes = await nearestSearch(
            env.screenDb,
            env.vectorScanner,
            screenModel,
            screenScope,
            ask,
            vectorPoolCap,
            SCREEN_V2_VECTOR_CONFIG,
            {
              sketch: true,
              minScore: VECTOR_MIN_SCORE,
              ...(env.vectorMaxRows === undefined ? {} : { maxRows: env.vectorMaxRows }),
            },
          );
          if (vecRes.capped || vecRes.hits.length >= vectorPoolCap) {
            capped = true;
            if (vecRes.oldestShard !== undefined) {
              scannedFrom = minDate(scannedFrom, shardStartDay(vecRes.oldestShard));
            }
          }
          const byHashStmt = env.screenDb.prepare(EPISODES_BY_HASH_SQL);
          for (const hit of vecRes.hits) {
            const { rows } = work.walk<Omit<ScreenEpisodeRow, "closed"> & { readonly closed: number }>(byHashStmt, [hit.textHash], 8);
            for (const rawRow of rows) {
              if (rawRow.closed === 0) continue;
              const ep: ScreenEpisodeRow = { ...rawRow, closed: true };
              if (!episodePassesFilters(ep)) continue;
              const key = `w:${ep.episode_id}`;
              const existing = candidateMap.get(key);
              if (existing !== undefined) {
                if (existing.semScore === null || hit.score > existing.semScore) existing.semScore = hit.score;
              } else {
                const detail = getEpisode(env.screenDb, ep.episode_id, work);
                const epText = `${ep.app} ${ep.site} ${ep.name} ${(detail?.titles ?? []).join(" ")} ${(detail?.lines ?? []).map((l) => l.text).join(" ")}`;
                if (!satisfiesConstraints(epText)) continue;
                candidateMap.set(key, {
                  key,
                  kind: "screen",
                  episode: ep,
                  episodeTitles: detail?.titles ?? [ep.name],
                  episodeLines: detail?.lines ?? [],
                  matchedAtMs: ep.start_ms,
                  snippetLines: detail?.lines.slice(0, 3) ?? [],
                  startMs: ep.start_ms,
                  endMs: ep.end_ms,
                  sortMs: ep.end_ms,
                  lexBm25: null,
                  fromBackoffOnly: false,
                  backoffDiscountVal: 1,
                  semScore: hit.score,
                  lexRank: null,
                  semRank: null,
                  finalScore: 0,
                });
              }
            }
          }
        }
      }
    }
  }

  const allCandidates = [...candidateMap.values()];

  const hasTimeFilter = req.time.source === "date" || req.time.source === "range" || req.time.source === "last";
  const hasUnicodeDigit = parsed.positiveGroups.some((g) => g.some((t) => /\p{N}/u.test(t.raw)));
  const lexicalHeavy = parsed.hasQuotes || parsed.hasDigits || parsed.hasCodeOrUnit || hasUnicodeDigit;
  const wLex = lexicalHeavy ? 0.75 : 0.5;
  const wSem = lexicalHeavy ? 0.25 : 0.5;

  const lexRanked = allCandidates
    .filter((c) => c.lexBm25 !== null)
    .sort((a, b) =>
      Number(a.fromBackoffOnly) - Number(b.fromBackoffOnly)
      || a.lexBm25! - b.lexBm25!
      || b.sortMs - a.sortMs
      || a.key.localeCompare(b.key),
    );
  lexRanked.forEach((cand, idx) => {
    cand.lexRank = idx + 1;
  });

  const semRanked = allCandidates
    .filter((c) => c.semScore !== null)
    .sort((a, b) => b.semScore! - a.semScore! || b.sortMs - a.sortMs || a.key.localeCompare(b.key));
  semRanked.forEach((cand, idx) => {
    cand.semRank = idx + 1;
  });

  for (const cand of allCandidates) {
    const lexPart = cand.lexRank !== null ? (wLex / (RRF_K + cand.lexRank)) * cand.backoffDiscountVal : 0;
    const semPart = cand.semRank !== null ? wSem / (RRF_K + cand.semRank) : 0;
    const rrf = lexPart + semPart;
    const mRecency = recencyMultiplier(cand.endMs, env.nowMs, hasTimeFilter);
    const mPrior = cand.kind === "screen"
      ? screenPriorOf(explicitScreen)
      : unitPriorOf(cand.unit!, cand.slices);
    cand.finalScore = rrf * mRecency * mPrior;
  }

  allCandidates.sort((a, b) => b.finalScore - a.finalScore || b.sortMs - a.sortMs || a.key.localeCompare(b.key));

  const keptCandidates = suppressScreenEchoes(allCandidates, parsed);

  const highlights = extractHighlightTerms(parsed, variants);
  const { hits, totalMatchedItems } = buildSearchHits(keptCandidates, groupBy, order, parsed, variants, highlights, req, env.clock);
  const { page, hasMore } = applyScreenCapAndPaginate(hits, limit, offset, pageIndex, explicitScreen);

  return {
    hits: page,
    totalMatchedItems,
    hasMore,
    ...(hasMore ? { nextCursor: { offset: offset + page.length, page: pageIndex + 1, order, groupBy, revision } } : {}),
    order,
    groupBy,
    limit,
    clampedLimit,
    ...(scope === undefined ? {} : { scope }),
    semanticStatus,
    embedCached,
    capped,
    scannedFrom: capped ? scannedFrom : null,
    withheld,
    notes,
  };
}
