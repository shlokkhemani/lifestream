import { readFileSync } from "node:fs";
import { dayBounds, duration, instant, TimeError, type DaySettings } from "@lifestreamprotocol/core";

export const FAMILIES = [
  "messages", "mail", "calls", "callaudio", "calendar", "notes", "ai", "web",
  "screen", "photos", "health", "money", "physical", "listening", "voice", "phone", "social",
] as const;
export type V2Family = (typeof FAMILIES)[number];

export const COLLECTIONS = [
  "messages", "mails", "calls", "callaudio", "events", "meetings",
  "stays", "screen_time", "plays", "payments", "days", "workouts", "social",
] as const;
export type V2Collection = (typeof COLLECTIONS)[number];

export const RESOLVE_TYPES = ["person", "thread", "place"] as const;
export type ResolveType = (typeof RESOLVE_TYPES)[number];

export const PEOPLE_MODES = ["any", "all"] as const;
export type PeopleMode = (typeof PEOPLE_MODES)[number];

export const SEARCH_ORDERS = ["relevance", "newest", "oldest"] as const;
export type SearchOrder = (typeof SEARCH_ORDERS)[number];

export const SEARCH_GROUP_BYS = ["thread", "none"] as const;
export type SearchGroupBy = (typeof SEARCH_GROUP_BYS)[number];

export const COUNT_OPS = ["count", "sum", "avg", "min", "max", "first", "last"] as const;
export type CountOp = (typeof COUNT_OPS)[number];
export type MeasureOp = Exclude<CountOp, "count">;

export const COUNT_ORDERS = ["value_desc", "value_asc", "time_asc", "time_desc"] as const;
export type CountOrder = (typeof COUNT_ORDERS)[number];

export const READ_VIEWS = ["summary", "items", "context", "full"] as const;
export type ReadView = (typeof READ_VIEWS)[number];

export const READ_ORDERS = ["chronological", "newest", "oldest"] as const;
export type ReadOrder = (typeof READ_ORDERS)[number];

export const TIME_GROUP_DIMS = ["day", "week", "month", "year", "weekday", "hour"] as const;
export type TimeGroupDim = (typeof TIME_GROUP_DIMS)[number];

export const PLACE_GROUP_DIMS = ["place", "city", "region", "country"] as const;
export type PlaceGroupDim = (typeof PLACE_GROUP_DIMS)[number];

export const V2_ERROR_STATUS = {
  INVALID_ARGUMENT: 422,
  AMBIGUOUS_ENTITY: 422,
  ENTITY_NOT_FOUND: 404,
  CURSOR_EXPIRED: 409,
  SCAN_LIMIT_REACHED: 422,
  QUERY_WITHHELD: 422,
  OUTSIDE_ACCESS: 403,
  INDEX_BUILDING: 503,
  NOT_NOW: 503,
} as const;
export type V2ErrorCode = keyof typeof V2_ERROR_STATUS;

export interface V2AmbiguousCandidate {
  readonly handle: string;
  readonly type: ResolveType;
  readonly name: string;
  readonly subtitle?: string;
  readonly span?: string;
}

export interface V2ErrorDetails {
  readonly field?: string;
  readonly valid?: readonly string[];
  readonly example?: string;
  readonly candidates?: readonly V2AmbiguousCandidate[];
  readonly fits?: { readonly from: string; readonly to: string };
  readonly retry_after?: number;
  readonly building?: readonly string[];
  readonly progress?: { readonly done: number; readonly of: number };
  readonly gate?: string;
}

export class V2Error extends Error {
  override readonly name = "V2Error";
  readonly status: number;
  readonly retryAfter?: number;

  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && value.name === "V2Error";
  }

  constructor(
    readonly code: V2ErrorCode,
    message: string,
    readonly details: V2ErrorDetails = {},
  ) {
    super(message);
    this.status = V2_ERROR_STATUS[code];
    if (details.retry_after !== undefined) this.retryAfter = details.retry_after;
    else if (this.status === 503) this.retryAfter = 5;
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...this.details,
    };
  }
}

export function v2Error(code: V2ErrorCode, message: string, details?: V2ErrorDetails): never {
  throw new V2Error(code, message, details);
}

export function isV2Error(value: unknown): value is V2Error {
  return value instanceof V2Error;
}

export type CollectionKeySpec =
  | { readonly kind: "enum"; readonly values: readonly string[] }
  | { readonly kind: "text" };

export interface CollectionMeasureSpec {
  readonly unit: string;
  readonly summable: boolean;
  readonly ops: readonly MeasureOp[];
  readonly defaultOp: MeasureOp;
  readonly partitionBy?: "currency" | "instrument";
  readonly minorUnits?: true;
}

export interface CollectionCatalogEntry {
  readonly name: V2Collection;
  readonly family: V2Family;
  readonly keys: Readonly<Record<string, CollectionKeySpec>>;
  readonly measures: Readonly<Record<string, CollectionMeasureSpec>>;
  readonly hasThreadKey: boolean;
  readonly highVolume: boolean;
}

const SUMMABLE_OPS: readonly MeasureOp[] = ["sum", "avg", "min", "max", "first", "last"];
const LEVEL_OPS: readonly MeasureOp[] = ["avg", "min", "max", "first", "last"];
const BALANCE_OPS: readonly MeasureOp[] = ["min", "max", "first", "last"];

const TEXT_KEY: CollectionKeySpec = { kind: "text" };
const enumKey = <const V extends readonly string[]>(...values: V): CollectionKeySpec => ({ kind: "enum", values });

export const COLLECTION_CATALOG: Readonly<Record<V2Collection, CollectionCatalogEntry>> = {
  messages: {
    name: "messages",
    family: "messages",
    keys: {
      chat: TEXT_KEY,
      direction: enumKey("sent", "received"),
      product: TEXT_KEY,
      searchable: enumKey("yes", "no"),
    },
    measures: {},
    hasThreadKey: true,
    highVolume: true,
  },
  mails: {
    name: "mails",
    family: "mail",
    keys: {
      direction: enumKey("sent", "received"),
      title: TEXT_KEY,
    },
    measures: {},
    hasThreadKey: false,
    highVolume: true,
  },
  calls: {
    name: "calls",
    family: "calls",
    keys: {
      service: TEXT_KEY,
      direction: enumKey("incoming", "outgoing"),
      outcome: enumKey("connected", "missed", "not-connected"),
      group: TEXT_KEY,
      chat: TEXT_KEY,
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
    },
    hasThreadKey: true,
    highVolume: false,
  },
  callaudio: {
    name: "callaudio",
    family: "callaudio",
    keys: {
      app: TEXT_KEY,
      call: TEXT_KEY,
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
    },
    hasThreadKey: false,
    highVolume: false,
  },
  events: {
    name: "events",
    family: "calendar",
    keys: {
      title: TEXT_KEY,
      response: enumKey("ACCEPTED", "DECLINED", "TENTATIVE", "NEEDS-ACTION"),
      status: enumKey("CONFIRMED", "TENTATIVE", "CANCELLED"),
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
    },
    hasThreadKey: false,
    highVolume: false,
  },
  meetings: {
    name: "meetings",
    family: "notes",
    keys: {
      title: TEXT_KEY,
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
    },
    hasThreadKey: false,
    highVolume: false,
  },
  stays: {
    name: "stays",
    family: "physical",
    keys: {
      place: TEXT_KEY,
      city: TEXT_KEY,
      country: TEXT_KEY,
      how: enumKey("observed", "stated", "seen"),
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
    },
    hasThreadKey: false,
    highVolume: false,
  },
  screen_time: {
    name: "screen_time",
    family: "screen",
    keys: {
      app: TEXT_KEY,
      machine: TEXT_KEY,
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
    },
    hasThreadKey: false,
    highVolume: true,
  },
  plays: {
    name: "plays",
    family: "listening",
    keys: {
      track: TEXT_KEY,
      artist: TEXT_KEY,
      album: TEXT_KEY,
      app: TEXT_KEY,
      device: TEXT_KEY,
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
      times: { unit: "count", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
    },
    hasThreadKey: false,
    highVolume: true,
  },
  payments: {
    name: "payments",
    family: "money",
    keys: {
      payee: TEXT_KEY,
      account: TEXT_KEY,
      direction: enumKey("debit", "credit"),
      channel: TEXT_KEY,
      currency: TEXT_KEY,
    },
    measures: {
      amount: { unit: "currency", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum", partitionBy: "currency", minorUnits: true },
      balance: { unit: "currency", summable: false, ops: BALANCE_OPS, defaultOp: "last", partitionBy: "currency", minorUnits: true },
    },
    hasThreadKey: false,
    highVolume: false,
  },
  days: {
    name: "days",
    family: "health",
    keys: {
      instrument: TEXT_KEY,
      sure: enumKey("known", "guessed"),
    },
    measures: {
      asleep_min: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum", partitionBy: "instrument" },
      in_bed_min: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum", partitionBy: "instrument" },
      steps: { unit: "count", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
      recovery: { unit: "score", summable: false, ops: LEVEL_OPS, defaultOp: "avg", partitionBy: "instrument" },
      hrv_ms: { unit: "ms", summable: false, ops: LEVEL_OPS, defaultOp: "avg", partitionBy: "instrument" },
      rhr_bpm: { unit: "bpm", summable: false, ops: LEVEL_OPS, defaultOp: "avg", partitionBy: "instrument" },
    },
    hasThreadKey: false,
    highVolume: false,
  },
  workouts: {
    name: "workouts",
    family: "health",
    keys: {
      sport: TEXT_KEY,
      instrument: TEXT_KEY,
    },
    measures: {
      minutes: { unit: "min", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
      km: { unit: "km", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
      kcal: { unit: "kcal", summable: true, ops: SUMMABLE_OPS, defaultOp: "sum" },
      strain: { unit: "score", summable: false, ops: LEVEL_OPS, defaultOp: "avg" },
      avg_hr: { unit: "bpm", summable: false, ops: LEVEL_OPS, defaultOp: "avg" },
      max_hr: { unit: "bpm", summable: false, ops: LEVEL_OPS, defaultOp: "avg" },
    },
    hasThreadKey: false,
    highVolume: false,
  },
  social: {
    name: "social",
    family: "social",
    keys: {
      act: enumKey("post", "story", "repost", "reply", "comment", "like"),
      product: TEXT_KEY,
    },
    measures: {},
    hasThreadKey: false,
    highVolume: false,
  },
};

export const COLLECTION_FAMILY: Readonly<Record<V2Collection, V2Family>> = Object.fromEntries(
  COLLECTIONS.map((name) => [name, COLLECTION_CATALOG[name].family]),
) as Record<V2Collection, V2Family>;

export interface JsonSchemaObject {
  readonly [key: string]: unknown;
}

export interface V2ToolDefinition {
  readonly name: "resolve" | "search" | "count" | "read";
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
}

export const TOOL_SCHEMAS: Readonly<Record<V2ToolDefinition["name"], V2ToolDefinition>> = JSON.parse(
  readFileSync(new URL("./schemas.json", import.meta.url), "utf8"),
) as Readonly<Record<V2ToolDefinition["name"], V2ToolDefinition>>;

export function serializeSchemas(): string {
  return `${JSON.stringify(TOOL_SCHEMAS, null, 2)}\n`;
}

export const HANDLE_ATOM_SOURCE = "(?:p0|g0|[pcliwg][1-9]\\d*)";
export const HANDLE_RE = new RegExp(`^${HANDLE_ATOM_SOURCE}$`, "u");
const CITED_HANDLE_SOURCE = `(?:r[1-9]\\d*|${HANDLE_ATOM_SOURCE})`;
export const ALL_CITED_BLOCK_RE = new RegExp(`\\[(${CITED_HANDLE_SOURCE}(?:\\s*,\\s*${CITED_HANDLE_SOURCE})*)\\]`, "gu");
export const RESOLVE_ID_RE = /^(?:me|self|myself|p0|[pcl][1-9][0-9]*)$/u;
export const READ_ID_RE = /^(?:me|self|myself|p0|g0|[pcliwg][1-9][0-9]*)$/u;
export const THREAD_HANDLE_RE = /^[ciw][1-9][0-9]*$/u;
export const COUNT_THREAD_HANDLE_RE = /^[ci][1-9][0-9]*$/u;
export const RAM_CURSOR_RE = /^cur_[1-9][0-9]*$/u;
export const MARK_CURSOR_RE = /^mark_[A-Za-z0-9_-]+$/u;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?$/u;
const HAS_OFFSET_RE = /(?:Z|[+-]\d{2}:\d{2})$/u;
const DURATION_RE = /^[1-9]\d*[mhd]$/u;

export const LAST_MIN_MS = 5 * 60_000;
export const LAST_MAX_MS = 7 * 86_400_000;
export const ARRIVED_MIN_MS = 10 * 60_000;
export const ARRIVED_MAX_MS = 24 * 3_600_000;
export const SUMMARY_THRESHOLD_MS = 48 * 3_600_000;
export const DEFAULT_BEFORE_ITEMS = 15;
export const DEFAULT_AFTER_ITEMS = 30;
export const DEFAULT_BEFORE_SCREEN_MIN = 10;
export const DEFAULT_AFTER_SCREEN_MIN = 10;

export const SIZING_KEYS: ReadonlySet<string> = new Set(["limit", "max_chars", "max_images"]);

export type HandleKind = "person" | "thread" | "place" | "item" | "screen" | "group";

export interface ParsedHandle {
  readonly kind: HandleKind;
  readonly id: string;
  readonly num: number;
}

const HANDLE_PREFIX_KIND: Readonly<Record<string, HandleKind>> = {
  p: "person",
  c: "thread",
  l: "place",
  i: "item",
  w: "screen",
  g: "group",
};

export function coerceSelfHandle(raw: string): string {
  const lowered = raw.trim().toLowerCase();
  return lowered === "me" || lowered === "self" || lowered === "myself" ? "p0" : raw;
}

export function parseHandle(raw: string): ParsedHandle | null {
  const coerced = coerceSelfHandle(raw);
  if (!HANDLE_RE.test(coerced)) return null;
  const prefix = coerced[0]!;
  return {
    kind: HANDLE_PREFIX_KIND[prefix]!,
    id: coerced,
    num: Number(coerced.slice(1)),
  };
}

export interface ParsedCursor {
  readonly kind: "ram" | "mark";
  readonly raw: string;
}

export function parseCursorToken(raw: string, allowMark: boolean, field = "cursor"): ParsedCursor {
  if (RAM_CURSOR_RE.test(raw)) return { kind: "ram", raw };
  if (MARK_CURSOR_RE.test(raw)) {
    if (!allowMark) v2Error("INVALID_ARGUMENT", "mark_… cursors are only valid on `read`", { field });
    return { kind: "mark", raw };
  }
  v2Error(
    "INVALID_ARGUMENT",
    allowMark
      ? `invalid cursor ${JSON.stringify(raw)}; expected a cur_<n> or mark_… cursor returned by a previous call`
      : `invalid cursor ${JSON.stringify(raw)}; expected a cur_<n> cursor returned by a previous call`,
    { field },
  );
}

export interface ParseContext {
  readonly now_ms: number;
  readonly settings: DaySettings;
}

export type TimeBoundaryKind = "day" | "timestamp" | "now";

export interface TimeWindow {
  readonly source: "date" | "range" | "last" | "through_now" | "unbounded";
  readonly from_ms: number | null;
  readonly to_ms: number | null;
  readonly to_exclusive_ms: number | null;
  readonly from_day?: string;
  readonly to_day?: string;
  readonly from_kind?: TimeBoundaryKind;
  readonly to_kind?: TimeBoundaryKind;
  readonly duration_ms?: number;
  readonly anchored_now: boolean;
}

export interface ParsedResolveRequest {
  readonly queries?: readonly string[];
  readonly ids?: readonly string[];
  readonly types: readonly ResolveType[];
  readonly limit: number;
  readonly time?: TimeWindow;
  readonly cursor?: ParsedCursor;
}

export interface ParsedSearchRequest {
  readonly query?: string;
  readonly families?: readonly V2Family[];
  readonly sources?: readonly string[];
  readonly people?: readonly string[];
  readonly people_mode: PeopleMode;
  readonly thread?: string;
  readonly place?: string;
  readonly time: TimeWindow;
  readonly order: SearchOrder;
  readonly group_by: SearchGroupBy;
  readonly limit: number;
  readonly limit_clamped_from?: number;
  readonly notes: readonly string[];
  readonly cursor?: ParsedCursor;
}

export type WhereFilter =
  | { readonly kind: "enum"; readonly include: readonly string[]; readonly exclude: readonly string[] }
  | { readonly kind: "exact"; readonly value: string }
  | { readonly kind: "text"; readonly groups: readonly (readonly { readonly text: string; readonly prefix: boolean }[])[]; readonly exclude: readonly { readonly text: string; readonly prefix: boolean }[] };

export interface ParsedMeasureSpec {
  readonly name: string;
  readonly op: MeasureOp;
  readonly spec: CollectionMeasureSpec;
}

export interface ParsedCountRequest {
  readonly collection?: V2Collection;
  readonly measures: readonly ParsedMeasureSpec[];
  readonly op: CountOp;
  readonly group_by?: readonly string[];
  readonly where?: Readonly<Record<string, WhereFilter>>;
  readonly query?: string;
  readonly sources?: readonly string[];
  readonly people?: readonly string[];
  readonly people_mode: PeopleMode;
  readonly thread?: string;
  readonly place?: string;
  readonly time: TimeWindow;
  readonly min_value?: number;
  readonly max_value?: number;
  readonly order: CountOrder;
  readonly limit: number;
  readonly cursor?: ParsedCursor;
}

export type ReadTarget =
  | { readonly kind: "ids"; readonly ids: readonly string[] }
  | { readonly kind: "thread"; readonly thread: string; readonly time?: TimeWindow }
  | { readonly kind: "window"; readonly time: TimeWindow }
  | { readonly kind: "arrived"; readonly duration_ms: number; readonly raw: string }
  | { readonly kind: "cursor"; readonly cursor: ParsedCursor };

export interface ParsedReadRequest {
  readonly target: ReadTarget;
  readonly view: ReadView;
  readonly view_explicit: boolean;
  readonly before?: number;
  readonly after?: number;
  readonly order?: ReadOrder;
  readonly families?: readonly V2Family[];
  readonly sources?: readonly string[];
  readonly people?: readonly string[];
  readonly people_mode: PeopleMode;
  readonly place?: string;
  readonly include_history: boolean;
  readonly max_chars: number;
  readonly max_images: number;
  readonly cursor?: ParsedCursor;
}

export type CursorEchoKind =
  | "ram"
  | "mark"
  | { readonly kind: "ram"; readonly targetId?: string }
  | { readonly kind: "mark" };

const FAMILY_SET: ReadonlySet<string> = new Set(FAMILIES);
const COLLECTION_SET: ReadonlySet<string> = new Set(COLLECTIONS);
const RESOLVE_TYPE_SET: ReadonlySet<string> = new Set(RESOLVE_TYPES);
const PEOPLE_MODE_SET: ReadonlySet<string> = new Set(PEOPLE_MODES);
const SEARCH_ORDER_SET: ReadonlySet<string> = new Set(SEARCH_ORDERS);
const SEARCH_GROUP_BY_SET: ReadonlySet<string> = new Set(SEARCH_GROUP_BYS);
const COUNT_OP_SET: ReadonlySet<string> = new Set(COUNT_OPS);
const COUNT_ORDER_SET: ReadonlySet<string> = new Set(COUNT_ORDERS);
const READ_VIEW_SET: ReadonlySet<string> = new Set(READ_VIEWS);
const READ_ORDER_SET: ReadonlySet<string> = new Set(READ_ORDERS);
const TIME_GROUP_SET: ReadonlySet<string> = new Set(TIME_GROUP_DIMS);
const PLACE_GROUP_SET: ReadonlySet<string> = new Set(PLACE_GROUP_DIMS);

const RESOLVE_KEYS: ReadonlySet<string> = new Set(Object.keys((TOOL_SCHEMAS.resolve.inputSchema.properties ?? {}) as Record<string, unknown>));
const SEARCH_KEYS: ReadonlySet<string> = new Set(Object.keys((TOOL_SCHEMAS.search.inputSchema.properties ?? {}) as Record<string, unknown>));
const COUNT_KEYS: ReadonlySet<string> = new Set(Object.keys((TOOL_SCHEMAS.count.inputSchema.properties ?? {}) as Record<string, unknown>));
const READ_KEYS: ReadonlySet<string> = new Set(Object.keys((TOOL_SCHEMAS.read.inputSchema.properties ?? {}) as Record<string, unknown>));
const READ_ARRIVED_ALLOWED_KEYS: ReadonlySet<string> = new Set(["arrived", "families", "sources", "max_chars", "max_images", "cursor"]);
const READ_IDS_FORBIDDEN_KEYS: readonly string[] = ["thread", "date", "from", "to", "last", "arrived", "families", "sources", "people", "people_mode", "place"];

const READ_SINGLE_DAY_GUARD_MESSAGE = "Pass date: \"YYYY-MM-DD\" to read one civil day, or pass both from and to (e.g. to: \"now\") to read a multi-day range";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertObjectWithKeys(raw: unknown, allowed: ReadonlySet<string>, tool: string): Record<string, unknown> {
  if (!isPlainObject(raw)) v2Error("INVALID_ARGUMENT", `${tool} arguments must be a JSON object`);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      v2Error("INVALID_ARGUMENT", `unknown argument \`${key}\` on \`${tool}\``, {
        field: key,
        valid: [...allowed],
      });
    }
  }
  return raw;
}

function readString(raw: Record<string, unknown>, field: string, opts: { minLength?: number; maxLength?: number; pattern?: RegExp; patternHint?: string } = {}): string | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") v2Error("INVALID_ARGUMENT", `\`${field}\` must be a string`, { field });
  if (opts.minLength !== undefined && value.length < opts.minLength) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must be at least ${opts.minLength} character(s)`, { field });
  }
  if (opts.maxLength !== undefined && value.length > opts.maxLength) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` exceeds max length ${opts.maxLength}`, { field });
  }
  if (opts.pattern !== undefined && !opts.pattern.test(value)) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` ${opts.patternHint ?? `must match ${opts.pattern.source}`}`, { field });
  }
  return value;
}

function readEnum<T extends string>(raw: Record<string, unknown>, field: string, allowed: ReadonlySet<string>, valid: readonly T[]): T | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.has(value)) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must be one of: ${valid.join(", ")}`, { field, valid });
  }
  return value as T;
}

function readInt(raw: Record<string, unknown>, field: string, min: number, max: number): number | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must be an integer`, { field });
  }
  if (value < min || value > max) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must be between ${min} and ${max}`, { field });
  }
  return value;
}

function readFiniteNumber(raw: Record<string, unknown>, field: string): number | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must be a finite number`, { field });
  }
  return value;
}

function readBool(raw: Record<string, unknown>, field: string): boolean | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") v2Error("INVALID_ARGUMENT", `\`${field}\` must be a boolean`, { field });
  return value;
}

function readStringArray(
  raw: Record<string, unknown>,
  field: string,
  opts: { minItems?: number; maxItems?: number; minLength?: number; maxLength?: number; nonBlank?: boolean; pattern?: RegExp; patternHint?: string; enumSet?: ReadonlySet<string>; enumValid?: readonly string[]; dedupe?: boolean },
): string[] | undefined {
  const value = raw[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) v2Error("INVALID_ARGUMENT", `\`${field}\` must be an array`, { field });
  if (opts.minItems !== undefined && value.length < opts.minItems) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must have at least ${opts.minItems} item(s)`, { field });
  }
  if (opts.maxItems !== undefined && value.length > opts.maxItems) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must have at most ${opts.maxItems} item(s)`, { field });
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string") v2Error("INVALID_ARGUMENT", `\`${field}[${i}]\` must be a string`, { field });
    if (opts.minLength !== undefined && item.length < opts.minLength) {
      v2Error("INVALID_ARGUMENT", `\`${field}[${i}]\` must be at least ${opts.minLength} character(s)`, { field });
    }
    if (opts.nonBlank === true && item.trim() === "") {
      v2Error("INVALID_ARGUMENT", `\`${field}[${i}]\` cannot be blank`, { field });
    }
    if (opts.maxLength !== undefined && item.length > opts.maxLength) {
      v2Error("INVALID_ARGUMENT", `\`${field}[${i}]\` exceeds max length ${opts.maxLength}`, { field });
    }
    if (opts.enumSet !== undefined && !opts.enumSet.has(item)) {
      v2Error("INVALID_ARGUMENT", `\`${field}[${i}]\` (${JSON.stringify(item)}) is not valid; expected one of: ${(opts.enumValid ?? []).join(", ")}`, {
        field,
        ...(opts.enumValid === undefined ? {} : { valid: opts.enumValid }),
      });
    }
    if (opts.pattern !== undefined && !opts.pattern.test(item)) {
      v2Error("INVALID_ARGUMENT", `\`${field}[${i}]\` ${opts.patternHint ?? `must match ${opts.pattern.source}`}`, { field });
    }
    out.push(item);
  }
  return opts.dedupe === true ? [...new Set(out)] : out;
}

function parseCivilDay(value: string, field: string): string {
  if (!DATE_RE.test(value)) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must be a civil date YYYY-MM-DD`, { field, example: "2026-11-20" });
  }
  try {
    instant(value, "date");
  } catch (error) {
    if (error instanceof TimeError) {
      v2Error("INVALID_ARGUMENT", `\`${field}\` is not a valid calendar date: ${value}`, { field, example: "2026-11-20" });
    }
    throw error;
  }
  return value;
}

function parseTimePoint(
  value: string,
  side: "from" | "to",
  ctx: ParseContext,
): { readonly ms: number; readonly exclusive_ms: number; readonly kind: TimeBoundaryKind; readonly day?: string } {
  if (value === "now") {
    return { ms: ctx.now_ms, exclusive_ms: ctx.now_ms + 1, kind: "now" };
  }
  if (DATE_RE.test(value)) {
    const day = parseCivilDay(value, side);
    const bounds = dayBounds(day, ctx.settings);
    if (side === "from") {
      return { ms: bounds.start_ms, exclusive_ms: bounds.start_ms, kind: "day", day };
    }
    return { ms: bounds.end_ms - 1, exclusive_ms: bounds.end_ms, kind: "day", day };
  }
  if (ISO_TS_RE.test(value)) {
    try {
      const parsed = HAS_OFFSET_RE.test(value)
        ? instant(value, "rfc3339")
        : instant(value, "local", { zone: ctx.settings.zone });
      return { ms: parsed.start_ms, exclusive_ms: parsed.start_ms + 1, kind: "timestamp" };
    } catch (error) {
      if (error instanceof TimeError) {
        v2Error("INVALID_ARGUMENT", `\`${side}\` is not a valid ISO timestamp: ${value}`, { field: side, example: "2026-11-20T15:00" });
      }
      throw error;
    }
  }
  v2Error(
    "INVALID_ARGUMENT",
    `\`${side}\` must be YYYY-MM-DD, an ISO timestamp (YYYY-MM-DDTHH:MM[:SS][±HH:MM|Z]), or "now"`,
    { field: side, example: "2026-11-20" },
  );
}

export function parseDurationBounded(value: string, field: string, minMs: number, maxMs: number, hint: string): number {
  if (!DURATION_RE.test(value)) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` must be a duration in ${hint}`, { field, example: field === "arrived" ? "2h" : "24h" });
  }
  let ms: number;
  try {
    ms = duration(value);
  } catch (error) {
    if (error instanceof TimeError) {
      v2Error("INVALID_ARGUMENT", `\`${field}\` must be a duration in ${hint}`, { field });
    }
    throw error;
  }
  if (ms < minMs || ms > maxMs) {
    v2Error("INVALID_ARGUMENT", `\`${field}\` (${value}) is out of bounds; allowed range is ${hint}`, { field });
  }
  return ms;
}

function assertTimeExclusions(raw: Record<string, unknown>): void {
  const hasDate = raw.date !== undefined;
  const hasFrom = raw.from !== undefined;
  const hasTo = raw.to !== undefined;
  const hasLast = raw.last !== undefined;
  const hasArrived = raw.arrived !== undefined;

  if (hasDate && (hasFrom || hasTo || hasLast || hasArrived)) {
    v2Error("INVALID_ARGUMENT", "`date` cannot be combined with `from`, `to`, `last`, or `arrived`: send `date` alone for one day, or `from` and `to` without `date` for a span", { field: "date", example: "from: \"2026-11-01\", to: \"2026-11-30\"" });
  }
  if (hasLast && (hasFrom || hasTo || hasArrived)) {
    v2Error("INVALID_ARGUMENT", "`last` cannot be combined with `from`, `to`, `date`, or `arrived`: send `last` alone for the time up to now, or `from` and `to` without `last`", { field: "last", example: "last: \"24h\"" });
  }
  if (hasArrived && (hasFrom || hasTo)) {
    v2Error("INVALID_ARGUMENT", "`arrived` cannot be combined with `from`, `to`, `date`, or `last`: send `arrived` alone for what came in lately, or `from` and `to` without `arrived` for when it happened", { field: "arrived", example: "arrived: \"2h\"" });
  }
}

function parseTimeWindow(
  raw: Record<string, unknown>,
  ctx: ParseContext,
  opts: { readonly anchorNowWhenUnset: boolean; readonly requireBothBoundsOnRange: boolean },
): TimeWindow {
  assertTimeExclusions(raw);

  const date = readString(raw, "date");
  if (date !== undefined) {
    const valid = parseCivilDay(date, "date");
    const bounds = dayBounds(valid, ctx.settings);
    return {
      source: "date",
      from_ms: bounds.start_ms,
      to_ms: bounds.end_ms - 1,
      to_exclusive_ms: bounds.end_ms,
      from_day: valid,
      to_day: valid,
      from_kind: "day",
      to_kind: "day",
      anchored_now: false,
    };
  }

  const last = readString(raw, "last");
  if (last !== undefined) {
    const ms = parseDurationBounded(last, "last", LAST_MIN_MS, LAST_MAX_MS, "5m..7d");
    return {
      source: "last",
      from_ms: ctx.now_ms - ms,
      to_ms: ctx.now_ms,
      to_exclusive_ms: ctx.now_ms + 1,
      from_kind: "timestamp",
      to_kind: "now",
      duration_ms: ms,
      anchored_now: true,
    };
  }

  const fromStr = readString(raw, "from");
  const toStr = readString(raw, "to");
  if (fromStr !== undefined || toStr !== undefined) {
    if (opts.requireBothBoundsOnRange && (fromStr === undefined || toStr === undefined)) {
      v2Error("INVALID_ARGUMENT", READ_SINGLE_DAY_GUARD_MESSAGE, {
        field: fromStr === undefined ? "to" : "from",
        example: fromStr !== undefined && DATE_RE.test(fromStr) ? `date: "${fromStr}"` : `from: "${fromStr ?? "2026-11-20"}", to: "now"`,
      });
    }
    const fromPt = fromStr === undefined ? undefined : parseTimePoint(fromStr, "from", ctx);
    const toPt = toStr === undefined ? undefined : parseTimePoint(toStr, "to", ctx);
    if (fromPt !== undefined && toPt !== undefined && toPt.ms < fromPt.ms) {
      v2Error("INVALID_ARGUMENT", `\`to\` (${toStr}) is before \`from\` (${fromStr})`, { field: "to" });
    }
    return {
      source: "range",
      from_ms: fromPt?.ms ?? null,
      to_ms: toPt?.ms ?? null,
      to_exclusive_ms: toPt?.exclusive_ms ?? null,
      ...(fromPt?.day === undefined ? {} : { from_day: fromPt.day }),
      ...(toPt?.day === undefined ? {} : { to_day: toPt.day }),
      ...(fromPt === undefined ? {} : { from_kind: fromPt.kind }),
      ...(toPt === undefined ? {} : { to_kind: toPt.kind }),
      anchored_now: toPt?.kind === "now",
    };
  }

  if (opts.anchorNowWhenUnset) {
    return {
      source: "through_now",
      from_ms: null,
      to_ms: ctx.now_ms,
      to_exclusive_ms: ctx.now_ms + 1,
      to_kind: "now",
      anchored_now: true,
    };
  }
  return {
    source: "unbounded",
    from_ms: null,
    to_ms: null,
    to_exclusive_ms: null,
    anchored_now: false,
  };
}

function parseWhereValue(key: string, value: string, spec: CollectionKeySpec): WhereFilter {
  const trimmed = value.trim();
  if (trimmed === "") {
    v2Error("INVALID_ARGUMENT", `\`where.${key}\` cannot be empty`, { field: `where.${key}` });
  }

  if (spec.kind === "enum") {
    const validSet = new Set(spec.values);
    const tokens = trimmed.split(/\s+/u);
    const include: string[] = [];
    const exclude: string[] = [];
    let expectValue = true;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token === "OR") {
        if (expectValue || i === tokens.length - 1) {
          v2Error("INVALID_ARGUMENT", `invalid \`OR\` placement in \`where.${key}\``, { field: `where.${key}`, valid: spec.values });
        }
        expectValue = true;
        continue;
      }
      if (!expectValue && !token.startsWith("-")) {
        v2Error("INVALID_ARGUMENT", `\`where.${key}\` expects exact enum value(s) separated by OR; got ${JSON.stringify(value)}`, {
          field: `where.${key}`,
          valid: spec.values,
        });
      }
      const negated = token.startsWith("-") && token.length > 1;
      const candidate = negated ? token.slice(1) : token;
      if (!validSet.has(candidate)) {
        v2Error("INVALID_ARGUMENT", `\`where.${key}\` value ${JSON.stringify(candidate)} is not valid; expected one of: ${spec.values.join(", ")}`, {
          field: `where.${key}`,
          valid: spec.values,
        });
      }
      if (negated) {
        exclude.push(candidate);
      } else {
        include.push(candidate);
        expectValue = false;
      }
    }
    return { kind: "enum", include: [...new Set(include)], exclude: [...new Set(exclude)] };
  }

  if (trimmed.startsWith("=")) {
    const exact = trimmed.slice(1).trim();
    if (exact === "") v2Error("INVALID_ARGUMENT", `\`where.${key}\` exact value after \`=\` cannot be empty`, { field: `where.${key}` });
    return { kind: "exact", value: exact };
  }

  const groups: { readonly text: string; readonly prefix: boolean }[][] = [];
  const exclude: { readonly text: string; readonly prefix: boolean }[] = [];
  let pendingOr = false;
  for (const token of trimmed.split(/\s+/u)) {
    if (token === "OR") {
      pendingOr = groups.length > 0;
      continue;
    }
    const negated = token.startsWith("-") && token.length > 1;
    const body = negated ? token.slice(1) : token;
    const prefix = body.endsWith("*") && body.length > 1;
    const text = prefix ? body.slice(0, -1) : body;
    if (text === "" || text === "*") continue;
    const part = { text, prefix };
    if (negated) {
      exclude.push(part);
      pendingOr = false;
    } else if (pendingOr && groups.length > 0) {
      groups.at(-1)!.push(part);
      pendingOr = false;
    } else {
      groups.push([part]);
      pendingOr = false;
    }
  }
  if (groups.length === 0 && exclude.length === 0) {
    v2Error("INVALID_ARGUMENT", `\`where.${key}\` has no valid match terms`, { field: `where.${key}` });
  }
  return { kind: "text", groups, exclude };
}

export function parseResolveRequest(rawInput: unknown, ctx: ParseContext): ParsedResolveRequest {
  const raw = assertObjectWithKeys(rawInput, RESOLVE_KEYS, "resolve");
  const timed = raw.date !== undefined || raw.from !== undefined || raw.to !== undefined;
  const time = timed ? parseTimeWindow(raw, ctx, { anchorNowWhenUnset: false, requireBothBoundsOnRange: false }) : undefined;
  const queries = readStringArray(raw, "queries", { minItems: 1, maxItems: 10, minLength: 1, maxLength: 200 });
  if (queries !== undefined) {
    for (let i = 0; i < queries.length; i++) {
      if (queries[i]!.trim() === "") v2Error("INVALID_ARGUMENT", `\`queries[${i}]\` cannot be blank`, { field: "queries" });
    }
  }
  const rawIds = readStringArray(raw, "ids", {
    minItems: 1,
    maxItems: 10,
    pattern: RESOLVE_ID_RE,
    patternHint: "must be an entity handle (pN, cN, lN, or \"me\")",
  });
  const ids = rawIds?.map(coerceSelfHandle);
  const types = (readStringArray(raw, "types", { minItems: 1, enumSet: RESOLVE_TYPE_SET, enumValid: RESOLVE_TYPES, dedupe: true }) as ResolveType[] | undefined) ?? [...RESOLVE_TYPES];
  const limit = readInt(raw, "limit", 1, 25) ?? 10;
  const cursorRaw = readString(raw, "cursor", { minLength: 1 });
  const cursor = cursorRaw === undefined ? undefined : parseCursorToken(cursorRaw, false);

  if (queries === undefined && ids === undefined && cursor === undefined) {
    v2Error("INVALID_ARGUMENT", "`resolve` requires at least one of `queries`, `ids`, or `cursor`", {
      valid: ["queries", "ids", "cursor"],
    });
  }

  return {
    ...(queries === undefined ? {} : { queries }),
    ...(ids === undefined ? {} : { ids }),
    types,
    limit,
    ...(time === undefined ? {} : { time }),
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function parseSearchRequest(rawInput: unknown, ctx: ParseContext): ParsedSearchRequest {
  const raw = assertObjectWithKeys(rawInput, SEARCH_KEYS, "search");
  const queryRaw = readString(raw, "query", { maxLength: 500 });
  const query = queryRaw !== undefined && queryRaw.trim() !== "" ? queryRaw.trim() : undefined;
  const families = readStringArray(raw, "families", { minItems: 1, enumSet: FAMILY_SET, enumValid: FAMILIES, dedupe: true }) as V2Family[] | undefined;
  const sources = readStringArray(raw, "sources", { minItems: 1, minLength: 1, nonBlank: true, dedupe: true });
  const peopleRaw = readStringArray(raw, "people", { minItems: 1, maxItems: 10, minLength: 1, nonBlank: true });
  const people = peopleRaw?.map(coerceSelfHandle);
  const people_mode = readEnum(raw, "people_mode", PEOPLE_MODE_SET, PEOPLE_MODES) ?? "any";
  const thread = readString(raw, "thread", { pattern: THREAD_HANDLE_RE, patternHint: "must be a thread or item handle (cN, wN, or iN)" });
  const placeRaw = readString(raw, "place");
  const place = placeRaw !== undefined && placeRaw.trim() !== "" ? placeRaw.trim() : undefined;
  if (placeRaw !== undefined && place === undefined) {
    v2Error("INVALID_ARGUMENT", "`place` cannot be blank", { field: "place" });
  }
  const order = readEnum(raw, "order", SEARCH_ORDER_SET, SEARCH_ORDERS) ?? (query !== undefined ? "relevance" : "newest");
  const group_by = readEnum(raw, "group_by", SEARCH_GROUP_BY_SET, SEARCH_GROUP_BYS) ?? "thread";
  const cursorRaw = readString(raw, "cursor", { minLength: 1 });
  const cursor = cursorRaw === undefined ? undefined : parseCursorToken(cursorRaw, false);

  const notes: string[] = [];
  let limit = 20;
  let limit_clamped_from: number | undefined;
  if (raw.limit !== undefined) {
    if (typeof raw.limit !== "number" || !Number.isInteger(raw.limit) || raw.limit < 1) {
      v2Error("INVALID_ARGUMENT", "`limit` must be an integer >= 1", { field: "limit" });
    }
    if (raw.limit > 100) {
      limit = 100;
      limit_clamped_from = raw.limit;
      notes.push(`limit clamped from ${raw.limit} to 100`);
    } else {
      limit = raw.limit;
    }
  }

  const hasAnyFilter = query !== undefined
    || families !== undefined
    || sources !== undefined
    || people !== undefined
    || thread !== undefined
    || place !== undefined;

  const time = parseTimeWindow(raw, ctx, {
    anchorNowWhenUnset: !hasAnyFilter,
    requireBothBoundsOnRange: false,
  });

  return {
    ...(query === undefined ? {} : { query }),
    ...(families === undefined ? {} : { families }),
    ...(sources === undefined ? {} : { sources }),
    ...(people === undefined ? {} : { people }),
    people_mode,
    ...(thread === undefined ? {} : { thread }),
    ...(place === undefined ? {} : { place }),
    time,
    order,
    group_by,
    limit,
    ...(limit_clamped_from === undefined ? {} : { limit_clamped_from }),
    notes,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function parseCountRequest(rawInput: unknown, ctx: ParseContext): ParsedCountRequest {
  const raw = assertObjectWithKeys(rawInput, COUNT_KEYS, "count");
  const cursorRaw = readString(raw, "cursor", { minLength: 1 });
  const cursor = cursorRaw === undefined ? undefined : parseCursorToken(cursorRaw, false);
  const collection = readEnum(raw, "collection", COLLECTION_SET, COLLECTIONS);

  const limit = readInt(raw, "limit", 1, 100) ?? 50;
  const people_mode = readEnum(raw, "people_mode", PEOPLE_MODE_SET, PEOPLE_MODES) ?? "any";

  if (collection === undefined) {
    const nonSizingNonCursorKeys = Object.keys(raw).filter((k) => k !== "cursor" && !SIZING_KEYS.has(k));
    if (cursor !== undefined && nonSizingNonCursorKeys.length === 0) {
      return {
        measures: [],
        op: "count",
        people_mode,
        time: { source: "unbounded", from_ms: null, to_ms: null, to_exclusive_ms: null, anchored_now: false },
        order: "value_desc",
        limit,
        cursor,
      };
    }
    v2Error("INVALID_ARGUMENT", "`collection` is required on `count`", { field: "collection", valid: COLLECTIONS });
  }

  const entry = COLLECTION_CATALOG[collection];
  const measureSingle = readString(raw, "measure", { minLength: 1 });
  const measuresList = readStringArray(raw, "measures", { minItems: 1, maxItems: 4, minLength: 1 });
  if (measureSingle !== undefined && measuresList !== undefined) {
    v2Error("INVALID_ARGUMENT", "pass either `measure` or `measures`, not both", { field: "measures" });
  }

  const explicitOp = readEnum(raw, "op", COUNT_OP_SET, COUNT_OPS);
  const requestedMeasures = measureSingle !== undefined ? [measureSingle] : (measuresList ?? []);
  if (new Set(requestedMeasures).size !== requestedMeasures.length) {
    v2Error("INVALID_ARGUMENT", "`measures` must not contain duplicate measure names", { field: "measures" });
  }

  const validMeasureNames = Object.keys(entry.measures);
  const parsedMeasures: ParsedMeasureSpec[] = [];
  let effectiveOp: CountOp;

  if (requestedMeasures.length === 0) {
    effectiveOp = explicitOp ?? "count";
    if (effectiveOp !== "count" && effectiveOp !== "first" && effectiveOp !== "last") {
      v2Error("INVALID_ARGUMENT", `\`op: "${effectiveOp}"\` requires a \`measure\` on collection \`${collection}\``, {
        field: "op",
        valid: validMeasureNames.length > 0 ? validMeasureNames : ["count", "first", "last"],
      });
    }
  } else {
    if (explicitOp === "count") {
      v2Error("INVALID_ARGUMENT", "`op: \"count\"` cannot be combined with `measure` or `measures`; omit `measure` to count rows", { field: "op" });
    }
    for (const mName of requestedMeasures) {
      const mSpec = entry.measures[mName];
      if (mSpec === undefined) {
        v2Error(
          "INVALID_ARGUMENT",
          validMeasureNames.length === 0
            ? `collection \`${collection}\` has no numeric measures; omit \`measure\` to count rows`
            : `unknown measure \`${mName}\` on collection \`${collection}\`; valid measures: ${validMeasureNames.join(", ")}`,
          { field: measureSingle !== undefined ? "measure" : "measures", valid: validMeasureNames },
        );
      }
      const mOp: MeasureOp = explicitOp ?? mSpec.defaultOp;
      if (!mSpec.ops.includes(mOp)) {
        v2Error(
          "INVALID_ARGUMENT",
          `measure \`${collection}.${mName}\` does not support \`op: "${mOp}"\`; allowed ops: ${mSpec.ops.join(", ")}`,
          { field: "op", valid: mSpec.ops },
        );
      }
      parsedMeasures.push({ name: mName, op: mOp, spec: mSpec });
    }
    effectiveOp = explicitOp ?? parsedMeasures[0]!.op;
  }

  const min_value = readFiniteNumber(raw, "min_value");
  const max_value = readFiniteNumber(raw, "max_value");
  if ((min_value !== undefined || max_value !== undefined) && parsedMeasures.length !== 1) {
    v2Error("INVALID_ARGUMENT", "`min_value` and `max_value` require a single `measure`", { field: min_value !== undefined ? "min_value" : "max_value" });
  }
  if (min_value !== undefined && max_value !== undefined && min_value > max_value) {
    v2Error("INVALID_ARGUMENT", `\`min_value\` (${min_value}) cannot exceed \`max_value\` (${max_value})`, { field: "min_value" });
  }

  const rawGroupBy = readStringArray(raw, "group_by", { minItems: 1, maxItems: 2, minLength: 1 });
  let group_by: string[] | undefined;
  if (rawGroupBy !== undefined) {
    const normalized: string[] = [];
    for (const dim of rawGroupBy) {
      if (dim === "streak" || dim === "item") {
        if (rawGroupBy.length > 1) {
          v2Error("INVALID_ARGUMENT", `\`group_by: ["${dim}"]\` must stand alone`, { field: "group_by" });
        }
        normalized.push(dim);
        continue;
      }
      const resolvedDim = dim === "thread" ? "chat" : dim;
      if (dim === "thread" && !entry.hasThreadKey) {
        v2Error("INVALID_ARGUMENT", `\`group_by: "thread"\` is only supported on collections with key \`chat\` (messages, calls)`, { field: "group_by" });
      }
      const validDim = TIME_GROUP_SET.has(resolvedDim)
        || PLACE_GROUP_SET.has(resolvedDim)
        || resolvedDim === "person"
        || Object.hasOwn(entry.keys, resolvedDim);
      if (!validDim) {
        const allowedDims = [...Object.keys(entry.keys), ...(entry.hasThreadKey ? ["thread"] : []), "person", ...TIME_GROUP_DIMS, ...PLACE_GROUP_DIMS, "streak", "item"];
        v2Error("INVALID_ARGUMENT", `unknown \`group_by\` dimension \`${dim}\` for collection \`${collection}\``, { field: "group_by", valid: allowedDims });
      }
      if (normalized.includes(resolvedDim)) {
        v2Error("INVALID_ARGUMENT", `duplicate \`group_by\` dimension \`${dim}\``, { field: "group_by" });
      }
      normalized.push(resolvedDim);
    }
    group_by = normalized;
  }

  let where: Record<string, WhereFilter> | undefined;
  if (raw.where !== undefined) {
    if (!isPlainObject(raw.where)) v2Error("INVALID_ARGUMENT", "`where` must be an object mapping collection keys to filter strings", { field: "where" });
    const parsedWhere: Record<string, WhereFilter> = Object.create(null) as Record<string, WhereFilter>;
    const validKeys = Object.keys(entry.keys);
    for (const [k, v] of Object.entries(raw.where)) {
      if (!Object.hasOwn(entry.keys, k)) {
        v2Error("INVALID_ARGUMENT", `unknown \`where\` key \`${k}\` on collection \`${collection}\`; valid keys: ${validKeys.join(", ")}`, {
          field: `where.${k}`,
          valid: validKeys,
        });
      }
      if (typeof v !== "string") {
        v2Error("INVALID_ARGUMENT", `\`where.${k}\` must be a string`, { field: `where.${k}` });
      }
      parsedWhere[k] = parseWhereValue(k, v, entry.keys[k]!);
    }
    if (Object.keys(parsedWhere).length > 0) where = parsedWhere;
  }

  const queryRaw = readString(raw, "query");
  const query = queryRaw !== undefined && queryRaw.trim() !== "" ? queryRaw.trim() : undefined;
  const sources = readStringArray(raw, "sources", { minItems: 1, minLength: 1, nonBlank: true, dedupe: true });
  const peopleRaw = readStringArray(raw, "people", { minItems: 1, maxItems: 10, minLength: 1, nonBlank: true });
  const people = peopleRaw?.map(coerceSelfHandle);
  const thread = readString(raw, "thread", { pattern: COUNT_THREAD_HANDLE_RE, patternHint: "must be a thread or item handle (cN or iN)" });
  if (thread !== undefined && !entry.hasThreadKey) {
    v2Error("INVALID_ARGUMENT", `\`thread\` filter is only supported on collections with key \`chat\` (messages, calls)`, { field: "thread" });
  }
  const placeRaw = readString(raw, "place");
  const place = placeRaw !== undefined && placeRaw.trim() !== "" ? placeRaw.trim() : undefined;
  if (placeRaw !== undefined && place === undefined) {
    v2Error("INVALID_ARGUMENT", "`place` cannot be blank", { field: "place" });
  }

  const time = parseTimeWindow(raw, ctx, {
    anchorNowWhenUnset: false,
    requireBothBoundsOnRange: false,
  });

  const groupedSolelyByTime = group_by !== undefined && group_by.every((dim) => TIME_GROUP_SET.has(dim));
  const order = readEnum(raw, "order", COUNT_ORDER_SET, COUNT_ORDERS) ?? (groupedSolelyByTime ? "time_asc" : "value_desc");

  return {
    collection,
    measures: parsedMeasures,
    op: effectiveOp,
    ...(group_by === undefined ? {} : { group_by }),
    ...(where === undefined ? {} : { where }),
    ...(query === undefined ? {} : { query }),
    ...(sources === undefined ? {} : { sources }),
    ...(people === undefined ? {} : { people }),
    people_mode,
    ...(thread === undefined ? {} : { thread }),
    ...(place === undefined ? {} : { place }),
    time,
    ...(min_value === undefined ? {} : { min_value }),
    ...(max_value === undefined ? {} : { max_value }),
    order,
    limit,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function parseReadRequest(rawInput: unknown, ctx: ParseContext): ParsedReadRequest {
  const raw = assertObjectWithKeys(rawInput, READ_KEYS, "read");
  assertTimeExclusions(raw);
  const rawIds = readStringArray(raw, "ids", {
    minItems: 1,
    maxItems: 20,
    pattern: READ_ID_RE,
    patternHint: "must be a handle (iN, cN, wN, pN, lN, gN, or \"me\")",
  });
  const ids = rawIds?.map(coerceSelfHandle);
  const thread = readString(raw, "thread", { pattern: THREAD_HANDLE_RE, patternHint: "must be a thread or item handle (cN, wN, or iN)" });
  const arrivedRaw = readString(raw, "arrived");
  const cursorRaw = readString(raw, "cursor", { minLength: 1 });
  const cursor = cursorRaw === undefined ? undefined : parseCursorToken(cursorRaw, true);

  if (ids !== undefined) {
    for (const forbidden of READ_IDS_FORBIDDEN_KEYS) {
      if (raw[forbidden] !== undefined) {
        v2Error("INVALID_ARGUMENT", `\`ids\` cannot be combined with \`${forbidden}\` on \`read\``, { field: forbidden });
      }
    }
  }

  if (arrivedRaw !== undefined) {
    for (const key of Object.keys(raw)) {
      if (!READ_ARRIVED_ALLOWED_KEYS.has(key) && raw[key] !== undefined) {
        v2Error("INVALID_ARGUMENT", `\`arrived\` can only be combined with \`families\`, \`sources\`, \`max_chars\`, \`max_images\`, and \`cursor\`; found \`${key}\``, {
          field: key,
          valid: [...READ_ARRIVED_ALLOWED_KEYS],
        });
      }
    }
  }

  const explicitView = readEnum(raw, "view", READ_VIEW_SET, READ_VIEWS);
  const before = readInt(raw, "before", 0, 100);
  const after = readInt(raw, "after", 0, 100);
  const order = readEnum(raw, "order", READ_ORDER_SET, READ_ORDERS);
  const families = readStringArray(raw, "families", { minItems: 1, enumSet: FAMILY_SET, enumValid: FAMILIES, dedupe: true }) as V2Family[] | undefined;
  const sources = readStringArray(raw, "sources", { minItems: 1, minLength: 1, nonBlank: true, dedupe: true });
  const peopleRaw = readStringArray(raw, "people", { minItems: 1, maxItems: 10, minLength: 1, nonBlank: true });
  const people = peopleRaw?.map(coerceSelfHandle);
  const people_mode = readEnum(raw, "people_mode", PEOPLE_MODE_SET, PEOPLE_MODES) ?? "any";
  const placeRaw = readString(raw, "place");
  const place = placeRaw !== undefined && placeRaw.trim() !== "" ? placeRaw.trim() : undefined;
  if (placeRaw !== undefined && place === undefined) {
    v2Error("INVALID_ARGUMENT", "`place` cannot be blank", { field: "place" });
  }
  const include_history = readBool(raw, "include_history") ?? false;
  const max_chars = readInt(raw, "max_chars", 2000, 16000) ?? 12000;
  const max_images = readInt(raw, "max_images", 1, 6) ?? 6;

  let target: ReadTarget;
  let defaultView: ReadView;

  if (arrivedRaw !== undefined) {
    const duration_ms = parseDurationBounded(arrivedRaw, "arrived", ARRIVED_MIN_MS, ARRIVED_MAX_MS, "10m..24h (or 1d)");
    target = { kind: "arrived", duration_ms, raw: arrivedRaw };
    defaultView = "items";
  } else if (ids !== undefined) {
    target = { kind: "ids", ids };
    defaultView = "context";
  } else if (thread !== undefined) {
    const hasTime = raw.date !== undefined || raw.from !== undefined || raw.to !== undefined || raw.last !== undefined;
    const time = hasTime ? parseTimeWindow(raw, ctx, { anchorNowWhenUnset: false, requireBothBoundsOnRange: false }) : undefined;
    target = { kind: "thread", thread, ...(time === undefined ? {} : { time }) };
    defaultView = "items";
  } else if (raw.date !== undefined || raw.from !== undefined || raw.to !== undefined || raw.last !== undefined) {
    const time = parseTimeWindow(raw, ctx, { anchorNowWhenUnset: false, requireBothBoundsOnRange: true });
    target = { kind: "window", time };
    if (time.source === "date") {
      defaultView = "items";
    } else if (time.source === "last") {
      defaultView = (time.duration_ms ?? 0) <= SUMMARY_THRESHOLD_MS ? "items" : "summary";
    } else {
      const spanMs = (time.to_exclusive_ms ?? 0) - (time.from_ms ?? 0);
      defaultView = spanMs <= SUMMARY_THRESHOLD_MS ? "items" : "summary";
    }
  } else if (cursor !== undefined) {
    target = { kind: "cursor", cursor };
    defaultView = "items";
  } else {
    v2Error("INVALID_ARGUMENT", "`read` requires at least one target: `ids`, `thread`, `date`, `from` + `to`, `last`, `arrived`, or `cursor`", {
      valid: ["ids", "thread", "date", "from", "to", "last", "arrived", "cursor"],
    });
  }

  return {
    target,
    view: explicitView ?? defaultView,
    view_explicit: explicitView !== undefined,
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...(order === undefined ? {} : { order }),
    ...(families === undefined ? {} : { families }),
    ...(sources === undefined ? {} : { sources }),
    ...(people === undefined ? {} : { people }),
    people_mode,
    ...(place === undefined ? {} : { place }),
    include_history,
    max_chars,
    max_images,
    ...(cursor === undefined ? {} : { cursor }),
  };
}

export function extractRawFilter(rawBody: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rawBody).sort()) {
    if (key === "cursor" || SIZING_KEYS.has(key)) continue;
    const value = rawBody[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function normalizeHandleArray(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => (typeof item === "string" ? coerceSelfHandle(item) : item));
}

function canonicalEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, i) => canonicalEqual(item, right[i]));
  }
  if (typeof left === "object" && typeof right === "object") {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const aKeys = Object.keys(a).filter((k) => a[k] !== undefined).sort();
    const bKeys = Object.keys(b).filter((k) => b[k] !== undefined).sort();
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k, i) => k === bKeys[i] && canonicalEqual(a[k], b[k]));
  }
  return false;
}

export function validateCursorEcho(
  rawBody: Record<string, unknown>,
  savedRawFilter: Record<string, unknown>,
  kind: CursorEchoKind,
): void {
  const isMark = kind === "mark" || (typeof kind === "object" && kind.kind === "mark");
  const targetId = typeof kind === "object" && kind.kind === "ram" ? kind.targetId : undefined;

  for (const key of Object.keys(rawBody)) {
    if (key === "cursor" || SIZING_KEYS.has(key)) continue;
    const incoming = rawBody[key];
    if (incoming === undefined) continue;
    if (isMark && key === "arrived") continue;

    if (key === "ids" && targetId !== undefined) {
      const normalizedIncoming = normalizeHandleArray(incoming);
      const normalizedTarget = coerceSelfHandle(targetId);
      const normalizedSaved = normalizeHandleArray(savedRawFilter.ids);
      const matchesSingle = Array.isArray(normalizedIncoming)
        && normalizedIncoming.length === 1
        && normalizedIncoming[0] === normalizedTarget;
      const matchesOriginal = canonicalEqual(normalizedIncoming, normalizedSaved);
      if (matchesSingle || matchesOriginal) continue;
      v2Error(
        "INVALID_ARGUMENT",
        `cannot mutate \`ids\` when continuing a batched cursor; pass \`cursor\` alone, \`ids: [${JSON.stringify(normalizedTarget)}]\`, or the original batch`,
        { field: "ids" },
      );
    }

    const saved = savedRawFilter[key];
    const comparableIncoming = key === "ids" || key === "people" ? normalizeHandleArray(incoming) : incoming;
    const comparableSaved = key === "ids" || key === "people" ? normalizeHandleArray(saved) : saved;
    if (!canonicalEqual(comparableIncoming, comparableSaved)) {
      v2Error(
        "INVALID_ARGUMENT",
        `cannot change \`${key}\` when continuing with \`cursor\`: send \`cursor\` alone to continue the same read, or send the new \`${key}\` without \`cursor\` to start a new one`,
        { field: key },
      );
    }
  }
}
