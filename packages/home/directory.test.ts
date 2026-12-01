import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { openHomeFolder } from "@lifestreamprotocol/core";
import {
  buildDirectoryFtsQuery,
  clampScore,
  DIRECTORY_SQL,
  ENTITY_DIR_OWN,
  personEntityId,
  placeEntityId,
  readEntitiesById,
  readPersonThreads,
  readSelfEntity,
  readThreadByKey,
  searchEntityDir,
  threadEntityId,
  threadRankScore,
  tokenizeDirectoryQuery,
  writeEntityDirectory,
  type EntityDirInput,
  type EntityThreadInput,
} from "./directory.js";
import { readPrepared, writePrepared, type Shape } from "./prepared.js";
import { assertPoint, assertWalk, Work } from "./work.js";

function openMemoryDirectory(): Database.Database {
  const db = new Database(":memory:");
  for (const statement of ENTITY_DIR_OWN) db.exec(statement);
  return db;
}

describe("entity directory schema, plans and queries", () => {
  const dirs: string[] = [];

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it("verifies assertWalk, assertPoint, and zero SorterOpen on every directory SQL query", () => {
    const db = openMemoryDirectory();
    try {
      const now = Date.UTC(2026, 10, 29, 12, 0, 0);
      writeEntityDirectory(
        db,
        [
          {
            entity_id: "person:self",
            type: "person",
            is_self: true,
            name: "Sam Owner",
            handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
            reach: { messages: [10, "2026-01-01", "2026-11-29"] },
            thread_count: 1,
            last_ms: now,
            score: 10,
          },
          {
            entity_id: "person:alex",
            type: "person",
            name: "Alex Rivera",
            subtitle: "colleague",
            handles: [
              { id: "phone:+15550000012", kind: "phone", value: "+15550000012", account: "Contacts" },
              { id: "email:alex@example.com", kind: "email", value: "alex@example.com", account: "Gmail" },
            ],
            reach: { messages: [418, "2024-03-10", "2026-11-28"] },
            thread_count: 2,
            last_ms: now,
            score: 9,
          },
          {
            entity_id: "place:office",
            type: "place",
            name: "Office",
            subtitle: "Bengaluru, India",
            reach: { stays: [184, "2025-04-01", "2026-11-29"] },
            last_ms: now,
            score: 8,
          },
        ],
        [
          {
            person_id: "person:alex",
            kind: "messages",
            thread_key: "whatsapp:15550000012@s.whatsapp.net",
            title: "Alex Rivera",
            source_slug: "whatsapp",
            is_group: false,
            msg_count: 312,
            last_ms: now,
            rank_score: threadRankScore(now, 312, now),
          },
        ],
      );

      const walks = [
        DIRECTORY_SQL.searchAll,
        DIRECTORY_SQL.searchOneType,
        DIRECTORY_SQL.searchTwoTypes,
        DIRECTORY_SQL.searchThreeTypes,
        DIRECTORY_SQL.searchNotType,
        DIRECTORY_SQL.readSelf,
        DIRECTORY_SQL.topByType,
        DIRECTORY_SQL.personThreadsByKind,
        DIRECTORY_SQL.personThreadsAll,
        DIRECTORY_SQL.threadsByKey,
      ];
      for (const sql of walks) {
        assertWalk(db, sql);
        const params = new Array((sql.match(/\?/g) ?? []).length).fill(null);
        const opcodes = (db.prepare(`EXPLAIN ${sql}`).all(...params) as { opcode: string }[]).map((row) => row.opcode);
        expect(opcodes, sql).not.toContain("SorterOpen");
      }

      assertPoint(db, DIRECTORY_SQL.entityById);
      const pointOpcodes = (db.prepare(`EXPLAIN ${DIRECTORY_SQL.entityById}`).all(null) as { opcode: string }[]).map((row) => row.opcode);
      expect(pointOpcodes).not.toContain("SorterOpen");
    } finally {
      db.close();
    }
  });

  it("survives writePrepared format upgrades with FTS5 shadow tables without throwing no such table", () => {
    const dir = mkdtempSync(join(tmpdir(), "lifestream-dir-upgrade-"));
    dirs.push(dir);
    const folder = openHomeFolder(dir);
    const file = join(dir, "people.db");
    const shapeV1: Shape = { format: "1", tables: ["answer"], own: ENTITY_DIR_OWN };
    const shapeV2: Shape = { format: "2", tables: ["answer"], own: ENTITY_DIR_OWN };
    const shapeV3: Shape = { format: "3", tables: ["answer"], own: ENTITY_DIR_OWN };

    const entryV1: EntityDirInput = {
      entity_id: "person:pat",
      type: "person",
      name: "Pat O'Brien",
      handles: [{ id: "phone:+15550000044", kind: "phone", value: "+15550000044" }],
      reach: { messages: [5, "2026-10-01", "2026-10-05"] },
      score: 4,
    };

    const first = writePrepared(folder, file, shapeV1, {
      rows: new Map([["answer", new Map([["list", { ok: true }]])]]),
      position: "1:100",
      own: (db) => writeEntityDirectory(db, [entryV1], []),
    });
    expect(first.written).toBeGreaterThan(0);

    const unchanged = writePrepared(folder, file, shapeV1, {
      rows: new Map([["answer", new Map([["list", { ok: true }]])]]),
      position: "2:200",
      own: (db) => writeEntityDirectory(db, [entryV1], []),
    });
    expect([unchanged.written, unchanged.removed]).toEqual([0, 0]);

    const entryV2: EntityDirInput = {
      entity_id: "person:jean-luc",
      type: "person",
      name: "Jean-Luc Picard",
      handles: [{ id: "email:jean-luc@example.com", kind: "email", value: "jean-luc@example.com" }],
      score: 7,
    };
    const upgraded = writePrepared(folder, file, shapeV2, {
      rows: new Map([["answer", new Map([["list", { ok: true, v: 2 }]])]]),
      position: "3:300",
      own: (db) => writeEntityDirectory(db, [entryV1, entryV2], []),
    });
    expect(upgraded.written).toBeGreaterThan(0);

    const upgradedAgain = writePrepared(folder, file, shapeV3, {
      rows: new Map([["answer", new Map([["list", { ok: true, v: 3 }]])]]),
      position: "4:400",
      own: (db) => writeEntityDirectory(db, [entryV2], []),
    });
    expect(upgradedAgain.written).toBeGreaterThan(0);

    const found = readPrepared(folder, file, shapeV3.format, (read) => ({
      list: read.value<{ ok: boolean; v: number }>("answer", "list"),
      hits: searchEntityDir(read.db, "Jean-Luc"),
    }))!.value;
    expect(found.list).toEqual({ ok: true, v: 3 });
    expect(found.hits.map((hit) => hit.entity.entity_id)).toEqual(["person:jean-luc"]);
  });

  it("tokenizes apostrophes, hyphens, periods, diacritics, phones, and emails cleanly", () => {
    expect(tokenizeDirectoryQuery("O'Brien")).toEqual(["o", "brien"]);
    expect(tokenizeDirectoryQuery("Jean-Luc")).toEqual(["jean", "luc"]);
    expect(tokenizeDirectoryQuery("Dr. Smith")).toEqual(["dr", "smith"]);
    expect(tokenizeDirectoryQuery("José García")).toEqual(["jose", "garcia"]);
    expect(tokenizeDirectoryQuery("+1 (555) 000-0012")).toEqual(["15550000012"]);
    expect(buildDirectoryFtsQuery("   ---   ")).toBeNull();

    const db = openMemoryDirectory();
    try {
      const entries: EntityDirInput[] = [
        {
          entity_id: "person:obrien",
          type: "person",
          name: "Pat O'Brien",
          handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012" }],
          score: 5,
        },
        {
          entity_id: "person:picard",
          type: "person",
          name: "Jean-Luc Picard",
          handles: [{ id: "email:jean-luc@starfleet.example", kind: "email", value: "jean-luc@starfleet.example" }],
          score: 6,
        },
        {
          entity_id: "person:smith",
          type: "person",
          name: "Dr. Smith",
          aliases: ["Doctor Smith"],
          handles: [{ id: "email:dr.smith@clinic.example", kind: "email", value: "dr.smith@clinic.example" }],
          score: 4,
        },
        {
          entity_id: "person:jose",
          type: "person",
          name: "José García",
          handles: [{ id: "email:jose@example.com", kind: "email", value: "jose@example.com" }],
          score: 3,
        },
        {
          entity_id: "person:alex",
          type: "person",
          name: "Alex Rivera",
          handles: [{ id: "email:alex@other.example", kind: "email", value: "alex@other.example" }],
          score: 5,
        },
        {
          entity_id: "person:bob",
          type: "person",
          name: "Bob Example",
          handles: [{ id: "email:bob@example.com", kind: "email", value: "bob@example.com" }],
          score: 5,
        },
      ];
      writeEntityDirectory(db, entries, []);

      expect(searchEntityDir(db, "O'Brien").map((h) => h.entity.entity_id)).toEqual(["person:obrien"]);
      expect(searchEntityDir(db, "obrien").map((h) => h.entity.entity_id)).toEqual(["person:obrien"]);
      expect(searchEntityDir(db, "Jean-Luc").map((h) => h.entity.entity_id)).toEqual(["person:picard"]);
      expect(searchEntityDir(db, "Dr. Smith").map((h) => h.entity.entity_id)).toEqual(["person:smith"]);
      expect(searchEntityDir(db, "Jose").map((h) => h.entity.entity_id)).toEqual(["person:jose"]);
      expect(searchEntityDir(db, "+1 (555) 000-0012").map((h) => h.entity.entity_id)).toEqual(["person:obrien"]);
      expect(searchEntityDir(db, "555-000-0012").map((h) => h.entity.entity_id)).toEqual(["person:obrien"]);
      expect(searchEntityDir(db, "15550000012").map((h) => h.entity.entity_id)).toEqual(["person:obrien"]);
      expect(searchEntityDir(db, "jean-luc@starfleet.example").map((h) => h.entity.entity_id)).toEqual(["person:picard"]);
      expect(searchEntityDir(db, "dr.smith@clinic.example").map((h) => h.entity.entity_id)).toEqual(["person:smith"]);
      expect(searchEntityDir(db, "alex@example.com")).toEqual([]);
      expect(searchEntityDir(db, "OR NOT * () : ^")).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("supports is_self lookup, type filtering across person/bot/business/thread/place, and readEntitiesById", () => {
    const db = openMemoryDirectory();
    try {
      writeEntityDirectory(
        db,
        [
          { entity_id: "person:owner", type: "person", is_self: true, name: "Sam Owner", score: 10 },
          { entity_id: "person:megan", type: "person", name: "Megan Echo", score: 4 },
          { entity_id: "person:echo-bot", type: "bot", name: "Echo Assistant", score: 3 },
          { entity_id: "person:echo-corp", type: "business", name: "Echo Corp", score: 2 },
          { entity_id: "thread:whatsapp:echo@g.us", type: "thread", name: "Echo Group", score: 5 },
          { entity_id: "place:echo-park", type: "place", name: "Echo Park", subtitle: "Los Angeles, United States", score: 6 },
        ],
        [],
      );

      expect(readSelfEntity(db)?.entity_id).toBe("person:owner");
      for (const word of ["me", "self", "myself", "ME"]) {
        expect(searchEntityDir(db, word).map((h) => h.entity.entity_id), word).toEqual(["person:owner"]);
      }
      expect(searchEntityDir(db, "me", { types: ["place"] })).toEqual([]);

      const peopleOnly = searchEntityDir(db, "Echo", { types: ["person"] }).map((h) => h.entity.entity_id).sort();
      expect(peopleOnly).toEqual(["person:echo-bot", "person:echo-corp", "person:megan"]);

      expect(searchEntityDir(db, "Echo", { types: ["thread"] }).map((h) => h.entity.entity_id)).toEqual(["thread:whatsapp:echo@g.us"]);
      expect(searchEntityDir(db, "Echo", { types: ["place"] }).map((h) => h.entity.entity_id)).toEqual(["place:echo-park"]);
      expect(searchEntityDir(db, "Echo", { types: ["thread", "place"] }).map((h) => h.entity.entity_id).sort()).toEqual(["place:echo-park", "thread:whatsapp:echo@g.us"]);
      expect(searchEntityDir(db, "Echo", { types: ["person", "place"] }).map((h) => h.entity.entity_id).sort()).toEqual([
        "person:echo-bot", "person:echo-corp", "person:megan", "place:echo-park",
      ]);

      const work = new Work(50, false);
      const byId = readEntitiesById(db, ["person:owner", "place:echo-park", "person:missing"], work);
      expect([...byId.keys()]).toEqual(["person:owner", "place:echo-park"]);
      expect(byId.get("place:echo-park")?.subtitle).toBe("Los Angeles, United States");
      expect(work.spent).toBe(3);
    } finally {
      db.close();
    }
  });

  it("clamps -0, NaN, and Infinity scores safely for STRICT tables", () => {
    for (const bad of [-0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(Object.is(clampScore(bad), 0)).toBe(true);
    }

    const db = openMemoryDirectory();
    try {
      writeEntityDirectory(
        db,
        [
          { entity_id: "person:neg-zero", type: "person", name: "Neg Zero", score: -0, last_ms: Number.NaN, thread_count: -5 },
          { entity_id: "person:nan-score", type: "person", name: "Nan Score", score: Number.NaN },
          { entity_id: "person:inf-score", type: "person", name: "Inf Score", score: Number.POSITIVE_INFINITY },
        ],
        [
          {
            person_id: "person:neg-zero",
            kind: "messages",
            thread_key: "whatsapp:neg0",
            title: "Neg Zero",
            source_slug: "whatsapp",
            is_group: false,
            msg_count: Number.NaN,
            last_ms: Number.POSITIVE_INFINITY,
            rank_score: -0,
          },
          {
            person_id: "person:nan-score",
            kind: "callaudio",
            thread_key: "callaudio:nan",
            title: "Nan Call",
            source_slug: "mac-audio",
            is_group: false,
            msg_count: 1,
            last_ms: 0,
            rank_score: Number.NaN,
          },
        ],
      );

      const loaded = readEntitiesById(db, ["person:neg-zero", "person:nan-score", "person:inf-score"]);
      for (const id of ["person:neg-zero", "person:nan-score", "person:inf-score"]) {
        expect(Object.is(loaded.get(id)!.score, 0), id).toBe(true);
      }
      expect(loaded.get("person:neg-zero")!.thread_count).toBe(0);
      expect(loaded.get("person:neg-zero")!.last_ms).toBe(0);

      const t1 = readPersonThreads(db, "person:neg-zero", { kind: "messages" });
      expect(t1).toHaveLength(1);
      expect(Object.is(t1[0]!.rank_score, 0)).toBe(true);

      const t2 = readPersonThreads(db, "person:nan-score", { kind: "callaudio" });
      expect(t2).toHaveLength(1);
      expect(Object.is(t2[0]!.rank_score, 0)).toBe(true);
    } finally {
      db.close();
    }
  });

  it("ranks messages, callaudio, and ai threads by rank_score and deduplicates 1:1 threads under matched people", () => {
    const db = openMemoryDirectory();
    try {
      const now = Date.UTC(2026, 10, 29, 12, 0, 0);
      const dayMs = 86_400_000;
      const entries: EntityDirInput[] = [
        {
          entity_id: personEntityId("alex-rivera"),
          type: "person",
          name: "Alex Rivera",
          subtitle: "colleague",
          aliases: ["Al Rivera", "Alex R"],
          handles: [
            { id: "phone:+15550000012", kind: "phone", value: "+15550000012" },
            { id: "email:alex@example.com", kind: "email", value: "alex@example.com" },
          ],
          thread_count: 4,
          last_ms: now,
          score: 12,
        },
        {
          entity_id: threadEntityId("whatsapp:15550000012@s.whatsapp.net"),
          type: "thread",
          name: "Alex Rivera",
          subtitle: "whatsapp",
          last_ms: now,
          score: threadRankScore(now, 312, now),
        },
        {
          entity_id: threadEntityId("whatsapp:120363000000000001@g.us"),
          type: "thread",
          name: "Alex Launch Crew",
          subtitle: "whatsapp group",
          last_ms: now - dayMs,
          score: threadRankScore(now - dayMs, 89, now),
        },
        {
          entity_id: threadEntityId("callaudio:mac-audio:local:mac/call-1"),
          type: "thread",
          name: "Alex Rivera",
          subtitle: "mac-audio · callaudio",
          last_ms: now - 2 * dayMs,
          score: threadRankScore(now - 2 * dayMs, 1, now),
        },
        {
          entity_id: threadEntityId("claude:owner@example.com:cloud/conv-1"),
          type: "thread",
          name: "Architecture Notes",
          subtitle: "claude · ai",
          last_ms: now,
          score: threadRankScore(now, 18, now),
        },
      ];
      const threads: EntityThreadInput[] = [
        {
          person_id: "person:alex-rivera",
          kind: "messages",
          thread_key: "whatsapp:15550000012@s.whatsapp.net",
          title: "Alex Rivera",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 312,
          last_ms: now,
          rank_score: threadRankScore(now, 312, now),
        },
        {
          person_id: "person:alex-rivera",
          kind: "messages",
          thread_key: "imessage:+15550000012",
          title: "Alex Rivera",
          source_slug: "imessage",
          is_group: false,
          msg_count: 17,
          last_ms: now - 60 * dayMs,
          rank_score: threadRankScore(now - 60 * dayMs, 17, now),
        },
        {
          person_id: "person:alex-rivera",
          kind: "messages",
          thread_key: "whatsapp:120363000000000001@g.us",
          title: "Alex Launch Crew",
          source_slug: "whatsapp",
          is_group: true,
          msg_count: 89,
          last_ms: now - dayMs,
          rank_score: threadRankScore(now - dayMs, 89, now),
        },
        {
          person_id: "person:alex-rivera",
          kind: "callaudio",
          thread_key: "callaudio:mac-audio:local:mac/call-1",
          title: "Alex Rivera",
          source_slug: "mac-audio",
          is_group: false,
          msg_count: 1,
          last_ms: now - 2 * dayMs,
          rank_score: threadRankScore(now - 2 * dayMs, 1, now),
        },
        {
          person_id: "person:alex-rivera",
          kind: "ai",
          thread_key: "claude:owner@example.com:cloud/conv-1",
          title: "Architecture Notes",
          source_slug: "claude",
          is_group: false,
          msg_count: 18,
          last_ms: now,
          rank_score: threadRankScore(now, 18, now),
        },
      ];
      writeEntityDirectory(db, entries, threads);

      const messageThreads = readPersonThreads(db, "person:alex-rivera", { kind: "messages" });
      expect(messageThreads.map((t) => t.thread_key)).toEqual([
        "whatsapp:15550000012@s.whatsapp.net",
        "whatsapp:120363000000000001@g.us",
        "imessage:+15550000012",
      ]);
      expect(readPersonThreads(db, "person:alex-rivera", { kind: "callaudio" }).map((t) => t.thread_key)).toEqual([
        "callaudio:mac-audio:local:mac/call-1",
      ]);
      expect(readPersonThreads(db, "person:alex-rivera", { kind: "ai" }).map((t) => t.thread_key)).toEqual([
        "claude:owner@example.com:cloud/conv-1",
      ]);

      const hits = searchEntityDir(db, "Alex");
      expect(hits.map((h) => h.entity.entity_id)).toEqual([
        "person:alex-rivera",
        "thread:whatsapp:120363000000000001@g.us",
      ]);
      expect(hits[0]!.threads.map((t) => `${t.kind}:${t.thread_key}`)).toEqual([
        "messages:whatsapp:15550000012@s.whatsapp.net",
        "messages:whatsapp:120363000000000001@g.us",
        "messages:imessage:+15550000012",
        "callaudio:callaudio:mac-audio:local:mac/call-1",
        "ai:claude:owner@example.com:cloud/conv-1",
      ]);

      const topOne = searchEntityDir(db, "Alex Rivera", { limit: 1 });
      expect(topOne.map((h) => h.entity.entity_id)).toEqual(["person:alex-rivera"]);

      const threadsOnly = searchEntityDir(db, "Alex", { types: ["thread"] });
      expect(threadsOnly.map((h) => h.entity.entity_id).sort()).toEqual([
        "thread:callaudio:mac-audio:local:mac/call-1",
        "thread:whatsapp:120363000000000001@g.us",
        "thread:whatsapp:15550000012@s.whatsapp.net",
      ]);

      expect(placeEntityId("office")).toBe("place:office");
      expect(placeEntityId("place:office")).toBe("place:office");
      expect(personEntityId("person:alex")).toBe("person:alex");
      expect(personEntityId("phone:+15550000012")).toBe("person:phone:+15550000012");
      expect(threadEntityId("thread:whatsapp:1")).toBe("thread:whatsapp:1");
    } finally {
      db.close();
    }
  });

  it("ranks exact and whole-word names as one strength, a person before a thread of that strength, and keeps active people with many handles above noisy handle hits", () => {
    const db = openMemoryDirectory();
    try {
      const noisy: EntityDirInput[] = Array.from({ length: 140 }, (_, i) => ({
        entity_id: `person:cold-${i}`,
        type: "person",
        name: `Cold Contact ${i}`,
        handles: [{ id: `email:alex-list-${i}@example.com`, kind: "email", value: `alex-list-${i}@example.com` }],
        score: 0.2,
      }));
      const longHandles = Array.from({ length: 24 }, (_, i) => ({
        id: `email:handle-${i}@example.com`,
        kind: "email",
        value: `handle-${i}@example.com`,
      }));
      writeEntityDirectory(
        db,
        [
          ...noisy,
          {
            entity_id: "person:active-alex",
            type: "person",
            name: "Alex Morgan",
            aliases: Array.from({ length: 12 }, (_, i) => `Nickname ${i}`),
            handles: longHandles,
            score: 12.5,
          },
          {
            entity_id: "person:mother",
            type: "person",
            name: "Patricia Example",
            aliases: ["Mom", "Amma"],
            score: 9.0,
          },
          {
            entity_id: "person:momo",
            type: "business",
            name: "Momo Cafe",
            score: 15.0,
          },
          {
            entity_id: "thread:whatsapp:family@g.us",
            type: "thread",
            name: "Mom & Dad",
            score: 20.0,
          },
        ],
        [],
      );

      const alexHits = searchEntityDir(db, "Alex", { limit: 5 });
      expect(alexHits[0]?.entity.entity_id).toBe("person:active-alex");
      expect(alexHits[0]?.tier).toBe(3);
      expect(alexHits[1]?.tier).toBe(1);

      const momHits = searchEntityDir(db, "Mom", { limit: 5 });
      expect(momHits.map((h) => h.entity.entity_id)).toEqual([
        "person:mother",
        "thread:whatsapp:family@g.us",
        "person:momo",
      ]);
      expect(momHits.map((h) => h.tier)).toEqual([3, 3, 2]);
    } finally {
      db.close();
    }
  });

  it("reads thread metadata and ordered members via readThreadByKey across structured, entity_threads, and legacy subtitle fallbacks", () => {
    const db = openMemoryDirectory();
    try {
      const now = Date.UTC(2026, 10, 29, 12, 0, 0);
      writeEntityDirectory(
        db,
        [
          {
            entity_id: "person:self",
            type: "person",
            is_self: true,
            name: "Sam Owner",
            score: 10,
          },
          {
            entity_id: threadEntityId("whatsapp:crew@g.us"),
            type: "thread",
            name: "Launch Crew",
            subtitle: "whatsapp group",
            reach: { messages: [50, "2026-10-01", "2026-11-29"] },
            last_ms: now,
            score: 5,
            thread: {
              thread_key: "whatsapp:crew@g.us",
              kind: "messages",
              source_slug: "whatsapp",
              is_group: true,
            },
          },
          {
            entity_id: threadEntityId("callaudio:mac-mic:local:call-7"),
            type: "thread",
            name: "Design Sync",
            subtitle: "mac-mic · callaudio",
            reach: { callaudio: [1, "2026-11-28", "2026-11-28"] },
            last_ms: now - 3_600_000,
            score: 3,
          },
          {
            entity_id: threadEntityId("claude:owner@example.com:cloud/c-2"),
            type: "thread",
            name: "Migration Plan",
            subtitle: "claude · ai",
            reach: { ai: [12, "2026-11-20", "2026-11-29"] },
            last_ms: now - 1_800_000,
            score: 4,
          },
          {
            entity_id: threadEntityId("signal:legacy-group"),
            type: "thread",
            name: "Weekend Group",
            subtitle: "signal group",
            reach: { messages: [9, "2026-11-01", "2026-11-10"] },
            last_ms: now - 7_200_000,
            score: 2,
          },
          {
            entity_id: threadEntityId("imessage:+15550000099"),
            type: "thread",
            name: "Legacy DM",
            subtitle: "imessage",
            reach: { messages: [3, "2026-11-01", "2026-11-05"] },
            last_ms: now - 9_000_000,
            score: 1,
          },
        ],
        [
          {
            person_id: "person:b",
            kind: "messages",
            thread_key: "whatsapp:crew@g.us",
            title: "Launch Crew",
            source_slug: "whatsapp",
            is_group: true,
            msg_count: 80,
            last_ms: now,
            rank_score: 4.5,
          },
          {
            person_id: "person:a",
            kind: "messages",
            thread_key: "whatsapp:crew@g.us",
            title: "Launch Crew",
            source_slug: "whatsapp",
            is_group: true,
            msg_count: 80,
            last_ms: now,
            rank_score: 4.5,
          },
          {
            person_id: "person:top",
            kind: "messages",
            thread_key: "whatsapp:crew@g.us",
            title: "Launch Crew",
            source_slug: "whatsapp",
            is_group: true,
            msg_count: 80,
            last_ms: now,
            rank_score: 9.2,
          },
          {
            person_id: "person:only-member",
            kind: "messages",
            thread_key: "whatsapp:rows-only@s.whatsapp.net",
            title: "Rows Only DM",
            source_slug: "whatsapp",
            is_group: false,
            msg_count: 14,
            last_ms: now - 60_000,
            rank_score: 3.1,
          },
        ],
      );

      const work = new Work(100, false);
      const crew = readThreadByKey(db, "thread:whatsapp:crew@g.us", work);
      expect(crew).toEqual({
        thread_key: "whatsapp:crew@g.us",
        kind: "messages",
        title: "Launch Crew",
        source_slug: "whatsapp",
        is_group: true,
        msg_count: 80,
        last_ms: now,
        members: ["person:top", "person:a", "person:b"],
      });
      expect(work.spent).toBe(4);

      const crewRaw = readThreadByKey(db, "whatsapp:crew@g.us");
      expect(crewRaw).toEqual(crew);

      const storedEntity = readEntitiesById(db, ["thread:whatsapp:crew@g.us"]).get("thread:whatsapp:crew@g.us");
      expect(storedEntity?.thread).toEqual({
        thread_key: "whatsapp:crew@g.us",
        kind: "messages",
        source_slug: "whatsapp",
        is_group: true,
      });

      expect(readThreadByKey(db, "whatsapp:rows-only@s.whatsapp.net")).toEqual({
        thread_key: "whatsapp:rows-only@s.whatsapp.net",
        kind: "messages",
        title: "Rows Only DM",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 14,
        last_ms: now - 60_000,
        members: ["person:only-member"],
      });

      expect(readThreadByKey(db, "callaudio:mac-mic:local:call-7")).toEqual({
        thread_key: "callaudio:mac-mic:local:call-7",
        kind: "callaudio",
        title: "Design Sync",
        source_slug: "mac-mic",
        is_group: false,
        msg_count: 1,
        last_ms: now - 3_600_000,
        members: [],
      });

      expect(readThreadByKey(db, "claude:owner@example.com:cloud/c-2")).toEqual({
        thread_key: "claude:owner@example.com:cloud/c-2",
        kind: "ai",
        title: "Migration Plan",
        source_slug: "claude",
        is_group: false,
        msg_count: 12,
        last_ms: now - 1_800_000,
        members: [],
      });

      expect(readThreadByKey(db, "signal:legacy-group")).toEqual({
        thread_key: "signal:legacy-group",
        kind: "messages",
        title: "Weekend Group",
        source_slug: "signal",
        is_group: true,
        msg_count: 9,
        last_ms: now - 7_200_000,
        members: [],
      });

      expect(readThreadByKey(db, "imessage:+15550000099")).toEqual({
        thread_key: "imessage:+15550000099",
        kind: "messages",
        title: "Legacy DM",
        source_slug: "imessage",
        is_group: false,
        msg_count: 3,
        last_ms: now - 9_000_000,
        members: [],
      });

      expect(readThreadByKey(db, "whatsapp:missing")).toBeUndefined();
      expect(readThreadByKey(db, "person:self")).toBeUndefined();

      expect(searchEntityDir(db, "me").map((h) => ({ id: h.entity.entity_id, tier: h.tier }))).toEqual([
        { id: "person:self", tier: 3 },
      ]);
      expect(searchEntityDir(db, "Launch Crew", { types: ["thread"] }).map((h) => ({ id: h.entity.entity_id, tier: h.tier }))).toEqual([
        { id: "thread:whatsapp:crew@g.us", tier: 3 },
      ]);
    } finally {
      db.close();
    }
  });
});
