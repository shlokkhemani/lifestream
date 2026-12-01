import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dayBounds, instant } from "@lifestreamprotocol/core";
import {
  ARRIVED_MAX_MS,
  ARRIVED_MIN_MS,
  COLLECTION_CATALOG,
  COLLECTION_FAMILY,
  COLLECTIONS,
  COUNT_OPS,
  COUNT_ORDERS,
  coerceSelfHandle,
  extractRawFilter,
  FAMILIES,
  isV2Error,
  LAST_MAX_MS,
  LAST_MIN_MS,
  PEOPLE_MODES,
  parseCountRequest,
  parseHandle,
  parseReadRequest,
  parseResolveRequest,
  parseSearchRequest,
  READ_ORDERS,
  READ_VIEWS,
  RESOLVE_TYPES,
  SEARCH_GROUP_BYS,
  SEARCH_ORDERS,
  serializeSchemas,
  TOOL_SCHEMAS,
  V2_ERROR_STATUS,
  V2Error,
  validateCursorEcho,
  type ParseContext,
  type V2ErrorCode,
} from "./contract.js";

const SETTINGS = { zone: "Asia/Kolkata", day_start_hour: 4 } as const;
const NOW_MS = instant("2026-11-29T18:00:00+05:30", "rfc3339").start_ms;
const CTX: ParseContext = { now_ms: NOW_MS, settings: SETTINGS };

function expectV2Error(fn: () => unknown, code: V2ErrorCode = "INVALID_ARGUMENT"): V2Error {
  try {
    fn();
  } catch (error) {
    expect(isV2Error(error)).toBe(true);
    const v2 = error as V2Error;
    expect(v2.code).toBe(code);
    expect(v2.status).toBe(V2_ERROR_STATUS[code]);
    return v2;
  }
  throw new Error(`expected V2Error(${code}) to be thrown`);
}

describe("schemas.json and catalog sync", () => {
  it("matches packages/home/v2/schemas.json byte for byte and enforces additionalProperties: false", () => {
    const onDisk = readFileSync(fileURLToPath(new URL("./schemas.json", import.meta.url)), "utf8");
    expect(onDisk).toBe(serializeSchemas());
    const parsed = JSON.parse(onDisk) as Record<string, { inputSchema: Record<string, unknown> }>;
    expect(Object.keys(parsed)).toEqual(["resolve", "search", "count", "read"]);
    for (const tool of Object.values(parsed)) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
    }
  });

  it("declares all 17 families and 13 collections with complete catalog metadata", () => {
    expect(FAMILIES).toHaveLength(17);
    expect(COLLECTIONS).toHaveLength(13);
    expect(Object.keys(COLLECTION_CATALOG)).toEqual([...COLLECTIONS]);
    expect(Object.keys(COLLECTION_FAMILY)).toEqual([...COLLECTIONS]);
    for (const name of COLLECTIONS) {
      expect(COLLECTION_FAMILY[name]).toBe(COLLECTION_CATALOG[name].family);
    }
    expect(COLLECTION_CATALOG.payments.measures.amount!.summable).toBe(true);
    expect(COLLECTION_CATALOG.payments.measures.amount!.defaultOp).toBe("sum");
    expect(COLLECTION_CATALOG.payments.measures.balance!.summable).toBe(false);
    expect(COLLECTION_CATALOG.payments.measures.balance!.defaultOp).toBe("last");
    expect(COLLECTION_CATALOG.payments.measures.balance!.ops).toEqual(["min", "max", "first", "last"]);
    expect(COLLECTION_CATALOG.days.measures.recovery!.summable).toBe(false);
    expect(COLLECTION_CATALOG.days.measures.recovery!.defaultOp).toBe("avg");
    expect(COLLECTION_CATALOG.days.measures.steps!.summable).toBe(true);
    expect(COLLECTION_CATALOG.days.measures.steps!.partitionBy).toBeUndefined();
    expect(COLLECTION_CATALOG.days.measures.asleep_min!.partitionBy).toBe("instrument");
    expect(COLLECTION_CATALOG.messages.hasThreadKey).toBe(true);
    expect(COLLECTION_CATALOG.calls.hasThreadKey).toBe(true);
    expect(COLLECTION_CATALOG.payments.hasThreadKey).toBe(false);
    expect(COLLECTION_FAMILY.social).toBe("social");
    expect(Object.keys(COLLECTION_CATALOG.social.keys)).toEqual(["act", "product"]);
    expect(COLLECTION_CATALOG.social.measures).toEqual({});
  });

  it("keeps schemas.json enum arrays synchronized with contract constants and rejects unknown keys on every tool", () => {
    const props = (tool: keyof typeof TOOL_SCHEMAS) =>
      TOOL_SCHEMAS[tool].inputSchema.properties as Record<string, { enum?: unknown; items?: { enum?: unknown } }>;

    expect(props("resolve").types?.items?.enum).toEqual([...RESOLVE_TYPES]);
    expect(props("search").families?.items?.enum).toEqual([...FAMILIES]);
    expect(props("search").people_mode?.enum).toEqual([...PEOPLE_MODES]);
    expect(props("search").order?.enum).toEqual([...SEARCH_ORDERS]);
    expect(props("search").group_by?.enum).toEqual([...SEARCH_GROUP_BYS]);
    expect(props("count").collection?.enum).toEqual([...COLLECTIONS]);
    expect(props("count").op?.enum).toEqual([...COUNT_OPS]);
    expect(props("count").people_mode?.enum).toEqual([...PEOPLE_MODES]);
    expect(props("count").order?.enum).toEqual([...COUNT_ORDERS]);
    expect(props("read").view?.enum).toEqual([...READ_VIEWS]);
    expect(props("read").order?.enum).toEqual([...READ_ORDERS]);
    expect(props("read").families?.items?.enum).toEqual([...FAMILIES]);
    expect(props("read").people_mode?.enum).toEqual([...PEOPLE_MODES]);

    expectV2Error(() => parseResolveRequest({ queries: ["Person A"], bogus: true }, CTX));
    expectV2Error(() => parseSearchRequest({ query: "hello", bogus: true }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", bogus: true }, CTX));
    expectV2Error(() => parseReadRequest({ date: "2026-11-20", bogus: true }, CTX));
  });

  it("maps every V2Error code to its exact HTTP status", () => {
    const expected: Record<V2ErrorCode, number> = {
      INVALID_ARGUMENT: 422,
      AMBIGUOUS_ENTITY: 422,
      ENTITY_NOT_FOUND: 404,
      CURSOR_EXPIRED: 409,
      SCAN_LIMIT_REACHED: 422,
      QUERY_WITHHELD: 422,
      OUTSIDE_ACCESS: 403,
      INDEX_BUILDING: 503,
      NOT_NOW: 503,
    };
    for (const [code, status] of Object.entries(expected)) {
      const err = new V2Error(code as V2ErrorCode, "msg");
      expect(err.status).toBe(status);
      expect(err.toJSON()).toMatchObject({ code, message: "msg" });
      if (status === 503) expect(err.retryAfter).toBe(5);
    }
  });
});

describe("handles and resolve parsing", () => {
  it("coerces self aliases and parses valid handles while rejecting malformed ones", () => {
    expect(coerceSelfHandle("me")).toBe("p0");
    expect(coerceSelfHandle("self")).toBe("p0");
    expect(coerceSelfHandle("myself")).toBe("p0");
    expect(parseHandle("me")).toEqual({ kind: "person", id: "p0", num: 0 });
    expect(parseHandle("g0")).toEqual({ kind: "group", id: "g0", num: 0 });
    expect(parseHandle("c42")).toEqual({ kind: "thread", id: "c42", num: 42 });
    expect(parseHandle("w5")).toEqual({ kind: "screen", id: "w5", num: 5 });
    expect(parseHandle("i0")).toBeNull();
    expect(parseHandle("p01")).toBeNull();
    expect(parseHandle("r1")).toBeNull();
  });

  it("validates resolve inputs and rejects unknown keys or empty requests", () => {
    expectV2Error(() => parseResolveRequest({}, CTX));
    expectV2Error(() => parseResolveRequest({ queries: ["Person A"], unknown: 1 }, CTX));
    expectV2Error(() => parseResolveRequest({ queries: ["   "] }, CTX));
    expectV2Error(() => parseResolveRequest({ ids: ["i12"] }, CTX));
    expectV2Error(() => parseResolveRequest({ cursor: "mark_abc" }, CTX));

    const parsed = parseResolveRequest({ queries: ["Person A", "Office"], ids: ["me", "c4"], limit: 5 }, CTX);
    expect(parsed.queries).toEqual(["Person A", "Office"]);
    expect(parsed.ids).toEqual(["p0", "c4"]);
    expect(parsed.types).toEqual(["person", "thread", "place"]);
    expect(parsed.limit).toBe(5);
    expect(parsed.time).toBeUndefined();

    expect(parseResolveRequest({ queries: ["Person A"], date: "2026-11-13" }, CTX).time).toMatchObject({ source: "date", from_day: "2026-11-13", to_day: "2026-11-13" });
    expect(parseResolveRequest({ queries: ["Person A"], from: "2026-11-01", to: "2026-11-30" }, CTX).time).toMatchObject({ source: "range", from_day: "2026-11-01", to_day: "2026-11-30" });
    expectV2Error(() => parseResolveRequest({ queries: ["Person A"], date: "2026-11-13", from: "2026-11-01" }, CTX));
    expectV2Error(() => parseResolveRequest({ queries: ["Person A"], last: "2h" }, CTX));
  });
});

describe("time windows, mutual exclusions, and search parsing", () => {
  it("enforces mutual exclusions between date, from, to, last, and arrived", () => {
    expectV2Error(() => parseSearchRequest({ date: "2026-11-20", from: "2026-11-19" }, CTX));
    expectV2Error(() => parseSearchRequest({ date: "2026-11-20", to: "2026-11-21" }, CTX));
    expectV2Error(() => parseSearchRequest({ date: "2026-11-20", last: "2h" }, CTX));
    expectV2Error(() => parseSearchRequest({ from: "2026-11-19", last: "2h" }, CTX));
    expectV2Error(() => parseSearchRequest({ to: "2026-11-21", last: "2h" }, CTX));
    expectV2Error(() => parseReadRequest({ date: "2026-11-20", arrived: "1h" }, CTX));
    expectV2Error(() => parseReadRequest({ last: "2h", arrived: "1h" }, CTX));
    expectV2Error(() => parseReadRequest({ from: "2026-11-20", arrived: "1h" }, CTX));
    const both = expectV2Error(() => parseReadRequest({ date: "2026-11-13", from: "2026-11-01" }, CTX));
    expect(both.message).toBe("`date` cannot be combined with `from`, `to`, `last`, or `arrived`: send `date` alone for one day, or `from` and `to` without `date` for a span");
    expect(both.details.example).toBe('from: "2026-11-01", to: "2026-11-30"');
    expect(expectV2Error(() => parseReadRequest({ last: "2h", from: "2026-11-20" }, CTX)).message).toContain(": send `last` alone");
    expect(expectV2Error(() => parseReadRequest({ arrived: "1h", to: "2026-11-20" }, CTX)).message).toContain(": send `arrived` alone");
  });

  it("parses date, civil-day ranges with inclusive end-of-day, ISO timestamps, and now", () => {
    const byDate = parseSearchRequest({ date: "2026-11-20" }, CTX);
    const bounds20 = dayBounds("2026-11-20", SETTINGS);
    expect(byDate.time.source).toBe("date");
    expect(byDate.time.from_ms).toBe(bounds20.start_ms);
    expect(byDate.time.to_ms).toBe(bounds20.end_ms - 1);
    expect(byDate.time.to_exclusive_ms).toBe(bounds20.end_ms);

    const openFuture = parseSearchRequest({ from: "2026-11-20" }, CTX);
    expect(openFuture.time.from_ms).toBe(bounds20.start_ms);
    expect(openFuture.time.to_ms).toBeNull();
    expect(openFuture.time.anchored_now).toBe(false);

    const openPast = parseSearchRequest({ to: "2026-11-20" }, CTX);
    expect(openPast.time.from_ms).toBeNull();
    expect(openPast.time.to_ms).toBe(bounds20.end_ms - 1);

    const toNow = parseSearchRequest({ from: "2026-11-20T10:00", to: "now" }, CTX);
    const localStart = instant("2026-11-20T10:00", "local", { zone: SETTINGS.zone }).start_ms;
    expect(toNow.time.from_ms).toBe(localStart);
    expect(toNow.time.to_ms).toBe(NOW_MS);
    expect(toNow.time.anchored_now).toBe(true);

    const withOffset = parseSearchRequest({ from: "2026-11-20T10:00:00Z", to: "2026-11-20T15:30:00+05:30" }, CTX);
    expect(withOffset.time.from_ms).toBe(withOffset.time.to_ms);

    expectV2Error(() => parseSearchRequest({ from: "2026-11-21", to: "2026-11-20" }, CTX));
    expectV2Error(() => parseSearchRequest({ date: "2026-02-29" }, CTX));
    expectV2Error(() => parseSearchRequest({ from: "2026-11-20T25:00" }, CTX));
  });

  it("anchors filterless search at now and leaves filtered search unbounded", () => {
    const empty = parseSearchRequest({}, CTX);
    expect(empty.time.source).toBe("through_now");
    expect(empty.time.from_ms).toBeNull();
    expect(empty.time.to_ms).toBe(NOW_MS);
    expect(empty.time.anchored_now).toBe(true);
    expect(empty.order).toBe("newest");

    const orderOnly = parseSearchRequest({ order: "oldest", limit: 10 }, CTX);
    expect(orderOnly.time.anchored_now).toBe(true);
    expect(orderOnly.time.to_ms).toBe(NOW_MS);

    const withQuery = parseSearchRequest({ query: "flight" }, CTX);
    expect(withQuery.time.source).toBe("unbounded");
    expect(withQuery.time.from_ms).toBeNull();
    expect(withQuery.time.to_ms).toBeNull();
    expect(withQuery.time.anchored_now).toBe(false);
    expect(withQuery.order).toBe("relevance");

    const withFamily = parseSearchRequest({ families: ["calendar"] }, CTX);
    expect(withFamily.time.source).toBe("unbounded");
    expect(withFamily.time.anchored_now).toBe(false);
  });

  it("clamps search limit > 100 to 100 with a clamp note and validates last bounds", () => {
    const clamped = parseSearchRequest({ query: "invoice", limit: 250 }, CTX);
    expect(clamped.limit).toBe(100);
    expect(clamped.limit_clamped_from).toBe(250);
    expect(clamped.notes).toEqual(["limit clamped from 250 to 100"]);

    const exact = parseSearchRequest({ query: "invoice", limit: 100 }, CTX);
    expect(exact.limit).toBe(100);
    expect(exact.limit_clamped_from).toBeUndefined();
    expect(exact.notes).toEqual([]);

    expectV2Error(() => parseSearchRequest({ limit: 0 }, CTX));
    expectV2Error(() => parseSearchRequest({ limit: 1.5 }, CTX));

    const minLast = parseSearchRequest({ last: "5m" }, CTX);
    expect(minLast.time.duration_ms).toBe(LAST_MIN_MS);
    const maxLast = parseSearchRequest({ last: "7d" }, CTX);
    expect(maxLast.time.duration_ms).toBe(LAST_MAX_MS);
    expectV2Error(() => parseSearchRequest({ last: "4m" }, CTX));
    expectV2Error(() => parseSearchRequest({ last: "8d" }, CTX));
    expectV2Error(() => parseSearchRequest({ last: "300s" }, CTX));
  });
});

describe("count validation: measures, ops, group_by, and where", () => {
  it("enforces closed-set enum vs open-text where rules", () => {
    const payments = parseCountRequest({
      collection: "payments",
      where: { direction: "debit", payee: "uber OR ola -eats" },
    }, CTX);
    expect(payments.where?.direction).toEqual({ kind: "enum", include: ["debit"], exclude: [] });
    expect(payments.where?.payee).toEqual({
      kind: "text",
      groups: [[{ text: "uber", prefix: false }, { text: "ola", prefix: false }]],
      exclude: [{ text: "eats", prefix: false }],
    });

    const events = parseCountRequest({
      collection: "events",
      where: { response: "ACCEPTED OR NEEDS-ACTION", status: "-CANCELLED", title: "=Q4 Review" },
    }, CTX);
    expect(events.where?.response).toEqual({ kind: "enum", include: ["ACCEPTED", "NEEDS-ACTION"], exclude: [] });
    expect(events.where?.status).toEqual({ kind: "enum", include: [], exclude: ["CANCELLED"] });
    expect(events.where?.title).toEqual({ kind: "exact", value: "Q4 Review" });

    const prefix = parseCountRequest({
      collection: "payments",
      where: { payee: "star*" },
    }, CTX);
    expect(prefix.where?.payee).toEqual({
      kind: "text",
      groups: [[{ text: "star", prefix: true }]],
      exclude: [],
    });

    expectV2Error(() => parseCountRequest({ collection: "payments", where: { direction: "outbound" } }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", where: { direction: "deb*" } }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", where: { direction: "debit credit" } }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", where: { unknown_key: "x" } }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", where: { payee: "   " } }, CTX));

    const likes = parseCountRequest({ collection: "social", where: { act: "like", product: "instagram" } }, CTX);
    expect(likes.where?.act).toEqual({ kind: "enum", include: ["like"], exclude: [] });
    expect(likes.where?.product).toEqual({ kind: "text", groups: [[{ text: "instagram", prefix: false }]], exclude: [] });
    expectV2Error(() => parseCountRequest({ collection: "social", where: { act: "bookmark" } }, CTX));
    expect(parseSearchRequest({ query: "sourdough", families: ["social"] }, CTX).families).toEqual(["social"]);
  });

  it("enforces measure summability, default ops, multi-measure, group_by aliases, and thread rules", () => {
    const amount = parseCountRequest({ collection: "payments", measure: "amount" }, CTX);
    expect(amount.op).toBe("sum");
    expect(amount.measures[0]!.op).toBe("sum");

    const balance = parseCountRequest({ collection: "payments", measure: "balance" }, CTX);
    expect(balance.op).toBe("last");
    expectV2Error(() => parseCountRequest({ collection: "payments", measure: "balance", op: "avg" }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", measure: "balance", op: "sum" }, CTX));

    const recovery = parseCountRequest({ collection: "days", measure: "recovery" }, CTX);
    expect(recovery.op).toBe("avg");
    expectV2Error(() => parseCountRequest({ collection: "days", measure: "recovery", op: "sum" }, CTX));

    const multi = parseCountRequest({ collection: "days", measures: ["asleep_min", "recovery", "hrv_ms"] }, CTX);
    expect(multi.measures.map((m) => [m.name, m.op])).toEqual([
      ["asleep_min", "sum"],
      ["recovery", "avg"],
      ["hrv_ms", "avg"],
    ]);

    expectV2Error(() => parseCountRequest({ collection: "days", measure: "steps", measures: ["recovery"] }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "messages", measure: "minutes" }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", op: "sum" }, CTX));
    expect(parseCountRequest({ collection: "payments", op: "last" }, CTX).op).toBe("last");

    const threadGroup = parseCountRequest({ collection: "messages", group_by: ["thread"], thread: "c4" }, CTX);
    expect(threadGroup.group_by).toEqual(["chat"]);
    expectV2Error(() => parseCountRequest({ collection: "payments", group_by: ["thread"] }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", thread: "c4" }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "messages", group_by: ["streak", "day"] }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "messages", group_by: ["item", "day"] }, CTX));

    const byTime = parseCountRequest({ collection: "payments", group_by: ["month"] }, CTX);
    expect(byTime.order).toBe("time_asc");

    expectV2Error(() => parseCountRequest({ collection: "payments", min_value: 10 }, CTX));
    expectV2Error(() => parseCountRequest({ collection: "payments", measure: "amount", min_value: 50, max_value: 10 }, CTX));

    const cursorOnly = parseCountRequest({ cursor: "cur_9", limit: 25 }, CTX);
    expect(cursorOnly.collection).toBeUndefined();
    expect(cursorOnly.cursor).toEqual({ kind: "ram", raw: "cur_9" });
    expect(cursorOnly.limit).toBe(25);
  });
});

describe("read validation: single-day guard, arrived, ids, and default views", () => {
  it("enforces the read single-day guard unless thread is set", () => {
    const bareTo = expectV2Error(() => parseReadRequest({ to: "2026-11-20" }, CTX));
    expect(bareTo.message).toContain("Pass date: \"YYYY-MM-DD\"");

    const bareFromDay = expectV2Error(() => parseReadRequest({ from: "2026-11-20" }, CTX));
    expect(bareFromDay.message).toContain("Pass date: \"YYYY-MM-DD\"");

    const bareFromTs = expectV2Error(() => parseReadRequest({ from: "2026-11-20T10:00" }, CTX));
    expect(bareFromTs.message).toContain("Pass date: \"YYYY-MM-DD\"");

    const withThreadFrom = parseReadRequest({ thread: "c4", from: "2026-11-20" }, CTX);
    expect(withThreadFrom.target.kind).toBe("thread");

    const withThreadTo = parseReadRequest({ thread: "w5", to: "2026-11-20" }, CTX);
    expect(withThreadTo.target.kind).toBe("thread");

    const singleDay = parseReadRequest({ date: "2026-11-20" }, CTX);
    expect(singleDay.target.kind).toBe("window");
    expect(singleDay.view).toBe("items");
  });

  it("enforces ids and arrived companion restrictions and arrived duration bounds", () => {
    expectV2Error(() => parseReadRequest({}, CTX));
    expectV2Error(() => parseReadRequest({ ids: ["i12"], thread: "c4" }, CTX));
    expectV2Error(() => parseReadRequest({ ids: ["i12"], date: "2026-11-20" }, CTX));
    expectV2Error(() => parseReadRequest({ ids: ["i12"], families: ["messages"] }, CTX));
    expectV2Error(() => parseReadRequest({ ids: ["i12"], place: "Office" }, CTX));

    expectV2Error(() => parseReadRequest({ arrived: "2h", view: "summary" }, CTX));
    expectV2Error(() => parseReadRequest({ arrived: "2h", people: ["p1"] }, CTX));
    expectV2Error(() => parseReadRequest({ arrived: "2h", thread: "c4" }, CTX));
    expectV2Error(() => parseReadRequest({ arrived: "9m" }, CTX));
    expectV2Error(() => parseReadRequest({ arrived: "25h" }, CTX));
    expectV2Error(() => parseReadRequest({ arrived: "2d" }, CTX));

    const minArrived = parseReadRequest({ arrived: "10m", families: ["messages"], sources: ["whatsapp"], max_chars: 8000, max_images: 2 }, CTX);
    expect(minArrived.target).toEqual({ kind: "arrived", duration_ms: ARRIVED_MIN_MS, raw: "10m" });
    const oneDayArrived = parseReadRequest({ arrived: "1d", cursor: "mark_abc123" }, CTX);
    expect(oneDayArrived.target).toEqual({ kind: "arrived", duration_ms: ARRIVED_MAX_MS, raw: "1d" });
    expect(oneDayArrived.cursor).toEqual({ kind: "mark", raw: "mark_abc123" });
  });

  it("selects default view based on target and 48h span threshold", () => {
    expect(parseReadRequest({ ids: ["i12"] }, CTX).view).toBe("context");
    expect(parseReadRequest({ ids: ["i12"], view: "full" }, CTX).view_explicit).toBe(true);
    expect(parseReadRequest({ last: "48h" }, CTX).view).toBe("items");
    expect(parseReadRequest({ last: "49h" }, CTX).view).toBe("summary");
    expect(parseReadRequest({ from: "2026-11-18", to: "2026-11-19" }, CTX).view).toBe("items");
    expect(parseReadRequest({ from: "2026-11-18", to: "2026-11-20" }, CTX).view).toBe("summary");
  });
});

describe("validateCursorEcho raw-key enforcement", () => {
  it("allows cursor alone, omitted defaulted keys, and sizing knob changes", () => {
    const saved = extractRawFilter({
      ids: ["i12"],
      view: "full",
      include_history: true,
      max_chars: 12000,
    });
    expect(saved).toEqual({ ids: ["i12"], view: "full", include_history: true });

    expect(() => validateCursorEcho({ cursor: "cur_1" }, saved, "ram")).not.toThrow();
    expect(() => validateCursorEcho({ cursor: "cur_1", max_chars: 8000, max_images: 2, limit: 50 }, saved, "ram")).not.toThrow();
    expect(() => validateCursorEcho({ cursor: "cur_1", ids: ["i12"], view: "full" }, saved, "ram")).not.toThrow();

    expectV2Error(() => validateCursorEcho({ cursor: "cur_1", include_history: false }, saved, "ram"));
    expectV2Error(() => validateCursorEcho({ cursor: "cur_1", families: ["mail"] }, saved, "ram"));
    expect(expectV2Error(() => validateCursorEcho({ cursor: "cur_1", view: "items" }, saved, "ram")).message)
      .toBe("cannot change `view` when continuing with `cursor`: send `cursor` alone to continue the same read, or send the new `view` without `cursor` to start a new one");
  });

  it("ignores echoed arrived on mark_ cursors while rejecting mutated filters", () => {
    const saved = extractRawFilter({ arrived: "24h", families: ["messages"] });
    expect(() => validateCursorEcho({ cursor: "mark_tok", arrived: "1h" }, saved, "mark")).not.toThrow();
    expect(() => validateCursorEcho({ cursor: "mark_tok", arrived: "24h", families: ["messages"], max_chars: 4000 }, saved, "mark")).not.toThrow();
    expectV2Error(() => validateCursorEcho({ cursor: "mark_tok", families: ["mail"] }, saved, "mark"));
  });

  it("handles batched ids continuations: cursor alone, single target, or full original batch", () => {
    const saved = extractRawFilter({ ids: ["i10", "i20", "i30"], view: "full" });
    const kind = { kind: "ram", targetId: "i20" } as const;

    expect(() => validateCursorEcho({ cursor: "cur_7" }, saved, kind)).not.toThrow();
    expect(() => validateCursorEcho({ cursor: "cur_7", ids: ["i20"] }, saved, kind)).not.toThrow();
    expect(() => validateCursorEcho({ cursor: "cur_7", ids: ["i10", "i20", "i30"] }, saved, kind)).not.toThrow();

    expectV2Error(() => validateCursorEcho({ cursor: "cur_7", ids: ["i10"] }, saved, kind));
    expectV2Error(() => validateCursorEcho({ cursor: "cur_7", ids: ["i10", "i20"] }, saved, kind));
    expectV2Error(() => validateCursorEcho({ cursor: "cur_7", ids: ["i99"] }, saved, kind));
  });
});

describe("TOOL_SCHEMAS static shape invariants", () => {
  it("omits top-level count required for cursor-only calls and keeps all descriptions non-empty", () => {
    expect(TOOL_SCHEMAS.count.inputSchema.required).toBeUndefined();
    for (const def of Object.values(TOOL_SCHEMAS)) {
      expect(def.description.length).toBeGreaterThan(20);
    }
  });
});
