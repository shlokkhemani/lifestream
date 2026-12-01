import {
  baseOf, hides, hidesAny, placeholderSpans, restoreDetails, wantedOf,
  type DetailType, type JsonObject, type Mark, type PlaceholderTable, type Restored, type Wanted,
} from "@lifestreamprotocol/core";
import type { NewOutbound, TablePart } from "@lifestreamprotocol/model";
import {
  idType, sealOf, sealsAny,
  type HiddenText, type Hider, type MarksStore, type NameTable, type Reader, type Seal, type Sealed, type Text,
} from "@lifestreamprotocol/privacy";
import type { Bound } from "../hiding.js";
import type { HiddenReader } from "../principals.js";
import { STRUCTURE_KEYS, termsOf, wordsIn, wordsOfTerms } from "../search-words.js";
import {
  besides, bracketed, guessedIn, guessOf, leftOut, outside, placedTerms, queryOf, unmarked, unsearched, visible,
  WITHHELD_TERMS, WITHHELD_UNREAD, type Hide, type Plain, type Query, type Unsearched,
} from "../way-out.js";
import type { Writer } from "../writers.js";
import type { V2PrivacyContext, V2PrivacySeam, V2WayInResult, V2WayOutResult } from "./call.js";
import { COLLECTION_CATALOG, coerceSelfHandle, HANDLE_RE, V2Error, type V2AmbiguousCandidate, type V2Collection } from "./contract.js";
import {
  mapDraftRefSlots, V2_DRAFT_TOKEN_RE,
  type SerializedReadImage, type SerializedV2Error, type V2Draft, type V2ReadWireData, type V2RefSlot, type V2ToolName, type V2WireData,
} from "./draft.js";
import type { V2SealInput } from "./gate.js";
import { renderV2Error, type V2CountTable, type V2ReadData, type V2ResolveData, type V2SearchData } from "./render.js";

const WALKED_INPUT_FIELDS: ReadonlySet<string> = new Set(["queries", "ids", "query", "people", "place", "thread", "sources", "where"]);
const STRUCTURAL_COUNT_COLUMNS: ReadonlySet<string> = new Set([
  "day", "week", "month", "year", "weekday", "hour", "direction", "outcome", "response", "status", "how",
  "sure", "searchable", "currency", "product", "service", "app", "machine", "device", "instrument", "sport", "channel",
]);
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const BRACKETED_REF_CELL_RE = /^\[(\u0000v2ref:\d+\u0000)\] (.*)$/su;
const SOURCE_SLUG_SUFFIX_RE = / \(([a-z0-9][a-z0-9._-]*)\)$/u;

export interface V2PrivacyDeps {
  readonly fresh: () => Promise<unknown>;
  readonly names: () => NameTable | undefined;
  readonly hider: Hider;
  readonly boundOf: () => Bound;
  readonly slots: { take(bound: Bound): Promise<void>; give(): void };
  readonly turn: (scope: string, bound: Bound) => Promise<() => void>;
  readonly partAt: (scope: string, wanted: Wanted, epoch: number) => Promise<TablePart>;
  readonly unmoved: (epoch: number) => Promise<void>;
  readonly readerOf: (reader: HiddenReader, part: (wanted: Wanted) => Promise<PlaceholderTable>) => Promise<Reader>;
  readonly besidePart: (read: TablePart, part: TablePart) => TablePart;
  readonly marks: MarksStore;
  readonly writer: Pick<Writer, "save">;
  readonly clock: () => number;
  readonly notReady: (line: string) => never;
  readonly gone: () => never;
  readonly busy: () => never;
  readonly isErased: (error: unknown) => boolean;
}

type RawCandidate = V2AmbiguousCandidate & {
  readonly entity_id?: string;
  readonly source?: string;
  readonly family?: string;
  readonly is_group?: boolean;
};

type LeafRule =
  | "keep" | "free" | "excerpt" | "speaker" | "handle_value"
  | "person_name" | "resolve_label" | "search_query" | "count_table";

interface WireNodeSpec {
  readonly fields?: Readonly<Record<string, LeafRule | WireNodeSpec>>;
  readonly arrayOf?: LeafRule | WireNodeSpec;
  readonly byKind?: Readonly<Record<string, WireNodeSpec>>;
  readonly kindField?: string;
}

function wireObj(keep: readonly string[], overrides: Readonly<Record<string, LeafRule | WireNodeSpec>> = {}): WireNodeSpec {
  const fields: Record<string, LeafRule | WireNodeSpec> = {};
  for (const k of keep) fields[k] = "keep";
  return { fields: { ...fields, ...overrides } };
}

const wireArr = (item: LeafRule | WireNodeSpec): WireNodeSpec => ({ arrayOf: item });

const ACTIVITY_SPEC = wireArr(wireObj(["label", "first_day", "last_day"]));
const RESOLVE_THREADS_SPEC = wireArr(wireObj(["handle", "source", "unit_label", "last_day"], { title: "free" }));
const SUMMARY_BULLETS_SPEC = wireArr(wireObj(["category"], { text: "free" }));
const ARRIVED_LINES_SPEC = wireArr(wireObj(["handle", "day", "time", "offset", "family", "source", "transcript"], { text: "free" }));

const TIMELINE_DAYS_SPEC = wireArr(wireObj(["day", "weekday", "offset"], {
  place: "free",
  entries: wireArr({
    byKind: {
      screen: wireObj(["kind", "handle", "time_span", "offset", "app", "machine"], { place: "free", title: "free" }),
      item: wireObj(["kind", "handle", "time", "offset", "family", "source", "thread_handle", "transcript"], {
        place: "free", speaker: "speaker", text: "free",
      }),
      digest: wireObj(["kind", "handle", "time_span", "offset", "family", "source", "open_families", "open_sources"], { text: "free" }),
    },
  }),
}));

const IN_WINDOW_SPEC = wireObj(["span", "last_day"], { counts: wireArr(wireObj(["label"])) });

const RESOLVE_SPEC = wireObj(["mode", "next_cursor"], {
  sections: wireArr(wireObj(["kind"], {
    label: "resolve_label",
    matches: wireArr({
      kindField: "type",
      byKind: {
        person: wireObj(["type", "handle", "role"], {
          name: "person_name",
          subtitle: "free",
          contact_handles: wireArr("handle_value"),
          activity: ACTIVITY_SPEC,
          in_window: IN_WINDOW_SPEC,
          threads: RESOLVE_THREADS_SPEC,
          call_transcripts: RESOLVE_THREADS_SPEC,
          ai_threads: RESOLVE_THREADS_SPEC,
        }),
        thread: wireObj(["type", "handle", "source", "unit_label", "first_day", "last_day"], { title: "free", in_window: IN_WINDOW_SPEC }),
        place: wireObj(["type", "handle", "kind_label", "first_day", "last_day"], { name: "free", subtitle: "free" }),
      },
    }),
  })),
});

const SEARCH_SPEC = wireObj(["order", "group_by", "next_cursor", "scanned_from"], {
  query: "search_query",
  unscanned: wireObj(["from", "to", "days"]),
  not_searched: wireArr("keep"),
  scope_label: "free",
  hits: wireArr({
    byKind: {
      thread: wireObj(["kind", "handle", "source", "family", "day", "offset"], {
        title: "free",
        place: "free",
        items: wireArr(wireObj(["handle", "time", "offset"], { place: "free", speaker: "speaker", text: "excerpt" })),
      }),
      item: wireObj(["kind", "handle", "family", "source", "day", "time", "offset"], {
        place: "free", header_fields: wireArr("excerpt"), text: "excerpt",
      }),
      screen: wireObj(["kind", "handle", "app", "machine", "day", "time_span", "offset"], {
        title: "excerpt",
        place: "free",
        lines: wireArr(wireObj(["time", "offset"], { place: "free", text: "excerpt" })),
      }),
    },
  }),
});

const COUNT_SPEC = wireObj(["collection", "op_spec", "scope_label", "scanned_from", "next_cursor", "more_label"], {
  totals: wireArr(wireObj(["value", "partition", "handle"])),
  table: "count_table",
});

const READ_BLOCK_SPEC: WireNodeSpec = {
  byKind: {
    context: wireObj(["kind", "span_label", "showing_label", "prev_cursor", "prev_detail", "next_cursor", "next_detail"], {
      header_target: "free",
      days: wireArr(wireObj(["day", "weekday", "offset"], {
        place: "free",
        items: wireArr(wireObj(["handle", "time", "offset", "screen_provenance"], {
          place: "free", speaker: "speaker", text: "free",
        })),
      })),
    }),
    summary: wireObj(["kind", "span_label", "filter_label", "next_cursor", "next_detail"], {
      freshness: "free",
      days: wireArr(wireObj(["day", "weekday", "offset"], { place: "free", bullets: SUMMARY_BULLETS_SPEC })),
      weeks: wireArr(wireObj(["from_day", "to_day"], { note: "free", bullets: SUMMARY_BULLETS_SPEC })),
    }),
    items: wireObj(["kind", "prev_cursor", "prev_detail", "next_cursor", "next_detail"], {
      scope_label: "free", freshness: "free", days: TIMELINE_DAYS_SPEC,
    }),
    full: wireObj(["kind"], {
      records: wireArr(wireObj(["handle", "family", "source", "day", "time", "offset", "next_cursor", "images_next_cursor"], {
        place: "free",
        header_fields: wireArr("free"),
        text: "free",
        current_version: wireObj(["at"]),
        prior_versions: wireArr(wireObj(["at", "offset"], { text: "free" })),
      })),
    }),
    entity: wireObj(["kind", "handle", "entity_type", "next_cursor"], {
      name: "person_name",
      subtitle: "free",
      contact_handles: wireArr("handle_value"),
      activity: ACTIVITY_SPEC,
      summary_bullets: SUMMARY_BULLETS_SPEC,
      days: TIMELINE_DAYS_SPEC,
    }),
    group: wireObj(["kind", "handle", "next_cursor", "next_detail"], { title: "free", days: TIMELINE_DAYS_SPEC }),
    arrived: wireObj(["kind", "window_label", "as_of", "mark", "reset"], {
      lines: ARRIVED_LINES_SPEC,
      changed: ARRIVED_LINES_SPEC,
      also: wireArr(wireObj(["source", "from", "to"])),
    }),
  },
};

const READ_BLOCKS_SPEC = wireObj([], { blocks: wireArr(READ_BLOCK_SPEC) });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function alone(restored: Restored): Mark | undefined {
  const mark = restored.marks[0];
  return restored.marks.length === 1 && mark!.start === 0 && mark!.end === restored.text.length ? mark : undefined;
}

function bareOf(id: string): string {
  const colon = id.indexOf(":");
  return colon > 0 && ["phone", "email", "jid"].includes(id.slice(0, colon)) ? id.slice(colon + 1) : id;
}

function personType(text: string): DetailType {
  if (text.startsWith("person:") || !/[:@\d]/u.test(text)) return "person";
  return idType(bareOf(text));
}

function whoForPerson(name: string, names: NameTable | undefined): string | undefined {
  if (names === undefined) return undefined;
  const trimmed = name.trim();
  if (trimmed === "") return undefined;
  if (names.owner !== null && names.owner.shown === trimmed) return names.owner.who;
  const lower = trimmed.toLowerCase();
  const found = names.people.find(
    (person) => person.shown.toLowerCase() === lower || person.names.some((n) => n.toLowerCase() === lower),
  );
  return found?.who;
}

function compileV2SealInput(sealed: Sealed, names: NameTable | undefined): V2SealInput {
  if ("except" in sealed) {
    const ownerId = names?.owner?.who;
    return { except: [...sealed.except], ...(ownerId === undefined ? {} : { ownerId }) };
  }
  return { people: [...sealed.people], ...(sealed.handles.length === 0 ? {} : { handles: [...sealed.handles] }) };
}

function stringsFromWalkedArgs(rawArgs: JsonObject): string[] {
  const out: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === "string") out.push(value);
    else if (Array.isArray(value)) for (const each of value) collect(each);
    else if (isPlainObject(value)) for (const each of Object.values(value)) collect(each);
  };
  for (const [key, value] of Object.entries(rawArgs)) {
    if (WALKED_INPUT_FIELDS.has(key)) collect(value);
  }
  return out;
}

function splitDraftTokens(value: string): { readonly parts: string[]; readonly tokens: string[] } {
  const parts: string[] = [];
  const tokens: string[] = [];
  V2_DRAFT_TOKEN_RE.lastIndex = 0;
  let last = 0;
  for (const match of value.matchAll(V2_DRAFT_TOKEN_RE)) {
    parts.push(value.slice(last, match.index));
    tokens.push(match[0]);
    last = match.index + match[0].length;
  }
  parts.push(value.slice(last));
  return { parts, tokens };
}

function joinDraftTokens(parts: readonly string[], tokens: readonly string[]): string {
  let out = parts[0] ?? "";
  for (let i = 0; i < tokens.length; i++) out += tokens[i]! + (parts[i + 1] ?? "");
  return out;
}

function isEnumWhereKey(collection: unknown, key: string): boolean {
  if (typeof collection !== "string" || !Object.hasOwn(COLLECTION_CATALOG, collection)) return false;
  return COLLECTION_CATALOG[collection as V2Collection].keys[key]?.kind === "enum";
}

function isV2Handle(raw: string): boolean {
  return HANDLE_RE.test(coerceSelfHandle(raw.trim()));
}

function maskPlaceholders(text: string): string {
  let masked = text;
  for (const span of placeholderSpans(text)) {
    masked = `${masked.slice(0, span.start)}${"x".repeat(span.end - span.start)}${masked.slice(span.end)}`;
  }
  return masked;
}

function maskSealedSpans(value: string, table: PlaceholderTable, seal: Seal | null, nextGuess: () => string): string {
  if (seal === null) return value;
  const typed = seal.typed;
  const isSealedRestored = (restored: Restored): boolean =>
    restored.marks.some((mark) => typed.detail(mark.type, restored.text.slice(mark.start, mark.end), mark.who))
    || typed.marks(restored.text).length > 0;
  const holders = placeholderSpans(value);
  const spans = [
    ...holders.filter((span) => isSealedRestored(restoreDetails(value.slice(span.start, span.end), table))),
    ...typed.marks(value).filter((mark) => !holders.some((span) => span.start < mark.end && mark.start < span.end)),
  ].sort((left, right) => left.start - right.start);
  if (spans.length === 0) return value;
  let out = "";
  let from = 0;
  for (const span of spans) {
    if (span.start < from) continue;
    out += value.slice(from, span.start) + nextGuess();
    from = span.end;
  }
  return out + value.slice(from);
}

function buildRehighlighter(
  writtenQuery: string | undefined,
  notSearched: readonly string[] | undefined,
): ((hidden: string) => string) | undefined {
  if (writtenQuery === undefined || writtenQuery.trim() === "") return undefined;
  const skipped = new Set(notSearched ?? []);
  const placeholders: string[] = [];
  const wordTerms: { readonly words: readonly string[]; readonly prefix: boolean }[] = [];
  const spans = placeholderSpans(writtenQuery);
  for (const term of termsOf(maskPlaceholders(writtenQuery))) {
    if (term.negated) continue;
    const raw = writtenQuery.slice(term.at, term.at + term.text.length).trim();
    if (raw === "" || skipped.has(raw)) continue;
    const inside = spans.filter((span) => term.at <= span.start && span.end <= term.at + term.text.length);
    if (inside.length === 1 && inside[0]!.start === term.at && inside[0]!.end === term.at + term.text.length) {
      placeholders.push(raw);
      continue;
    }
    const prefix = !term.quoted && raw.endsWith("*") && raw.length > 1;
    const words = wordsIn(prefix ? raw.slice(0, -1) : raw).map((w) => w.word);
    if (words.length > 0) wordTerms.push({ words, prefix });
  }
  if (placeholders.length === 0 && wordTerms.length === 0) return undefined;
  return (hidden: string): string => {
    const found: { start: number; end: number }[] = [];
    for (const ph of placeholders) {
      for (let at = hidden.indexOf(ph); at >= 0; at = hidden.indexOf(ph, at + ph.length)) {
        found.push({ start: at, end: at + ph.length });
      }
    }
    for (const wt of wordTerms) {
      for (const span of visible(hidden, { index: 0, words: [...wt.words], prefix: wt.prefix })) {
        found.push({ start: span.start, end: span.end });
      }
    }
    if (found.length === 0) return hidden;
    found.sort((a, b) => a.start - b.start || b.end - a.end);
    const merged: { start: number; end: number }[] = [];
    for (const span of found) {
      const prev = merged.at(-1);
      if (prev !== undefined && span.start <= prev.end) prev.end = Math.max(prev.end, span.end);
      else merged.push({ ...span });
    }
    let out = "";
    let pos = 0;
    for (const span of merged) {
      out += `${hidden.slice(pos, span.start)}«${hidden.slice(span.start, span.end)}»`;
      pos = span.end;
    }
    return out + hidden.slice(pos);
  };
}

interface HideCollector {
  hideFree(value: string, set: (hidden: string) => void, opts?: { readonly stripGuillemets?: boolean; readonly rehighlight?: (hidden: string) => string }): void;
  hideTyped(value: string, type: DetailType, set: (hidden: string) => void, who?: string): void;
  hidePicture(blobHash: string, set: (hidden: HiddenText) => void): void;
  readonly texts: readonly Text[];
  apply(results: readonly HiddenText[]): void;
}

function createHideCollector(): HideCollector {
  const texts: Text[] = [];
  const setters: ((hidden: HiddenText) => void)[] = [];
  const pushText = (text: Text, set: (hidden: string) => void): void => {
    texts.push(text);
    setters.push((hidden) => set(typeof hidden === "string" ? hidden : "cannot" in hidden ? hidden.cannot : ""));
  };
  return {
    texts,
    hideFree(value, set, opts) {
      if (value === "") return;
      const finish = (hidden: string): string => (opts?.rehighlight ? opts.rehighlight(hidden) : hidden);
      if (!value.includes("\u0000")) {
        const clean = opts?.stripGuillemets ? unmarked(value) : value;
        if (!WORD_CHAR_RE.test(clean)) {
          if (clean !== value) set(clean);
          return;
        }
        pushText([{ text: clean, free: true }], (hidden) => set(finish(hidden)));
        return;
      }
      const { parts, tokens } = splitDraftTokens(value);
      const hiddenParts = [...parts];
      let anyPushed = false;
      for (let i = 0; i < parts.length; i++) {
        const segment = opts?.stripGuillemets ? unmarked(parts[i]!) : parts[i]!;
        hiddenParts[i] = segment;
        if (!WORD_CHAR_RE.test(segment)) continue;
        anyPushed = true;
        const idx = i;
        pushText([{ text: segment, free: true }], (hidden) => {
          hiddenParts[idx] = finish(hidden);
          set(joinDraftTokens(hiddenParts, tokens));
        });
      }
      if (!anyPushed && opts?.stripGuillemets) set(joinDraftTokens(hiddenParts, tokens));
    },
    hideTyped(value, type, set, who) {
      if (value === "" || !WORD_CHAR_RE.test(value)) return;
      if (!value.includes("\u0000")) {
        pushText([{ text: value, is: type, ...(who === undefined ? {} : { who }) }], set);
        return;
      }
      const { parts, tokens } = splitDraftTokens(value);
      const hiddenParts = [...parts];
      for (let i = 0; i < parts.length; i++) {
        const segment = parts[i]!;
        if (!WORD_CHAR_RE.test(segment)) continue;
        const idx = i;
        pushText([{ text: segment, is: type, ...(who === undefined ? {} : { who }) }], (hidden) => {
          hiddenParts[idx] = hidden;
          set(joinDraftTokens(hiddenParts, tokens));
        });
      }
    },
    hidePicture(blobHash, set) {
      texts.push({ picture: blobHash });
      setters.push(set);
    },
    apply(results) {
      results.forEach((hidden, idx) => setters[idx]!(hidden));
    },
  };
}

function hideSpeaker(
  value: string,
  names: NameTable | undefined,
  collector: HideCollector,
  set: (hidden: string) => void,
  explicitWho?: string,
): void {
  if (value === "" || value === "You") return;
  const type = personType(value);
  collector.hideTyped(value, type, set, type === "person" ? (explicitWho ?? whoForPerson(value, names)) : undefined);
}

function hideCountTable(
  table: V2CountTable,
  refByToken: ReadonlyMap<string, V2RefSlot>,
  names: NameTable | undefined,
  collector: HideCollector,
): V2CountTable {
  if (table.kind === "groups") {
    const columns = table.columns;
    const nIdx = columns.indexOf("n");
    const keyColEnd = nIdx >= 0 ? nIdx : columns.length;
    const rows = table.rows.map((row) => {
      const cells = [...row.cells];
      for (let i = 0; i < Math.min(keyColEnd, cells.length); i++) {
        const col = columns[i]!;
        if (STRUCTURAL_COUNT_COLUMNS.has(col) || STRUCTURE_KEYS.has(col)) continue;
        const cell = cells[i]!;
        if (cell === "" || cell === "—") continue;
        const idx = i;
        const bracketMatch = BRACKETED_REF_CELL_RE.exec(cell);
        const token = bracketMatch?.[1];
        const prefix = token === undefined ? "" : `[${token}] `;
        const body = bracketMatch === null ? cell : bracketMatch[2]!;
        const slot = token === undefined ? undefined : refByToken.get(token);

        if (col === "person") {
          hideSpeaker(body, names, collector, (h) => { cells[idx] = `${prefix}${h}`; }, slot?.kind === "person" ? slot.entityId : undefined);
        } else if (col === "chat" || col === "thread") {
          let titlePart = body;
          let suffix = "";
          if (slot?.kind === "thread" && body.endsWith(` (${slot.source})`)) {
            suffix = ` (${slot.source})`;
            titlePart = body.slice(0, -suffix.length);
          } else {
            const slugMatch = SOURCE_SLUG_SUFFIX_RE.exec(body);
            if (slugMatch !== null) {
              suffix = slugMatch[0];
              titlePart = body.slice(0, -suffix.length);
            }
          }
          collector.hideFree(titlePart, (h) => { cells[idx] = `${prefix}${h}${suffix}`; });
        } else if (col === "place" && bracketMatch !== null) {
          collector.hideFree(body, (h) => { cells[idx] = `${prefix}${h}`; });
        } else {
          collector.hideFree(cell, (h) => { cells[idx] = h; });
        }
      }
      return { ...row, cells };
    });
    return { ...table, rows };
  }
  if (table.kind === "streak") {
    return {
      ...table,
      rows: table.rows.map((row) => {
        const nextRow = { ...row };
        if (nextRow.top_place !== "" && nextRow.top_place !== "—") {
          collector.hideFree(nextRow.top_place, (h) => { (nextRow as { top_place: string }).top_place = h; });
        }
        return nextRow;
      }),
    };
  }
  const keyCols = table.key_columns;
  return {
    ...table,
    rows: table.rows.map((row) => {
      const keys = [...row.keys];
      for (let i = 0; i < keys.length; i++) {
        const col = keyCols[i] ?? "";
        const val = keys[i]!;
        if (STRUCTURAL_COUNT_COLUMNS.has(col) || STRUCTURE_KEYS.has(col) || val === "" || val === "—") continue;
        const idx = i;
        if (col === "person") hideSpeaker(val, names, collector, (h) => { keys[idx] = h; });
        else collector.hideFree(val, (h) => { keys[idx] = h; });
      }
      return { ...row, keys };
    }),
  };
}

interface WireWalkContext {
  readonly refByToken: ReadonlyMap<string, V2RefSlot>;
  readonly names: NameTable | undefined;
  readonly ctx: V2PrivacyContext;
  readonly collector: HideCollector;
  readonly rehighlight?: (hidden: string) => string;
  readonly rootMode?: unknown;
  queryIdx: number;
}

function applyLeafRule(
  value: string,
  rule: LeafRule,
  parent: Record<string, unknown> | undefined,
  set: (hidden: string) => void,
  walk: WireWalkContext,
): string {
  switch (rule) {
    case "keep":
    case "count_table":
      return value;
    case "free":
      walk.collector.hideFree(value, set);
      return value;
    case "excerpt":
      walk.collector.hideFree(value, set, {
        stripGuillemets: true,
        ...(walk.rehighlight === undefined ? {} : { rehighlight: walk.rehighlight }),
      });
      return value;
    case "speaker":
      hideSpeaker(value, walk.names, walk.collector, set);
      return value;
    case "handle_value":
      walk.collector.hideTyped(value, idType(value), set);
      return value;
    case "person_name": {
      const handle = typeof parent?.handle === "string" ? parent.handle : "";
      const slot = walk.refByToken.get(handle);
      const isPerson = parent?.entity_type === "person"
        || (parent?.type === "person" && (parent.role === undefined || parent.role === "person"));
      if (isPerson) {
        const who = (slot?.kind === "person" ? slot.entityId : undefined) ?? whoForPerson(value, walk.names);
        walk.collector.hideTyped(value, "person", set, who);
      } else {
        walk.collector.hideFree(value, set);
      }
      return value;
    }
    case "resolve_label": {
      const isQuerySection = (parent?.kind ?? (walk.rootMode === "ids" ? "id" : "query")) === "query";
      if (isQuerySection) {
        const original = walk.ctx.writtenQueries?.[walk.queryIdx++];
        if (original !== undefined) return original;
        walk.collector.hideFree(value, set);
        return value;
      }
      if (!isV2Handle(value)) walk.collector.hideFree(value, set);
      return value;
    }
    case "search_query":
      if (walk.ctx.writtenQuery !== undefined) return walk.ctx.writtenQuery;
      walk.collector.hideFree(value, set);
      return value;
  }
}

function transformWire(
  value: unknown,
  spec: LeafRule | WireNodeSpec | undefined,
  parent: Record<string, unknown> | undefined,
  set: (hidden: string) => void,
  walk: WireWalkContext,
): unknown {
  if (typeof value === "string") {
    return applyLeafRule(value, typeof spec === "string" ? spec : "free", parent, set, walk);
  }
  if (Array.isArray(value)) {
    const itemSpec = typeof spec === "string" ? spec : spec?.arrayOf;
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i++) {
      const idx = i;
      out[idx] = transformWire(value[idx], itemSpec, parent, (h) => { out[idx] = h; }, walk);
    }
    return out;
  }
  if (!isPlainObject(value)) return value;
  if (spec === "count_table") {
    return hideCountTable(value as unknown as V2CountTable, walk.refByToken, walk.names, walk.collector);
  }
  const nodeSpec = typeof spec === "string" ? undefined : spec;
  const activeSpec = nodeSpec?.byKind !== undefined
    ? nodeSpec.byKind[String(value[nodeSpec.kindField ?? "kind"] ?? "")] ?? nodeSpec
    : nodeSpec;
  const out: Record<string, unknown> = { ...value };
  for (const [key, fieldVal] of Object.entries(value)) {
    if (fieldVal === undefined) continue;
    const childSpec = activeSpec?.fields?.[key];
    if (childSpec === "keep") continue;
    out[key] = transformWire(fieldVal, childSpec, out, (h) => { out[key] = h; }, walk);
  }
  return out;
}

interface PrivacyTurn {
  readonly hiding: boolean;
  readonly sealing: boolean;
  readonly names: NameTable | undefined;
  readonly partOf: (wanted: Wanted) => Promise<PlaceholderTable>;
  readonly getReadPart: () => TablePart | undefined;
  readonly readerOver: (part?: (wanted: Wanted) => Promise<PlaceholderTable>) => Promise<Reader>;
  readonly hide: (
    texts: readonly Text[],
    over: Reader,
    table?: PlaceholderTable | ((wanted: Wanted) => PlaceholderTable | Promise<PlaceholderTable>),
  ) => Promise<Awaited<ReturnType<Hider["hide"]>>>;
}

export function createV2PrivacySeam(deps: V2PrivacyDeps): V2PrivacySeam {
  const slotted = async <T>(bound: Bound, work: () => Promise<T>): Promise<T> => {
    await deps.slots.take(bound);
    try {
      return await work();
    } finally {
      deps.slots.give();
    }
  };

  const withPrivacyTurn = async <T>(
    ctx: V2PrivacyContext,
    work: (turn: PrivacyTurn) => Promise<T | "retry">,
  ): Promise<T | "retry"> => {
    const hiding = hidesAny(ctx.level);
    const sealing = sealsAny(ctx.reader.sealed);
    await deps.fresh();
    if (sealing) {
      const ready = deps.hider.ready(["person"]);
      if (ready !== true) deps.notReady(ready.wait);
    }
    if (hiding) {
      const ready = deps.hider.ready(ctx.level);
      if (ready !== true) deps.notReady(ready.wait);
    }
    const bound = deps.boundOf();
    const done = await deps.turn(ctx.scope, bound);
    const passing = new AbortController();
    const forget = bound.on(() => passing.abort());
    try {
      if (bound.passed()) deps.busy();
      let readPart: TablePart | undefined;
      const partOf = async (wanted: Wanted): Promise<PlaceholderTable> => {
        const part = await deps.partAt(ctx.scope, wanted, ctx.epoch);
        readPart = readPart === undefined ? part : deps.besidePart(readPart, part);
        return part.table;
      };
      const marked = deps.marks.epoch;
      return await work({
        hiding,
        sealing,
        names: deps.names(),
        partOf,
        getReadPart: () => readPart,
        readerOver: (part = partOf) => deps.readerOf(ctx.reader, part),
        hide: (texts, over, table = partOf) =>
          slotted(bound, () => deps.hider.hide(texts, ctx.level, table, passing.signal, marked, over)),
      });
    } catch (error) {
      if (deps.isErased(error)) return "retry";
      throw error;
    } finally {
      forget();
      done();
    }
  };

  return {
    async sealForReader(reader) {
      if (!sealsAny(reader.sealed)) return null;
      await deps.fresh();
      const ready = deps.hider.ready(["person"]);
      if (ready !== true) deps.notReady(ready.wait);
      return compileV2SealInput(reader.sealed!, deps.names());
    },

    async wayIn(ctx, tool, rawArgs): Promise<V2WayInResult | "retry"> {
      if (!hidesAny(ctx.level) && !sealsAny(ctx.reader.sealed)) {
        return { args: rawArgs, sealed: null };
      }
      return withPrivacyTurn(ctx, async (turn) => {
        const sealed: V2SealInput | null = turn.sealing ? compileV2SealInput(ctx.reader.sealed!, turn.names) : null;
        const showing = ctx.reader.agent?.shown ?? [];
        const wanted = wantedOf(stringsFromWalkedArgs(rawArgs).map((text) => ({ text, marks: [] })));
        for (const placeholder of showing) wanted.placeholders.add(placeholder);

        let table = await turn.partOf(wanted);
        await deps.unmoved(ctx.epoch);

        const over = await turn.readerOver(async () => table);
        const seal: Seal | null = turn.sealing && turn.names !== undefined ? sealOf(turn.names, ctx.reader.sealed) : null;
        const look: Hide = (texts) => turn.hide(texts, over, besides(turn.partOf, table));
        const openLook: Hide | undefined = seal === null
          ? undefined
          : (texts) => turn.hide(texts, { shown: over.shown }, besides(turn.partOf, table));

        const bracketedArgs: Record<string, unknown> = { ...rawArgs };
        for (const key of WALKED_INPUT_FIELDS) {
          if (bracketedArgs[key] !== undefined) bracketedArgs[key] = bracketed(bracketedArgs[key], table);
        }

        const unknownSet = new Set<string>();
        let firstUnknownField: string | undefined;
        const checkUnknown = (field: string, value: unknown): void => {
          if (typeof value === "string") {
            for (const each of restoreDetails(value, table).unknown) {
              unknownSet.add(each);
              firstUnknownField ??= field;
            }
          } else if (Array.isArray(value)) {
            for (const each of value) checkUnknown(field, each);
          } else if (isPlainObject(value)) {
            for (const [k, each] of Object.entries(value)) checkUnknown(`${field}.${k}`, each);
          }
        };
        for (const key of WALKED_INPUT_FIELDS) {
          if (bracketedArgs[key] !== undefined) checkUnknown(key, bracketedArgs[key]);
        }
        if (unknownSet.size > 0) {
          const unknown = [...unknownSet];
          for (const each of unknown) table = restoreDetails(each, table).table;
          const readPart = turn.getReadPart();
          if (readPart !== undefined) {
            const saved = await deps.writer.save(readPart, table);
            if ("erased" in saved) return "retry";
            if ("dropped" in saved) deps.gone();
          }
          throw new V2Error(
            "INVALID_ARGUMENT",
            `${unknown.join(", ")}: not a placeholder or handle given in this session`,
            firstUnknownField === undefined ? {} : { field: firstUnknownField },
          );
        }

        const seenWords = new Set(
          (ctx.shown ?? []).flatMap((text) => outside(text).flatMap((part) => wordsIn(part).map((each) => each.word))),
        );
        const said = (words: readonly string[]): boolean => words.length > 0 && words.every((word) => seenWords.has(word));

        let guesses = 0;
        const nextGuess = (): string => guessOf(guesses++);
        const sealedRestored = (restored: Restored): boolean =>
          seal !== null
          && (restored.marks.some((mark) => seal.typed.detail(mark.type, restored.text.slice(mark.start, mark.end), mark.who))
            || seal.typed.marks(restored.text).length > 0);
        const sealedValue = (restored: Restored): boolean =>
          sealedRestored(restored)
          || (seal !== null && restored.marks.length === 0 && seal.typed.detail(personType(restored.text), restored.text));

        const restoreSimple = (value: string): string => {
          if (isV2Handle(value) || placeholderSpans(value).length === 0) return value;
          const restored = restoreDetails(value, table);
          return sealedRestored(restored) ? nextGuess() : restored.text;
        };

        const restorePersonFilter = (value: string): string => {
          if (isV2Handle(value)) return value;
          const restored = restoreDetails(value, table);
          if (sealedValue(restored)) return nextGuess();
          const mark = alone(restored);
          if (mark !== undefined) {
            if (baseOf(mark.type) === "person" && mark.who !== undefined) {
              return mark.who.startsWith("person:") ? mark.who : `person:${mark.who}`;
            }
            return restored.text;
          }
          const plainWords = outside(value).flatMap((part) => wordsIn(part).map((each) => each.word));
          if (turn.hiding && plainWords.length > 0 && hides(ctx.level, personType(restored.text)) && !said(plainWords)) {
            return nextGuess();
          }
          return restored.text;
        };

        const judgePlain = async (
          batches: readonly (readonly (readonly Plain[])[])[],
        ): Promise<{ readonly fails: Unsearched[][]; readonly bySeal: boolean[][] }> => {
          if (!turn.hiding) {
            return {
              fails: batches.map((terms) => terms.map(() => null)),
              bySeal: batches.map((terms) => terms.map(() => false)),
            };
          }
          const found = await unsearched(batches, said, look);
          if (!Array.isArray(found)) deps.notReady(found.wait);
          const bySeal = found.map((terms) => terms.map(() => false));
          let fails = found;
          if (openLook !== undefined && fails.some((terms) => terms.some((why) => why !== null))) {
            const open = await unsearched(batches, said, openLook);
            if (!Array.isArray(open)) deps.notReady(open.wait);
            fails = fails.map((terms, g) => terms.map((why, at) => {
              if (why === null || open[g]![at] !== null) return why;
              bySeal[g]![at] = true;
              return null;
            }));
          }
          if (fails.some((terms) => terms.some((why) => why === "unread"))) deps.notReady(WITHHELD_UNREAD);
          return { fails, bySeal };
        };

        const outArgs: Record<string, unknown> = { ...bracketedArgs };
        const notSearched: string[] = [];
        let writtenQuery: string | undefined;
        let writtenQueries: string[] | undefined;

        if (Array.isArray(bracketedArgs.ids)) {
          outArgs.ids = bracketedArgs.ids.map((item) => (typeof item === "string" ? restoreSimple(item) : item));
        }
        if (typeof bracketedArgs.thread === "string") outArgs.thread = restoreSimple(bracketedArgs.thread);
        if (Array.isArray(bracketedArgs.sources)) {
          outArgs.sources = bracketedArgs.sources.map((item) => (typeof item === "string" ? restoreSimple(item) : item));
        }
        if (Array.isArray(bracketedArgs.people)) {
          outArgs.people = bracketedArgs.people.map((item) => (typeof item === "string" ? restorePersonFilter(item) : item));
        }

        if (typeof bracketedArgs.place === "string" && !isV2Handle(bracketedArgs.place)) {
          const unsealedPlace = maskSealedSpans(bracketedArgs.place, table, seal, nextGuess);
          const restored = restoreDetails(unsealedPlace, table);
          const plainParts: Plain[] = outside(unsealedPlace)
            .map((part) => ({ text: part, words: wordsIn(part).map((w) => w.word) }))
            .filter((p) => p.words.length > 0);
          if (plainParts.length === 0 || !turn.hiding) {
            outArgs.place = restored.text;
          } else {
            const { fails, bySeal } = await judgePlain([[plainParts]]);
            outArgs.place = fails[0]![0] === "tells" || bySeal[0]![0] ? nextGuess() : restored.text;
          }
        }

        const processFreeQuery = async (rawText: string, field: string, recordNotSearched: boolean): Promise<string> => {
          const unsealedText = maskSealedSpans(rawText, table, seal, nextGuess);
          const read = placedTerms(unsealedText, table, turn.names);
          if (!turn.hiding && read.placed.every((p) => p === null) && read.parts.every((p) => p === null)) {
            return unsealedText;
          }
          const queryObj: Query = {
            ...read,
            shown: read.terms.map((term, at) => read.placed[at] === null && said(wordsIn(term.text).map((w) => w.word))),
          };
          const parsedWords = wordsOfTerms(queryObj.terms);
          const allTerms = [...(parsedWords?.terms?.required.flat() ?? []), ...(parsedWords?.terms?.excluded ?? [])];
          const plainOf = (termIdx: number, words: readonly string[]): Plain[] => {
            if (queryObj.placed[termIdx] !== null) return [];
            const parts = queryObj.parts[termIdx];
            return parts == null
              ? [{ text: queryObj.terms[termIdx]!.text, words }]
              : parts.flatMap((part) => ("words" in part ? [part] : []));
          };
          const judged = allTerms.map((term) => ({ term, parts: plainOf(term.index, term.words) }));
          const { fails, bySeal } = await judgePlain([judged.map((each) => each.parts)]);

          if (judged.some(({ term }, at) => fails[0]![at] !== null && queryObj.terms[term.index]!.negated)) {
            return `"${nextGuess()}"`;
          }
          const sealedIndices = new Set<number>();
          const tellingIndices = new Set<number>();
          judged.forEach(({ term }, at) => {
            if (bySeal[0]![at]) {
              sealedIndices.add(term.index);
            } else if (fails[0]![at] === "tells" && !queryObj.terms[term.index]!.negated) {
              tellingIndices.add(term.index);
              if (recordNotSearched) {
                const written = queryObj.written[term.index]!;
                if (!notSearched.includes(written)) notSearched.push(written);
              }
            }
          });

          let working = sealedIndices.size === 0 ? queryObj : guessedIn(queryObj, sealedIndices, () => nextGuess());
          if (tellingIndices.size > 0) {
            const remaining = leftOut(working, tellingIndices);
            if (remaining === null || (wordsOfTerms(remaining.terms)?.terms?.required.length ?? 0) === 0) {
              throw new V2Error("INVALID_ARGUMENT", WITHHELD_TERMS, { field });
            }
            working = guessedIn(working, tellingIndices, () => nextGuess());
          }
          return queryOf(working.terms, (at) => turn.hiding && !working.shown[at]);
        };

        const processWhereValue = async (rawText: string, field: string): Promise<string> => {
          const trimmed = rawText.trim();
          if (trimmed === "") return rawText;
          if (trimmed.startsWith("=")) {
            const exact = trimmed.slice(1).trim();
            if (exact === "") return rawText;
            const unsealed = maskSealedSpans(exact, table, seal, nextGuess);
            const restored = restoreDetails(unsealed, table);
            const plainParts: Plain[] = outside(unsealed)
              .map((part) => ({ text: part, words: wordsIn(part).map((w) => w.word) }))
              .filter((p) => p.words.length > 0);
            if (turn.hiding && plainParts.length > 0) {
              const { fails, bySeal } = await judgePlain([[plainParts]]);
              if (bySeal[0]![0]) return `=${nextGuess()}`;
              if (fails[0]![0] === "tells") throw new V2Error("INVALID_ARGUMENT", WITHHELD_TERMS, { field });
            }
            return `=${restored.text}`;
          }
          const unsealed = maskSealedSpans(trimmed, table, seal, nextGuess);
          const masked = maskPlaceholders(unsealed);
          const tokens: (
            | { readonly op: "OR" }
            | { readonly op: "term"; readonly negated: boolean; readonly prefix: boolean; readonly text: string; readonly judgeIdx: number }
          )[] = [];
          const judgeBatch: Plain[][] = [];
          for (const match of masked.matchAll(/\S+/gu)) {
            const rawToken = unsealed.slice(match.index, match.index + match[0].length);
            if (rawToken === "OR") {
              tokens.push({ op: "OR" });
              continue;
            }
            const negated = rawToken.startsWith("-") && rawToken.length > 1;
            const body = negated ? rawToken.slice(1) : rawToken;
            const prefix = body.endsWith("*") && body.length > 1;
            const core = prefix ? body.slice(0, -1) : body;
            const restored = restoreDetails(core, table);
            const parts: Plain[] = outside(core)
              .map((part) => ({ text: part, words: wordsIn(part).map((w) => w.word) }))
              .filter((p) => p.words.length > 0);
            tokens.push({ op: "term", negated, prefix, text: restored.text, judgeIdx: judgeBatch.push(parts) - 1 });
          }
          const { fails, bySeal } = judgeBatch.length === 0 ? { fails: [[]], bySeal: [[]] } : await judgePlain([judgeBatch]);
          if (tokens.some((t) => t.op === "term" && t.negated && fails[0]![t.judgeIdx] !== null)) return nextGuess();
          const positive = tokens.filter((t): t is Extract<(typeof tokens)[number], { op: "term" }> => t.op === "term" && !t.negated);
          if (positive.length > 0 && positive.every((t) => fails[0]![t.judgeIdx] === "tells")) {
            throw new V2Error("INVALID_ARGUMENT", WITHHELD_TERMS, { field });
          }
          return tokens.map((t) => {
            if (t.op === "OR") return "OR";
            if (bySeal[0]![t.judgeIdx] || (!t.negated && fails[0]![t.judgeIdx] === "tells")) {
              return `${t.negated ? "-" : ""}${nextGuess()}`;
            }
            return `${t.negated ? "-" : ""}${t.text}${t.prefix ? "*" : ""}`;
          }).join(" ");
        };

        if (tool === "resolve" && Array.isArray(bracketedArgs.queries)) {
          writtenQueries = bracketedArgs.queries.map((q) => (typeof q === "string" ? q : ""));
          const withhold = (written: string) => {
            if (!notSearched.includes(written)) notSearched.push(written);
          };
          const nextQueries: unknown[] = [];
          const checkableIndices: number[] = [];
          const checkableBatches: (readonly Plain[])[][] = [];
          const restoredByIndex = new Map<number, string>();

          for (let i = 0; i < bracketedArgs.queries.length; i++) {
            const item = bracketedArgs.queries[i];
            if (typeof item !== "string" || isV2Handle(item)) {
              nextQueries.push(item);
              continue;
            }
            const unsealedItem = maskSealedSpans(item, table, seal, nextGuess);
            if (unsealedItem !== item) withhold(item);
            const restored = restoreDetails(unsealedItem, table);
            if (sealedValue(restored)) {
              withhold(item);
              nextQueries.push(nextGuess());
              continue;
            }
            const read = placedTerms(unsealedItem, table, turn.names);
            const plainParts: Plain[] = [];
            read.terms.forEach((term, idx) => {
              if (read.placed[idx] !== null) return;
              const parts = read.parts[idx];
              if (parts == null) {
                const words = wordsIn(term.text).map((w) => w.word);
                if (words.length > 0) plainParts.push({ text: term.text, words });
              } else {
                for (const part of parts) if ("words" in part && part.words.length > 0) plainParts.push(part);
              }
            });
            restoredByIndex.set(i, restored.text);
            if (plainParts.length === 0 || !turn.hiding) {
              nextQueries.push(restored.text);
            } else {
              checkableIndices.push(i);
              checkableBatches.push([plainParts]);
              nextQueries.push(restored.text);
            }
          }

          if (checkableBatches.length > 0) {
            const { fails, bySeal } = await judgePlain(checkableBatches);
            let toldCount = 0;
            for (let k = 0; k < checkableIndices.length; k++) {
              const qIdx = checkableIndices[k]!;
              if (bySeal[k]![0] || fails[k]![0] === "tells") {
                if (!bySeal[k]![0]) toldCount++;
                withhold(writtenQueries[qIdx]!);
                nextQueries[qIdx] = nextGuess();
              } else nextQueries[qIdx] = restoredByIndex.get(qIdx)!;
            }
            const nonHandleCount = bracketedArgs.queries.filter((q) => typeof q === "string" && !isV2Handle(q)).length;
            if (nonHandleCount > 0 && toldCount === nonHandleCount) {
              throw new V2Error("INVALID_ARGUMENT", WITHHELD_TERMS, { field: "queries" });
            }
          }
          outArgs.queries = nextQueries;
        }

        if ((tool === "search" || tool === "count") && typeof bracketedArgs.query === "string" && bracketedArgs.query.trim() !== "") {
          writtenQuery = bracketedArgs.query;
          outArgs.query = await processFreeQuery(bracketedArgs.query, "query", tool === "search");
        }

        if (tool === "count" && isPlainObject(bracketedArgs.where)) {
          const nextWhere: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(bracketedArgs.where)) {
            if (typeof v !== "string") {
              nextWhere[k] = v;
            } else if (STRUCTURE_KEYS.has(k) || isEnumWhereKey(bracketedArgs.collection, k)) {
              nextWhere[k] = restoreDetails(maskSealedSpans(v, table, seal, nextGuess), table).text;
            } else {
              nextWhere[k] = await processWhereValue(v, `where.${k}`);
            }
          }
          outArgs.where = nextWhere;
        }

        return {
          args: outArgs as JsonObject,
          sealed,
          ...(notSearched.length === 0 ? {} : { notSearched }),
          ...(writtenQuery === undefined ? {} : { writtenQuery }),
          ...(writtenQueries === undefined ? {} : { writtenQueries }),
        };
      });
    },

    async wayOut<TData extends V2WireData = V2WireData>(
      ctx: V2PrivacyContext,
      tool: V2ToolName,
      draft: V2Draft<TData>,
    ): Promise<V2WayOutResult<TData> | "retry"> {
      if (!hidesAny(ctx.level) && !sealsAny(ctx.reader.sealed)) {
        return { draft };
      }
      return withPrivacyTurn(ctx, async (turn) => {
        const refByToken = new Map<string, V2RefSlot>(draft.refs.map((slot) => [slot.token, slot]));
        const collector = createHideCollector();
        const rehighlight = tool === "search" ? buildRehighlighter(ctx.writtenQuery, ctx.notSearched) : undefined;
        const walk: WireWalkContext = {
          refByToken,
          names: turn.names,
          ctx,
          collector,
          ...(rehighlight === undefined ? {} : { rehighlight }),
          ...(tool === "resolve" && "mode" in draft.data ? { rootMode: draft.data.mode } : {}),
          queryIdx: 0,
        };

        const rootSpec: WireNodeSpec = tool === "resolve"
          ? RESOLVE_SPEC
          : tool === "search"
            ? SEARCH_SPEC
            : tool === "count"
              ? COUNT_SPEC
              : ("blocks" in draft.data ? READ_BLOCKS_SPEC : READ_BLOCK_SPEC);

        let nextData = transformWire(draft.data, rootSpec, undefined, () => undefined, walk) as V2WireData;
        if (tool === "search" && ctx.notSearched !== undefined && ctx.notSearched.length > 0) {
          nextData = { ...(nextData as V2SearchData), not_searched: [...ctx.notSearched] } as V2SearchData;
        }
        if (tool === "resolve" && ctx.notSearched !== undefined && ctx.notSearched.length > 0) {
          const unsearched = new Set(ctx.notSearched);
          const resolved = nextData as V2ResolveData;
          nextData = { ...resolved, sections: resolved.sections.map((section) => section.kind === "query" && unsearched.has(section.label) ? { ...section, withheld: true } : section) } as V2ResolveData;
        }

        const refTexts: { title: string; subtitle?: string }[] = draft.refs.map((slot) => ({
          title: slot.title,
          ...((slot.kind === "person" || slot.kind === "place") && slot.subtitle !== undefined ? { subtitle: slot.subtitle } : {}),
        }));
        draft.refs.forEach((slot, idx) => {
          const target = refTexts[idx]!;
          if (slot.kind === "person" && (slot.role === undefined || slot.role === "person") && !slot.isSelf) {
            collector.hideTyped(slot.title, "person", (h) => { target.title = h; }, slot.entityId);
          } else if (slot.title !== "") {
            collector.hideFree(slot.title, (h) => { target.title = h; });
          }
          if ((slot.kind === "person" || slot.kind === "place") && slot.subtitle !== undefined && slot.subtitle !== "") {
            collector.hideFree(slot.subtitle, (h) => { target.subtitle = h; });
          }
        });

        const imageOutcomes: (SerializedReadImage | null)[] = (draft.images ?? []).map((img) => ({ ...img }));
        let picturesCount = 0;
        const droppedBySource = new Map<string, number>();
        for (let idx = 0; idx < (draft.images?.length ?? 0); idx++) {
          const img = draft.images![idx]!;
          if (img.caption !== undefined && img.caption !== "") {
            collector.hideFree(img.caption, (h) => {
              const entry = imageOutcomes[idx];
              if (entry !== null && entry !== undefined) imageOutcomes[idx] = { ...entry, caption: h };
            });
          }
          collector.hidePicture(img.hash, (hidden) => {
            if (typeof hidden !== "string" && "jpeg" in hidden) {
              picturesCount += 1;
              imageOutcomes[idx] = {
                ...(imageOutcomes[idx] ?? img),
                mediaType: "image/jpeg",
                dataBase64: Buffer.from(hidden.jpeg).toString("base64"),
              };
            } else {
              imageOutcomes[idx] = null;
              if (img.sourceHandle !== undefined) {
                droppedBySource.set(img.sourceHandle, (droppedBySource.get(img.sourceHandle) ?? 0) + 1);
              }
            }
          });
        }

        if (collector.texts.length === 0) {
          return { draft: { ...draft, data: nextData as TData }, counts: {}, detector: null, pictures: 0 };
        }

        await deps.unmoved(ctx.epoch);
        const over = await turn.readerOver();
        const answer = await turn.hide(collector.texts, over);
        if ("wait" in answer) deps.notReady(answer.wait);

        collector.apply(answer.texts);

        const hiddenRefs = mapDraftRefSlots(draft.refs, (_slot, idx) => refTexts[idx]!);
        const hiddenImages = draft.images === undefined
          ? undefined
          : imageOutcomes.filter((img): img is SerializedReadImage => img !== null);

        if (droppedBySource.size > 0 && tool === "read") {
          const adjustFull = (block: V2ReadData): V2ReadData => {
            if (block.kind !== "full") return block;
            return {
              ...block,
              records: block.records.map((rec) => {
                const dropped = droppedBySource.get(rec.handle) ?? 0;
                return dropped === 0 || rec.images_attached === undefined
                  ? rec
                  : { ...rec, images_attached: Math.max(0, rec.images_attached - dropped) };
              }),
            };
          };
          const readWire = nextData as V2ReadWireData;
          nextData = "blocks" in readWire
            ? { ...readWire, blocks: readWire.blocks.map(adjustFull) }
            : adjustFull(readWire);
        }

        const readPart = turn.getReadPart();
        return {
          draft: {
            ...draft,
            data: nextData as TData,
            refs: hiddenRefs,
            ...(hiddenImages === undefined ? {} : { images: hiddenImages }),
          },
          counts: answer.counts,
          detector: answer.detector,
          pictures: picturesCount,
          ...(readPart === undefined ? {} : { placeholderSave: { part: readPart, table: answer.table } }),
        };
      });
    },

    async wayOutError(ctx, tool, error): Promise<SerializedV2Error | "retry"> {
      if (!hidesAny(ctx.level) && !sealsAny(ctx.reader.sealed)) return error;
      return withPrivacyTurn(ctx, async (turn) => {
        const collector = createHideCollector();
        let hiddenMessage = error.message;
        collector.hideFree(error.message, (h) => { hiddenMessage = h; });

        const rawCandidates = error.details.candidates as readonly RawCandidate[] | undefined;
        let nextCandidates: RawCandidate[] | undefined;
        if (rawCandidates !== undefined && rawCandidates.length > 0) {
          nextCandidates = rawCandidates.map((cand) => {
            const copy: RawCandidate = { ...cand };
            if (cand.type === "person") {
              collector.hideTyped(cand.name, "person", (h) => { (copy as { name: string }).name = h; }, cand.entity_id);
            } else {
              collector.hideFree(cand.name, (h) => { (copy as { name: string }).name = h; });
            }
            if (cand.subtitle !== undefined && cand.subtitle !== "") {
              collector.hideFree(cand.subtitle, (h) => { (copy as { subtitle?: string }).subtitle = h; });
            }
            return copy;
          });
        }

        if (collector.texts.length === 0) return error;

        await deps.unmoved(ctx.epoch);
        const over = await turn.readerOver();
        const answer = await turn.hide(collector.texts, over);
        if ("wait" in answer) deps.notReady(answer.wait);

        collector.apply(answer.texts);

        const sanitized: SerializedV2Error = {
          ...error,
          message: hiddenMessage,
          details: {
            ...error.details,
            ...(nextCandidates === undefined ? {} : { candidates: nextCandidates }),
          },
        };

        const renderedChars = renderV2Error(new V2Error(sanitized.code, sanitized.message, sanitized.details)).length;
        const outbound: NewOutbound | undefined = ctx.receiver === null ? undefined : {
          at_ms: deps.clock(),
          receiver: ctx.receiver,
          route: ctx.route,
          by: ctx.reader.pass,
          what: "read",
          tool,
          level: ctx.level,
          counts: answer.counts,
          detector: answer.detector,
          chars: renderedChars,
          pictures: 0,
          key: null,
          attempt: null,
          refs: [],
          ...(ctx.callId === undefined ? {} : { call: ctx.callId }),
        };

        const readPart = turn.getReadPart();
        if (readPart !== undefined) {
          const saved = await deps.writer.save(readPart, answer.table, outbound);
          if ("erased" in saved) return "retry";
          if ("dropped" in saved) deps.gone();
          if ("stale" in saved) throw new Error(`${ctx.scope}: the table was written since the call read its part, under its turn`);
        }

        return sanitized;
      });
    },
  };
}
