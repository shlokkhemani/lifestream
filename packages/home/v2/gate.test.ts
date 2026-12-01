import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { openHomeFolder, type DaySettings } from "@lifestreamprotocol/core";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import type { Access } from "@lifestreamprotocol/privacy";
import {
  ENTITY_DIR_OWN,
  writeEntityDirectory,
  type EntityDirInput,
  type EntityThreadInput,
} from "../directory.js";
import { assertWalk, Work } from "../work.js";
import { GATE_INDEX_SQL, openFullV2Gate, openV2Gate } from "./gate.js";
import { IndexV2 } from "./index-db.js";

const CLOCK: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW = Date.parse("2026-11-29T12:00:00Z");

function openMemoryDir(entries: readonly EntityDirInput[], threads: readonly EntityThreadInput[] = []): Database.Database {
  const db = new Database(":memory:");
  for (const ddl of ENTITY_DIR_OWN) db.exec(ddl);
  writeEntityDirectory(db, entries, threads);
  return db;
}

function makeAccess(allow: Access["allow"], window: Access["window"] = null): Access {
  return { allow, items: [], not: [], only: [], window, hide: "none", shown: [] };
}

function makeEntry(handle: string, meta: V2HandleEntry["meta"], targetKey = `target:${handle}`): V2HandleEntry {
  return {
    scope: "test",
    handle,
    prefix: handle[0] as V2HandleEntry["prefix"],
    target_key: targetKey,
    meta,
    created_ms: NOW,
  };
}

describe("v2 unified gate", () => {
  const dirs: string[] = [];

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it("verifies assertWalk and zero SorterOpen on GATE_INDEX_SQL", () => {
    const dir = mkdtempSync(join(tmpdir(), "lifestream-v2-gate-"));
    dirs.push(dir);
    mkdirSync(join(dir, "days"), { recursive: true });
    const folder = openHomeFolder(dir);
    const file = join(dir, "machine", "search", "home-1", "index-v2.db");
    IndexV2.write(folder, file, () => true, 0, { clock: CLOCK, meaning: false }).finish();
    const index = IndexV2.write(folder, file, () => true, 0, { clock: CLOCK, meaning: false });
    try {
      index.snapshot((read) => {
        for (const sql of Object.values(GATE_INDEX_SQL)) {
          assertWalk(read.db, sql);
          const params = new Array((sql.match(/\?/g) ?? []).length).fill(null);
          const opcodes = (read.db.prepare(`EXPLAIN ${sql}`).all(...params) as { opcode: string }[]).map((row) => row.opcode);
          expect(opcodes, sql).not.toContain("SorterOpen");
        }
      });
    } finally {
      index.close();
    }
  });

  it("enforces { people } seal across people, handles, and 1:1 threads while leaving group threads and unknown handles open", () => {
    const peopleDb = openMemoryDir(
      [
        {
          entity_id: "person:self",
          type: "person",
          is_self: true,
          name: "Owner",
          handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
          score: 10,
        },
        {
          entity_id: "person:sealed",
          type: "person",
          name: "Sealed Person",
          handles: [{ id: "phone:+15550000099", kind: "phone", value: "+15550000099" }],
          score: 8,
        },
        {
          entity_id: "person:open",
          type: "person",
          name: "Open Person",
          handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012" }],
          score: 7,
        },
      ],
      [
        {
          person_id: "person:sealed",
          kind: "messages",
          thread_key: "wa:sealed-dm",
          title: "Sealed Person",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 40,
          last_ms: NOW,
          rank_score: 5,
        },
        {
          person_id: "person:sealed",
          kind: "messages",
          thread_key: "wa:team-group",
          title: "Team Group",
          source_slug: "whatsapp",
          is_group: true,
          msg_count: 20,
          last_ms: NOW,
          rank_score: 4,
        },
      ],
    );

    try {
      const gate = openV2Gate({
        peopleDb,
        sealed: { people: ["sealed"] },
        nowMs: NOW,
      });

      expect(gate.open).toBe(false);
      expect(gate.isNarrowed).toBe(false);
      expect(gate.hasSeal).toBe(true);
      expect(gate.withheld()).toBeUndefined();

      expect(gate.isPersonSealed("person:sealed")).toBe(true);
      expect(gate.isPersonSealed("person:open")).toBe(false);
      expect(gate.isPersonSealed("person:self", true)).toBe(false);

      expect(gate.isThreadSealed("wa:sealed-dm")).toBe(true);
      expect(gate.isThreadSealed("wa:team-group")).toBe(false);

      expect(gate.allowsHandles(["phone:+15550000012"])).toBe(true);
      expect(gate.allowsHandles(["phone:+15550009999"])).toBe(true);
      expect(gate.withheld()).toBeUndefined();

      expect(gate.allowsHandles(["phone:+15550000099"])).toBe(false);
      expect(gate.withheld()).toEqual({ seal: true });

      gate.resetWithheld();
      expect(gate.withheld()).toBeUndefined();
    } finally {
      peopleDb.close();
    }
  });

  it("enforces { except } seal fail-closed on unknown contact handles, unlisted people, and unlisted 1:1 threads", () => {
    const peopleDb = openMemoryDir(
      [
        {
          entity_id: "person:self",
          type: "person",
          is_self: true,
          name: "Owner",
          handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
          score: 10,
        },
        {
          entity_id: "person:allowed",
          type: "person",
          name: "Allowed Friend",
          handles: [{ id: "email:allowed@example.com", kind: "email", value: "allowed@example.com" }],
          score: 8,
        },
        {
          entity_id: "person:hidden",
          type: "person",
          name: "Hidden Contact",
          handles: [{ id: "email:hidden@example.com", kind: "email", value: "hidden@example.com" }],
          score: 9,
        },
      ],
      [
        {
          person_id: "person:allowed",
          kind: "messages",
          thread_key: "wa:allowed-dm",
          title: "Allowed Friend",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 15,
          last_ms: NOW,
          rank_score: 6,
        },
        {
          person_id: "person:hidden",
          kind: "messages",
          thread_key: "wa:hidden-dm",
          title: "Hidden Contact",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 50,
          last_ms: NOW,
          rank_score: 8,
        },
      ],
    );

    try {
      const gate = openV2Gate({
        peopleDb,
        sealed: { except: ["allowed"] },
        nowMs: NOW,
      });

      expect(gate.isPersonSealed("person:self", true)).toBe(false);
      expect(gate.isPersonSealed("person:allowed")).toBe(false);
      expect(gate.isPersonSealed("person:hidden")).toBe(true);
      expect(gate.isPersonSealed("person:unknown-id")).toBe(true);

      expect(gate.isThreadSealed("wa:allowed-dm")).toBe(false);
      expect(gate.isThreadSealed("wa:hidden-dm")).toBe(true);
      expect(gate.isThreadSealed("wa:unknown-dm")).toBe(true);
      expect(gate.isThreadSealed("wa:unknown-group", { isGroup: true })).toBe(false);

      expect(gate.allowsHandles(["phone:+15550000001", "email:allowed@example.com"])).toBe(true);
      expect(gate.allowsHandles([])).toBe(true);
      expect(gate.withheld()).toBeUndefined();

      expect(gate.allowsHandles(["email:hidden@example.com"])).toBe(false);
      expect(gate.withheld()).toEqual({ seal: true });

      gate.resetWithheld();
      expect(gate.allowsHandles(["email:stranger@example.com"])).toBe(false);
      expect(gate.withheld()).toEqual({ seal: true });
    } finally {
      peopleDb.close();
    }
  });

  it("enforces narrowed mac-screen grants via screenAccounts map and start_ms boundary", () => {
    const cutoff = Date.parse("2026-11-20T00:00:00Z");
    const access = makeAccess([
      {
        reach: { account: "mac-screen:mac-allowed", but: [] },
        window: { since_ms: cutoff },
        until_ms: null,
      },
    ]);

    const mappedGate = openV2Gate({
      access,
      screenAccounts: new Map([
        ["macbook-pro-0001", ["mac-screen:mac-allowed"]],
        ["macbook-pro-0002", ["mac-screen:mac-denied"]],
      ]),
      nowMs: NOW,
    });

    expect(mappedGate.isNarrowed).toBe(true);
    expect(mappedGate.allowsScreen("macbook-pro-0001", cutoff)).toBe(true);
    expect(mappedGate.allowsScreen("macbook-pro-0001", cutoff + 60_000)).toBe(true);
    expect(mappedGate.withheld()).toBeUndefined();

    expect(mappedGate.allowsScreen("macbook-pro-0001", cutoff - 1)).toBe(false);
    expect(mappedGate.withheld()).toEqual({ access: true });

    mappedGate.resetWithheld();
    expect(mappedGate.allowsScreen("macbook-pro-0002", cutoff + 60_000)).toBe(false);
    expect(mappedGate.withheld()).toEqual({ access: true });

    mappedGate.resetWithheld();
    expect(mappedGate.allowsScreen("macbook-unmapped", cutoff + 60_000)).toBe(false);
    expect(mappedGate.withheld()).toEqual({ access: true });

    const emptyMapGate = openV2Gate({
      access: makeAccess([{ reach: { type: "device-activity", but: [] }, window: null, until_ms: null }]),
      screenAccounts: new Map(),
      nowMs: NOW,
    });
    expect(emptyMapGate.allowsScreen("macbook-pro-0001", cutoff)).toBe(false);

    const standaloneGate = openV2Gate({
      access: makeAccess([{ reach: { type: "device-activity", but: [] }, window: { since_ms: cutoff }, until_ms: null }]),
      nowMs: NOW,
    });
    expect(standaloneGate.allowsScreen("macbook-pro-0001", cutoff)).toBe(true);
    expect(standaloneGate.allowsScreen("macbook-pro-0001", cutoff - 1)).toBe(false);
  });

  it("reaches both families of a product that is chats and social items, and one family of a product of one", () => {
    const instagramGate = openV2Gate({
      access: makeAccess([{ reach: { account: "instagram:person.a:export", but: [] }, window: null, until_ms: null }]),
      nowMs: NOW,
    });
    expect(instagramGate.allowsFamily("messages")).toBe(true);
    expect(instagramGate.allowsFamily("social")).toBe(true);
    expect(instagramGate.allowsFamily("mail")).toBe(false);

    const whatsappGate = openV2Gate({
      access: makeAccess([{ reach: { account: "whatsapp:+15550000001", but: [] }, window: null, until_ms: null }]),
      nowMs: NOW,
    });
    expect(whatsappGate.allowsFamily("messages")).toBe(true);
    expect(whatsappGate.allowsFamily("social")).toBe(false);

    const socialTypeGate = openV2Gate({
      access: makeAccess([{ reach: { type: "social", but: [] }, window: null, until_ms: null }]),
      nowMs: NOW,
    });
    expect(socialTypeGate.allowsFamily("social")).toBe(true);
    expect(socialTypeGate.allowsFamily("messages")).toBe(false);
    expect(socialTypeGate.allowsAccount("instagram", "instagram:person.a:export", NOW)).toBe(false);

    const sourceTypedGate = openV2Gate({
      access: makeAccess([{ reach: { type: "social", but: [] }, window: null, until_ms: null }]),
      sourceAccountOf: (source) => (source.startsWith("x:") ? { type: "social", account: source } : undefined),
      nowMs: NOW,
    });
    expect(sourceTypedGate.allowsAccount("x", "x:1500000000000002", NOW)).toBe(true);
    expect(sourceTypedGate.allowsAccount("whatsapp", "whatsapp:+15550000001", NOW)).toBe(false);
  });

  it("checks allowsEntry across all 6 handle kinds and tracks combined access + seal withheld state", () => {
    const cutoff = Date.parse("2026-11-15T00:00:00Z");
    const peopleDb = openMemoryDir(
      [
        {
          entity_id: "person:alex",
          type: "person",
          name: "Alex Rivera",
          handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012", account: "whatsapp:+15550000001" }],
          reach: { messages: [10, "2026-11-16", "2026-11-28"] },
          score: 9,
        },
        {
          entity_id: "person:sealed",
          type: "person",
          name: "Sealed Person",
          handles: [{ id: "phone:+15550000099", kind: "phone", value: "+15550000099", account: "whatsapp:+15550000001" }],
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
          last_ms: NOW,
          rank_score: 6,
        },
        {
          person_id: "person:sealed",
          kind: "messages",
          thread_key: "wa:sealed-dm",
          title: "Sealed Person",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 20,
          last_ms: NOW,
          rank_score: 7,
        },
      ],
    );

    const access = makeAccess([
      { reach: { account: "whatsapp:+15550000001", but: [] }, window: { since_ms: cutoff }, until_ms: null },
      { reach: { account: "mac-screen:mac-1", but: [] }, window: { since_ms: cutoff }, until_ms: null },
    ]);

    try {
      const gate = openV2Gate({
        access,
        sealed: { people: ["person:sealed"] },
        peopleDb,
        screenAccounts: new Map([["mac-1", ["mac-screen:mac-1"]]]),
        nowMs: NOW,
      });

      expect(gate.allowsEntry(makeEntry("p1", { kind: "person", entity_id: "person:alex", title: "Alex Rivera" }))).toBe(true);
      expect(gate.allowsEntry(makeEntry("p2", { kind: "person", entity_id: "person:sealed", title: "Sealed Person" }))).toBe(false);

      expect(gate.allowsEntry(makeEntry("c1", { kind: "thread", thread_key: "wa:alex-dm", title: "Alex", family: "messages", source: "whatsapp:+15550000001" }))).toBe(true);
      expect(gate.allowsEntry(makeEntry("c2", { kind: "thread", thread_key: "wa:sealed-dm", title: "Sealed", family: "messages", source: "whatsapp:+15550000001" }))).toBe(false);
      expect(gate.allowsEntry(makeEntry("c3", { kind: "thread", thread_key: "imsg:other", title: "Other", family: "messages", source: "imessage:other@example.com" }))).toBe(false);

      expect(gate.allowsEntry(makeEntry("l1", { kind: "place", place_id: "place:office", title: "Office" }))).toBe(false);

      expect(gate.allowsEntry(makeEntry("i1", {
        kind: "item",
        title: "Msg",
        family: "messages",
        day: "2026-11-20",
        at_ms: cutoff + 3_600_000,
        record: { source: "whatsapp:+15550000001:mac", kind: "message", key: "k1" },
      }))).toBe(true);
      expect(gate.allowsEntry(makeEntry("i2", {
        kind: "item",
        title: "Old Msg",
        family: "messages",
        day: "2026-11-01",
        at_ms: cutoff - 3_600_000,
        record: { source: "whatsapp:+15550000001:mac", kind: "message", key: "k2" },
      }))).toBe(false);
      expect(gate.allowsEntry(makeEntry("i3", {
        kind: "item",
        title: "Sealed Msg",
        family: "messages",
        day: "2026-11-20",
        at_ms: cutoff + 3_600_000,
        chat_key: "wa:sealed-dm",
      }))).toBe(false);

      expect(gate.allowsEntry(makeEntry("w1", {
        kind: "episode",
        episode_id: "100",
        machine: "mac-1",
        day: "2026-11-20",
        app: "Arc",
        title: "Docs",
        start_ms: cutoff + 1_000,
        end_ms: cutoff + 60_000,
      }))).toBe(true);
      expect(gate.allowsEntry(makeEntry("w2", {
        kind: "episode",
        episode_id: "101",
        machine: "mac-1",
        day: "2026-11-14",
        app: "Arc",
        title: "Before cutoff",
        start_ms: cutoff - 1_000,
        end_ms: cutoff + 60_000,
      }))).toBe(false);

      expect(gate.allowsEntry(makeEntry("g1", {
        kind: "group",
        title: "Messages",
        row_ref: "row.abc",
        collection: "messages",
        sources: ["whatsapp:+15550000001"],
      }))).toBe(true);
      expect(gate.allowsEntry(makeEntry("g2", {
        kind: "group",
        title: "Mails",
        row_ref: "row.def",
        collection: "mails",
        sources: ["gmail:owner@example.com"],
      }))).toBe(false);

      expect(gate.withheld()).toEqual({ access: true, seal: true });

      const full = openFullV2Gate();
      expect(full.open).toBe(true);
      expect(full.allowsFamily("mail")).toBe(true);
      expect(full.allowsScreen("any-machine", 0)).toBe(true);
      expect(full.withheld()).toBeUndefined();
    } finally {
      peopleDb.close();
    }
  });

  it("opens { except } mode in O(|except|) work without topByType scans across 5,000 unrelated people and seals 1:1 threads lazily via readThreadByKey", () => {
    const entries: EntityDirInput[] = [
      {
        entity_id: "person:self",
        type: "person",
        is_self: true,
        name: "Owner",
        handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
        score: 100,
      },
      {
        entity_id: "person:allowed-1",
        type: "person",
        name: "Allowed One",
        handles: [{ id: "email:allowed1@example.com", kind: "email", value: "allowed1@example.com" }],
        score: 90,
      },
      {
        entity_id: "person:allowed-2",
        type: "person",
        name: "Allowed Two",
        handles: [{ id: "email:allowed2@example.com", kind: "email", value: "allowed2@example.com" }],
        score: 85,
      },
    ];
    for (let i = 0; i < 5_000; i++) {
      entries.push({
        entity_id: `person:unrelated-${i}`,
        type: i % 10 === 0 ? "business" : i % 7 === 0 ? "bot" : "person",
        name: `Unrelated Contact ${i}`,
        handles: [{ id: `email:unrelated-${i}@example.com`, kind: "email", value: `unrelated-${i}@example.com` }],
        score: 1,
      });
    }
    const threads: EntityThreadInput[] = [
      {
        person_id: "person:allowed-1",
        kind: "messages",
        thread_key: "wa:allowed-1-dm",
        title: "Allowed One",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 12,
        last_ms: NOW,
        rank_score: 5,
      },
      {
        person_id: "person:unrelated-42",
        kind: "messages",
        thread_key: "wa:unrelated-42-dm",
        title: "Unrelated Contact 42",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 30,
        last_ms: NOW,
        rank_score: 6,
      },
      {
        person_id: "person:unrelated-42",
        kind: "messages",
        thread_key: "wa:mixed-group",
        title: "Project Group",
        source_slug: "whatsapp",
        is_group: true,
        msg_count: 50,
        last_ms: NOW,
        rank_score: 7,
      },
    ];
    const peopleDb = openMemoryDir(entries, threads);
    try {
      const work = new Work(10_000, false);
      const gate = openV2Gate({
        peopleDb,
        sealed: { except: ["person:allowed-1", "person:allowed-2"] },
        nowMs: NOW,
        work,
      });
      const spentOnOpen = work.spent;
      expect(spentOnOpen).toBeLessThan(20);

      expect(gate.isPersonSealed("person:self", true)).toBe(false);
      expect(gate.isPersonSealed("p0")).toBe(false);
      expect(gate.isPersonSealed("person:allowed-1")).toBe(false);
      expect(gate.isPersonSealed("person:allowed-2")).toBe(false);
      expect(gate.isPersonSealed("person:unrelated-42")).toBe(true);
      expect(gate.isPersonSealed("person:unrelated-4999")).toBe(true);

      expect(gate.allowsHandles(["phone:+15550000001", "email:allowed1@example.com"])).toBe(true);
      expect(gate.allowsHandles(["email:unrelated-42@example.com"])).toBe(false);
      expect(gate.allowsHandles(["email:never-seen@example.com"])).toBe(false);

      expect(gate.isThreadSealed("wa:allowed-1-dm")).toBe(false);
      expect(gate.isThreadSealed("wa:unrelated-42-dm")).toBe(true);
      expect(gate.isThreadSealed("wa:missing-dm")).toBe(true);
      expect(gate.isThreadSealed("wa:mixed-group")).toBe(false);

      const spentAfterFirstChecks = work.spent;
      expect(spentAfterFirstChecks).toBeLessThan(40);
      expect(gate.isThreadSealed("wa:allowed-1-dm")).toBe(false);
      expect(gate.isThreadSealed("wa:unrelated-42-dm")).toBe(true);
      expect(gate.isThreadSealed("wa:missing-dm")).toBe(true);
      expect(gate.isThreadSealed("wa:mixed-group")).toBe(false);
      expect(work.spent).toBe(spentAfterFirstChecks);
    } finally {
      peopleDb.close();
    }
  });

  it("fails closed on allowsHandles, isThreadSealed, and isPersonSealed when peopleDb is null under an active Seal", () => {
    const peopleSealGate = openV2Gate({
      sealed: { people: ["person:alex"] },
      peopleDb: null,
      nowMs: NOW,
    });
    expect(peopleSealGate.hasSeal).toBe(true);
    expect(peopleSealGate.isPersonSealed("person:alex")).toBe(true);
    expect(peopleSealGate.isPersonSealed("person:anyone")).toBe(true);
    expect(peopleSealGate.isThreadSealed("wa:any-dm")).toBe(true);
    expect(peopleSealGate.isThreadSealed("wa:any-group", { isGroup: true })).toBe(true);
    expect(peopleSealGate.allowsHandles(["phone:+15550000012"])).toBe(false);
    expect(peopleSealGate.allowsHandles([])).toBe(false);
    expect(peopleSealGate.withheld()).toEqual({ seal: true });

    const exceptSealGate = openV2Gate({
      sealed: { except: ["person:allowed"] },
      peopleDb: null,
      nowMs: NOW,
    });
    expect(exceptSealGate.hasSeal).toBe(true);
    expect(exceptSealGate.isPersonSealed("person:allowed")).toBe(true);
    expect(exceptSealGate.isPersonSealed("person:self", true)).toBe(true);
    expect(exceptSealGate.isThreadSealed("wa:allowed-dm")).toBe(true);
    expect(exceptSealGate.allowsHandles(["email:allowed@example.com"])).toBe(false);
    expect(exceptSealGate.withheld()).toEqual({ seal: true });

    const preExpandedGate = openV2Gate({
      sealedHandles: ["phone:+15550000099"],
      sealedThreads: ["wa:sealed-dm"],
      peopleDb: null,
      nowMs: NOW,
    });
    expect(preExpandedGate.allowsHandles(["phone:+15550000012"])).toBe(true);
    expect(preExpandedGate.allowsHandles(["phone:+15550000099"])).toBe(false);
    expect(preExpandedGate.isThreadSealed("wa:open-dm")).toBe(false);
    expect(preExpandedGate.isThreadSealed("wa:sealed-dm")).toBe(true);
  });
});
