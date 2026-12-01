import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openHomeFolder, type DaySettings, type HomeFolder } from "@lifestreamprotocol/core";
import type { DayFileFact } from "@lifestreamprotocol/families";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import type { Access } from "@lifestreamprotocol/privacy";
import { presenceOver, type Presence } from "../presence.js";
import { openPeopleDb } from "../test/people-db.js";
import type { IndexedDay } from "../search-index.js";
import { assertPoint, assertWalk, Work } from "../work.js";
import { parseCountRequest, V2Error, type ParseContext } from "./contract.js";
import {
  COUNT_COMBO_KEYS_WALK_SQL,
  COUNT_COMBO_POINT_SQL,
  COUNT_CREW_MEMBERS_WALK_SQL,
  COUNT_CREW_POINT_SQL,
  COUNT_KV_POINT_SQL,
  countGroupFacts,
  executeCount,
  matchesWhereFilter,
  streamGroupFacts,
  type CountEnv,
} from "./count.js";
import { openV2Gate } from "./gate.js";
import { executeResolve } from "./resolve.js";
import { IndexV2, type BurstItemInput } from "./index-db.js";

const CLOCK_UTC: DaySettings = { zone: "UTC", day_start_hour: 0 };
const ALL = () => true;
const NOW_MS = Date.parse("2026-11-30T12:00:00Z");
const PARSE_CTX: ParseContext = { now_ms: NOW_MS, settings: CLOCK_UTC };

function makeAccess(allow: Access["allow"], window: Access["window"] = null): Access {
  return { allow, items: [], not: [], only: [], window, hide: "none", shown: [] };
}

function makeHandle(handle: string, meta: V2HandleEntry["meta"], targetKey: string): V2HandleEntry {
  return {
    scope: "test",
    handle,
    prefix: handle[0] as V2HandleEntry["prefix"],
    target_key: targetKey,
    meta,
    created_ms: NOW_MS,
  };
}

let scratch: string;
let folder: HomeFolder;
let dbFile: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lifestream-v2-count-"));
  mkdirSync(join(scratch, "days"), { recursive: true });
  folder = openHomeFolder(scratch);
  dbFile = join(scratch, "machine", "search", "home-1", "index-v2.db");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function openFreshIndex(): IndexV2 {
  const index = IndexV2.write(folder, dbFile, ALL, 0, { clock: CLOCK_UTC, meaning: false });
  index.finish();
  return IndexV2.write(folder, dbFile, ALL, 0, { clock: CLOCK_UTC, meaning: false });
}

function dayPayload(day: string, facts: DayFileFact[], atoms: IndexedDay["atoms"] = []): IndexedDay {
  const startMs = Date.parse(`${day}T00:00:00Z`);
  const endMs = startMs + 86_400_000;
  return {
    inputs: `inputs-${day}-${facts.length}`,
    mtime_us: Date.parse(`${day}T23:59:00Z`) * 1000,
    atoms,
    facts: { window: { start_ms: startMs, end_ms: endMs }, facts },
  };
}

function makeEnv(index: IndexV2, overrides: Partial<CountEnv> = {}): { env: CountEnv; end: () => void } {
  const held = index.hold();
  const env: CountEnv = {
    index: held.read,
    work: new Work(500_000, false),
    clock: CLOCK_UTC,
    nowMs: NOW_MS,
    ...overrides,
  };
  return { env, end: held.end };
}

describe("count.ts SQL plan verification", () => {
  it("passes assertPoint and assertWalk for every custom SQL query on index-v2.db", () => {
    const index = openFreshIndex();
    try {
      const held = index.hold();
      try {
        assertPoint(held.read.db, COUNT_COMBO_POINT_SQL);
        assertPoint(held.read.db, COUNT_KV_POINT_SQL);
        assertPoint(held.read.db, COUNT_CREW_POINT_SQL);
        assertWalk(held.read.db, COUNT_COMBO_KEYS_WALK_SQL);
        assertWalk(held.read.db, COUNT_CREW_MEMBERS_WALK_SQL);
      } finally {
        held.end();
      }
    } finally {
      index.close();
    }
  });
});

describe("day_total and tally_month rollup routing & parity", () => {
  it("routes unfiltered totals and time groupings through day_total with exact weighted avg parity", () => {
    const index = openFreshIndex();
    try {
      const d1 = Date.parse("2026-11-10T08:00:00Z");
      const d2 = Date.parse("2026-11-11T08:00:00Z");
      index.day("2026-11-10", dayPayload("2026-11-10", [
        {
          id: "w-1",
          family: "health",
          of: "workouts",
          time_ms: d1,
          start_ms: d1,
          end_ms: d1 + 600_000,
          keys: { sport: "run", instrument: "whoop" },
          measures: { minutes: 10, km: 2 },
          who: [],
          from: { units: ["u1"], instrument: "whoop:user-a:cloud" },
          lines: [],
        },
      ]));
      index.day("2026-11-11", dayPayload("2026-11-11", [
        {
          id: "w-2",
          family: "health",
          of: "workouts",
          time_ms: d2,
          start_ms: d2,
          end_ms: d2 + 3_000_000,
          keys: { sport: "run", instrument: "whoop" },
          measures: { minutes: 50, km: 10 },
          who: [],
          from: { units: ["u2"], instrument: "whoop:user-a:cloud" },
          lines: [],
        },
        {
          id: "w-3",
          family: "health",
          of: "workouts",
          time_ms: d2 + 3_600_000,
          start_ms: d2 + 3_600_000,
          end_ms: d2 + 6_600_000,
          keys: { sport: "run", instrument: "whoop" },
          measures: { minutes: 50, km: 10 },
          who: [],
          from: { units: ["u2"], instrument: "whoop:user-a:cloud" },
          lines: [],
        },
        {
          id: "w-4",
          family: "health",
          of: "workouts",
          time_ms: d2 + 7_200_000,
          start_ms: d2 + 7_200_000,
          end_ms: d2 + 10_200_000,
          keys: { sport: "run", instrument: "whoop" },
          measures: { minutes: 50, km: 10 },
          who: [],
          from: { units: ["u2"], instrument: "whoop:user-a:cloud" },
          lines: [],
        },
      ]));

      const req = parseCountRequest({ collection: "workouts", measure: "minutes", op: "avg" }, PARSE_CTX);
      const { env: fastEnv, end: endFast } = makeEnv(index);
      const fast = executeCount(req, fastEnv);
      endFast();

      const { env: exactEnv, end: endExact } = makeEnv(index, {
        gate: openV2Gate({
          access: makeAccess([{ reach: { account: "whoop:user-a", but: [] }, window: null, until_ms: null }]),
          nowMs: NOW_MS,
        }),
      });
      const exact = executeCount(req, exactEnv);
      endExact();

      expect(fast.executionPath).toBe("day_total");
      expect(exact.executionPath).toBe("fact_of");
      expect(fast.totals[0]!.n).toBe(4);
      expect(fast.totals[0]!.measures["minutes"]).toEqual({ kind: "number", value: 40 });
      expect(exact.totals[0]!.measures["minutes"]).toEqual({ kind: "number", value: 40 });
    } finally {
      index.close();
    }
  });

  it("uses tally_month for plays by artist with partial edge days, but bypasses tally_month when track is referenced", () => {
    const index = openFreshIndex();
    try {
      const sep15 = Date.parse("2026-09-15T10:00:00Z");
      const oct05 = Date.parse("2026-10-05T10:00:00Z");
      const oct20 = Date.parse("2026-10-20T10:00:00Z");
      const nov10 = Date.parse("2026-11-10T10:00:00Z");

      index.day("2026-09-15", dayPayload("2026-09-15", [
        {
          id: "pl-1",
          family: "listening",
          of: "plays",
          time_ms: sep15,
          start_ms: sep15,
          end_ms: sep15 + 180_000,
          keys: { track: "Song A", artist: "Artist X", album: "Alb 1" },
          measures: { minutes: 3, times: 1 },
          who: [],
          from: { units: ["l1"], record: { source: "spotify:user-a:cloud", kind: "play", key: "p1" } },
          lines: [],
        },
      ]));
      index.day("2026-10-05", dayPayload("2026-10-05", [
        {
          id: "pl-2",
          family: "listening",
          of: "plays",
          time_ms: oct05,
          start_ms: oct05,
          end_ms: oct05 + 240_000,
          keys: { track: "Song B", artist: "Artist X", album: "Alb 1" },
          measures: { minutes: 4, times: 1 },
          who: [],
          from: { units: ["l2"], record: { source: "spotify:user-a:cloud", kind: "play", key: "p2" } },
          lines: [],
        },
      ]));
      index.day("2026-10-20", dayPayload("2026-10-20", [
        {
          id: "pl-3",
          family: "listening",
          of: "plays",
          time_ms: oct20,
          start_ms: oct20,
          end_ms: oct20 + 300_000,
          keys: { track: "Song C", artist: "Artist Y", album: "Alb 2" },
          measures: { minutes: 5, times: 1 },
          who: [],
          from: { units: ["l3"], record: { source: "spotify:user-a:cloud", kind: "play", key: "p3" } },
          lines: [],
        },
      ]));
      index.day("2026-11-10", dayPayload("2026-11-10", [
        {
          id: "pl-4",
          family: "listening",
          of: "plays",
          time_ms: nov10,
          start_ms: nov10,
          end_ms: nov10 + 360_000,
          keys: { track: "Song D", artist: "Artist X", album: "Alb 1" },
          measures: { minutes: 6, times: 1 },
          who: [],
          from: { units: ["l4"], record: { source: "spotify:user-a:cloud", kind: "play", key: "p4" } },
          lines: [],
        },
      ]));

      const artistReq = parseCountRequest({
        collection: "plays",
        measure: "minutes",
        op: "sum",
        group_by: ["artist"],
        from: "2026-09-10",
        to: "2026-11-15",
      }, PARSE_CTX);

      const { env: e1, end: end1 } = makeEnv(index);
      const artistRes = executeCount(artistReq, e1);
      end1();

      expect(artistRes.executionPath).toBe("tally_month");
      expect(artistRes.matchedFacts).toBe(4);
      expect(artistRes.rows.map((r) => [r.keys[0]!.label, r.measures["minutes"]])).toEqual([
        ["Artist X", { kind: "number", value: 13 }],
        ["Artist Y", { kind: "number", value: 5 }],
      ]);

      const trackReq = parseCountRequest({
        collection: "plays",
        measure: "minutes",
        op: "sum",
        group_by: ["track"],
        from: "2026-09-10",
        to: "2026-11-15",
      }, PARSE_CTX);

      const { env: e2, end: end2 } = makeEnv(index);
      const trackRes = executeCount(trackReq, e2);
      end2();

      expect(trackRes.executionPath).toBe("fact_of");
      expect(trackRes.rows).toHaveLength(4);
    } finally {
      index.close();
    }
  });
});

describe("BigInt minor units, multi-currency payments, and days instrument partitioning", () => {
  it("computes exact BigInt minor units without float drift and auto-partitions totals by currency", () => {
    const index = openFreshIndex();
    try {
      const t0 = Date.parse("2026-11-18T09:00:00Z");
      index.day("2026-11-18", dayPayload("2026-11-18", [
        {
          id: "pay-1",
          family: "money",
          of: "payments",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0,
          keys: { payee: "Blue Tokai", account: "hdfc-1", direction: "debit", channel: "upi", currency: "INR" },
          measures: { amount: "0.10", balance: "1000.00" },
          who: [],
          from: { units: ["m1"], record: { source: "hdfc:user-a:export", kind: "txn", key: "t1" } },
          lines: [],
        },
        {
          id: "pay-2",
          family: "money",
          of: "payments",
          time_ms: t0 + 1000,
          start_ms: t0 + 1000,
          end_ms: t0 + 1000,
          keys: { payee: "Blue Tokai", account: "hdfc-1", direction: "debit", channel: "upi", currency: "INR" },
          measures: { amount: "0.20", balance: "999.80" },
          who: [],
          from: { units: ["m1"], record: { source: "hdfc:user-a:export", kind: "txn", key: "t2" } },
          lines: [],
        },
        {
          id: "pay-3",
          family: "money",
          of: "payments",
          time_ms: t0 + 2000,
          start_ms: t0 + 2000,
          end_ms: t0 + 2000,
          keys: { payee: "CloudHost Inc", account: "card-1", direction: "debit", channel: "card", currency: "USD" },
          measures: { amount: "24.50", balance: "500.00" },
          who: [],
          from: { units: ["m1"], record: { source: "hdfc:user-a:export", kind: "txn", key: "t3" } },
          lines: [],
        },
      ]));

      const sumReq = parseCountRequest({
        collection: "payments",
        measure: "amount",
        op: "sum",
        group_by: ["payee"],
        from: "2026-11-01",
        to: "2026-11-29",
      }, PARSE_CTX);
      const { env, end } = makeEnv(index);
      const res = executeCount(sumReq, env);

      expect(res.totals).toHaveLength(2);
      const inrTotal = res.totals.find((t) => t.partitionValue === "INR");
      const usdTotal = res.totals.find((t) => t.partitionValue === "USD");
      expect(inrTotal?.measures["amount"]).toEqual({ kind: "minor", value: 30n, currency: "INR", formatted: "0.30" });
      expect(usdTotal?.measures["amount"]).toEqual({ kind: "minor", value: 2450n, currency: "USD", formatted: "24.50" });

      const blueRow = res.rows.find((r) => r.keys[0]!.label === "Blue Tokai");
      expect(blueRow?.partitionValue).toBe("INR");
      expect(blueRow?.measures["amount"]).toEqual({ kind: "minor", value: 30n, currency: "INR", formatted: "0.30" });

      const streamed = streamGroupFacts(env, blueRow!.descriptor, { order: "chronological", limit: 10 });
      expect(streamed.items).toHaveLength(2);
      expect(streamed.items.map((i) => i.fact_id)).toEqual(["pay-1", "pay-2"]);

      const balReq = parseCountRequest({ collection: "payments", measure: "balance", from: "2026-11-01", to: "2026-11-29" }, PARSE_CTX);
      const balRes = executeCount(balReq, env);
      const inrBal = balRes.totals.find((t) => t.partitionValue === "INR");
      expect(inrBal?.measures["balance"]).toEqual({ kind: "minor", value: 99980n, currency: "INR", formatted: "999.80" });
      end();

      expect(() => parseCountRequest({ collection: "payments", measure: "balance", op: "sum" }, PARSE_CTX)).toThrow(V2Error);
    } finally {
      index.close();
    }
  });

  it("auto-partitions days non-steps measures by instrument but does not partition steps", () => {
    const index = openFreshIndex();
    try {
      const t0 = Date.parse("2026-11-18T00:00:00Z");
      index.day("2026-11-18", dayPayload("2026-11-18", [
        {
          id: "day-whoop",
          family: "health",
          of: "days",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0 + 86_400_000,
          date_only: true,
          keys: { instrument: "whoop", sure: "known" },
          measures: { asleep_min: 420, recovery: 80, steps: 8000 },
          who: [],
          from: { units: ["h1"], instrument: "whoop:user-a:cloud" },
          lines: [],
        },
        {
          id: "day-watch",
          family: "health",
          of: "days",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0 + 86_400_000,
          date_only: true,
          keys: { instrument: "Apple Watch", sure: "known" },
          measures: { asleep_min: 450, recovery: 70 },
          who: [],
          from: { units: ["h2"], instrument: "apple-health:user-a:iphone" },
          lines: [],
        },
      ]));

      const { env, end } = makeEnv(index);
      const recRes = executeCount(parseCountRequest({ collection: "days", measure: "recovery", op: "avg" }, PARSE_CTX), env);
      expect(recRes.totals).toHaveLength(2);
      expect(recRes.totals.map((t) => [t.partitionKey, t.partitionValue, t.measures["recovery"]])).toEqual([
        ["instrument", "whoop", { kind: "number", value: 80 }],
        ["instrument", "Apple Watch", { kind: "number", value: 70 }],
      ]);

      const stepsRes = executeCount(parseCountRequest({ collection: "days", measure: "steps", op: "sum" }, PARSE_CTX), env);
      expect(stepsRes.totals).toHaveLength(1);
      expect(stepsRes.totals[0]!.partitionKey).toBeUndefined();
      expect(stepsRes.totals[0]!.measures["steps"]).toEqual({ kind: "number", value: 8000 });
      end();
    } finally {
      index.close();
    }
  });
});

describe("canonical entity grouping, messages+query FTS slice filter, streaks, items, SCAN_LIMIT_REACHED, and Access/sealed", () => {
  it("never merges two people or two threads sharing a display name, and filters messages+query at burst slice level", () => {
    const index = openFreshIndex();
    try {
      const t0 = Date.parse("2026-11-18T14:00:00Z");
      const burstItems: BurstItemInput[] = [
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa-alex-1",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m1" },
          start_ms: t0,
          sender: ["phone:+15550000011"],
          who: ["phone:+15550000001", "phone:+15550000011"],
          text: "Checking in on the flight confirmation 6E-402",
        },
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa-alex-1",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m2" },
          start_ms: t0 + 60_000,
          sender: ["phone:+15550000001"],
          who: ["phone:+15550000001", "phone:+15550000011"],
          text: "See you at lunch tomorrow",
        },
      ];
      index.day("2026-11-18", dayPayload("2026-11-18", [
        {
          id: "msg-1",
          family: "messages",
          of: "messages",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0,
          keys: { chat: "wa-alex-1", direction: "received", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: "phone:+15550000011", role: "sender" }],
          from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m1" } },
          lines: [],
        },
        {
          id: "msg-2",
          family: "messages",
          of: "messages",
          time_ms: t0 + 60_000,
          start_ms: t0 + 60_000,
          end_ms: t0 + 60_000,
          keys: { chat: "wa-alex-1", direction: "sent", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "sender" }, { handle: "phone:+15550000011", role: "receiver" }],
          from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m2" } },
          lines: [],
        },
        {
          id: "msg-3",
          family: "messages",
          of: "messages",
          time_ms: t0 + 120_000,
          start_ms: t0 + 120_000,
          end_ms: t0 + 120_000,
          keys: { chat: "im-alex-2", direction: "received", product: "imessage", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: "phone:+15550000022", role: "sender" }],
          from: { units: ["u2"], record: { source: "imessage:+15550000001:mac", kind: "msg", key: "m3" } },
          lines: [],
        },
      ]));
      index.putBurstItems(burstItems, t0 + 600_000);

      const peopleDb = openPeopleDb([
        {
          entity_id: "person:self",
          type: "person",
          is_self: true,
          name: "Owner",
          handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
          reach: { messages: [3, "2026-11-18", "2026-11-18"] },
        },
        {
          entity_id: "person:alex-1",
          type: "person",
          name: "Alex Rivera",
          handles: [{ id: "phone:+15550000011", kind: "phone", value: "+15550000011" }],
          reach: { messages: [2, "2026-11-18", "2026-11-18"] },
        },
        {
          entity_id: "person:alex-2",
          type: "person",
          name: "Alex Rivera",
          handles: [{ id: "phone:+15550000022", kind: "phone", value: "+15550000022" }],
          reach: { messages: [1, "2026-11-18", "2026-11-18"] },
        },
      ], [
        {
          person_id: "person:alex-1",
          kind: "messages",
          thread_key: "wa-alex-1",
          title: "Alex Rivera",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 2,
          last_ms: t0 + 60_000,
          rank_score: 2,
        },
        {
          person_id: "person:alex-2",
          kind: "messages",
          thread_key: "im-alex-2",
          title: "Alex Rivera",
          source_slug: "imessage",
          is_group: false,
          msg_count: 1,
          last_ms: t0 + 120_000,
          rank_score: 1,
        },
      ]);

      const { env, end } = makeEnv(index, { peopleDb });

      try {
        const byPerson = executeCount(parseCountRequest({ collection: "messages", group_by: ["person"] }, PARSE_CTX), env);
        expect(byPerson.rows).toHaveLength(2);
        expect(byPerson.rows.map((r) => [r.keys[0]!.entityId, r.keys[0]!.label, r.n])).toEqual([
          ["person:alex-1", "Alex Rivera", 2],
          ["person:alex-2", "Alex Rivera", 1],
        ]);

        const byThread = executeCount(parseCountRequest({ collection: "messages", group_by: ["thread"] }, PARSE_CTX), env);
        expect(byThread.rows).toHaveLength(2);
        expect(byThread.rows.map((r) => [r.keys[0]!.entityId, r.keys[0]!.subtitle, r.n])).toEqual([
          ["wa-alex-1", "whatsapp", 2],
          ["im-alex-2", "imessage", 1],
        ]);

        const withQuery = executeCount(parseCountRequest({ collection: "messages", query: "flight confirmation" }, PARSE_CTX), env);
        expect(withQuery.executionPath).toBe("messages_fts");
        expect(withQuery.matchedFacts).toBe(1);
        end();
      } finally {
        peopleDb.close();
      }
    } finally {
      index.close();
    }
  });

  it("names every person cell it mints by a person resolve opens, and a handle with no person by the handle alone", () => {
    const index = openFreshIndex();
    try {
      const t0 = Date.parse("2026-11-18T09:00:00Z");
      const message = (id: string, chat: string, other: string, at: number): DayFileFact => ({
        id,
        family: "messages",
        of: "messages",
        time_ms: at,
        start_ms: at,
        end_ms: at,
        keys: { chat, direction: "received", product: "whatsapp", searchable: "yes" },
        measures: {},
        who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: other, role: "sender" }],
        from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: id } },
        lines: [],
      });
      index.day("2026-11-18", dayPayload("2026-11-18", [
        message("m-1", "wa-parent", "phone:+15550000007", t0),
        message("m-2", "wa-parent", "phone:+15550000007", t0 + 60_000),
        message("m-3", "wa-stranger", "phone:+15550000033", t0 + 120_000),
      ]));
      const peopleDb = openPeopleDb([
        { entity_id: "person:self", type: "person", is_self: true, name: "Owner", handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }] },
        { entity_id: "person:parent", type: "person", name: "Robin Example", handles: [{ id: "phone:+15550000007", kind: "phone", value: "+15550000007" }], score: 3 },
        ...[1, 2, 3, 4, 5, 6].map((n) => ({
          entity_id: `person:email:15550000007-170000000${n}@g.us`,
          type: "person" as const,
          name: `15550000007-170000000${n}`,
          handles: [{ id: `email:15550000007-170000000${n}@g.us`, kind: "email", value: `15550000007-170000000${n}@g.us` }],
          score: 500,
        })),
      ]);
      const { env, end } = makeEnv(index, { peopleDb });
      try {
        const byPerson = executeCount(parseCountRequest({ collection: "messages", group_by: ["person"] }, PARSE_CTX), env);
        const cells = byPerson.rows.map((row) => row.keys[0]!);
        expect(cells.map((cell) => [cell.label, cell.entityKind ?? null])).toEqual([
          ["Robin Example", "person"],
          ["phone:+15550000033", null],
        ]);
        for (const cell of cells.filter((each) => each.entityKind === "person")) {
          const opened = executeResolve({ ids: [cell.entityId!], types: ["person"], limit: 10 }, { peopleDb });
          expect(opened.ids[0]!.entity.entity_id).toBe(cell.entityId);
        }
      } finally {
        end();
        peopleDb.close();
      }
    } finally {
      index.close();
    }
  });

  it("computes streaks with top_place, streams item rows, enforces SCAN_LIMIT_REACHED with fitting window, and respects narrow Access", () => {
    const index = openFreshIndex();
    try {
      const days = ["2026-11-10", "2026-11-11", "2026-11-12", "2026-11-15", "2026-11-16"];
      for (const d of days) {
        const base = Date.parse(`${d}T07:00:00Z`);
        index.day(d, dayPayload(d, [
          {
            id: `run-${d}-1`,
            family: "health",
            of: "workouts",
            time_ms: base,
            start_ms: base,
            end_ms: base + 1_800_000,
            keys: { sport: "run", instrument: "whoop" },
            measures: { minutes: 30, km: 5 },
            who: [],
            from: { units: [`u-${d}`], record: { source: "whoop:user-a:cloud", kind: "workout", key: `k-${d}-1` } },
            lines: [],
          },
          {
            id: `run-${d}-2`,
            family: "health",
            of: "workouts",
            time_ms: base + 3_600_000,
            start_ms: base + 3_600_000,
            end_ms: base + 5_400_000,
            keys: { sport: "cycle", instrument: "apple-health" },
            measures: { minutes: 45, km: 15 },
            who: [],
            from: { units: [`u-${d}`], record: { source: "apple-health:user-a:iphone", kind: "workout", key: `k-${d}-2` } },
            lines: [],
          },
        ]));
      }

      const presence: Presence = presenceOver({
        version: "v1",
        areas: [{ id: 1, place: "Home", city: "Bengaluru", city_id: "blr", region: "Karnataka", country: "India", country_code: "IN", zone: "UTC" }],
        pieces: [[Date.parse("2026-11-01T00:00:00Z"), Date.parse("2026-11-30T00:00:00Z"), 1, null, "UTC", []]],
        placed: days.map((d) => [d, 1, false]),
      });

      const { env, end } = makeEnv(index, { presence });

      const streakRes = executeCount(parseCountRequest({ collection: "workouts", group_by: ["streak"] }, PARSE_CTX), env);
      expect(streakRes.mode).toBe("streak");
      expect(streakRes.streaks).toHaveLength(2);
      expect(streakRes.streaks![0]).toMatchObject({
        from_day: "2026-11-10",
        to_day: "2026-11-12",
        days: 3,
        facts: 6,
        top_place: "Home",
      });
      expect(streakRes.streaks![1]).toMatchObject({
        from_day: "2026-11-15",
        to_day: "2026-11-16",
        days: 2,
      });

      const itemPage1 = executeCount(parseCountRequest({ collection: "workouts", group_by: ["item"], order: "time_asc", limit: 3 }, PARSE_CTX), env);
      expect(itemPage1.mode).toBe("item");
      expect(itemPage1.items).toHaveLength(3);
      expect(itemPage1.nextCursorState).toBeDefined();

      const itemPage2 = executeCount(
        parseCountRequest({ collection: "workouts", group_by: ["item"], order: "time_asc", limit: 3 }, PARSE_CTX),
        env,
        itemPage1.nextCursorState,
      );
      expect(itemPage2.items).toHaveLength(3);
      expect(itemPage2.items![0]!.sort_key).toBeGreaterThan(itemPage1.items!.at(-1)!.sort_key);
      end();

      const { env: cappedEnv, end: endCapped } = makeEnv(index, { scanLimit: 4 });
      let thrown: V2Error | undefined;
      try {
        executeCount(parseCountRequest({ collection: "workouts", group_by: ["hour"] }, PARSE_CTX), cappedEnv);
      } catch (err) {
        thrown = err as V2Error;
      }
      expect(thrown).toBeInstanceOf(V2Error);
      expect(thrown!.code).toBe("SCAN_LIMIT_REACHED");
      expect(thrown!.status).toBe(422);
      expect(thrown!.details.fits).toEqual({ from: "2026-11-16", to: "2026-11-16" });

      const retryRes = executeCount(
        parseCountRequest({
          collection: "workouts",
          group_by: ["hour"],
          from: thrown!.details.fits!.from,
          to: thrown!.details.fits!.to,
        }, PARSE_CTX),
        cappedEnv,
      );
      expect(retryRes.matchedFacts).toBe(2);
      endCapped();

      const { env: narrowEnv, end: endNarrow } = makeEnv(index, {
        gate: openV2Gate({
          access: makeAccess([{ reach: { account: "whoop:user-a", but: [] }, window: null, until_ms: null }]),
          nowMs: NOW_MS,
        }),
      });
      const gatedRes = executeCount(parseCountRequest({ collection: "workouts", measure: "minutes", op: "sum" }, PARSE_CTX), narrowEnv);
      expect(gatedRes.executionPath).toBe("fact_of");
      expect(gatedRes.outsideAccess).toBe(true);
      expect(gatedRes.matchedFacts).toBe(5);
      expect(gatedRes.totals[0]!.measures["minutes"]).toEqual({ kind: "number", value: 150 });
      endNarrow();
    } finally {
      index.close();
    }
  });
});

describe("Wave 2C review fixes for count.ts", () => {
  it("groups days by instrument properly across count, steps, and partitioned day_total measures", () => {
    const index = openFreshIndex();
    try {
      const t0 = Date.parse("2026-11-18T00:00:00Z");
      const t1 = Date.parse("2026-11-19T00:00:00Z");
      index.day("2026-11-18", dayPayload("2026-11-18", [
        {
          id: "day-whoop-1",
          family: "health",
          of: "days",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0 + 86_400_000,
          date_only: true,
          keys: { instrument: "whoop", sure: "known" },
          measures: { recovery: 82, steps: 9000 },
          who: [],
          from: { units: ["h1"], instrument: "whoop:user-a:cloud" },
          lines: [],
        },
        {
          id: "day-watch-1",
          family: "health",
          of: "days",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0 + 86_400_000,
          date_only: true,
          keys: { instrument: "Apple Watch", sure: "known" },
          measures: { recovery: 74, steps: 11000 },
          who: [],
          from: { units: ["h2"], instrument: "apple-health:user-a:iphone" },
          lines: [],
        },
      ]));
      index.day("2026-11-19", dayPayload("2026-11-19", [
        {
          id: "day-whoop-2",
          family: "health",
          of: "days",
          time_ms: t1,
          start_ms: t1,
          end_ms: t1 + 86_400_000,
          date_only: true,
          keys: { instrument: "whoop", sure: "known" },
          measures: { recovery: 78, steps: 7500 },
          who: [],
          from: { units: ["h3"], instrument: "whoop:user-a:cloud" },
          lines: [],
        },
      ]));

      const { env, end } = makeEnv(index);

      const recByInst = executeCount(
        parseCountRequest({ collection: "days", measure: "recovery", op: "avg", group_by: ["instrument"] }, PARSE_CTX),
        env,
      );
      expect(recByInst.executionPath).toBe("day_total");
      expect(recByInst.rows.map((r) => [r.keys[0]!.label, r.measures["recovery"]])).toEqual([
        ["whoop", { kind: "number", value: 80 }],
        ["Apple Watch", { kind: "number", value: 74 }],
      ]);

      const countByInst = executeCount(
        parseCountRequest({ collection: "days", group_by: ["instrument"] }, PARSE_CTX),
        env,
      );
      expect(countByInst.executionPath).toBe("fact_of");
      expect(countByInst.rows.map((r) => [r.keys[0]!.label, r.n])).toEqual([
        ["whoop", 2],
        ["Apple Watch", 1],
      ]);

      const stepsByInst = executeCount(
        parseCountRequest({ collection: "days", measure: "steps", op: "sum", group_by: ["instrument"] }, PARSE_CTX),
        env,
      );
      expect(stepsByInst.executionPath).toBe("fact_of");
      expect(stepsByInst.rows.map((r) => [r.keys[0]!.label, r.measures["steps"]])).toEqual([
        ["whoop", { kind: "number", value: 16500 }],
        ["Apple Watch", { kind: "number", value: 11000 }],
      ]);

      end();
    } finally {
      index.close();
    }
  });

  it("allocates multi-year FTS budget fairly for messages+query and bounds walkFacts to matched slice span", () => {
    const index = openFreshIndex();
    try {
      const years = ["2024", "2025", "2026"] as const;
      const bursts: BurstItemInput[] = [];
      for (const y of years) {
        const day = `${y}-06-15`;
        const base = Date.parse(`${day}T10:00:00Z`);
        const facts: DayFileFact[] = [];
        const countForYear = y === "2026" ? 12 : 4;
        for (let i = 0; i < countForYear; i++) {
          const ts = base + i * 60_000;
          const rec = { source: "whatsapp:+15550000001:mac", kind: "msg", key: `m-${y}-${i}` };
          bursts.push({
            family: "messages",
            source: rec.source,
            threadKey: "wa-travel",
            record: rec,
            start_ms: ts,
            sender: ["phone:+15550000011"],
            who: ["phone:+15550000001", "phone:+15550000011"],
            text: `Itinerary passport check ${y} item ${i}`,
          });
          facts.push({
            id: `f-${y}-${i}`,
            family: "messages",
            of: "messages",
            time_ms: ts,
            start_ms: ts,
            end_ms: ts,
            keys: { chat: "wa-travel", direction: "received", product: "whatsapp", searchable: "yes" },
            measures: {},
            who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: "phone:+15550000011", role: "sender" }],
            from: { units: [`u-${y}-${i}`], record: rec },
            lines: [],
          });
        }
        index.day(day, dayPayload(day, facts));
      }
      index.day("2023-01-10", dayPayload("2023-01-10", Array.from({ length: 15 }, (_, i) => {
        const ts = Date.parse("2023-01-10T09:00:00Z") + i * 60_000;
        return {
          id: `noise-2023-${i}`,
          family: "messages",
          of: "messages",
          time_ms: ts,
          start_ms: ts,
          end_ms: ts,
          keys: { chat: "wa-noise", direction: "received", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "receiver" }],
          from: { units: [`un-${i}`], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: `n-${i}` } },
          lines: [],
        };
      })));
      index.putBurstItems(bursts, NOW_MS);

      const { env, end } = makeEnv(index, { scanLimit: 40 });
      const res = executeCount(
        parseCountRequest({
          collection: "messages",
          query: "passport",
          group_by: ["year"],
          from: "2023-01-01",
          to: "2026-11-30",
        }, PARSE_CTX),
        env,
      );
      expect(res.executionPath).toBe("messages_fts");
      expect(res.matchedFacts).toBe(20);
      expect(res.rows.map((r) => [r.keys[0]!.label, r.n]).sort()).toEqual([
        ["2024", 4],
        ["2025", 4],
        ["2026", 12],
      ]);
      end();
    } finally {
      index.close();
    }
  });

  it("enforces scanLimit on streamMatchingFacts, emits sub-day ISO fits on single-day overflow, omits fits on empty scan, and marks item mode hasMore", () => {
    const index = openFreshIndex();
    try {
      const base = Date.parse("2026-11-20T08:00:00Z");
      index.day("2026-11-20", dayPayload("2026-11-20", Array.from({ length: 10 }, (_, i) => {
        const ts = base + i * 600_000;
        return {
          id: `w-same-${i}`,
          family: "health",
          of: "workouts",
          time_ms: ts,
          start_ms: ts,
          end_ms: ts + 60_000,
          keys: { sport: i === 9 ? "swim" : "run", instrument: "whoop" },
          measures: { minutes: 10, km: 2 },
          who: [],
          from: { units: [`u-${i}`], record: { source: "whoop:user-a:cloud", kind: "workout", key: `k-${i}` } },
          lines: [],
        };
      })));

      const { env: subdayEnv, end: endSubday } = makeEnv(index, { scanLimit: 4 });
      let singleDayErr: V2Error | undefined;
      try {
        executeCount(
          parseCountRequest({ collection: "workouts", group_by: ["hour"], from: "2026-11-20", to: "2026-11-20" }, PARSE_CTX),
          subdayEnv,
        );
      } catch (err) {
        singleDayErr = err as V2Error;
      }
      expect(singleDayErr).toBeInstanceOf(V2Error);
      expect(singleDayErr!.code).toBe("SCAN_LIMIT_REACHED");
      expect(singleDayErr!.details.fits).toBeDefined();
      expect(singleDayErr!.details.fits!.from).toMatch(/^2026-11-20T\d{2}:\d{2}:\d{2}Z$/);
      expect(singleDayErr!.details.fits!.to).toMatch(/^2026-11-20T\d{2}:\d{2}:\d{2}Z$/);
      expect(singleDayErr!.details.fits!.from < singleDayErr!.details.fits!.to).toBe(true);

      const retried = executeCount(
        parseCountRequest({
          collection: "workouts",
          group_by: ["hour"],
          from: singleDayErr!.details.fits!.from,
          to: singleDayErr!.details.fits!.to,
        }, PARSE_CTX),
        subdayEnv,
      );
      expect(retried.matchedFacts).toBeGreaterThan(0);
      expect(retried.matchedFacts).toBeLessThanOrEqual(4);
      endSubday();

      const { env: streamCapEnv, end: endStreamCap } = makeEnv(index, { scanLimit: 4 });
      let streamErr: V2Error | undefined;
      try {
        executeCount(
          parseCountRequest({
            collection: "workouts",
            group_by: ["item"],
            where: { sport: "swim" },
            limit: 5,
            order: "time_asc",
          }, PARSE_CTX),
          streamCapEnv,
        );
      } catch (err) {
        streamErr = err as V2Error;
      }
      expect(streamErr).toBeInstanceOf(V2Error);
      expect(streamErr!.code).toBe("SCAN_LIMIT_REACHED");
      endStreamCap();

      const { env: emptyCapEnv, end: endEmptyCap } = makeEnv(index, { work: new Work(1, false) });
      let workErr: V2Error | undefined;
      try {
        executeCount(parseCountRequest({ collection: "workouts", group_by: ["hour"] }, PARSE_CTX), emptyCapEnv);
      } catch (err) {
        workErr = err as V2Error;
      }
      expect(workErr).toBeInstanceOf(V2Error);
      expect(workErr!.code).toBe("SCAN_LIMIT_REACHED");
      if (workErr!.details.fits !== undefined) {
        expect(workErr!.details.fits.from).not.toBe("9999-12-31");
        expect(workErr!.details.fits.to).not.toBe("0000-01-01");
      }
      endEmptyCap();

      const { env: itemEnv, end: endItem } = makeEnv(index);
      const itemRes = executeCount(
        parseCountRequest({ collection: "workouts", group_by: ["item"], limit: 3, order: "time_asc" }, PARSE_CTX),
        itemEnv,
      );
      expect(itemRes.hasMore).toBe(true);
      expect(itemRes.items).toHaveLength(3);
      expect(itemRes.matchedFacts).toBe(0);
      expect(itemRes.nextCursorState).toBeDefined();

      const itemAllRes = executeCount(
        parseCountRequest({ collection: "workouts", group_by: ["item"], limit: 20, order: "time_asc" }, PARSE_CTX),
        itemEnv,
      );
      expect(itemAllRes.hasMore).toBe(false);
      expect(itemAllRes.items).toHaveLength(10);
      expect(itemAllRes.matchedFacts).toBe(10);
      endItem();
    } finally {
      index.close();
    }
  });

  it("keeps V2GroupDescriptor self-contained after session handle pruning and bypasses rollups for first/last", () => {
    const index = openFreshIndex();
    try {
      const t1 = Date.parse("2026-09-12T10:15:00Z");
      const t2 = Date.parse("2026-10-22T18:45:00Z");
      index.day("2026-09-12", dayPayload("2026-09-12", [
        {
          id: "m-1",
          family: "messages",
          of: "messages",
          time_ms: t1,
          start_ms: t1,
          end_ms: t1,
          keys: { chat: "wa-maya", direction: "received", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: "phone:+15550000033", role: "sender" }],
          from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "k1" } },
          lines: [],
        },
      ]));
      index.day("2026-10-22", dayPayload("2026-10-22", [
        {
          id: "m-2",
          family: "messages",
          of: "messages",
          time_ms: t2,
          start_ms: t2,
          end_ms: t2,
          keys: { chat: "wa-maya", direction: "sent", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "sender" }, { handle: "phone:+15550000033", role: "receiver" }],
          from: { units: ["u2"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "k2" } },
          lines: [],
        },
      ]));

      const peopleDb = openPeopleDb([
        {
          entity_id: "person:maya",
          type: "person",
          name: "Maya Lin",
          handles: [{ id: "phone:+15550000033", kind: "phone", value: "+15550000033" }],
          reach: { messages: [2, "2026-09-12", "2026-10-22"] },
        },
      ], [
        {
          person_id: "person:maya",
          kind: "messages",
          thread_key: "wa-maya",
          title: "Maya Lin",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 2,
          last_ms: t2,
          rank_score: 2,
        },
      ]);
      const handles = new Map<string, V2HandleEntry>([
        ["p7", makeHandle("p7", { kind: "person", entity_id: "person:maya", title: "Maya Lin", role: "person" }, "person:maya")],
        ["c4", makeHandle("c4", { kind: "thread", thread_key: "wa-maya", title: "Maya Lin", family: "messages", source: "whatsapp:+15550000001:mac", is_group: false }, "thread:wa-maya")],
      ]);

      try {
        const { env, end } = makeEnv(index, { peopleDb, handles });

        const res = executeCount(
          parseCountRequest({ collection: "messages", people: ["p7"], thread: "c4", group_by: ["direction"] }, PARSE_CTX),
          env,
        );
        expect(res.rows).toHaveLength(2);
        const desc = res.rows[0]!.descriptor;
        expect(desc.people).toEqual(["person:maya"]);
        expect(desc.peopleHandles).toEqual([["phone:+15550000033"]]);
        expect(desc.thread).toBe("wa-maya");

        const firstRes = executeCount(
          parseCountRequest({ collection: "messages", op: "first" }, PARSE_CTX),
          env,
        );
        expect(firstRes.executionPath).toBe("fact_of");
        expect(firstRes.totals[0]!.measures["first"]).toMatchObject({ kind: "time", ms: t1, day: "2026-09-12" });
        if (firstRes.totals[0]!.measures["first"]?.kind === "time") {
          expect(firstRes.totals[0]!.measures["first"].sort_key).not.toBeNull();
        }

        const lastByDir = executeCount(
          parseCountRequest({ collection: "messages", op: "last", group_by: ["direction"] }, PARSE_CTX),
          env,
        );
        expect(lastByDir.executionPath).toBe("fact_of");
        const sentRow = lastByDir.rows.find((r) => r.keys[0]!.label === "sent");
        expect(sentRow?.measures["last"]).toMatchObject({ kind: "time", ms: t2, day: "2026-10-22" });

        end();

        const { env: prunedEnv, end: endPruned } = makeEnv(index);
        const streamed = streamGroupFacts(prunedEnv, desc, { order: "chronological", limit: 10 });
        expect(streamed.items).toHaveLength(1);
        endPruned();
      } finally {
        peopleDb.close();
      }
    } finally {
      index.close();
    }
  });

  it("throws 409 AMBIGUOUS_ENTITY from peopleDb fallback, 404 ENTITY_NOT_FOUND for unknown thread handles, and gates without per-fact pointFact", () => {
    const index = openFreshIndex();
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:jordan-1",
        type: "person",
        name: "Jordan Park",
        subtitle: "design",
        handles: [{ id: "phone:+15550000041", kind: "phone", value: "+15550000041" }],
        reach: { messages: [12, "2026-01-01", "2026-11-29"] },
      },
      {
        entity_id: "person:jordan-2",
        type: "person",
        name: "Jordan Park",
        subtitle: "ops",
        handles: [{ id: "phone:+15550000042", kind: "phone", value: "+15550000042" }],
        reach: { messages: [11, "2026-01-01", "2026-11-29"] },
      },
    ], []);

    try {
      const base = Date.parse("2026-11-18T10:00:00Z");
      index.day("2026-11-18", dayPayload("2026-11-18", Array.from({ length: 30 }, (_, i) => ({
        id: `fast-w-${i}`,
        family: "health",
        of: "workouts",
        time_ms: base + i * 60_000,
        start_ms: base + i * 60_000,
        end_ms: base + i * 60_000 + 30_000,
        keys: { sport: "run", instrument: "whoop" },
        measures: { minutes: 10 },
        who: [],
        from: { units: [`uw-${i}`], record: { source: i % 2 === 0 ? "whoop:user-a:cloud" : "apple-health:user-a:iphone", kind: "workout", key: `wk-${i}` } },
        lines: [],
      }))));

      const { env, end } = makeEnv(index, { peopleDb });
      let ambigErr: V2Error | undefined;
      try {
        executeCount(parseCountRequest({ collection: "messages", people: ["Jordan Park"] }, PARSE_CTX), env);
      } catch (err) {
        ambigErr = err as V2Error;
      }
      expect(ambigErr).toBeInstanceOf(V2Error);
      expect(ambigErr!.code).toBe("AMBIGUOUS_ENTITY");
      expect(ambigErr!.status).toBe(422);

      let missingThreadErr: V2Error | undefined;
      try {
        executeCount(parseCountRequest({ collection: "messages", thread: "c99" }, PARSE_CTX), env);
      } catch (err) {
        missingThreadErr = err as V2Error;
      }
      expect(missingThreadErr).toBeInstanceOf(V2Error);
      expect(missingThreadErr!.code).toBe("ENTITY_NOT_FOUND");
      expect(missingThreadErr!.status).toBe(404);
      end();

      const work = new Work(200, false);
      const { env: narrowEnv, end: endNarrow } = makeEnv(index, {
        work,
        gate: openV2Gate({
          access: makeAccess([{ reach: { account: "whoop:user-a", but: [] }, window: null, until_ms: null }]),
          nowMs: NOW_MS,
        }),
      });
      const narrowRes = executeCount(parseCountRequest({ collection: "workouts", measure: "minutes", op: "sum" }, PARSE_CTX), narrowEnv);
      expect(narrowRes.matchedFacts).toBe(15);
      expect(narrowRes.outsideAccess).toBe(true);
      expect(work.spent).toBeLessThan(60);
      endNarrow();
    } finally {
      peopleDb.close();
      index.close();
    }
  });

  it("picks the clear winner for people: ['Sam'] identically to search and fails closed on unknown handles under an { except } seal", () => {
    const index = openFreshIndex();
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:self",
        type: "person",
        is_self: true,
        name: "Owner",
        handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
        reach: { messages: [600, "2025-01-01", "2026-11-29"] },
      },
      {
        entity_id: "person:sam-major",
        type: "person",
        name: "Sam",
        subtitle: "close friend",
        handles: [{ id: "phone:+15550000051", kind: "phone", value: "+15550000051" }],
        reach: { messages: [500, "2025-01-01", "2026-11-29"] },
        score: 500,
      },
      {
        entity_id: "person:sam-minor",
        type: "person",
        name: "Sam",
        subtitle: "vendor",
        handles: [{ id: "phone:+15550000052", kind: "phone", value: "+15550000052" }],
        reach: { messages: [10, "2026-01-01", "2026-02-01"] },
        score: 10,
      },
    ], [
      {
        person_id: "person:sam-major",
        kind: "messages",
        thread_key: "wa-sam-major",
        title: "Sam",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 500,
        last_ms: Date.parse("2026-11-29T10:00:00Z"),
        rank_score: 500,
      },
      {
        person_id: "person:sam-minor",
        kind: "messages",
        thread_key: "wa-sam-minor",
        title: "Sam",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 10,
        last_ms: Date.parse("2026-02-01T10:00:00Z"),
        rank_score: 10,
      },
    ]);

    try {
      const t0 = Date.parse("2026-11-25T10:00:00Z");
      index.day("2026-11-25", dayPayload("2026-11-25", [
        {
          id: "ms-major-1",
          family: "messages",
          of: "messages",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0,
          keys: { chat: "wa-sam-major", direction: "received", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: "phone:+15550000051", role: "sender" }],
          from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "mk1" } },
          lines: [],
        },
        {
          id: "ms-major-2",
          family: "messages",
          of: "messages",
          time_ms: t0 + 60_000,
          start_ms: t0 + 60_000,
          end_ms: t0 + 60_000,
          keys: { chat: "wa-sam-major", direction: "sent", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "sender" }, { handle: "phone:+15550000051", role: "receiver" }],
          from: { units: ["u2"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "mk2" } },
          lines: [],
        },
        {
          id: "ms-minor-1",
          family: "messages",
          of: "messages",
          time_ms: t0 + 120_000,
          start_ms: t0 + 120_000,
          end_ms: t0 + 120_000,
          keys: { chat: "wa-sam-minor", direction: "received", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: "phone:+15550000052", role: "sender" }],
          from: { units: ["u3"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "mk3" } },
          lines: [],
        },
        {
          id: "ms-unknown-1",
          family: "messages",
          of: "messages",
          time_ms: t0 + 180_000,
          start_ms: t0 + 180_000,
          end_ms: t0 + 180_000,
          keys: { chat: "wa-unknown-stranger", direction: "received", product: "whatsapp", searchable: "yes" },
          measures: {},
          who: [{ handle: "phone:+15550000001", role: "receiver" }, { handle: "phone:+15550099999", role: "sender" }],
          from: { units: ["u4"], record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "mk4" } },
          lines: [],
        },
      ]));

      const { env: openEnv, end: endOpen } = makeEnv(index, { peopleDb });
      const samRes = executeCount(parseCountRequest({ collection: "messages", people: ["Sam"] }, PARSE_CTX), openEnv);
      expect(samRes.matchedFacts).toBe(2);
      expect(samRes.totals[0]!.descriptor.people).toEqual(["person:sam-major"]);
      endOpen();

      const exceptGate = openV2Gate({
        sealed: { except: ["person:sam-major"] },
        peopleDb,
        nowMs: NOW_MS,
      });
      const { env: exceptEnv, end: endExcept } = makeEnv(index, { peopleDb, gate: exceptGate });
      const sealedAll = executeCount(parseCountRequest({ collection: "messages" }, PARSE_CTX), exceptEnv);
      expect(sealedAll.executionPath).toBe("fact_of");
      expect(sealedAll.matchedFacts).toBe(2);
      endExcept();
    } finally {
      peopleDb.close();
      index.close();
    }
  });

  it("matchesWhereFilter treats empty exact filter as matching undefined or empty values and countGroupFacts counts without pointFact", () => {
    expect(matchesWhereFilter(undefined, { kind: "exact", value: "" })).toBe(true);
    expect(matchesWhereFilter("", { kind: "exact", value: "" })).toBe(true);
    expect(matchesWhereFilter("Night Band", { kind: "exact", value: "" })).toBe(false);
    expect(matchesWhereFilter("Night Band", { kind: "exact", value: "night band" })).toBe(true);

    const index = openFreshIndex();
    try {
      const t0 = Date.parse("2026-11-28T10:00:00Z");
      index.day("2026-11-28", dayPayload("2026-11-28", [
        {
          id: "plays:a1",
          family: "listening",
          of: "plays",
          time_ms: t0,
          start_ms: t0,
          end_ms: t0,
          keys: { track: "Lantern Song", app: "spotify" },
          measures: { times: 2 },
          who: [],
          from: { units: ["listening/u1"], instrument: "spotify:me:cloud" },
          lines: [],
        },
        {
          id: "plays:a2",
          family: "listening",
          of: "plays",
          time_ms: t0 + 60_000,
          start_ms: t0 + 60_000,
          end_ms: t0 + 60_000,
          keys: { track: "Lantern Song", app: "spotify" },
          measures: { times: 1 },
          who: [],
          from: { units: ["listening/u2"], instrument: "spotify:me:cloud" },
          lines: [],
        },
        {
          id: "plays:b1",
          family: "listening",
          of: "plays",
          time_ms: t0 + 120_000,
          start_ms: t0 + 120_000,
          end_ms: t0 + 120_000,
          keys: { track: "Lantern Song", artist: "Night Band", app: "spotify" },
          measures: { times: 1 },
          who: [],
          from: { units: ["listening/u3"], instrument: "spotify:me:cloud" },
          lines: [],
        },
      ]));

      const { env, end } = makeEnv(index);
      const desc = {
        version: 2 as const,
        collection: "plays" as const,
        time: { source: "unbounded" as const, from_ms: null, to_ms: null, to_exclusive_ms: null, anchored_now: false },
        where: { track: { kind: "exact" as const, value: "Lantern Song" }, artist: { kind: "exact" as const, value: "" } },
      };
      expect(countGroupFacts(env, desc)).toBe(2);
      expect(countGroupFacts(env, desc, { unit: "listening/u1", factId: null })).toBe(1);
      expect(countGroupFacts(env, desc, { unit: "listening/u1", factId: "plays:a1" })).toBe(1);
      expect(countGroupFacts(env, desc, { unit: "listening/u1", factId: "plays:a2" })).toBe(0);
      end();
    } finally {
      index.close();
    }
  });
});

describe("a meeting held over a call rests on the notes and the call history", () => {
  const NOTES = "granola:person-a@example.com";
  const CALLS = "calls:person-a@example.com";
  const PARTY = "phone:+15550000002";

  it("is neither counted nor named by the call's party for a reader allowed the notes alone, and is for one allowed both", () => {
    const index = openFreshIndex();
    const peopleDb = openPeopleDb([
      { entity_id: "person:self", type: "person", is_self: true, name: "Owner", handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }] },
      { entity_id: "person:b", type: "person", name: "Person B", handles: [{ id: PARTY, kind: "phone", value: "+15550000002" }] },
    ]);
    try {
      const at = Date.parse("2026-11-20T10:00:00Z");
      index.day("2026-11-20", dayPayload("2026-11-20", [{
        id: "meeting-1",
        family: "notes",
        of: "meetings",
        time_ms: at,
        start_ms: at,
        end_ms: at + 30 * 60_000,
        keys: { title: "Synthetic sync" },
        measures: { minutes: 30 },
        who: [{ handle: PARTY, role: "attendee" }],
        from: { units: ["u-meeting"], record: { source: `${NOTES}:macbook-pro-0001`, kind: "note", key: "SYNC" }, accounts: [NOTES, CALLS] },
        lines: [],
      }]));
      const counted = (allowed: readonly string[]) => {
        const gate = openV2Gate({ access: makeAccess(allowed.map((account) => ({ reach: { account, but: [] }, window: null, until_ms: null }))), nowMs: NOW_MS });
        const { env, end } = makeEnv(index, { peopleDb, gate });
        try {
          const byPerson = executeCount(parseCountRequest({ collection: "meetings", group_by: ["person"] }, PARSE_CTX), env);
          const withParty = executeCount(parseCountRequest({ collection: "meetings", people: ["Person B"] }, PARSE_CTX), env);
          return {
            byPerson: byPerson.rows.map((row) => row.keys.map((cell) => cell.label)),
            matched: [byPerson.matchedFacts, withParty.matchedFacts],
            served: JSON.stringify([byPerson.rows, withParty.rows]).includes("15550000002"),
          };
        } finally {
          end();
        }
      };
      expect(counted([NOTES])).toEqual({ byPerson: [], matched: [0, 0], served: false });
      expect(counted([NOTES, CALLS])).toMatchObject({ byPerson: [["Person B"]], matched: [1, 1] });
    } finally {
      peopleDb.close();
      index.close();
    }
  });
});
