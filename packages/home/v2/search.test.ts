import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { civilDay, openHomeFolder, type DaySettings } from "@lifestreamprotocol/core";
import type { Access } from "@lifestreamprotocol/privacy";
import { presenceOver } from "../presence.js";
import type { ScreenSegment, ScreenSource } from "../screen-index.js";
import { openPeopleDb } from "../test/people-db.js";
import { VectorScan } from "../screen-vectors.js";
import { UNTIMED } from "../search-scan.js";
import { assertWalk, Work } from "../work.js";
import { parseSearchRequest } from "./contract.js";
import { openV2Gate } from "./gate.js";
import { familyTagV2, INDEX_V2_VECTOR_DIM, IndexV2, type BurstItemInput, type RecordEntryV2 } from "./index-db.js";
import { readScreenV2, ScreenV2Index } from "./screen-db.js";
import { formatTagsAnchor } from "./tokens.js";
import {
  embedWithSoftDeadline,
  executeSearch,
  QueryEmbedCache,
  recencyMultiplier,
  scanInOrder,
  SEARCH_SQL,
  unitPriorOf,
  type SearchHit,
  type SearchItemHit,
  type SearchScreenHit,
  type SearchThreadClusterHit,
} from "./search.js";

const CLOCK: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW = Date.parse("2026-11-29T12:00:00Z");
const MODEL = "embeddinggemma-2-q8-384";

function makeBasisVector(axis: number, dim = 512): Float32Array {
  const vec = new Float32Array(dim);
  vec[axis % dim] = 1;
  return vec;
}

function mixVectors(a: Float32Array, b: Float32Array, wa: number, wb: number): Float32Array {
  const out = new Float32Array(a.length);
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const v = a[i]! * wa + b[i]! * wb;
    out[i] = v;
    sum += v * v;
  }
  const inv = sum > 0 ? 1 / Math.sqrt(sum) : 1;
  for (let i = 0; i < out.length; i++) out[i] = out[i]! * inv;
  return out;
}

function makeScreenSource(segments: readonly ScreenSegment[]): ScreenSource {
  return {
    segments: (machine, day) => segments.filter((s) => s.machine === machine && civilDay(s.start_ms, CLOCK) === day),
  };
}

describe("v2 5-primitive hybrid search engine", () => {
  const dirs: string[] = [];

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function makeStores(opts: { meaning?: false | string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "lifestream-v2-search-"));
    dirs.push(dir);
    mkdirSync(join(dir, "days"), { recursive: true });
    const folder = openHomeFolder(dir);
    const indexFile = join(dir, "machine", "search", "home-1", "index-v2.db");
    const screenFile = join(dir, "machine", "search", "home-1", "screen-v2.db");
    IndexV2.write(folder, indexFile, () => true, 0, { clock: CLOCK, meaning: opts.meaning ?? false }).finish();
    const index = IndexV2.write(folder, indexFile, () => true, 0, { clock: CLOCK, meaning: opts.meaning ?? false });
    const screenFolder = openHomeFolder(dirname(screenFile));
    ScreenV2Index.write(screenFolder, screenFile, { days: CLOCK, meaning: opts.meaning ?? false }, () => true).finish();
    const screen = ScreenV2Index.write(screenFolder, screenFile, { days: CLOCK, meaning: opts.meaning ?? false }, () => true);
    return { dir, folder, screenFolder, indexFile, screenFile, index, screen };
  }

  it("verifies assertWalk and zero SorterOpen on every SEARCH_SQL query", () => {
    const { index, screen } = makeStores();
    try {
      index.snapshot((read) => {
        for (const sql of Object.values(SEARCH_SQL)) {
          assertWalk(read.db, sql);
          const params = new Array((sql.match(/\?/g) ?? []).length).fill(null);
          const opcodes = (read.db.prepare(`EXPLAIN ${sql}`).all(...params) as { opcode: string }[]).map((row) => row.opcode);
          expect(opcodes, sql).not.toContain("SorterOpen");
        }
      });
    } finally {
      index.close();
      screen.close();
    }
  });

  it("handles time bounds, filterless through-now scope, future scheduled items, and limit clamping", async () => {
    const { index, screen } = makeStores();
    const pastMs = Date.parse("2026-11-20T10:00:00Z");
    const futureMs = Date.parse("2026-12-05T10:00:00Z");
    const entries: RecordEntryV2[] = [
      {
        record: { source: "apple-notes:local:mac", kind: "note", key: "n-past" },
        family: "notes",
        version: "v1",
        start_ms: pastMs,
        end_ms: pastMs,
        title: "Past Note",
        text: "Quarterly architecture review completed.",
        who: [],
        link: null,
      },
      {
        record: { source: "google-calendar:owner@example.com:mac", kind: "event", key: "e-future" },
        family: "calendar",
        version: "v1",
        start_ms: futureMs,
        end_ms: futureMs + 3_600_000,
        title: "Upcoming Flight to Delhi",
        text: "Scheduled flight 6E-402 departing 07:15.",
        who: [],
        link: null,
      },
    ];
    for (const e of entries) index.putStandalone(e);

    const held = index.hold();
    try {
      const bare = await executeSearch(
        parseSearchRequest({ limit: 150 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(bare.scope).toBe("through now");
      expect(bare.limit).toBe(100);
      expect(bare.clampedLimit).toBe(true);
      expect(bare.semanticStatus).toBe("skipped");
      expect(bare.hits).toHaveLength(1);
      expect((bare.hits[0] as SearchItemHit).title).toBe("Past Note");

      const openFrom = await executeSearch(
        parseSearchRequest({ from: "2026-11-01" }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(openFrom.scope).toBeUndefined();
      expect(openFrom.hits).toHaveLength(2);
      expect((openFrom.hits[0] as SearchItemHit).title).toBe("Upcoming Flight to Delhi");
    } finally {
      held.end();
      index.close();
      screen.close();
    }
  });

  it("supports skeletons typo recovery, rare-term OR backoff, and inline (full) vs ~240-char snippet highlights", async () => {
    const { index, screen } = makeStores();
    const t = Date.parse("2026-11-18T14:00:00Z");
    const longPrefix = "alpha ".repeat(40);
    const longSuffix = "omega ".repeat(40);
    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-k8s" },
      family: "notes",
      version: "v1",
      start_ms: t,
      end_ms: t,
      title: "Cluster Plan",
      text: `${longPrefix}Deploying kubernetes cluster migration with helm charts.${longSuffix}`,
      who: [],
      link: null,
    });
    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-short" },
      family: "notes",
      version: "v1",
      start_ms: t + 60_000,
      end_ms: t + 60_000,
      title: "Quick Note",
      text: "Check telemetry dashboard for latency spikes.",
      who: [],
      link: null,
    });

    const held = index.hold();
    try {
      const typoRes = await executeSearch(
        parseSearchRequest({ query: "kbrnts" }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(typoRes.hits).toHaveLength(1);
      const longHit = typoRes.hits[0] as SearchItemHit;
      expect(longHit.full).toBe(false);
      expect(longHit.charLen).toBeGreaterThan(300);
      expect(longHit.snippet).toContain("«kubernetes»");
      expect(longHit.snippet.startsWith("…")).toBe(true);
      expect(longHit.snippet.endsWith("…")).toBe(true);

      const backoffRes = await executeSearch(
        parseSearchRequest({ query: "telemetry latency nonexistentterm" }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(backoffRes.hits).toHaveLength(1);
      const shortHit = backoffRes.hits[0] as SearchItemHit;
      expect(shortHit.full).toBe(true);
      expect(shortHit.snippet).toContain("«telemetry»");
      expect(shortHit.snippet).toContain("«latency»");
    } finally {
      held.end();
      index.close();
      screen.close();
    }
  });

  it("fuses 2-stage .b1 -> .q8 vectors with query-adaptive RRF, caches query embeddings, and falls back on soft deadline", async () => {
    const { folder, screenFile, index, screen } = makeStores({ meaning: MODEL });
    const t = Date.parse("2026-11-18T10:00:00Z");
    const vFinance = makeBasisVector(3, INDEX_V2_VECTOR_DIM);
    const vTravel = makeBasisVector(9, INDEX_V2_VECTOR_DIM);
    const vMixed = mixVectors(vFinance, vTravel, 0.2, 0.98);

    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-sem" },
      family: "notes",
      version: "v1",
      start_ms: t,
      end_ms: t,
      title: "Itinerary",
      text: "Boarding pass for airport lounge access.",
      who: [],
      link: null,
    });
    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-lex" },
      family: "notes",
      version: "v1",
      start_ms: t + 1_000,
      end_ms: t + 1_000,
      title: "Code 6E402",
      text: "Reference 6E-402 booked.",
      who: [],
      link: null,
    });

    const queued = index.queued(10);
    expect(queued).toHaveLength(2);
    const replies = queued.map((q) => ({
      textHash: q.textHash,
      vector: q.text.includes("Boarding") ? vTravel : vFinance,
    }));
    const landed = index.land({ model: MODEL, generation: index.generation() }, replies);
    expect(landed.landed).toBe(2);

    const scanner = new VectorScan(folder);
    const cache = new QueryEmbedCache(2);
    let embedCalls = 0;

    const held = index.hold();
    try {
      const nlRes = await executeSearch(
        parseSearchRequest({ query: "airplane trip" }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          embedModel: MODEL,
          embedCache: cache,
          embedQuery: async () => {
            embedCalls++;
            return vMixed;
          },
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(nlRes.semanticStatus).toBe("used");
      expect(nlRes.embedCached).toBe(false);
      expect(nlRes.hits).toHaveLength(1);
      expect((nlRes.hits[0] as SearchItemHit).title).toBe("Itinerary");

      const cachedRes = await executeSearch(
        parseSearchRequest({ query: "airplane trip" }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          embedModel: MODEL,
          embedCache: cache,
          embedQuery: async () => {
            embedCalls++;
            return vMixed;
          },
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(cachedRes.embedCached).toBe(true);
      expect(embedCalls).toBe(1);

      let aborted = false;
      const fallbackRes = await executeSearch(
        parseSearchRequest({ query: "6E402" }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          embedModel: MODEL,
          embedDeadlineMs: 15,
          embedQuery: (_text, signal) => new Promise((_resolve) => {
            signal?.addEventListener("abort", () => {
              aborted = true;
            });
          }),
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(fallbackRes.semanticStatus).toBe("unavailable");
      expect(aborted).toBe(true);
      expect(fallbackRes.hits).toHaveLength(1);
      expect((fallbackRes.hits[0] as SearchItemHit).title).toBe("Code 6E402");

      const pureNeg = await executeSearch(
        parseSearchRequest({ query: "-airport" }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          embedQuery: async () => vTravel,
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(pureNeg.semanticStatus).toBe("skipped");

      const cappedVec = await executeSearch(
        parseSearchRequest({ query: "airplane trip" }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          embedModel: MODEL,
          vectorMaxRows: 1,
          embedQuery: async () => vTravel,
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(cappedVec.capped).toBe(true);
      expect(cappedVec.scannedFrom).toBe("2026-01-01");

      cache.set(MODEL, "q1", vFinance);
      cache.set(MODEL, "q2", vTravel);
      cache.set(MODEL, "q3", vMixed);
      expect(cache.size).toBe(2);
      expect(cache.get(MODEL, "q1")).toBeUndefined();
      expect(cache.get(MODEL, "q3")).toBeDefined();

      const deadRes = await embedWithSoftDeadline(async () => {
        throw new Error("embedder offline");
      }, "test", 20);
      expect(deadRes.vector).toBeNull();
      expect(deadRes.failed).toBe(true);
    } finally {
      held.end();
      await scanner.close();
      index.close();
      screen.close();
      expect(screenFile).toContain("screen-v2.db");
    }
  });

  it("enforces M_recency (including future events without singularity), M_prior (bulk mail & passive), echo suppression, 35% screen cap, and (thread, day) collapsing", async () => {
    const { screenFolder, screenFile, index, screen } = makeStores();
    const baseMs = Date.parse("2026-11-18T14:00:00Z");

    expect(recencyMultiplier(NOW + 7 * 86_400_000, NOW, false)).toBeCloseTo(1.6, 5);
    expect(recencyMultiplier(NOW + 44 * 86_400_000, NOW, false)).toBeCloseTo(1.3, 5);
    expect(recencyMultiplier(NOW - 30 * 86_400_000, NOW, false)).toBeCloseTo(1.3, 5);
    expect(recencyMultiplier(NOW - 30 * 86_400_000, NOW, true)).toBe(1.0);

    const burstItems: BurstItemInput[] = Array.from({ length: 6 }, (_, i) => ({
      family: "messages",
      source: "whatsapp:+15550000001:mac",
      threadKey: "wa:alex",
      start_ms: baseMs + i * 30_000,
      sender: [i % 2 === 0 ? "phone:+15550000001" : "phone:+15550000012"],
      who: ["phone:+15550000001", "phone:+15550000012"],
      text: `Message ${i + 1}: summit budget approval confirmed.`,
    }));
    index.putBurstItems(burstItems, NOW);

    index.putStandalone({
      record: { source: "gmail:owner@example.com:mac", kind: "mail", key: "m-real" },
      family: "mail",
      version: "v1",
      start_ms: baseMs,
      end_ms: baseMs,
      title: "Summit Budget",
      text: "Personal email about summit budget approval.",
      who: ["email:alex@example.com"],
      link: null,
      bulk: false,
    });
    index.putStandalone({
      record: { source: "gmail:owner@example.com:mac", kind: "mail", key: "m-bulk" },
      family: "mail",
      version: "v1",
      start_ms: baseMs,
      end_ms: baseMs,
      title: "Summit Budget Newsletter",
      text: "Promotional newsletter about summit budget approval.",
      who: [],
      link: null,
      bulk: true,
    });
    index.putStandalone({
      record: { source: "chrome:local:mac", kind: "visit", key: "w-1" },
      family: "web",
      version: "v1",
      start_ms: baseMs,
      end_ms: baseMs,
      title: "Summit Budget Blog",
      text: "Article about summit budget approval.",
      who: [],
      link: null,
    });

    const segments: ScreenSegment[] = [
      {
        machine: "macbook-pro-0001",
        start_ms: baseMs + 5 * 60_000,
        end_ms: baseMs + 10 * 60_000,
        version: "s1",
        frames: [
          {
            t: baseMs + 6 * 60_000,
            app: "Arc",
            title: "Gmail — Summit Budget",
            site: null,
            lines: ["Personal email about summit budget approval.", "Echo line on screen"],
          },
        ],
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        machine: "macbook-pro-0001",
        start_ms: Date.parse(`2026-11-1${i + 1}T09:00:00Z`),
        end_ms: Date.parse(`2026-11-1${i + 1}T09:05:00Z`),
        version: `s-distinct-${i}`,
        frames: [
          {
            t: Date.parse(`2026-11-1${i + 1}T09:01:00Z`),
            app: `Editor${i}`,
            title: `DistinctWindow${i}`,
            site: null,
            lines: [`Distinct screen content ${i} mentioning summit budget.`],
          },
        ],
      })),
    ];

    const screenSrc = makeScreenSource(segments);
    screen.rebuild("macbook-pro-0001", "2026-11-18", screenSrc);
    for (let i = 0; i < 4; i++) {
      screen.rebuild("macbook-pro-0001", `2026-11-1${i + 1}`, screenSrc);
    }

    const screenReadDb = readScreenV2(screenFolder, screenFile)!;
    const held = index.hold();
    try {
      const grouped = await executeSearch(
        parseSearchRequest({ query: "summit budget", limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
      );

      const clusterHits = grouped.hits.filter((h): h is SearchThreadClusterHit => h.kind === "thread");
      expect(clusterHits).toHaveLength(1);
      expect(clusterHits[0]!.totalMatchedItems).toBe(6);
      expect(clusterHits[0]!.items).toHaveLength(4);
      for (let i = 1; i < clusterHits[0]!.items.length; i++) {
        expect(clusterHits[0]!.items[i]!.startMs!).toBeGreaterThanOrEqual(clusterHits[0]!.items[i - 1]!.startMs!);
      }

      const itemHits = grouped.hits.filter((h): h is SearchItemHit => h.kind === "item");
      const realMail = itemHits.find((h) => h.title === "Summit Budget");
      const bulkMail = itemHits.find((h) => h.title === "Summit Budget Newsletter");
      const webHit = itemHits.find((h) => h.title === "Summit Budget Blog");
      expect(realMail).toBeDefined();
      expect(bulkMail).toBeDefined();
      expect(webHit).toBeDefined();
      expect(unitPriorOf(realMail!.unit)).toBe(1.15);
      expect(unitPriorOf(webHit!.unit)).toBe(0.8);
      expect(unitPriorOf(bulkMail!.unit)).toBe(0.75);
      expect(realMail!.score).toBeGreaterThan(webHit!.score);
      expect(webHit!.score).toBeGreaterThan(bulkMail!.score);

      const screenHits = grouped.hits.filter((h): h is SearchScreenHit => h.kind === "screen");
      expect(screenHits.some((h) => h.episode.app === "Arc")).toBe(false);
      expect(screenHits.length).toBeLessThanOrEqual(Math.ceil(0.35 * 5));

      const screenOnly = await executeSearch(
        parseSearchRequest({ query: "summit budget", families: ["screen"], limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
      );
      expect(screenOnly.hits.length).toBe(5);

      const ungrouped = await executeSearch(
        parseSearchRequest({ query: "summit budget", group_by: "none", families: ["messages"], limit: 10 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(ungrouped.hits).toHaveLength(6);
      expect(ungrouped.hits.every((h) => h.kind === "item")).toBe(true);

      const screenCapPage1 = await executeSearch(
        parseSearchRequest({ query: "DistinctWindow0 OR DistinctWindow1 OR DistinctWindow2 OR DistinctWindow3 OR summit", families: ["notes", "screen"], limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
      );
      expect(screenCapPage1.hits.length).toBe(5);

      const screenHeavyPage1 = await executeSearch(
        parseSearchRequest({ query: "Distinct", limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
      );
      const page1Screens = screenHeavyPage1.hits.filter((h) => h.kind === "screen");
      expect(page1Screens.length).toBeLessThanOrEqual(Math.ceil(0.35 * 5));
      expect(screenHeavyPage1.hasMore).toBe(true);
      expect(screenHeavyPage1.nextCursor).toBeDefined();

      const screenHeavyPage2 = await executeSearch(
        parseSearchRequest({ query: "Distinct", limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
        screenHeavyPage1.nextCursor,
      );
      expect(screenHeavyPage2.hits.length).toBe(2);
      const page1Ids = new Set(screenHeavyPage1.hits.map((h) => (h as SearchScreenHit).episodeId));
      for (const hit of screenHeavyPage2.hits) {
        expect(page1Ids.has((hit as SearchScreenHit).episodeId)).toBe(false);
      }
    } finally {
      held.end();
      screenReadDb.close();
      index.close();
      screen.close();
    }
  });

  it("enforces Chat ask self-exclusion, people/place/phone filters, and capped FTS scanned_from", async () => {
    const { index, screen } = makeStores();
    const blrMs = Date.parse("2026-11-18T10:00:00Z");
    const lonMs = Date.parse("2026-11-22T10:00:00Z");

    index.putBurstItems(
      [
        {
          family: "ai",
          source: "ask:local:home-1",
          threadKey: "ask:chat-1",
          start_ms: blrMs,
          text: "Internal Chat question about project roadmap.",
        },
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa:alex-dm",
          start_ms: blrMs + 60_000,
          sender: ["phone:+15550000012"],
          who: ["phone:+15550000001", "phone:+15550000012"],
          text: "Alex discussing project roadmap in Bengaluru.",
        },
        {
          family: "callaudio",
          source: "mac-audio:mac",
          threadKey: "callaudio:c1",
          start_ms: lonMs,
          sender: ["phone:+15550000012", "phone:+15550000099"],
          who: ["phone:+15550000012", "phone:+15550000099"],
          text: "Call audio about project roadmap in London.",
        },
      ],
      NOW,
    );

    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:alex",
          type: "person",
          name: "Alex Rivera",
          handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012" }],
          score: 9,
        },
        {
          entity_id: "person:jordan",
          type: "person",
          name: "Jordan Lee",
          handles: [{ id: "phone:+15550000099", kind: "phone", value: "+15550000099" }],
          score: 8,
        },
      ],
      [
        {
          person_id: "person:alex",
          kind: "messages",
          thread_key: "wa:alex-dm",
          title: "Alex Rivera",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 10,
          last_ms: blrMs,
          rank_score: 5,
        },
      ],
    );
    const placesDb = openPeopleDb([
      { entity_id: "place:office", type: "place", name: "Office", subtitle: "Bengaluru, India", score: 8 },
    ]);
    const presence = presenceOver({
      version: "p-1",
      areas: [
        { id: 1, place: "Office", city: "Bengaluru", city_id: "blr", region: "Karnataka", country: "India", country_code: "IN", zone: "Asia/Kolkata" },
        { id: 2, place: null, city: "London", city_id: "lon", region: null, country: "United Kingdom", country_code: "GB", zone: "Europe/London" },
      ],
      pieces: [
        [Date.parse("2026-11-18T00:00:00Z"), Date.parse("2026-11-19T00:00:00Z"), 1, null, "Asia/Kolkata", []],
        [Date.parse("2026-11-22T00:00:00Z"), Date.parse("2026-11-23T00:00:00Z"), 2, null, "Europe/London", []],
      ],
      placed: [
        ["2026-11-18", 1, false],
        ["2026-11-22", 2, false],
      ],
    });

    const held = index.hold();
    try {
      const chatRes = await executeSearch(
        parseSearchRequest({ query: "project roadmap" }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, caller: "chat", clock: CLOCK, nowMs: NOW },
      );
      expect(chatRes.hits.some((h) => h.kind === "thread" && h.threadKey === "ask:chat-1")).toBe(false);

      const chatAskExplicit = await executeSearch(
        parseSearchRequest({ query: "project roadmap", sources: ["ask"] }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, caller: "chat", clock: CLOCK, nowMs: NOW },
      );
      expect(chatAskExplicit.hits).toHaveLength(1);

      const bothPeople = await executeSearch(
        parseSearchRequest({ query: "project roadmap", people: ["Alex Rivera", "Jordan Lee"], people_mode: "all" }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, peopleDb, clock: CLOCK, nowMs: NOW },
      );
      expect(bothPeople.hits).toHaveLength(1);
      expect((bothPeople.hits[0] as SearchThreadClusterHit).family).toBe("callaudio");

      const phoneAlias = await executeSearch(
        parseSearchRequest({ query: "project roadmap", families: ["phone"] }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(phoneAlias.hits).toHaveLength(1);
      expect((phoneAlias.hits[0] as SearchThreadClusterHit).family).toBe("callaudio");

      const inLondon = await executeSearch(
        parseSearchRequest({ query: "project roadmap", place: "United Kingdom" }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, placesDb, presence, clock: CLOCK, nowMs: NOW },
      );
      expect(inLondon.hits).toHaveLength(1);
      expect((inLondon.hits[0] as SearchThreadClusterHit).day).toBe("2026-11-22");

      const atOffice = await executeSearch(
        parseSearchRequest({ query: "project roadmap", place: "Office" }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, placesDb, presence, caller: "chat", clock: CLOCK, nowMs: NOW },
      );
      expect(atOffice.hits).toHaveLength(1);
      expect((atOffice.hits[0] as SearchThreadClusterHit).day).toBe("2026-11-18");

      const cappedFts = await executeSearch(
        parseSearchRequest({ query: "project roadmap", families: ["messages", "callaudio", "ai"] }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, ftsBudget: 1, clock: CLOCK, nowMs: NOW, work: new Work(10_000, false) },
      );
      expect(cappedFts.capped).toBe(true);
      expect(cappedFts.scannedFrom).not.toBeNull();
    } finally {
      held.end();
      peopleDb.close();
      placesDb.close();
      index.close();
      screen.close();
    }
  });

  it("walks chronological query results without BM25 truncation and paginates deep browse via keyset cursors", async () => {
    const { index, screen } = makeStores();
    const baseMs = Date.parse("2026-01-01T00:00:00Z");

    for (let i = 0; i < 165; i++) {
      const ts = baseMs + i * 3_600_000;
      const body = i < 155
        ? `beacon beacon beacon beacon old entry ${i}`
        : `single beacon newest entry ${i}`;
      index.putStandalone({
        record: { source: "apple-notes:local:mac", kind: "note", key: `n-${i}` },
        family: "notes",
        version: "v1",
        start_ms: ts,
        end_ms: ts,
        title: `Entry ${i}`,
        text: body,
        who: [],
        link: null,
      });
    }

    const held = index.hold();
    try {
      const newest1 = await executeSearch(
        parseSearchRequest({ query: "beacon", order: "newest", limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(newest1.hits.map((h) => (h as SearchItemHit).title)).toEqual([
        "Entry 164",
        "Entry 163",
        "Entry 162",
        "Entry 161",
        "Entry 160",
      ]);
      expect(newest1.hasMore).toBe(true);
      expect(newest1.nextCursor?.cursorUnitSlot).toBeDefined();

      const newest2 = await executeSearch(
        parseSearchRequest({ query: "beacon", order: "newest", limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
        newest1.nextCursor,
      );
      expect(newest2.hits.map((h) => (h as SearchItemHit).title)).toEqual([
        "Entry 159",
        "Entry 158",
        "Entry 157",
        "Entry 156",
        "Entry 155",
      ]);

      const oldest1 = await executeSearch(
        parseSearchRequest({ query: "beacon", order: "oldest", limit: 3 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(oldest1.hits.map((h) => (h as SearchItemHit).title)).toEqual(["Entry 0", "Entry 1", "Entry 2"]);

      const seenTitles = new Set<string>();
      let cursor = undefined;
      for (let page = 0; page < 10; page++) {
        const res = await executeSearch(
          parseSearchRequest({ families: ["notes"], order: "newest", limit: 20 }, { now_ms: NOW, settings: CLOCK }),
          { indexV2: held.read, clock: CLOCK, nowMs: NOW },
          cursor,
        );
        for (const h of res.hits) seenTitles.add((h as SearchItemHit).title);
        cursor = res.nextCursor;
        if (!res.hasMore) break;
      }
      expect(seenTitles.size).toBe(165);
      expect(cursor).toBeUndefined();
    } finally {
      held.end();
      index.close();
      screen.close();
    }
  });

  it("browses a person over a busy month to the match on the 1st, says a complete day is complete, and says what a capped scan left with a cursor that goes on", async () => {
    const { index, screen } = makeStores();
    const first = Date.parse("2026-11-01T09:00:00Z");
    const busyFrom = Date.parse("2026-11-02T00:00:00Z");
    const busy = 1_200;
    for (let i = 0; i < busy; i++) {
      const at = busyFrom + Math.floor((i * 28 * 86_400_000) / busy);
      index.putStandalone({
        record: { source: "apple-notes:local:mac", kind: "note", key: `busy-${i}` },
        family: "notes",
        version: "v1",
        start_ms: at,
        end_ms: at,
        title: `Busy ${i}`,
        text: `a synthetic busy note ${i}`,
        who: [],
        link: null,
      });
    }
    index.putBurstItems([{
      family: "messages",
      source: "whatsapp:+15550000001:mac",
      threadKey: "wa:sam-dm",
      start_ms: first,
      sender: ["phone:+15550000077"],
      who: ["phone:+15550000001", "phone:+15550000077"],
      text: "a synthetic message on the first",
    }], NOW);
    const peopleDb = openPeopleDb(
      [{ entity_id: "person:sam", type: "person", name: "Sam Example", handles: [{ id: "phone:+15550000077", kind: "phone", value: "+15550000077" }], score: 5 }],
      [{ person_id: "person:sam", kind: "messages", thread_key: "wa:sam-dm", title: "Sam Example", source_slug: "whatsapp", is_group: false, msg_count: 1, last_ms: first, rank_score: 5 }],
    );
    const ctx = { now_ms: NOW, settings: CLOCK };
    const dayOf = (hit: SearchHit): string => (hit.kind === "screen" ? hit.episode.day : hit.day);
    const held = index.hold();
    try {
      const person = await executeSearch(
        parseSearchRequest({ people: ["Sam Example"], from: "2026-11-01", to: "2026-11-30", limit: 10 }, ctx),
        { indexV2: held.read, peopleDb, clock: CLOCK, nowMs: NOW, work: new Work(1_000, false) },
      );
      expect(person.hits.map(dayOf)).toEqual(["2026-11-01"]);
      expect([person.capped, person.scannedFrom, person.nextCursor, person.hasMore]).toEqual([false, null, undefined, false]);

      const oneDay = await executeSearch(
        parseSearchRequest({ families: ["notes"], date: "2026-11-15", limit: 100, group_by: "none" }, ctx),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(oneDay.hits.length).toBeGreaterThan(0);
      expect(oneDay.hits.every((hit) => dayOf(hit) === "2026-11-15")).toBe(true);
      expect([oneDay.capped, oneDay.scannedFrom, oneDay.nextCursor, oneDay.hasMore]).toEqual([false, null, undefined, false]);

      const request = parseSearchRequest({ sources: ["whatsapp"], from: "2026-11-01", to: "2026-11-30", limit: 10 }, ctx);
      const capped = await executeSearch(request, { indexV2: held.read, clock: CLOCK, nowMs: NOW, work: new Work(150, false) });
      expect(capped.hits).toEqual([]);
      expect(capped.capped).toBe(true);
      expect(capped.unscanned?.from).toBe("2026-11-01");
      expect(capped.scannedFrom! > "2026-11-01").toBe(true);
      expect(capped.nextCursor?.cursorUnitSlot).toBeDefined();

      let cursor = capped.nextCursor;
      const found: string[] = [];
      for (let call = 0; call < 20 && cursor !== undefined && found.length === 0; call++) {
        const next = await executeSearch(request, { indexV2: held.read, clock: CLOCK, nowMs: NOW, work: new Work(150, false) }, cursor);
        found.push(...next.hits.map(dayOf));
        cursor = next.nextCursor;
      }
      expect(found).toEqual(["2026-11-01"]);
    } finally {
      held.end();
      peopleDb.close();
      index.close();
      screen.close();
    }
  });

  it("walks family-tagged units across year shards in slot order, lines with no time included, so a resumed walk loses no year in either direction", () => {
    const { index, screen } = makeStores();
    const at2025 = Date.parse("2025-03-10T09:00:00Z");
    const at2026 = Date.parse("2026-11-10T09:00:00Z");
    const atom = (n: number, start: number | null, text: string) => ({ n, family: "health", unit: `health/${n}`, start_ms: start, end_ms: start, text });
    index.day("2025-03-10", { inputs: "in-2025", mtime_us: 1, atoms: [atom(1, at2025, "synthetic walk 2025")] });
    index.day("2026-11-10", {
      inputs: "in-2026",
      mtime_us: 1,
      atoms: [atom(1, at2026, "synthetic walk 2026"), atom(2, null, "synthetic heading one"), atom(3, null, "synthetic heading two")],
    });
    const held = index.hold();
    try {
      const match = formatTagsAnchor(familyTagV2("health"));
      const walk = (newest: boolean) => {
        const seen: string[] = [];
        const work = new Work(10_000, false);
        const scan = scanInOrder(
          (lo, hi) => held.read.walkUnitsMatching({ match, fromSlot: lo, toSlot: hi, newest, limit: 2 }, work),
          (unit) => unit.slot,
          { lo: UNTIMED, hi: Number.MAX_SAFE_INTEGER, newest },
          20,
          100,
          (unit) => {
            seen.push(unit.body);
            return true;
          },
        );
        return { seen, stopped: scan.stopped };
      };
      const newest = walk(true);
      const oldest = walk(false);
      expect([newest.stopped, oldest.stopped]).toEqual([null, null]);
      expect(newest.seen.slice(0, 2)).toEqual(["synthetic walk 2026", "synthetic walk 2025"]);
      expect(new Set(newest.seen.slice(2))).toEqual(new Set(["synthetic heading one", "synthetic heading two"]));
      expect(oldest.seen).toEqual([...newest.seen].reverse());
    } finally {
      held.end();
      index.close();
      screen.close();
    }
  });

  it("continues a capped browse from where each side stopped, the side that stopped full included, so no page repeats a line", async () => {
    const { index, screen, screenFolder, screenFile } = makeStores();
    const items: BurstItemInput[] = [];
    for (const day of ["2026-11-19", "2026-11-20"]) {
      const start = Date.parse(`${day}T00:10:00Z`);
      for (let i = 0; i < 210; i++) {
        items.push({
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa:busy",
          start_ms: start + i * 6 * 60_000,
          sender: ["phone:+15550000031"],
          who: ["phone:+15550000001", "phone:+15550000031"],
          text: `synthetic burst ${day} ${i}`,
        });
      }
    }
    index.putBurstItems(items, NOW);
    const segments: ScreenSegment[] = Array.from({ length: 30 }, (_, i) => {
      const start = Date.parse("2026-11-21T08:00:00Z") + i * 10 * 60_000;
      return {
        machine: "macbook-pro-0001",
        start_ms: start,
        end_ms: start + 5 * 60_000,
        version: `s-browse-${i}`,
        frames: [{ t: start + 60_000, app: `App${i}`, title: `Window ${i}`, site: null, lines: [`synthetic screen line ${i}`] }],
      };
    });
    screen.rebuild("macbook-pro-0001", "2026-11-21", makeScreenSource(segments));
    const screenDb = readScreenV2(screenFolder, screenFile)!;
    const request = parseSearchRequest({ from: "2026-11-19", to: "2026-11-21", limit: 100 }, { now_ms: NOW, settings: CLOCK });
    const held = index.hold();
    try {
      const probe = new Work(100_000, false);
      await executeSearch(request, { indexV2: held.read, clock: CLOCK, nowMs: NOW, work: probe });
      const budget = probe.spent + 25;

      const unitSlots: number[] = [];
      const screenIds: number[] = [];
      let cursor = undefined;
      let pages = 0;
      let firstCapped = false;
      do {
        const res: Awaited<ReturnType<typeof executeSearch>> = await executeSearch(
          request,
          { indexV2: held.read, screenDb, clock: CLOCK, nowMs: NOW, work: new Work(budget, false) },
          cursor,
        );
        if (pages === 0) firstCapped = res.capped;
        for (const hit of res.hits) {
          if (hit.kind === "thread") unitSlots.push(...hit.unitSlots);
          else if (hit.kind === "screen") screenIds.push(hit.episodeId);
        }
        cursor = res.nextCursor;
        pages++;
      } while (cursor !== undefined && pages < 6);

      expect(firstCapped).toBe(true);
      expect(cursor).toBeUndefined();
      expect(new Set(unitSlots).size).toBe(unitSlots.length);
      expect(new Set(screenIds).size).toBe(screenIds.length);
      expect(unitSlots).toHaveLength(420);
      expect(screenIds).toHaveLength(30);
    } finally {
      held.end();
      screenDb.close();
      index.close();
      screen.close();
    }
  });

  it("says a scan that read nothing searched nothing, and its cursor starts where it stood", async () => {
    const { index, screen } = makeStores();
    const at = Date.parse("2026-11-10T09:00:00Z");
    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-quiet" },
      family: "notes",
      version: "v1",
      start_ms: at,
      end_ms: at,
      title: "Quiet note",
      text: "a synthetic quiet note",
      who: [],
      link: null,
    });
    const request = parseSearchRequest({ from: "2026-11-01", to: "2026-11-30", limit: 5 }, { now_ms: NOW, settings: CLOCK });
    const held = index.hold();
    try {
      const starved = await executeSearch(request, { indexV2: held.read, clock: CLOCK, nowMs: NOW, work: new Work(1, false) });
      expect(starved.hits).toEqual([]);
      expect([starved.capped, starved.scannedFrom, starved.unscanned]).toEqual([true, null, { from: "2026-11-01", to: "2026-11-30", days: 30 }]);
      const next = await executeSearch(request, { indexV2: held.read, clock: CLOCK, nowMs: NOW }, starved.nextCursor);
      expect(next.hits.map((hit) => (hit.kind === "screen" ? hit.episode.day : hit.day))).toEqual(["2026-11-10"]);
    } finally {
      held.end();
      index.close();
      screen.close();
    }
  });

  it("enforces -negated and quoted phrases on semantic hits & screen backoff, filters burst slices by time, tightens echo suppression, exempts screen-only sources, seals without withheld, and caches late embeddings", async () => {
    const { folder, screenFolder, screenFile, index, screen } = makeStores({ meaning: MODEL });
    const t0 = Date.parse("2026-11-18T13:55:00Z");
    const vTravel = makeBasisVector(5, INDEX_V2_VECTOR_DIM);

    index.putBurstItems(
      [
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa:alex-flight",
          start_ms: t0,
          sender: ["phone:+15550000012"],
          who: ["phone:+15550000001", "phone:+15550000012"],
          text: "Early flight message before window.",
        },
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa:alex-flight",
          start_ms: t0 + 120_000,
          sender: ["phone:+15550000001"],
          who: ["phone:+15550000001", "phone:+15550000012"],
          text: "Yes, flight confirmation 6E-402, departing Friday 07:15.",
        },
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa:sealed-dm",
          start_ms: t0 + 180_000,
          sender: ["phone:+15550000099"],
          who: ["phone:+15550000001", "phone:+15550000099"],
          text: "Secret flight confirmation 6E-402 from sealed person.",
        },
      ],
      NOW,
    );

    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-sem-neg" },
      family: "notes",
      version: "v1",
      start_ms: t0,
      end_ms: t0,
      title: "Travel Exclude",
      text: "Boarding pass details with cancelled voucher.",
      who: [],
      link: null,
    });
    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-sem-keep" },
      family: "notes",
      version: "v1",
      start_ms: t0 + 1_000,
      end_ms: t0 + 1_000,
      title: "Travel Keep",
      text: "Boarding pass details for \"direct flight\" confirmed.",
      who: [],
      link: null,
    });

    const queued = index.queued(20);
    index.land(
      { model: MODEL, generation: index.generation() },
      queued.map((q) => ({ textHash: q.textHash, vector: vTravel })),
    );

    const segments: ScreenSegment[] = [
      {
        machine: "macbook-pro-0001",
        start_ms: t0 - 3 * 60_000,
        end_ms: t0 + 2 * 60_000,
        version: "s-mmt",
        frames: [
          {
            t: t0,
            app: "Arc",
            title: "MakeMyTrip — Flights BLR to DEL",
            site: "makemytrip.example",
            lines: ["Fare summary: 6E-402 Non-stop · Total 6,420 INR · Instant confirmation"],
          },
        ],
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        machine: "macbook-pro-0001",
        start_ms: Date.parse(`2026-11-1${i + 1}T10:00:00Z`),
        end_ms: Date.parse(`2026-11-1${i + 1}T10:05:00Z`),
        version: `s-only-${i}`,
        frames: [
          {
            t: Date.parse(`2026-11-1${i + 1}T10:01:00Z`),
            app: `Browser${i}`,
            title: `Flights tab ${i}`,
            site: null,
            lines: [`Fare confirmation 6E-402 option ${i} ${i === 0 ? "excludedword" : "direct flight"}`],
          },
        ],
      })),
    ];
    const screenSrc = makeScreenSource(segments);
    screen.rebuild("macbook-pro-0001", "2026-11-18", screenSrc);
    for (let i = 0; i < 4; i++) screen.rebuild("macbook-pro-0001", `2026-11-1${i + 1}`, screenSrc);

    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:sealed",
          type: "person",
          name: "Sealed Contact",
          handles: [{ id: "phone:+15550000099", kind: "phone", value: "+15550000099" }],
          score: 5,
        },
      ],
      [
        {
          person_id: "person:sealed",
          kind: "messages",
          thread_key: "wa:sealed-dm",
          title: "Sealed Contact",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 1,
          last_ms: t0 + 180_000,
          rank_score: 5,
        },
      ],
    );

    const screenReadDb = readScreenV2(screenFolder, screenFile)!;
    const scanner = new VectorScan(folder);
    const cache = new QueryEmbedCache(8);
    const held = index.hold();

    try {
      const semNeg = await executeSearch(
        parseSearchRequest({ query: 'journey "direct flight" -cancelled', families: ["notes"] }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          embedModel: MODEL,
          embedCache: cache,
          embedQuery: async () => vTravel,
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(semNeg.hits.map((h) => (h as SearchItemHit).title)).toEqual(["Travel Keep"]);

      const screenBackoffNeg = await executeSearch(
        parseSearchRequest({ query: 'fare option missingword -excludedword', sources: ["mac-screen"], limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
      );
      expect(screenBackoffNeg.hits.some((h) => h.kind === "screen" && h.snippet.includes("excludedword"))).toBe(false);

      const burstTimeFiltered = await executeSearch(
        parseSearchRequest({
          query: "flight",
          from: "2026-11-18T13:56:00Z",
          to: "2026-11-18T13:57:30Z",
          families: ["messages"],
        }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, clock: CLOCK, nowMs: NOW },
      );
      expect(burstTimeFiltered.hits).toHaveLength(1);
      const cluster = burstTimeFiltered.hits[0] as SearchThreadClusterHit;
      expect(cluster.items).toHaveLength(1);
      expect(cluster.items[0]!.slice.text).toContain("6E-402");

      const keepMakeMyTrip = await executeSearch(
        parseSearchRequest({ query: "6E-402 confirmation", limit: 10 }, { now_ms: NOW, settings: CLOCK }),
        { indexV2: held.read, screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
      );
      expect(keepMakeMyTrip.hits.some((h) => h.kind === "screen" && h.episode.name.includes("MakeMyTrip"))).toBe(true);

      const screenOnlyBySource = await executeSearch(
        parseSearchRequest({ query: "confirmation", sources: ["mac-screen"], limit: 5 }, { now_ms: NOW, settings: CLOCK }),
        { screenDb: screenReadDb, screenFile, clock: CLOCK, nowMs: NOW },
      );
      expect(screenOnlyBySource.hits).toHaveLength(5);

      const sealedSearch = await executeSearch(
        parseSearchRequest({ query: "6E-402", families: ["messages"] }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          peopleDb,
          clock: CLOCK,
          nowMs: NOW,
          gate: openV2Gate({ peopleDb, sealed: { people: ["person:sealed"] }, nowMs: NOW }),
        },
      );
      expect(sealedSearch.hits.some((h) => h.kind === "thread" && h.threadKey === "wa:sealed-dm")).toBe(false);
      expect(sealedSearch.withheld).toBe(false);

      let resolveLate!: (vec: Float32Array) => void;
      const latePromise = new Promise<Float32Array>((resolve) => {
        resolveLate = resolve;
      });
      const lateCache = new QueryEmbedCache(4);
      const timedOutRes = await executeSearch(
        parseSearchRequest({ query: "late embed check", families: ["notes"] }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          embedModel: MODEL,
          embedCache: lateCache,
          embedDeadlineMs: 10,
          embedQuery: () => latePromise,
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(timedOutRes.semanticStatus).toBe("unavailable");
      resolveLate(vTravel);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(lateCache.get(MODEL, "late embed check")).toBeDefined();
    } finally {
      held.end();
      await scanner.close();
      screenReadDb.close();
      peopleDb.close();
      index.close();
      screen.close();
    }
  });

  it("gates screen episodes via screenAccounts map on start_ms and supports pre-embedded queryVector directly", async () => {
    const { folder, screenFolder, screenFile, index, screen } = makeStores({ meaning: MODEL });
    const cutoff = Date.parse("2026-11-20T10:00:00Z");
    const vQuery = makeBasisVector(7, INDEX_V2_VECTOR_DIM);

    index.putStandalone({
      record: { source: "apple-notes:local:mac", kind: "note", key: "n-pre" },
      family: "notes",
      version: "v1",
      start_ms: cutoff + 60_000,
      end_ms: cutoff + 60_000,
      title: "Architecture Note",
      text: "Distributed consensus design document.",
      who: [],
      link: null,
    });
    const queued = index.queued(10);
    index.land(
      { model: MODEL, generation: index.generation() },
      queued.map((q) => ({ textHash: q.textHash, vector: vQuery })),
    );

    const segments: ScreenSegment[] = [
      {
        machine: "macbook-allowed",
        start_ms: cutoff + 5 * 60_000,
        end_ms: cutoff + 10 * 60_000,
        version: "s-ok",
        frames: [
          {
            t: cutoff + 6 * 60_000,
            app: "Arc",
            title: "Allowed Window",
            site: null,
            lines: ["Screen token alpha-screen-check inside allowed window."],
          },
        ],
      },
      {
        machine: "macbook-allowed",
        start_ms: cutoff - 10 * 60_000,
        end_ms: cutoff + 2 * 60_000,
        version: "s-straddle",
        frames: [
          {
            t: cutoff - 5 * 60_000,
            app: "Arc",
            title: "Straddling Window",
            site: null,
            lines: ["Screen token alpha-screen-check straddling start_ms boundary."],
          },
        ],
      },
      {
        machine: "macbook-denied",
        start_ms: cutoff + 15 * 60_000,
        end_ms: cutoff + 20 * 60_000,
        version: "s-denied",
        frames: [
          {
            t: cutoff + 16 * 60_000,
            app: "Arc",
            title: "Denied Machine Window",
            site: null,
            lines: ["Screen token alpha-screen-check on unpermitted machine."],
          },
        ],
      },
    ];
    const screenSrc = makeScreenSource(segments);
    screen.rebuild("macbook-allowed", "2026-11-20", screenSrc);
    screen.rebuild("macbook-denied", "2026-11-20", screenSrc);

    const screenAccess: Access = {
      allow: [
        {
          reach: { account: "mac-screen:acct-permitted", but: [] },
          window: { since_ms: cutoff },
          until_ms: null,
        },
      ],
      items: [],
      not: [],
      only: [],
      window: null,
      hide: "none",
      shown: [],
    };
    const gate = openV2Gate({
      access: screenAccess,
      screenAccounts: new Map([
        ["macbook-allowed", ["mac-screen:acct-permitted"]],
        ["macbook-denied", ["mac-screen:acct-other"]],
      ]),
      nowMs: NOW,
    });

    const screenReadDb = readScreenV2(screenFolder, screenFile)!;
    const scanner = new VectorScan(folder);
    const held = index.hold();

    try {
      const relRes = await executeSearch(
        parseSearchRequest({ query: "alpha-screen-check", families: ["screen"], limit: 10 }, { now_ms: NOW, settings: CLOCK }),
        { screenDb: screenReadDb, screenFile, gate, clock: CLOCK, nowMs: NOW },
      );
      expect(relRes.withheld).toBe(true);
      expect(relRes.hits).toHaveLength(1);
      expect((relRes.hits[0] as SearchScreenHit).episode.machine).toBe("macbook-allowed");
      expect((relRes.hits[0] as SearchScreenHit).episode.name).toContain("Allowed Window");

      const chronRes = await executeSearch(
        parseSearchRequest({ query: "alpha-screen-check", families: ["screen"], order: "newest", limit: 10 }, { now_ms: NOW, settings: CLOCK }),
        { screenDb: screenReadDb, screenFile, gate, clock: CLOCK, nowMs: NOW },
      );
      expect(chronRes.withheld).toBe(true);
      expect(chronRes.hits).toHaveLength(1);
      expect((chronRes.hits[0] as SearchScreenHit).episode.name).toContain("Allowed Window");

      const preVecRes = await executeSearch(
        parseSearchRequest({ query: "raft paxos", families: ["notes"] }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          queryVector: vQuery,
          embedCached: true,
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(preVecRes.semanticStatus).toBe("used");
      expect(preVecRes.embedCached).toBe(true);
      expect(preVecRes.hits).toHaveLength(1);
      expect((preVecRes.hits[0] as SearchItemHit).title).toBe("Architecture Note");

      const degradedRes = await executeSearch(
        parseSearchRequest({ query: "raft paxos", families: ["notes"] }, { now_ms: NOW, settings: CLOCK }),
        {
          indexV2: held.read,
          vectorScanner: scanner,
          queryVector: null,
          semanticDegraded: true,
          clock: CLOCK,
          nowMs: NOW,
        },
      );
      expect(degradedRes.semanticStatus).toBe("unavailable");
      expect(degradedRes.hits).toHaveLength(0);
    } finally {
      held.end();
      await scanner.close();
      screenReadDb.close();
      index.close();
      screen.close();
    }
  });

  it("finds a meeting held over a call by the call's party for a reader allowed the notes and the call history, and not for one allowed the notes alone", async () => {
    const { index, screen } = makeStores();
    const NOTES = "granola:person-a@example.com";
    const CALLS = "calls:person-a@example.com";
    const PARTY = "phone:+15550000002";
    const at = Date.parse("2026-11-20T10:00:00Z");
    const record = { source: `${NOTES}:macbook-pro-0001`, kind: "note", key: "SYNC" };
    index.putStandalone({ record, family: "notes", version: "v-sync", start_ms: at, end_ms: at + 30 * 60_000, title: "Synthetic sync", text: "a synthetic decision", who: [], link: null });
    index.day("2026-11-20", {
      inputs: "sha256:sync",
      mtime_us: 100,
      atoms: [{ n: 1, family: "notes", unit: "granola:person-a@example.com/SYNC", record, start_ms: at, end_ms: at + 30 * 60_000, text: "Meeting \u201cSynthetic sync\u201d with Person B, 30 min", accounts: [CALLS, NOTES] }],
      facts: {
        window: { start_ms: Date.parse("2026-11-20T00:00:00Z"), end_ms: Date.parse("2026-11-21T00:00:00Z") },
        facts: [{
          id: "meetings:sync", family: "notes", of: "meetings", time_ms: at, start_ms: at, end_ms: at + 30 * 60_000, keys: { title: "Synthetic sync" }, measures: {},
          who: [{ handle: PARTY, role: "attendee" }], from: { units: ["granola:person-a@example.com/SYNC"], record, accounts: [NOTES, CALLS] }, lines: [1],
        }],
      },
    });
    const peopleDb = openPeopleDb([{ entity_id: "person:b", type: "person", name: "Person B", handles: [{ id: PARTY, kind: "phone", value: "+15550000002" }] }]);
    const held = index.hold();
    try {
      const found = async (allowed: readonly string[], body: Record<string, unknown>) => {
        const access: Access = { allow: allowed.map((account) => ({ reach: { account, but: [] }, window: null, until_ms: null })), items: [], not: [], only: [], window: null, hide: "none", shown: [] };
        const res = await executeSearch(parseSearchRequest(body, { now_ms: NOW, settings: CLOCK }), {
          indexV2: held.read, peopleDb, clock: CLOCK, nowMs: NOW, gate: openV2Gate({ access, peopleDb, nowMs: NOW }),
        });
        return res.hits.map((hit) => (hit as SearchItemHit).title);
      };
      expect(await found([NOTES, CALLS], { people: ["Person B"] })).toEqual(["Synthetic sync"]);
      expect(await found([NOTES], { people: ["Person B"] })).toEqual([]);
      expect(await found([NOTES], { query: "synthetic decision" })).toEqual([]);
    } finally {
      held.end();
      peopleDb.close();
      index.close();
      screen.close();
    }
  });
});
