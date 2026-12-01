import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openHomeFolder, type DaySettings, type HomeFolder, type RecordRef } from "@lifestreamprotocol/core";
import type { DayFileFact } from "@lifestreamprotocol/families";
import { nearest, sliceAndNormalize, VectorScan, vectorFileOf, sketchFileOf } from "../screen-vectors.js";
import { rowBytesOf, sketchRowBytesOf } from "../screen-scan-wasm.js";
import type { IndexedDay } from "../search-index.js";
import { assertPoint, assertWalk, Work } from "../work.js";
import {
  allocateShardBudgets,
  buildingV2FileOf,
  BURST_GAP_MS,
  BURST_MAX_ITEMS,
  chunkDocument,
  factFtsTableName,
  factSortKey,
  familyTagV2,
  groupBurstItems,
  handleTagV2,
  INDEX_V2_VECTOR_DIM,
  IndexV2,
  isBulkMail,
  MAX_BURST_SPAN_MS,
  minorBound,
  minorUnitsBigInt,
  RECORD_INDEX_V2,
  SCAN_BUDGET,
  searchV2FileOf,
  threadTagV2,
  unitFtsTableName,
  vectorConfigOf,
  vectorsV2DirOf,
  type BurstItemInput,
  type RecordEntryV2,
} from "./index-db.js";
import { compileFtsQuery, SKELETON_FREQ_SQL, SKELETON_LOOKUP_SQL } from "./tokens.js";

const CLOCK_UTC: DaySettings = { zone: "UTC", day_start_hour: 0 };
const CLOCK_KOLKATA: DaySettings = { zone: "Asia/Kolkata", day_start_hour: 4 };
const MODEL = "embeddinggemma-2-q8-384";
const ALL = () => true;

let scratch: string;
let folder: HomeFolder;
let dbFile: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lifestream-index-v2-"));
  mkdirSync(join(scratch, "days"), { recursive: true });
  folder = openHomeFolder(scratch);
  dbFile = join(scratch, "machine", "search", "home-1", "index-v2.db");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function openFresh(opts?: { clock?: DaySettings; meaning?: false | string }): IndexV2 {
  const index = IndexV2.write(folder, dbFile, ALL, 0, {
    clock: opts?.clock ?? CLOCK_UTC,
    meaning: opts?.meaning ?? false,
  });
  index.finish();
  return IndexV2.write(folder, dbFile, ALL, 0, {
    clock: opts?.clock ?? CLOCK_UTC,
    meaning: opts?.meaning ?? false,
  });
}

function makeVector(seed: number, dim = 512): Float32Array {
  const out = new Float32Array(dim);
  let state = seed >>> 0;
  let sum = 0;
  for (let i = 0; i < dim; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const v = state / 2 ** 32 - 0.5;
    out[i] = v;
    sum += v * v;
  }
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < dim; i++) out[i] = out[i]! * inv;
  return out;
}

function readRawBytes(path: string): Buffer {
  return existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
}

describe("day-bounded burst grouping, speaker-only zhh and closed-burst vector queue", () => {
  it("groups consecutive turns within 5m, <=10 items, <=2000 chars, <=30m span, and splits at civil day boundary", () => {
    const base = Date.parse("2026-11-18T10:00:00Z");
    const items: BurstItemInput[] = [
      { family: "messages", source: "whatsapp:+15550000001:mac", threadKey: "chat-1", start_ms: base, text: "hello", sender: ["phone:+15550000002"], who: ["phone:+15550000002", "phone:+15550000001"] },
      { family: "messages", source: "whatsapp:+15550000001:mac", threadKey: "chat-1", start_ms: base + 2 * 60_000, text: "still here", sender: ["phone:+15550000001"], who: ["phone:+15550000002", "phone:+15550000001"] },
      { family: "messages", source: "whatsapp:+15550000001:mac", threadKey: "chat-1", start_ms: base + 2 * 60_000 + BURST_GAP_MS + 1, text: "after gap", sender: ["phone:+15550000002"], who: ["phone:+15550000002", "phone:+15550000001"] },
    ];
    const bursts = groupBurstItems(items, CLOCK_UTC, base + 8 * 60_000);
    expect(bursts).toHaveLength(2);
    expect(bursts[0]!.items).toHaveLength(2);
    expect(bursts[0]!.closed).toBe(true);
    expect(bursts[1]!.items).toHaveLength(1);
    expect(bursts[1]!.closed).toBe(false);

    const elevenItems: BurstItemInput[] = Array.from({ length: BURST_MAX_ITEMS + 1 }, (_, i) => ({
      family: "messages",
      source: "whatsapp:+15550000001:mac",
      threadKey: "chat-cap",
      start_ms: base + i * 10_000,
      text: `msg-${i}`,
    }));
    const capped = groupBurstItems(elevenItems, CLOCK_UTC, base + 120_000);
    expect(capped).toHaveLength(2);
    expect(capped[0]!.items).toHaveLength(BURST_MAX_ITEMS);
    expect(capped[0]!.closed).toBe(true);
    expect(capped[1]!.items).toHaveLength(1);

    const longSpanItems: BurstItemInput[] = Array.from({ length: 8 }, (_, i) => ({
      family: "messages",
      source: "whatsapp:+15550000001:mac",
      threadKey: "chat-span",
      start_ms: base + i * 5 * 60_000,
      text: `step-${i}`,
    }));
    const spanned = groupBurstItems(longSpanItems, CLOCK_UTC, base + 36 * 60_000);
    expect(spanned.length).toBeGreaterThanOrEqual(2);
    expect(spanned[0]!.end_ms - spanned[0]!.start_ms).toBeLessThanOrEqual(MAX_BURST_SPAN_MS);

    const charSplitItems: BurstItemInput[] = [
      { family: "ai", source: "chatgpt:user-a:mac", threadKey: "ai-1", start_ms: base, text: "a".repeat(1200) },
      { family: "ai", source: "chatgpt:user-a:mac", threadKey: "ai-1", start_ms: base + 10_000, text: "b".repeat(1200) },
    ];
    const charBursts = groupBurstItems(charSplitItems, CLOCK_UTC, base + 20_000);
    expect(charBursts).toHaveLength(2);
    expect(charBursts[0]!.closed).toBe(true);

    const beforeDayBoundary = Date.parse("2026-11-18T22:28:00Z");
    const afterDayBoundary = Date.parse("2026-11-18T22:31:00Z");
    const crossDay = groupBurstItems([
      { family: "messages", source: "whatsapp:+15550000001:mac", threadKey: "chat-day", start_ms: beforeDayBoundary, text: "03:58 IST" },
      { family: "messages", source: "whatsapp:+15550000001:mac", threadKey: "chat-day", start_ms: afterDayBoundary, text: "04:01 IST" },
    ], CLOCK_KOLKATA, afterDayBoundary + 1000);
    expect(crossDay).toHaveLength(2);
    expect(crossDay[0]!.day).toBe("2026-11-18");
    expect(crossDay[0]!.closed).toBe(true);
    expect(crossDay[1]!.day).toBe("2026-11-19");
  });

  it("tags speaker-only zhh on group chats, both participants on 1:1, never zll, and queues only closed bursts for vectors", () => {
    const index = openFresh({ meaning: MODEL });
    try {
      const t0 = Date.parse("2026-11-18T14:00:00Z");
      const [groupSlot] = index.putBurstItems([
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "group-launch",
          isGroup: true,
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "g1" },
          version: "v1",
          start_ms: t0,
          sender: ["phone:+15550000012"],
          who: ["phone:+15550000012", "phone:+15550000088", "phone:+15550000099"],
          text: "Ship checklist ready",
        },
      ], t0 + 60_000);

      const [dmSlot] = index.putBurstItems([
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "dm-alex",
          isGroup: false,
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "d1" },
          version: "v1",
          start_ms: t0,
          sender: ["phone:+15550000012"],
          who: ["phone:+15550000012", "phone:+15550000001"],
          text: "Confirmed dinner",
        },
      ], t0 + 60_000);

      expect(index.queueLength()).toBe(0);

      index.snapshot((read) => {
        const work = new Work(100);
        const groupUnit = read.pointUnit(groupSlot!, work)!;
        const dmUnit = read.pointUnit(dmSlot!, work)!;

        expect(groupUnit.closed).toBe(0);
        expect(groupUnit.tags).toContain(handleTagV2("phone:+15550000012"));
        expect(groupUnit.tags).not.toContain(handleTagV2("phone:+15550000088"));
        expect(groupUnit.tags).not.toContain(handleTagV2("phone:+15550000099"));
        expect(groupUnit.tags).not.toContain("zll");
        expect(groupUnit.tags).toContain(familyTagV2("messages"));
        expect(groupUnit.tags).toContain(threadTagV2("group-launch"));

        expect(dmUnit.tags).toContain(handleTagV2("phone:+15550000012"));
        expect(dmUnit.tags).toContain(handleTagV2("phone:+15550000001"));

        const td = read.walkThreadDays("group-launch", { limit: 10 }, work);
        expect(td.rows).toHaveLength(1);
        expect(td.rows[0]!.item_count).toBe(1);
      });

      expect(index.closeBursts(t0 + BURST_GAP_MS + 1000)).toBe(2);
      expect(index.queueLength()).toBe(2);
    } finally {
      index.close();
    }
  });
});

describe("standalone units, chunking, mail bulk, code variants, calendar dedup and sparse unit_items", () => {
  it("chunks >2400 char documents with paragraph overlap, detects bulk mail, indexes code variants, and keeps unit_items sparse", () => {
    const paragraphs = Array.from({ length: 12 }, (_, i) => `Paragraph ${i}: ${"alpha beta gamma delta ".repeat(14)}end-${i}.`);
    const longDoc = paragraphs.join("\n\n");
    expect(longDoc.length).toBeGreaterThan(2400);
    const chunks = chunkDocument(longDoc);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[1]!.slice(0, 220)).toContain("end-");

    expect(isBulkMail({ headers: { "List-Unsubscribe": "<https://example.com/unsub>" } })).toBe(true);
    expect(isBulkMail({ mailTag: { from: "machine", kind: "newsletter" } })).toBe(true);
    expect(isBulkMail({ text: "BEGIN:VEVENT\nSUMMARY:Standup\nEND:VEVENT" })).toBe(true);
    expect(isBulkMail({ text: "Hey Alex, lunch at 1pm?" })).toBe(false);

    const index = openFresh();
    try {
      const t0 = Date.parse("2026-11-18T13:58:00Z");
      const noteRecord: RecordRef = { source: "apple-notes:acct-a:mac", kind: "note", key: "long-1" };
      const mailRecord: RecordRef = { source: "gmail:person-a@example.com:mac", kind: "mailmsg", key: "m-flight" };
      const calRec1: RecordRef = { source: "gcal:person-a@example.com:mac", kind: "event", key: "ev-1" };
      const calRec2: RecordRef = { source: "gcal:person-a@example.com:iphone", kind: "event", key: "ev-1" };

      const puts: RecordEntryV2[] = [
        { record: noteRecord, family: "notes", version: "v1", start_ms: t0, end_ms: t0, title: "Architecture Doc", text: longDoc, who: [], link: null },
        {
          record: mailRecord,
          family: "mail",
          version: "v1",
          start_ms: t0 + 1000,
          end_ms: t0 + 1000,
          title: "Booking Confirmation 6E-402",
          text: "PNR K8M2PQ departing at 10am.",
          who: ["bookings@airline.example"],
          link: null,
          headers: { "List-Unsubscribe": "<mailto:unsub@airline.example>" },
        },
        { record: calRec1, family: "calendar", version: "v1", start_ms: t0 + 2000, end_ms: t0 + 3602000, title: "Q4 Sync", text: "Room 4", who: [], link: null },
        { record: calRec2, family: "calendar", version: "v1", start_ms: t0 + 2000, end_ms: t0 + 3602000, title: "Q4 Sync", text: "Room 4", who: [], link: null },
      ];
      index.records(puts, [], { position: { seq: 4, statement: "s4", reread: 0 } }, true);

      const dayDoc: IndexedDay = {
        inputs: "sha256:day1",
        mtime_us: 100,
        atoms: [
          { n: 1, family: "voice", unit: "voice/1", item: "voice-item-1", start_ms: t0 + 5000, end_ms: t0 + 25000, text: "Remember to pack adapter" },
          { n: 2, family: "callaudio", unit: "callaudio/1", item: "call-item-1", chat: "call-alex", start_ms: t0 + 30000, end_ms: t0 + 90000, text: "Discussed Q4 launch timeline", sender: ["phone:+15550000012"] },
          { n: 3, family: "messages", unit: "msg/1", item: "msg-item-1", chat: "dm-alex", start_ms: t0 + 40000, end_ms: t0 + 40000, text: "Pinged on chat", sender: ["phone:+15550000012"] },
        ],
      };
      index.day("2026-11-18", dayDoc, t0 + 600_000);

      index.snapshot((read) => {
        const work = new Work(1000);
        const noteLinks = read.lookupRecord(noteRecord, work);
        expect(noteLinks.length).toBe(chunks.length);

        const calLinks1 = read.lookupRecord(calRec1, work);
        const calLinks2 = read.lookupRecord(calRec2, work);
        expect(calLinks1).toHaveLength(1);
        expect(calLinks2).toHaveLength(1);
        expect(calLinks1[0]!.slot).toBe(calLinks2[0]!.slot);

        const qFused = compileFtsQuery("6e402").match!;
        const qSplit = compileFtsQuery("6E 402").match!;
        const hitsFused = read.scanUnits({ match: qFused }, work);
        const hitsSplit = read.scanUnits({ match: qSplit }, work);
        expect(hitsFused.hits).toHaveLength(1);
        expect(hitsSplit.hits).toHaveLength(1);
        expect(hitsFused.hits[0]!.unit.bulk).toBe(1);

        expect(read.lookupToldItem("voice", "voice-item-1", work)).toHaveLength(1);
        expect(read.lookupToldItem("callaudio", "call-item-1", work)).toHaveLength(1);
        expect(read.lookupToldItem("messages", "msg-item-1", work)).toHaveLength(0);
      });

      const against = { store: "marks-1", model: "det-1" };
      const beforeMarks = index.markCounts(against);
      expect(beforeMarks.entries).toBeGreaterThan(0);
      expect(beforeMarks.unmarked).toBe(beforeMarks.entries);
      const batch = index.unmarked(against, 2);
      expect(batch.length).toBe(2);
      index.marked(batch);
      const afterMarks = index.markCounts(against);
      expect(afterMarks.unmarked).toBe(beforeMarks.entries - 2);
    } finally {
      index.close();
    }
  });
});

describe("a line's unit rests on the accounts its line and the facts it takes people from rest on", () => {
  it("a call's turn with no record of its own is held under its recorder alone while it carries the call's party, or a line no fact names widens", () => {
    const index = openFresh();
    try {
      const at = Date.parse("2026-11-18T10:00:00Z");
      const recorder = "macaudio:macbook-pro-0001";
      const calls = "test-calls:person-a@example.com";
      const turn: DayFileFact = {
        id: "callaudio:turn-1", family: "callaudio", of: "callaudio", time_ms: at, start_ms: at, end_ms: at + 60_000, keys: { call: "phone" }, measures: {},
        who: [{ handle: "phone:+15550000002", role: "attendee" }], from: { units: ["callaudio:turn-1"], accounts: [recorder, calls] }, lines: [1],
      };
      index.day("2026-11-18", {
        inputs: "sha256:turns",
        mtime_us: 100,
        atoms: [
          { n: 1, family: "callaudio", unit: "callaudio:turn-1", start_ms: at, end_ms: at + 60_000, text: "Person B: a synthetic turn", accounts: [recorder] },
          { n: 2, family: "callaudio", unit: "callaudio:turn-2", start_ms: at + 120_000, end_ms: at + 180_000, text: "You: another synthetic turn", accounts: [recorder] },
        ],
        facts: { window: { start_ms: Date.parse("2026-11-18T00:00:00Z"), end_ms: Date.parse("2026-11-19T00:00:00Z") }, facts: [turn] },
      });
    } finally {
      index.close();
    }
    const db = new Database(dbFile, { readonly: true });
    try {
      expect(db.prepare("SELECT body, accounts FROM search_units WHERE family = 'callaudio' ORDER BY slot").all()).toEqual([
        { body: "Person B: a synthetic turn", accounts: "macaudio:macbook-pro-0001\x1etest-calls:person-a@example.com" },
        { body: "You: another synthetic turn", accounts: "macaudio:macbook-pro-0001" },
      ]);
    } finally {
      db.close();
    }
  });
});

describe("multi-year fts_YYYY sharding, budget distribution and assertWalk/assertPoint verification", () => {
  it("shards across years, distributes SCAN_BUDGET fairly, and passes assertWalk/assertPoint on every reader query", () => {
    const budgets = allocateShardBudgets(["2026", "2025", "2024", "2023"], SCAN_BUDGET);
    expect(budgets.get("2026")).toBe(1500);
    expect([...budgets.values()].reduce((a, b) => a + b, 0)).toBe(SCAN_BUDGET);
    expect(budgets.get("2025")!).toBeGreaterThanOrEqual(1166);

    const index = openFresh();
    try {
      const years = [2018, 2022, 2026];
      const puts: RecordEntryV2[] = years.map((yr, i) => ({
        record: { source: "notes:acct:mac", kind: "note", key: `y-${yr}` },
        family: "notes",
        version: "v1",
        start_ms: Date.parse(`${yr}-06-15T12:00:00Z`),
        end_ms: Date.parse(`${yr}-06-15T12:00:00Z`),
        title: `Journal ${yr}`,
        text: `Multiyear lantern expedition entry ${i}`,
        who: [],
        link: null,
      }));
      index.records(puts, [], { position: { seq: 3, statement: "s3", reread: 0 } }, true);

      const t2026 = Date.parse("2026-06-15T12:00:00Z");
      const dayPay: IndexedDay = {
        inputs: "sha256:pay1",
        mtime_us: 10,
        atoms: [{ n: 1, family: "money", unit: "money/1", start_ms: t2026, end_ms: t2026, text: "Paid supply shop" }],
        facts: {
          window: { start_ms: Date.parse("2026-06-15T00:00:00Z"), end_ms: Date.parse("2026-06-16T00:00:00Z") },
          facts: [
            {
              id: "payments:000000000000000000000001",
              family: "money",
              of: "payments",
              time_ms: Date.parse("2026-06-15T00:00:00Z"),
              start_ms: Date.parse("2026-06-15T00:00:00Z"),
              end_ms: Date.parse("2026-06-15T00:00:00Z"),
              date_only: true,
              keys: { payee: "Lantern Supply", direction: "debit", currency: "USD" },
              measures: { amount: "45.50", balance: "954.50" },
              who: [],
              from: { units: ["money/1"], record: { source: "bank:acct:mac", kind: "txn", key: "t1" }, alone: true },
              lines: [1],
            },
          ],
        },
      };
      index.day("2026-06-15", dayPay);

      index.snapshot((read) => {
        const db = read.db;
        const unitTable = unitFtsTableName("2026");
        const factTable = factFtsTableName("2026");

        assertWalk(db, `SELECT f.rowid AS fts_slot, bm25(${unitTable}, 8.0, 5.0, 1.0, 0.0) AS rank, u.* FROM ${unitTable} f CROSS JOIN search_units u ON u.slot = f.rowid WHERE ${unitTable} MATCH ? AND f.rowid >= ? AND f.rowid <= ? ORDER BY f.rowid DESC LIMIT ?`);
        assertWalk(db, `SELECT f.rowid AS fts_sort_key, bm25(${factTable}, 1.0, 0.0) AS rank, fa.* FROM ${factTable} f CROSS JOIN fact fa ON fa.sort_key = f.rowid WHERE ${factTable} MATCH ? AND f.rowid >= ? AND f.rowid <= ? ORDER BY f.rowid DESC LIMIT ?`);
        assertWalk(db, "SELECT day, inputs, mtime_us FROM days WHERE day >= ? AND day <= ? ORDER BY day DESC LIMIT ?");
        assertWalk(db, "SELECT thread_key, day, first_slot, last_slot, item_count FROM thread_days WHERE thread_key = ? AND day >= ? AND day <= ? ORDER BY day DESC LIMIT ?");
        assertWalk(db, "SELECT slot, item_idx, version FROM unit_records WHERE account = ? AND kind = ? AND key = ? AND source = ? LIMIT ?");
        assertWalk(db, "SELECT slot, item_idx FROM unit_items WHERE family = ? AND item = ? LIMIT ?");
        assertWalk(db, "SELECT of, time_ms, sort_key, combo, crew, source, date_only, day, start_ms, end_ms, m0, m1, m2, m3, m4, m5 FROM fact INDEXED BY fact_of WHERE of = ? AND time_ms >= ? AND time_ms <= ? ORDER BY time_ms DESC, sort_key DESC LIMIT ?");
        assertWalk(db, "SELECT of, time_ms, sort_key, combo, crew, source, date_only, day, start_ms, end_ms, m0, m1, m2, m3, m4, m5 FROM fact INDEXED BY fact_of WHERE of = ? AND time_ms >= ? AND time_ms <= ? AND (time_ms, sort_key) < (?, ?) ORDER BY time_ms DESC, sort_key DESC LIMIT ?");
        assertWalk(db, "SELECT of, time_ms, sort_key, combo, crew, source, date_only, day, start_ms, end_ms, m0, m1, m2, m3, m4, m5 FROM fact INDEXED BY fact_of WHERE of = ? AND time_ms >= ? AND time_ms <= ? AND (time_ms, sort_key) > (?, ?) ORDER BY time_ms ASC, sort_key ASC LIMIT ?");
        assertWalk(db, "SELECT of, day, partition, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum, m2_n, m2_sum, m3_n, m3_sum, m4_n, m4_sum, m5_n, m5_sum FROM day_total WHERE of = ? AND day >= ? AND day <= ? ORDER BY day DESC LIMIT ?");
        assertWalk(db, "SELECT of, month, combo, crew, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum FROM tally_month INDEXED BY tally_month_combo WHERE of = ? AND combo = ? AND month >= ? AND month <= ? ORDER BY month DESC LIMIT ?");
        assertWalk(db, "SELECT of, month, combo, crew, source, accounts, n, t, u, m0_n, m0_sum, m1_n, m1_sum FROM tally_month INDEXED BY tally_month_crew WHERE of = ? AND crew = ? AND month >= ? AND month <= ? ORDER BY month DESC LIMIT ?");
        assertWalk(db, "SELECT id, val, n FROM fact_kv WHERE of = ? AND key = ? AND folded_val = ? LIMIT ?");
        assertWalk(db, SKELETON_LOOKUP_SQL);

        assertPoint(db, "SELECT * FROM search_units WHERE slot = ?");
        assertPoint(db, "SELECT * FROM fact WHERE sort_key = ?");
        assertPoint(db, SKELETON_FREQ_SQL);

        const work = new Work(1000);
        const allHits = read.scanUnits({ match: compileFtsQuery("lantern").match! }, work);
        expect(allHits.shardsScanned).toEqual(["2026", "2022", "2018"]);
        expect(allHits.hits).toHaveLength(3);

        const boundedHits = read.scanUnits({ match: compileFtsQuery("lantern").match!, fromYear: "2021", toYear: "2023" }, work);
        expect(boundedHits.shardsScanned).toEqual(["2022"]);
        expect(boundedHits.hits).toHaveLength(1);

        expect(read.skeletons().docFreq("lantern", work)).toBe(3);
        expect(read.skeletons().lookup("lantrn", { work }).map((c) => c.word)).toContain("lantern");
      });
    } finally {
      index.close();
    }
  });
});

describe("collapsed 20-year FACTS_SCHEMA, BigInt minor units, rollups, rivals and non-message fact_fts_YYYY", () => {
  it("omits dead v1 tables, keeps sort_key < MAX_SAFE_INTEGER across 1970..2100, preserves money Eulerian balance order and exact BigInt currency sums", () => {
    expect(factSortKey(Date.parse("1970-01-01T00:00:00Z"), 0)).toBe(0);
    expect(factSortKey(Date.parse("2100-12-31T23:59:59.999Z"), 999)).toBeLessThan(Number.MAX_SAFE_INTEGER);

    expect(minorUnitsBigInt("-12.50", "USD", "f1")).toBe(-1250n);
    expect(minorUnitsBigInt("1200", "JPY", "f2")).toBe(1200n);
    expect(minorUnitsBigInt("0.125", "BHD", "f3")).toBe(125n);
    expect(minorBound("0.29", "EUR", "ceil")).toBe(29n);
    expect(minorBound("0.29", "EUR", "floor")).toBe(29n);
    expect(minorBound("10.001", "USD", "ceil")).toBe(1001n);
    expect(minorBound("10.001", "USD", "floor")).toBe(1000n);
    expect(minorBound("-10.001", "USD", "ceil")).toBe(-1000n);
    expect(minorBound("-10.001", "USD", "floor")).toBe(-1001n);

    const index = openFresh();
    try {
      const deadTables = ["fact_line", "entry_fact", "line_accounts", "entry_states", "facts_stale", "fact_measure"];
      index.snapshot((read) => {
        const present = read.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
        for (const dead of deadTables) expect(present).not.toContain(dead);
      });

      const day = "2026-11-18";
      const start = Date.parse("2026-11-18T00:00:00Z");
      const end = Date.parse("2026-11-19T00:00:00Z");

      const facts: DayFileFact[] = [
        {
          id: "payments:chain-001",
          family: "money",
          of: "payments",
          time_ms: start,
          start_ms: start,
          end_ms: start,
          date_only: true,
          keys: { payee: "Coffee Roaster", direction: "debit", currency: "INR" },
          measures: { amount: "330.00", balance: "9670.00" },
          who: [],
          from: { units: ["money/1"], record: { source: "hdfc:acct-1:mac", kind: "txn", key: "k1" }, alone: true },
          lines: [1],
        },
        {
          id: "payments:chain-002",
          family: "money",
          of: "payments",
          time_ms: start,
          start_ms: start,
          end_ms: start,
          date_only: true,
          keys: { payee: "Airline Ticket", direction: "debit", currency: "INR" },
          measures: { amount: "6420.50", balance: "3249.50" },
          who: [],
          from: { units: ["money/1"], record: { source: "hdfc:acct-1:mac", kind: "txn", key: "k2" }, alone: true },
          lines: [2],
        },
        {
          id: "payments:usd-001",
          family: "money",
          of: "payments",
          time_ms: start,
          start_ms: start,
          end_ms: start,
          date_only: true,
          keys: { payee: "CloudHost", direction: "debit", currency: "USD" },
          measures: { amount: "24.00", balance: "500.00" },
          who: [],
          from: { units: ["money/1"], record: { source: "hdfc:acct-1:mac", kind: "txn", key: "k3" }, alone: true },
          lines: [3],
        },
        {
          id: "days:whoop-1",
          family: "health",
          of: "days",
          time_ms: start,
          start_ms: start,
          end_ms: start,
          date_only: true,
          keys: { instrument: "whoop", sure: "known" },
          measures: { asleep_min: 438, recovery: 78 },
          who: [],
          from: { units: ["health/1"], instrument: "whoop" },
          lines: [],
        },
        {
          id: "days:watch-1",
          family: "health",
          of: "days",
          time_ms: start,
          start_ms: start,
          end_ms: start,
          date_only: true,
          keys: { instrument: "Apple Watch", sure: "known" },
          measures: { asleep_min: 445, steps: 8200 },
          who: [],
          from: { units: ["health/2"], instrument: "Apple Watch" },
          lines: [],
        },
      ];

      index.day(day, { inputs: "sha256:money-health", mtime_us: 100, atoms: [], facts: { window: { start_ms: start, end_ms: end }, facts } });

      index.snapshot((read) => {
        const work = new Work(1000);
        const asc = read.walkFacts({ of: "payments", newest: false, limit: 10 }, work).rows;
        expect(asc).toHaveLength(3);
        expect(asc[0]!.m1).toBe(967000n);
        expect(asc[1]!.m1).toBe(324950n);
        expect(asc[0]!.sort_key).toBeLessThan(asc[1]!.sort_key);

        const payTotals = read.walkDayTotals({ of: "payments", limit: 10 }, work).rows;
        expect(payTotals).toHaveLength(2);
        const inr = payTotals.find((r) => r.partition === "INR")!;
        const usd = payTotals.find((r) => r.partition === "USD")!;
        expect(inr.m0_sum).toBe(675050n);
        expect(usd.m0_sum).toBe(2400n);

        const dayTotals = read.walkDayTotals({ of: "days", limit: 10 }, work).rows;
        expect(dayTotals).toHaveLength(2);
        expect(dayTotals.find((r) => r.partition === "whoop")!.m0_sum).toBe(438);
        expect(dayTotals.find((r) => r.partition === "Apple Watch")!.m0_sum).toBe(445);

        expect(read.walkTallyMonths({ of: "payments", limit: 10 }, work).rows).toHaveLength(0);
        expect(read.lookupKvExact("payments", "payee", "airline ticket", work)).toHaveLength(1);

        const descAll = read.walkFacts({ of: "payments", newest: true, limit: 10 }, work).rows;
        expect(descAll).toHaveLength(3);
        const descPaged: typeof descAll = [];
        let descCursor: { readonly timeMs: number; readonly sortKey: number } | undefined;
        for (;;) {
          const page = read.walkFacts(
            { of: "payments", newest: true, limit: 1, ...(descCursor === undefined ? {} : { after: descCursor }) },
            work,
          );
          descPaged.push(...page.rows);
          if (!page.more) break;
          const tail = page.rows.at(-1)!;
          descCursor = { timeMs: tail.time_ms, sortKey: tail.sort_key };
        }
        expect(descPaged.map((r) => [r.sort_key, r.m0, r.m1])).toEqual(descAll.map((r) => [r.sort_key, r.m0, r.m1]));

        const ascPaged: typeof asc = [];
        let ascCursor: { readonly timeMs: number; readonly sortKey: number } | undefined;
        for (;;) {
          const page = read.walkFacts(
            { of: "payments", newest: false, limit: 1, ...(ascCursor === undefined ? {} : { after: ascCursor }) },
            work,
          );
          ascPaged.push(...page.rows);
          if (!page.more) break;
          const tail = page.rows.at(-1)!;
          ascCursor = { timeMs: tail.time_ms, sortKey: tail.sort_key };
        }
        expect(ascPaged.map((r) => [r.sort_key, r.m0, r.m1])).toEqual(asc.map((r) => [r.sort_key, r.m0, r.m1]));
        expect(typeof ascPaged[0]!.m0).toBe("bigint");
        expect(typeof ascPaged[0]!.m1).toBe("bigint");
      });
    } finally {
      index.close();
    }
  });

  it("populates tally_month only for messages/mails/plays(track-stripped)/screen_time, reconciles rivals, and cleans up non-message fact_fts_YYYY on reschedule", () => {
    const index = openFresh();
    try {
      const tNov = Date.parse("2026-11-10T10:00:00Z");
      const novWin = { start_ms: Date.parse("2026-11-10T00:00:00Z"), end_ms: Date.parse("2026-11-11T00:00:00Z") };
      const playFacts: DayFileFact[] = Array.from({ length: 4 }, (_, i) => ({
        id: `plays:track-${i}`,
        family: "listening",
        of: "plays",
        time_ms: tNov + i * 200_000,
        start_ms: tNov + i * 200_000,
        end_ms: tNov + (i + 1) * 200_000,
        keys: { track: `Song ${i}`, artist: "Synthetic Band", album: "First LP", app: "spotify" },
        measures: { minutes: 3.5, times: 1 },
        who: [],
        from: { units: [`listening/${i}`], record: { source: "spotify:user-a:mac", kind: "play", key: `p-${i}` }, alone: true },
        lines: [],
      }));
      const msgFact: DayFileFact = {
        id: "messages:m-1",
        family: "messages",
        of: "messages",
        time_ms: tNov + 10_000,
        start_ms: tNov + 10_000,
        end_ms: tNov + 10_000,
        keys: { chat: "dm-alex", direction: "sent", product: "whatsapp", searchable: "yes" },
        measures: {},
        who: [{ handle: "phone:+15550000012", role: "receiver" }],
        from: { units: ["messages/1"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m1" }, alone: true },
        lines: [1],
      };
      const eventFact: DayFileFact = {
        id: "events:summit-2026",
        family: "calendar",
        of: "events",
        time_ms: tNov + 3600_000,
        start_ms: tNov + 3600_000,
        end_ms: tNov + 7200_000,
        keys: { title: "Annual Summit Briefing", status: "CONFIRMED" },
        measures: { minutes: 60 },
        who: [],
        from: { units: ["calendar/summit"], record: { source: "gcal:user-a:mac", kind: "event", key: "ev-summit" }, alone: true },
        lines: [],
      };

      index.day("2026-11-10", {
        inputs: "sha256:nov10",
        mtime_us: 100,
        atoms: [{ n: 1, family: "messages", unit: "messages/1", chat: "dm-alex", start_ms: tNov + 10_000, end_ms: tNov + 10_000, text: "UniqueMessageOnlyWord" }],
        facts: { window: novWin, facts: [...playFacts, msgFact, eventFact] },
      });

      index.snapshot((read) => {
        const work = new Work(1000);
        const playMonths = read.walkTallyMonths({ of: "plays", limit: 10 }, work).rows;
        expect(playMonths).toHaveLength(1);
        expect(playMonths[0]!.n).toBe(4);
        expect(playMonths[0]!.m0_sum).toBe(14);
        expect(playMonths[0]!.m1_sum).toBe(4);

        const msgMonths = read.walkTallyMonths({ of: "messages", limit: 10 }, work).rows;
        expect(msgMonths).toHaveLength(1);
        expect(msgMonths[0]!.n).toBe(1);

        const msgInFactFts = read.scanFactFts({ match: compileFtsQuery("UniqueMessageOnlyWord", { columns: ["body_col"] }).match!, limit: 10 }, work);
        expect(msgInFactFts.hits).toHaveLength(0);

        const evInFactFts = read.scanFactFts({ match: compileFtsQuery("Summit", { columns: ["body_col"] }).match!, limit: 10 }, work);
        expect(evInFactFts.hits).toHaveLength(1);
        expect(evInFactFts.hits[0]!.fact.day).toBe("2026-11-10");
      });

      const tNextYear = Date.parse("2027-01-15T10:00:00Z");
      const janWin = { start_ms: Date.parse("2027-01-15T00:00:00Z"), end_ms: Date.parse("2027-01-16T00:00:00Z") };
      index.day("2027-01-15", {
        inputs: "sha256:jan15",
        mtime_us: 200,
        atoms: [],
        facts: {
          window: janWin,
          facts: [
            {
              ...eventFact,
              time_ms: tNextYear,
              start_ms: tNextYear,
              end_ms: tNextYear + 3600_000,
              keys: { title: "Rescheduled Summit Briefing", status: "CONFIRMED" },
            },
          ],
        },
      });

      index.snapshot((read) => {
        const work = new Work(1000);
        const in2026 = read.scanFactFts({ match: compileFtsQuery("Summit", { columns: ["body_col"] }).match!, fromYear: "2026", toYear: "2026", limit: 10 }, work);
        expect(in2026.hits).toHaveLength(0);
        const in2027 = read.scanFactFts({ match: compileFtsQuery("Summit", { columns: ["body_col"] }).match!, fromYear: "2027", toYear: "2027", limit: 10 }, work);
        expect(in2027.hits).toHaveLength(1);
        expect(in2027.hits[0]!.fact.day).toBe("2027-01-15");
      });

      index.day("2027-01-15", { inputs: "sha256:jan15-empty", mtime_us: 300, atoms: [], facts: { window: janWin, facts: [] } });
      index.snapshot((read) => {
        const work = new Work(1000);
        const restored = read.walkFacts({ of: "events", limit: 10 }, work).rows;
        expect(restored).toHaveLength(1);
        expect(restored[0]!.day).toBe("2026-11-10");
      });
    } finally {
      index.close();
    }
  });
});

describe("384d .b1+.q8 vectors, purge_pending recovery and Rule 11 byte-level erasure", () => {
  it("lands 384d .b1+.q8 yearly shards, rescores via 2-stage VectorScan, recovers purge_pending, and leaves zero raw bytes after forget()", async () => {
    const index = openFresh({ meaning: MODEL });
    const scan = new VectorScan(folder);
    try {
      const secretToken = "XylophoneQuantumCanary9941";
      const survivorToken = "CedarHarborSurvivor4421";
      const untouchedToken = "UntouchedEraArchive7712";

      const t2024 = Date.parse("2024-03-10T10:00:00Z");
      const t2026 = Date.parse("2026-11-18T15:00:00Z");

      const rec2024: RecordRef = { source: "notes:acct:mac", kind: "note", key: "n-2024" };
      const recMsg1: RecordRef = { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m-secret" };
      const recMsg2: RecordRef = { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m-keep" };

      index.records(
        [{ record: rec2024, family: "notes", version: "v1", start_ms: t2024, end_ms: t2024, title: "Old Note", text: `${untouchedToken} safe archive`, who: [], link: null }],
        [],
        { position: { seq: 1, statement: "s1", reread: 0 } },
        true,
      );

      index.putBurstItems([
        {
          family: "messages",
          source: recMsg1.source,
          threadKey: "chat-erasure",
          isGroup: true,
          record: recMsg1,
          version: "v1",
          start_ms: t2026,
          sender: ["phone:+15550000077"],
          text: `Top secret ${secretToken} details`,
        },
        {
          family: "messages",
          source: recMsg2.source,
          threadKey: "chat-erasure",
          isGroup: true,
          record: recMsg2,
          version: "v1",
          start_ms: t2026 + 30_000,
          sender: ["phone:+15550000012"],
          text: `Keep ${survivorToken} intact`,
        },
      ], t2026 + 600_000);

      index.day("2026-11-18", {
        inputs: "sha256:erasure-day",
        mtime_us: 100,
        atoms: [],
        facts: {
          window: { start_ms: Date.parse("2026-11-18T00:00:00Z"), end_ms: Date.parse("2026-11-19T00:00:00Z") },
          facts: [
            {
              id: "payments:secret-pay",
              family: "money",
              of: "payments",
              time_ms: Date.parse("2026-11-18T00:00:00Z"),
              start_ms: Date.parse("2026-11-18T00:00:00Z"),
              end_ms: Date.parse("2026-11-18T00:00:00Z"),
              date_only: true,
              keys: { payee: secretToken, direction: "debit", currency: "USD" },
              measures: { amount: "99.00" },
              who: [],
              from: { units: ["money/s"], record: recMsg1, alone: true },
              lines: [],
            },
          ],
        },
      });

      const batch = index.queued(10);
      expect(batch).toHaveLength(2);
      const v2024 = makeVector(11, 512);
      const v2026 = makeVector(22, 512);
      const landed = index.land(
        { model: MODEL, generation: index.generation() },
        batch.map((item) => ({ textHash: item.textHash, vector: item.text.includes(untouchedToken) ? v2024 : v2026 })),
      );
      expect(landed).toEqual({ landed: 2, dropped: 0 });

      const vecDir = vectorsV2DirOf(dbFile, index.generation());
      expect(statSync(vectorFileOf(vecDir, MODEL, "2024")).size).toBe(rowBytesOf(INDEX_V2_VECTOR_DIM));
      expect(statSync(sketchFileOf(vecDir, MODEL, "2024")).size).toBe(sketchRowBytesOf(INDEX_V2_VECTOR_DIM));
      expect(statSync(vectorFileOf(vecDir, MODEL, "2026")).size).toBe(rowBytesOf(INDEX_V2_VECTOR_DIM));
      expect(statSync(sketchFileOf(vecDir, MODEL, "2026")).size).toBe(sketchRowBytesOf(INDEX_V2_VECTOR_DIM));

      const vecHits = await index.snapshot((read) =>
        nearest(read.db, scan, MODEL, read.vectorScope()!, sliceAndNormalize(v2026, INDEX_V2_VECTOR_DIM), 2, vectorConfigOf(CLOCK_UTC.zone)),
      );
      expect(vecHits.length).toBeGreaterThanOrEqual(1);
      expect(vecHits[0]!.month).toBe("2026");
      expect(vecHits[0]!.score).toBeGreaterThan(0.95);

      const { touchedUnitYears, touchedFactYears } = index.forget([recMsg1], []);
      expect(touchedUnitYears).toEqual(["2026"]);
      expect(touchedFactYears).toEqual(["2026"]);
      expect(index.truncateLog(5_000)).toBe(true);

      index.snapshot((read) => {
        const work = new Work(1000);
        const secretHits = read.scanUnits({ match: compileFtsQuery(secretToken).match! }, work);
        expect(secretHits.hits).toHaveLength(0);

        const survivorHits = read.scanUnits({ match: compileFtsQuery(survivorToken).match! }, work);
        expect(survivorHits.hits).toHaveLength(1);
        expect(survivorHits.hits[0]!.unit.tags).toContain(handleTagV2("phone:+15550000012"));
        expect(survivorHits.hits[0]!.unit.tags).not.toContain(handleTagV2("phone:+15550000077"));

        const oldHits = read.scanUnits({ match: compileFtsQuery(untouchedToken).match! }, work);
        expect(oldHits.hits).toHaveLength(1);

        expect(read.skeletons().docFreq(secretToken.toLowerCase(), work)).toBe(0);
        expect(read.walkFacts({ of: "payments", limit: 10 }, work).rows).toHaveLength(0);
      });

      const dbBytes = readRawBytes(dbFile);
      const walBytes = readRawBytes(`${dbFile}-wal`);
      expect(dbBytes.includes(Buffer.from(secretToken, "utf8"))).toBe(false);
      expect(dbBytes.includes(Buffer.from(secretToken.toLowerCase(), "utf8"))).toBe(false);
      expect(walBytes.includes(Buffer.from(secretToken, "utf8"))).toBe(false);
      expect(existsSync(vectorFileOf(vecDir, MODEL, "2026", 0))).toBe(false);
      expect(existsSync(sketchFileOf(vecDir, MODEL, "2026", 0))).toBe(false);
      expect(existsSync(vectorFileOf(vecDir, MODEL, "2024", 0))).toBe(true);

      const genBeforeCrash = index.generation();
      index.close();

      const rawDb = new Database(dbFile);
      try {
        rawDb.prepare("DELETE FROM v2_vector WHERE year = '2024'").run();
        rawDb.prepare("UPDATE v2_vector_file SET named = 0 WHERE year = '2024'").run();
        rawDb.prepare("INSERT OR REPLACE INTO meta (name, value) VALUES ('purge_pending', 'true')").run();
      } finally {
        rawDb.close();
      }

      const recovered = IndexV2.write(folder, dbFile, ALL, 0, { clock: CLOCK_UTC, meaning: MODEL });
      try {
        expect(recovered.generation()).toBe(genBeforeCrash);
        const remaining2024 = readdirSync(join(vecDir, MODEL)).filter((name) => name.startsWith("2024."));
        expect(remaining2024).toEqual([]);
      } finally {
        recovered.close();
      }
    } finally {
      await scan.close();
      index.close();
    }
  });

  it("preserves surviving statement records and calendar copies on erase, recovers optimize_pending, and keeps published vectors during rebuild", () => {
    const prodFile = dbFile;
    const initial = IndexV2.write(folder, prodFile, () => false, 0, { clock: CLOCK_UTC, meaning: MODEL });
    const tDay = Date.parse("2026-08-10T10:00:00Z");
    const recNote: RecordRef = { source: "notes:acct:mac", kind: "note", key: "keep-note" };
    const calA: RecordRef = { source: "gcal:acct:one", kind: "event", key: "ev-shared" };
    const calB: RecordRef = { source: "gcal:acct:two", kind: "event", key: "ev-shared" };

    initial.records(
      [
        { record: recNote, family: "notes", version: "v1", start_ms: tDay, end_ms: tDay, title: "Surviving Note", text: "EvergreenNoteToken881", who: [], link: null },
        { record: calA, family: "calendar", version: "v1", start_ms: tDay, end_ms: tDay, title: "Shared Sync", text: "CalendarCopyToken772", who: [], link: null },
        { record: calB, family: "calendar", version: "v1", start_ms: tDay, end_ms: tDay, title: "Shared Sync", text: "CalendarCopyToken772", who: [], link: null },
      ],
      [],
      { position: { seq: 3, statement: "s3", reread: 0 } },
      true,
    );
    initial.day("2026-08-10", {
      inputs: "sha256:aug10",
      mtime_us: 50,
      atoms: [{ n: 1, family: "messages", unit: "chat-aug", chat: "chat-aug", start_ms: tDay, end_ms: tDay, text: "DayEphemeralCanary661" }],
    }, tDay + 600_000);
    const batch = initial.queued(10);
    initial.land({ model: MODEL, generation: initial.generation() }, batch.map((b) => ({ textHash: b.textHash, vector: makeVector(7, 512) })));
    const publishedGen = initial.generation();
    initial.finish();

    const publishedVecDir = vectorsV2DirOf(prodFile, publishedGen);
    expect(existsSync(vectorFileOf(publishedVecDir, MODEL, "2026", 0))).toBe(true);

    const rebuilding = IndexV2.write(folder, prodFile, () => false, 0, { clock: CLOCK_UTC, meaning: MODEL });
    try {
      expect(rebuilding.building).toBe(true);
      expect(existsSync(vectorFileOf(publishedVecDir, MODEL, "2026", 0))).toBe(true);
    } finally {
      rebuilding.close();
    }

    const live = IndexV2.existing(folder, prodFile)[0]!;
    try {
      live.forget([calA], ["2026-08-10"]);
      live.snapshot((read) => {
        const work = new Work(500);
        expect(read.scanUnits({ match: compileFtsQuery("EvergreenNoteToken881").match! }, work).hits).toHaveLength(1);
        expect(read.scanUnits({ match: compileFtsQuery("CalendarCopyToken772").match! }, work).hits).toHaveLength(1);
        expect(read.scanUnits({ match: compileFtsQuery("DayEphemeralCanary661").match! }, work).hits).toHaveLength(0);
      });
    } finally {
      live.close();
    }

    const raw = new Database(prodFile);
    try {
      raw.prepare("INSERT OR REPLACE INTO meta (name, value) VALUES ('optimize_pending', ?)").run(JSON.stringify({ units: ["2026"], facts: [] }));
    } finally {
      raw.close();
    }
    const reopened = IndexV2.write(folder, prodFile, ALL, 0, { clock: CLOCK_UTC, meaning: MODEL });
    try {
      const checkDb = new Database(prodFile, { readonly: true });
      try {
        expect(checkDb.prepare("SELECT value FROM meta WHERE name = 'optimize_pending'").get()).toBeUndefined();
      } finally {
        checkDb.close();
      }
    } finally {
      reopened.close();
    }
  });

  it("exposes RECORD_INDEX_V2 with searchV2FileOf and buildingV2FileOf conventions", () => {
    expect(RECORD_INDEX_V2.name).toBe("search-v2");
    expect(buildingV2FileOf("/tmp/search/h1/index-v2.db")).toBe("/tmp/search/h1/index-v2.building.db");
    expect(typeof searchV2FileOf).toBe("function");
    expect(typeof RECORD_INDEX_V2.take).toBe("function");
    expect(typeof RECORD_INDEX_V2.settled).toBe("function");
    expect(typeof RECORD_INDEX_V2.unmarked).toBe("function");
    expect(typeof RECORD_INDEX_V2.state).toBe("function");
    expect(typeof RECORD_INDEX_V2.build).toBe("function");
    expect(typeof RECORD_INDEX_V2.forget).toBe("function");
  });
});
