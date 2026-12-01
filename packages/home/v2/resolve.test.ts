import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dayBounds, openHomeFolder, type DaySettings } from "@lifestreamprotocol/core";
import type { DayFileFact } from "@lifestreamprotocol/families";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import type { Access } from "@lifestreamprotocol/privacy";
import { threadRankScore, type EntityThreadInput } from "../directory.js";
import type { IndexedDay } from "../search-index.js";
import { openPeopleDb } from "../test/people-db.js";
import { assertWalk, Work } from "../work.js";
import { parseCountRequest, parseResolveRequest, V2Error } from "./contract.js";
import { executeCount } from "./count.js";
import { openV2Gate } from "./gate.js";
import { IndexV2 } from "./index-db.js";
import {
  executeResolve,
  RESOLVE_SQL,
  resolveFilterPerson,
  resolveFilterPlace,
  type AmbiguousCandidate,
  type ResolvedEntityMatch,
} from "./resolve.js";

const CLOCK: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const PARSE = { now_ms: NOW, settings: CLOCK };

function makeHandleMap(entries: readonly (readonly [string, V2HandleEntry["meta"]])[]): Map<string, V2HandleEntry> {
  return new Map(
    entries.map(([handle, meta]) => [
      handle,
      {
        scope: "test",
        handle,
        prefix: handle[0] as V2HandleEntry["prefix"],
        target_key: `target:${handle}`,
        meta,
        created_ms: NOW,
      },
    ]),
  );
}

function windowCounts(window: ResolvedEntityMatch["window"]): (string | number)[][] | "uncounted" | null {
  if (window === undefined) return null;
  if (window === "uncounted") return "uncounted";
  return window.counts.map((c) => [c.label, c.count]);
}

function messageFact(id: string, at: number, chat: string, who: readonly string[], account: string): DayFileFact {
  return {
    id,
    family: "messages",
    of: "messages",
    time_ms: at,
    start_ms: at,
    end_ms: at,
    keys: { chat, direction: "received", product: account.split(":")[0]!, searchable: "yes" },
    who: who.map((handle, n) => ({ handle, role: n === 0 ? "sender" : "receiver" })),
    measures: {},
    lines: [],
    from: { units: [`u-${id}`], record: { source: `${account}:mac`, kind: "message", key: id }, accounts: [account] },
  };
}

function makeAccess(allow: Access["allow"]): Access {
  return { allow, items: [], not: [], only: [], window: null, hide: "none", shown: [] };
}

describe("v2 resolve engine", () => {
  const dirs: string[] = [];

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function makeIndexV2(): { index: IndexV2; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "lifestream-v2-resolve-"));
    dirs.push(dir);
    mkdirSync(join(dir, "days"), { recursive: true });
    const folder = openHomeFolder(dir);
    const file = join(dir, "machine", "search", "home-1", "index-v2.db");
    IndexV2.write(folder, file, () => true, 0, { clock: CLOCK, meaning: false }).finish();
    const index = IndexV2.write(folder, file, () => true, 0, { clock: CLOCK, meaning: false });
    return {
      index,
      cleanup: () => index.close(),
    };
  }

  it("verifies assertWalk and zero SorterOpen on every RESOLVE_SQL query", () => {
    const { index, cleanup } = makeIndexV2();
    try {
      index.snapshot((read) => {
        for (const sql of Object.values(RESOLVE_SQL)) {
          assertWalk(read.db, sql);
          const params = new Array((sql.match(/\?/g) ?? []).length).fill(null);
          const opcodes = (read.db.prepare(`EXPLAIN ${sql}`).all(...params) as { opcode: string }[]).map((row) => row.opcode);
          expect(opcodes, sql).not.toContain("SorterOpen");
        }
      });
    } finally {
      cleanup();
    }
  });

  it("resolves batch queries across people.db and places.db, me/p0, 1:1 thread dedup, grouped threads, and namesakes", () => {
    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:self",
          type: "person",
          is_self: true,
          name: "Sam Owner",
          handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
          reach: { messages: [500, "2024-01-01", "2026-11-29"] },
          thread_count: 1,
          last_ms: NOW,
          score: 10,
        },
        {
          entity_id: "person:alex-rivera",
          type: "person",
          name: "Alex Rivera",
          subtitle: "colleague",
          handles: [
            { id: "phone:+15550000012", kind: "phone", value: "+15550000012", account: "whatsapp:+15550000001" },
            { id: "email:alex@example.com", kind: "email", value: "alex@example.com", account: "gmail:owner@example.com" },
          ],
          reach: {
            messages: [418, "2024-03-10", "2026-11-28"],
            mails: [19, "2024-01-12", "2026-11-25"],
          },
          thread_count: 7,
          last_ms: NOW - 86_400_000,
          score: 9.5,
        },
        {
          entity_id: "person:alex-kim",
          type: "person",
          name: "Alex Kim",
          handles: [{ id: "phone:+15550000088", kind: "phone", value: "+15550000088" }],
          reach: { messages: [9, "2025-01-14", "2025-02-01"] },
          thread_count: 1,
          last_ms: NOW - 100 * 86_400_000,
          score: 3.0,
        },
        {
          entity_id: "thread:wa:alex-1on1",
          type: "thread",
          name: "Alex Rivera",
          subtitle: "whatsapp",
          reach: { messages: [312, "2024-03-10", "2026-11-28"] },
          last_ms: NOW - 86_400_000,
          score: 8.0,
        },
        {
          entity_id: "thread:wa:alex-launch",
          type: "thread",
          name: "Alex Launch Crew",
          subtitle: "whatsapp group",
          reach: { messages: [89, "2025-01-01", "2026-11-27"] },
          last_ms: NOW - 2 * 86_400_000,
          score: 6.5,
        },
      ],
      [
        {
          person_id: "person:alex-rivera",
          kind: "messages",
          thread_key: "wa:alex-1on1",
          title: "Alex Rivera",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 312,
          last_ms: NOW - 86_400_000,
          rank_score: threadRankScore(NOW - 86_400_000, 312, NOW),
        },
        {
          person_id: "person:alex-rivera",
          kind: "messages",
          thread_key: "wa:alex-launch",
          title: "Alex Launch Crew",
          source_slug: "whatsapp",
          is_group: true,
          msg_count: 89,
          last_ms: NOW - 2 * 86_400_000,
          rank_score: threadRankScore(NOW - 2 * 86_400_000, 89, NOW),
        },
        ...Array.from({ length: 5 }, (_, i) => ({
          person_id: "person:alex-rivera",
          kind: "messages" as const,
          thread_key: `imsg:alex-extra-${i}`,
          title: `Extra ${i}`,
          source_slug: "imessage",
          is_group: true,
          msg_count: 10 - i,
          last_ms: NOW - (10 + i) * 86_400_000,
          rank_score: threadRankScore(NOW - (10 + i) * 86_400_000, 10 - i, NOW),
        })),
        {
          person_id: "person:alex-rivera",
          kind: "callaudio",
          thread_key: "mac-audio:call-1",
          title: "Alex Rivera",
          source_slug: "mac-audio",
          is_group: false,
          msg_count: 1,
          last_ms: NOW - 11 * 86_400_000,
          rank_score: threadRankScore(NOW - 11 * 86_400_000, 1, NOW),
        },
        {
          person_id: "person:alex-rivera",
          kind: "ai",
          thread_key: "claude:alex-prep",
          title: "Prep for Alex sync",
          source_slug: "claude",
          is_group: false,
          msg_count: 4,
          last_ms: NOW - 5 * 86_400_000,
          rank_score: threadRankScore(NOW - 5 * 86_400_000, 4, NOW),
        },
      ],
    );

    const placesDb = openPeopleDb([
      {
        entity_id: "place:office",
        type: "place",
        name: "Office",
        subtitle: "Bengaluru, India",
        reach: { stays: [184, "2025-04-01", "2026-11-29"] },
        last_ms: NOW,
        score: 8.2,
      },
    ]);

    try {
      const req = parseResolveRequest({
        queries: ["Alex", "Office", "me"],
        ids: ["p0", "l2"],
      }, PARSE);
      const res = executeResolve(req, {
        peopleDb,
        placesDb,
        updating: true,
        handles: makeHandleMap([["l2", { kind: "place", place_id: "place:office", title: "Office" }]]),
      });

      expect(res.updating).toBe(true);
      expect(res.sections).toHaveLength(3);

      const alexSection = res.sections[0]!;
      expect(alexSection.matches.map((m) => m.entity.entity_id)).toEqual([
        "person:alex-rivera",
        "person:alex-kim",
        "thread:wa:alex-launch",
      ]);

      const alexRivera = alexSection.matches[0]!;
      expect(alexRivera.threads.messages).toHaveLength(5);
      expect(alexRivera.threads.messagesTotal).toBe(7);
      expect(alexRivera.threads.callaudio).toHaveLength(1);
      expect(alexRivera.threads.ai).toHaveLength(1);

      const officeSection = res.sections[1]!;
      expect(officeSection.matches).toHaveLength(1);
      expect(officeSection.matches[0]!.entity.entity_id).toBe("place:office");

      const meSection = res.sections[2]!;
      expect(meSection.matches).toHaveLength(1);
      expect(meSection.matches[0]!.canonicalHandle).toBe("p0");
      expect(meSection.matches[0]!.entity.is_self).toBe(true);

      expect(res.ids.map((m) => m.entity.entity_id)).toEqual(["person:self", "place:office"]);
      expect(res.ids[0]!.canonicalHandle).toBe("p0");
    } finally {
      peopleDb.close();
      placesDb.close();
    }
  });

  it("ranks exact and whole-word names by score above handle matches across people.db + places.db and paginates with cursor", () => {
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:jordan-lee",
        type: "person",
        name: "Jordan Lee",
        score: 9,
      },
      {
        entity_id: "person:sam-jordan",
        type: "person",
        name: "Sam Contact",
        handles: [{ id: "email:jordan@example.com", kind: "email", value: "jordan@example.com" }],
        score: 10,
      },
      {
        entity_id: "person:jordan-park",
        type: "person",
        name: "Jordan Park",
        score: 4,
      },
    ]);
    const placesDb = openPeopleDb([
      {
        entity_id: "place:jordan",
        type: "place",
        name: "Jordan",
        subtitle: "Cafe",
        score: 2,
      },
    ]);

    try {
      const req = parseResolveRequest({ queries: ["Jordan"], limit: 2 }, PARSE);
      const page1 = executeResolve(req, { peopleDb, placesDb });
      expect(page1.sections[0]!.matches.map((m) => m.entity.entity_id)).toEqual([
        "person:jordan-lee",
        "person:jordan-park",
      ]);
      expect(page1.nextCursor).toEqual({ offset: 2 });
      expect(page1.remaining).toBe(2);

      const page2 = executeResolve(req, { peopleDb, placesDb }, page1.nextCursor);
      expect(page2.sections[0]!.matches.map((m) => m.entity.entity_id)).toEqual([
        "place:jordan",
        "person:sam-jordan",
      ]);
      expect(page2.nextCursor).toBeUndefined();
      expect(page2.remaining).toBe(0);
    } finally {
      peopleDb.close();
      placesDb.close();
    }
  });

  it("hides sealed people and their 1:1 threads completely across queries, ids, and AMBIGUOUS_ENTITY", () => {
    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:morgan-open",
          type: "person",
          name: "Morgan Open",
          reach: { messages: [20, "2026-01-01", "2026-11-20"] },
          score: 5,
        },
        {
          entity_id: "person:morgan-sealed",
          type: "person",
          name: "Morgan Sealed",
          reach: { messages: [500, "2024-01-01", "2026-11-29"] },
          score: 12,
        },
        {
          entity_id: "thread:wa:morgan-sealed-dm",
          type: "thread",
          name: "Morgan Sealed",
          subtitle: "whatsapp",
          reach: { messages: [500, "2024-01-01", "2026-11-29"] },
          score: 11,
        },
      ],
      [
        {
          person_id: "person:morgan-sealed",
          kind: "messages",
          thread_key: "wa:morgan-sealed-dm",
          title: "Morgan Sealed",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 500,
          last_ms: NOW,
          rank_score: 10,
        },
      ],
    );

    const gate = openV2Gate({
      peopleDb,
      sealed: { people: ["person:morgan-sealed"] },
      nowMs: NOW,
    });

    try {
      const res = executeResolve(parseResolveRequest({ queries: ["Morgan"] }, PARSE), { peopleDb, placesDb: openPeopleDb([]), gate });
      expect(res.sections[0]!.matches.map((m) => m.entity.entity_id)).toEqual(["person:morgan-open"]);
      expect(res.withheld).toBe(false);

      const threadOnly = executeResolve(
        parseResolveRequest({ queries: ["Morgan"], types: ["thread"] }, PARSE),
        { peopleDb, gate },
      );
      expect(threadOnly.sections[0]!.matches).toEqual([]);
      expect(threadOnly.withheld).toBe(false);

      expect(() =>
        executeResolve(parseResolveRequest({ ids: ["p2"] }, PARSE), {
          peopleDb,
          gate,
          handles: makeHandleMap([["p2", { kind: "person", entity_id: "person:morgan-sealed", title: "Morgan Sealed" }]]),
        }),
      ).toThrowError(V2Error);

      const resolved = resolveFilterPerson("Morgan", { peopleDb, gate });
      expect(resolved.entity.entity_id).toBe("person:morgan-open");
    } finally {
      peopleDb.close();
    }
  });

  it("recomputes visible reach and threads under narrow Access without leaking withheld accounts", () => {
    const { index, cleanup } = makeIndexV2();
    const tAllowed = Date.parse("2026-10-15T10:00:00Z");
    const tWithheld = Date.parse("2026-11-20T10:00:00Z");

    const day1Facts: DayFileFact[] = [
      {
        id: "m1",
        family: "messages",
        of: "messages",
        time_ms: tAllowed,
        start_ms: tAllowed,
        end_ms: tAllowed,
        keys: { chat: "wa:casey", direction: "received", product: "whatsapp", searchable: "yes" },
        who: [{ handle: "phone:+15550000044", role: "sender" }],
        measures: {},
        lines: [],
        from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "message", key: "k1" }, accounts: ["whatsapp:+15550000001"] },
      },
    ];
    const day2Facts: DayFileFact[] = [
      {
        id: "e1",
        family: "mail",
        of: "mails",
        time_ms: tWithheld,
        start_ms: tWithheld,
        end_ms: tWithheld,
        keys: { direction: "received", title: "Private" },
        who: [{ handle: "email:casey@example.com", role: "sender" }],
        measures: {},
        lines: [],
        from: { units: ["u2"], record: { source: "gmail:secret@example.com:mac", kind: "mail", key: "k2" }, accounts: ["gmail:secret@example.com"] },
      },
      {
        id: "m2",
        family: "messages",
        of: "messages",
        time_ms: tWithheld,
        start_ms: tWithheld,
        end_ms: tWithheld,
        keys: { chat: "imsg:casey-secret", direction: "sent", product: "imessage", searchable: "yes" },
        who: [{ handle: "phone:+15550000044", role: "receiver" }],
        measures: {},
        lines: [],
        from: { units: ["u3"], record: { source: "imessage:secret@example.com:mac", kind: "message", key: "k3" }, accounts: ["imessage:secret@example.com"] },
      },
    ];

    const makeDay = (day: string, facts: DayFileFact[]): IndexedDay => ({
      inputs: "in-1",
      mtime_us: 1,
      atoms: [],
      facts: { window: dayBounds(day, CLOCK), facts },
    });

    index.day("2026-10-15", makeDay("2026-10-15", day1Facts));
    index.day("2026-11-20", makeDay("2026-11-20", day2Facts));

    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:casey",
          type: "person",
          name: "Casey North",
          handles: [
            { id: "phone:+15550000044", kind: "phone", value: "+15550000044", account: "whatsapp:+15550000001" },
            { id: "email:casey@example.com", kind: "email", value: "casey@example.com", account: "gmail:secret@example.com" },
          ],
          reach: {
            messages: [999, "2020-01-01", "2026-11-20"],
            mails: [55, "2021-01-01", "2026-11-20"],
          },
          thread_count: 2,
          last_ms: tWithheld,
          score: 8,
        },
      ],
      [
        {
          person_id: "person:casey",
          kind: "messages",
          thread_key: "wa:casey",
          title: "Casey North",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 500,
          last_ms: tAllowed,
          rank_score: 7,
        },
        {
          person_id: "person:casey",
          kind: "messages",
          thread_key: "imsg:casey-secret",
          title: "Casey Secret",
          source_slug: "imessage",
          is_group: false,
          msg_count: 499,
          last_ms: tWithheld,
          rank_score: 8,
        },
      ],
    );

    const narrowGate = openV2Gate({
      access: makeAccess([{ reach: { account: "whatsapp:+15550000001", but: [] }, window: null, until_ms: null }]),
      peopleDb,
      nowMs: NOW,
    });

    try {
      index.snapshot((read) => {
        const res = executeResolve(
          parseResolveRequest({ queries: ["Casey"], types: ["person"] }, PARSE),
          { peopleDb, indexV2: read, clock: CLOCK, gate: narrowGate, work: new Work(20_000, false) },
        );
        expect(res.withheld).toBe(true);
        expect(res.sections[0]!.matches).toHaveLength(1);
        const hit = res.sections[0]!.matches[0]!;
        expect(hit.entity.reach).toEqual({
          messages: [1, "2026-10-15", "2026-10-15"],
        });
        expect(hit.entity.handles.map((h) => h.id)).toEqual(["phone:+15550000044"]);
        expect(hit.threads.messages.map((t) => ({ key: t.thread_key, count: t.msg_count }))).toEqual([
          { key: "wa:casey", count: 1 },
        ]);
      });
    } finally {
      peopleDb.close();
      cleanup();
    }
  });

  it("throws INDEX_BUILDING only when a needed directory DB is missing", () => {
    const peopleDb = openPeopleDb([
      { entity_id: "person:riley", type: "person", name: "Riley", score: 5 },
    ]);
    try {
      const ok = executeResolve(
        parseResolveRequest({ queries: ["Riley"], types: ["person"] }, PARSE),
        { peopleDb, placesDb: null },
      );
      expect(ok.sections[0]!.matches).toHaveLength(1);

      let caught: unknown;
      try {
        executeResolve(parseResolveRequest({ queries: ["Office"] }, PARSE), { peopleDb, placesDb: null });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(V2Error);
      expect((caught as V2Error).code).toBe("INDEX_BUILDING");
      expect((caught as V2Error).status).toBe(503);
      expect((caught as V2Error).details.building).toContain("places");
      expect((caught as V2Error).retryAfter).toBe(5);
    } finally {
      peopleDb.close();
    }
  });

  it("supports resolveFilterPerson and resolveFilterPlace clear winners, top-5 AMBIGUOUS_ENTITY, and open place text", () => {
    const peopleDb = openPeopleDb(
      [
        ...Array.from({ length: 6 }, (_, i) => ({
          entity_id: `person:taylor-${i + 1}`,
          type: "person" as const,
          name: `Taylor Candidate${i + 1}`,
          subtitle: `team-${i + 1}`,
          reach: { messages: [10 + i, "2025-01-01", "2026-11-01"] as readonly [number, string, string] },
          score: 5 - i * 0.2,
        })),
        {
          entity_id: "person:priya-main",
          type: "person",
          name: "Priya",
          score: 12,
        },
        {
          entity_id: "person:priya-other",
          type: "person",
          name: "Priya",
          score: 1,
        },
      ],
      [],
    );
    const placesDb = openPeopleDb([
      { entity_id: "place:office", type: "place", name: "Office", subtitle: "Bengaluru, India", aliases: ["HQ"], score: 9 },
      { entity_id: "place:london-office", type: "place", name: "London Office", subtitle: "London, United Kingdom", score: 7 },
      { entity_id: "place:studio-1", type: "place", name: "Studio", subtitle: "North", score: 5 },
      { entity_id: "place:studio-2", type: "place", name: "Studio", subtitle: "South", score: 4.5 },
    ]);

    try {
      const clearPerson = resolveFilterPerson("Priya", { peopleDb });
      expect(clearPerson.entity.entity_id).toBe("person:priya-main");

      let ambigErr: unknown;
      try {
        resolveFilterPerson("Taylor", { peopleDb });
      } catch (err) {
        ambigErr = err;
      }
      expect(ambigErr).toBeInstanceOf(V2Error);
      expect((ambigErr as V2Error).code).toBe("AMBIGUOUS_ENTITY");
      const candidates = (ambigErr as V2Error).details.candidates as readonly AmbiguousCandidate[];
      expect(candidates).toHaveLength(5);
      expect(candidates[0]!.entity_id).toBe("person:taylor-1");
      expect(candidates[0]!.span).toBe("2025-01-01..2026-11-01");

      expect(() => resolveFilterPerson("NobodyHere", { peopleDb })).toThrowError(V2Error);
      expect(() =>
        resolveFilterPerson("c9", {
          peopleDb,
          handles: makeHandleMap([
            ["c9", { kind: "thread", thread_key: "group-1", title: "Group", family: "messages", source: "whatsapp:+15550000001", is_group: true }],
          ]),
        }),
      ).toThrowError(/group thread/);

      const savedPlace = resolveFilterPlace("Office", { placesDb });
      expect(savedPlace.kind).toBe("entity");
      if (savedPlace.kind === "entity") expect(savedPlace.entity.entity_id).toBe("place:office");

      const exactAliasPlace = resolveFilterPlace("HQ", { placesDb });
      expect(exactAliasPlace.kind).toBe("entity");
      if (exactAliasPlace.kind === "entity") expect(exactAliasPlace.entity.entity_id).toBe("place:office");

      const londonCity = resolveFilterPlace("London", { placesDb });
      expect(londonCity.kind).toBe("text");
      if (londonCity.kind === "text") expect(londonCity.query).toBe("London");

      const londonOffice = resolveFilterPlace("London Office", { placesDb });
      expect(londonOffice.kind).toBe("entity");
      if (londonOffice.kind === "entity") expect(londonOffice.entity.entity_id).toBe("place:london-office");

      const openCity = resolveFilterPlace("Bengaluru OR Mumbai -Airport", { placesDb });
      expect(openCity.kind).toBe("text");
      if (openCity.kind === "text") {
        expect(openCity.terms.length).toBeGreaterThanOrEqual(2);
      }

      expect(() => resolveFilterPlace("Studio", { placesDb })).toThrowError(V2Error);
    } finally {
      peopleDb.close();
      placesDb.close();
    }
  });

  it("supports SealedPeople { except } mode, keeps owner & group threads, and never leaks withheld", () => {
    const peopleDb = openPeopleDb(
      [
        { entity_id: "person:self", type: "person", is_self: true, name: "Owner Self", score: 10 },
        { entity_id: "person:alex-allowed", type: "person", name: "Alex Allowed", score: 8 },
        { entity_id: "person:alex-hidden", type: "person", name: "Alex Hidden", score: 9 },
        { entity_id: "thread:wa:alex-allowed-dm", type: "thread", name: "Alex Allowed DM", subtitle: "whatsapp", score: 7 },
        { entity_id: "thread:wa:alex-hidden-dm", type: "thread", name: "Alex Hidden DM", subtitle: "whatsapp", score: 9 },
        { entity_id: "thread:wa:alex-group", type: "thread", name: "Alex Group", subtitle: "whatsapp group", score: 6 },
      ],
      [
        { person_id: "person:alex-allowed", kind: "messages", thread_key: "wa:alex-allowed-dm", title: "Alex Allowed DM", source_slug: "whatsapp", is_group: false, msg_count: 12, last_ms: NOW, rank_score: 7 },
        { person_id: "person:alex-hidden", kind: "messages", thread_key: "wa:alex-hidden-dm", title: "Alex Hidden DM", source_slug: "whatsapp", is_group: false, msg_count: 80, last_ms: NOW, rank_score: 9 },
      ],
    );
    const gate = openV2Gate({
      peopleDb,
      sealed: { except: ["alex-allowed"] },
      nowMs: NOW,
    });
    try {
      const res = executeResolve(parseResolveRequest({ queries: ["Alex"], types: ["person", "thread"] }, PARSE), { peopleDb, gate });
      expect(res.withheld).toBe(false);
      expect(res.sections[0]!.matches.map((m) => m.entity.entity_id)).toEqual([
        "person:alex-allowed",
        "thread:wa:alex-group",
      ]);

      const threadOnly = executeResolve(parseResolveRequest({ queries: ["Alex"], types: ["thread"] }, PARSE), { peopleDb, gate });
      expect(threadOnly.withheld).toBe(false);
      expect(threadOnly.sections[0]!.matches.map((m) => m.entity.entity_id)).toEqual([
        "thread:wa:alex-allowed-dm",
        "thread:wa:alex-group",
      ]);

      const selfRes = executeResolve(parseResolveRequest({ ids: ["p0"] }, PARSE), { peopleDb, gate });
      expect(selfRes.ids[0]!.entity.entity_id).toBe("person:self");

      let hiddenThreadErr: unknown;
      try {
        executeResolve(parseResolveRequest({ ids: ["c9"] }, PARSE), {
          peopleDb,
          gate,
          handles: makeHandleMap([
            ["c9", { kind: "thread", thread_key: "wa:alex-hidden-dm", title: "Alex Hidden DM", family: "messages", source: "whatsapp", is_group: false }],
          ]),
        });
      } catch (err) {
        hiddenThreadErr = err;
      }
      expect(hiddenThreadErr).toBeInstanceOf(V2Error);
      expect((hiddenThreadErr as V2Error).code).toBe("ENTITY_NOT_FOUND");
    } finally {
      peopleDb.close();
    }
  });

  it("throws INDEX_BUILDING under narrow Access when indexV2 is absent, handles work.out without false OUTSIDE_ACCESS, and splits tally_month boundary months", () => {
    const { index, cleanup } = makeIndexV2();
    const tEarly = Date.parse("2026-10-05T10:00:00Z");
    const tLate = Date.parse("2026-10-25T10:00:00Z");
    const cutoff = Date.parse("2026-10-15T00:00:00Z");

    const makeDay = (day: string, facts: DayFileFact[]): IndexedDay => ({
      inputs: "in-1",
      mtime_us: 1,
      atoms: [],
      facts: { window: dayBounds(day, CLOCK), facts },
    });

    index.day("2026-10-05", makeDay("2026-10-05", [
      {
        id: "m-early",
        family: "messages",
        of: "messages",
        time_ms: tEarly,
        start_ms: tEarly,
        end_ms: tEarly,
        keys: { chat: "wa:sam", direction: "received", product: "whatsapp", searchable: "yes" },
        who: [{ handle: "phone:+15550000055", role: "sender" }],
        measures: {},
        lines: [],
        from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "message", key: "k1" }, accounts: ["whatsapp:+15550000001"] },
      },
    ]));
    index.day("2026-10-25", makeDay("2026-10-25", [
      {
        id: "m-late",
        family: "messages",
        of: "messages",
        time_ms: tLate,
        start_ms: tLate,
        end_ms: tLate,
        keys: { chat: "wa:sam", direction: "sent", product: "whatsapp", searchable: "yes" },
        who: [{ handle: "phone:+15550000055", role: "receiver" }],
        measures: {},
        lines: [],
        from: { units: ["u2"], record: { source: "whatsapp:+15550000001:mac", kind: "message", key: "k2" }, accounts: ["whatsapp:+15550000001"] },
      },
    ]));

    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:sam",
          type: "person",
          name: "Sam Window",
          handles: [{ id: "phone:+15550000055", kind: "phone", value: "+15550000055", account: "whatsapp:+15550000001" }],
          reach: { messages: [2, "2026-10-05", "2026-10-25"] },
          thread_count: 1,
          last_ms: tLate,
          score: 8,
        },
        {
          entity_id: "thread:wa:denied-group",
          type: "thread",
          name: "Denied Group",
          subtitle: "whatsapp group",
          reach: { messages: [5, "2026-10-05", "2026-10-05"] },
          score: 4,
        },
      ],
      [
        { person_id: "person:sam", kind: "messages", thread_key: "wa:sam", title: "Sam Window", source_slug: "whatsapp", is_group: false, msg_count: 2, last_ms: tLate, rank_score: 8 },
      ],
    );

    const timeGate = openV2Gate({
      access: makeAccess([{ reach: { account: "whatsapp:+15550000001", but: [] }, window: { since_ms: cutoff }, until_ms: null }]),
      peopleDb,
      nowMs: NOW,
    });

    try {
      let missingIndexErr: unknown;
      try {
        executeResolve(parseResolveRequest({ queries: ["Sam"], types: ["person"] }, PARSE), { peopleDb, indexV2: null, gate: timeGate });
      } catch (err) {
        missingIndexErr = err;
      }
      expect(missingIndexErr).toBeInstanceOf(V2Error);
      expect((missingIndexErr as V2Error).code).toBe("INDEX_BUILDING");
      expect((missingIndexErr as V2Error).details.building).toContain("index-v2");

      index.snapshot((read) => {
        const boundaryRes = executeResolve(
          parseResolveRequest({ queries: ["Sam"], types: ["person"] }, PARSE),
          { peopleDb, indexV2: read, clock: CLOCK, gate: timeGate },
        );
        expect(boundaryRes.withheld).toBe(true);
        expect(boundaryRes.sections[0]!.matches).toHaveLength(1);
        expect(boundaryRes.sections[0]!.matches[0]!.entity.reach).toEqual({
          messages: [1, "2026-10-25", "2026-10-25"],
        });
        expect(boundaryRes.sections[0]!.matches[0]!.threads.messages[0]!.msg_count).toBe(1);

        const tinyWork = new Work(1, false);
        const exhaustedRes = executeResolve(
          parseResolveRequest({ ids: ["p1"] }, PARSE),
          {
            peopleDb,
            indexV2: read,
            clock: CLOCK,
            gate: timeGate,
            work: tinyWork,
            handles: makeHandleMap([["p1", { kind: "person", entity_id: "person:sam", title: "Sam Window" }]]),
          },
        );
        expect(exhaustedRes.ids).toHaveLength(1);
        expect(exhaustedRes.updating).toBe(true);

        let deniedGroupErr: unknown;
        try {
          resolveFilterPerson("c9", {
            peopleDb,
            indexV2: read,
            clock: CLOCK,
            gate: openV2Gate({
              access: makeAccess([{ reach: { account: "gmail:other@example.com", but: [] }, window: null, until_ms: null }]),
              peopleDb,
              nowMs: NOW,
            }),
            handles: makeHandleMap([
              ["c9", { kind: "thread", thread_key: "wa:denied-group", title: "Denied Group", family: "messages", source: "whatsapp:+15550000001", is_group: true }],
            ]),
          });
        } catch (err) {
          deniedGroupErr = err;
        }
        expect(deniedGroupErr).toBeInstanceOf(V2Error);
        expect((deniedGroupErr as V2Error).code).toBe("OUTSIDE_ACCESS");
      });
    } finally {
      peopleDb.close();
      cleanup();
    }
  });

  it("ranks honorific names by score and suppresses 1:1 threads beyond the top-5 per kind", () => {
    const extraGroups: EntityThreadInput[] = Array.from({ length: 6 }, (_, i) => ({
      person_id: "person:dr-alice",
      kind: "messages",
      thread_key: `wa:group-${i}`,
      title: `Group ${i}`,
      source_slug: "whatsapp",
      is_group: true,
      msg_count: 200 - i * 10,
      last_ms: NOW - i * 1_000,
      rank_score: 20 - i,
    }));
    const peopleDb = openPeopleDb(
      [
        { entity_id: "person:dr-alice", type: "person", name: "Dr. Alice Smith", score: 10 },
        { entity_id: "person:dr-bob", type: "person", name: "Dr. Bob Jones", score: 9 },
        { entity_id: "person:alice-chen", type: "person", name: "Alice Chen", score: 5 },
        { entity_id: "thread:wa:alice-6th-dm", type: "thread", name: "Dr. Alice Smith", subtitle: "whatsapp", score: 4 },
      ],
      [
        ...extraGroups,
        {
          person_id: "person:dr-alice",
          kind: "messages",
          thread_key: "wa:alice-6th-dm",
          title: "Dr. Alice Smith",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 5,
          last_ms: NOW - 100_000,
          rank_score: 1,
        },
      ],
    );
    try {
      const drRes = executeResolve(parseResolveRequest({ queries: ["Dr"] }, PARSE), { peopleDb, placesDb: openPeopleDb([]) });
      const ids = drRes.sections[0]!.matches.map((m) => m.entity.entity_id);
      expect(ids).toEqual(["person:dr-alice", "person:dr-bob"]);

      const aliceRes = executeResolve(parseResolveRequest({ queries: ["Alice"] }, PARSE), { peopleDb, placesDb: openPeopleDb([]) });
      expect(aliceRes.sections[0]!.matches.map((m) => m.entity.entity_id)).toEqual([
        "person:dr-alice",
        "person:alice-chen",
      ]);
    } finally {
      peopleDb.close();
    }
  });

  it("ranks two same-name people by their activity in the question's window and labels each, under the access rule", () => {
    const { index, cleanup } = makeIndexV2();
    const OPEN = "whatsapp:+15550000001";
    const CLOSED = "imessage:person-a@example.com";
    const february = Date.parse("2026-02-11T10:00:00Z");
    const thirteenth = Date.parse("2026-11-13T10:00:00Z");
    const message = (id: string, at: number, who: string, account: string): DayFileFact => ({
      id,
      family: "messages",
      of: "messages",
      time_ms: at,
      start_ms: at,
      end_ms: at,
      keys: { chat: `chat:${who}`, direction: "received", product: account.split(":")[0]!, searchable: "yes" },
      who: [{ handle: who, role: "sender" }],
      measures: {},
      lines: [],
      from: { units: [`u-${id}`], record: { source: `${account}:mac`, kind: "message", key: id }, accounts: [account] },
    });
    const dayOf = (day: string, facts: DayFileFact[]): IndexedDay => ({ inputs: "in-1", mtime_us: 1, atoms: [], facts: { window: dayBounds(day, CLOCK), facts } });
    index.day("2026-02-11", dayOf("2026-02-11", [message("old-1", february, "phone:+15550000071", OPEN)]));
    index.day("2026-11-13", dayOf("2026-11-13", [
      message("new-1", thirteenth, "phone:+15550000072", OPEN),
      message("new-2", thirteenth + 60_000, "phone:+15550000072", OPEN),
      message("new-3", thirteenth + 120_000, "phone:+15550000072", CLOSED),
    ]));
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:sam-old",
        type: "person",
        name: "Sam Ortiz",
        handles: [{ id: "phone:+15550000071", kind: "phone", value: "+15550000071", account: OPEN }],
        reach: { messages: [1, "2026-02-11", "2026-02-11"] },
        last_ms: february,
        score: 9,
      },
      {
        entity_id: "person:sam-new",
        type: "person",
        name: "Sam Patel",
        handles: [{ id: "phone:+15550000072", kind: "phone", value: "+15550000072", account: OPEN }],
        reach: { messages: [3, "2026-11-13", "2026-11-13"] },
        last_ms: thirteenth,
        score: 2,
      },
    ]);
    const ctx = { now_ms: NOW, settings: CLOCK };
    const order = (res: ReturnType<typeof executeResolve>) => res.sections[0]!.matches.map((m) => [m.entity.entity_id, windowCounts(m.window)]);
    try {
      index.snapshot((read) => {
        expect(order(executeResolve(parseResolveRequest({ queries: ["Sam"], types: ["person"] }, ctx), { peopleDb, indexV2: read, clock: CLOCK, nowMs: NOW }))).toEqual([
          ["person:sam-old", null],
          ["person:sam-new", null],
        ]);
        const onDay = executeResolve(parseResolveRequest({ queries: ["Sam"], types: ["person"], date: "2026-11-13" }, ctx), { peopleDb, indexV2: read, clock: CLOCK, nowMs: NOW });
        expect(order(onDay)).toEqual([
          ["person:sam-new", [["messages", 3]]],
          ["person:sam-old", []],
        ]);
        expect(onDay.window).toMatchObject({ fromDay: "2026-11-13", toDay: "2026-11-13" });
        const overMonth = executeResolve(parseResolveRequest({ queries: ["Sam"], types: ["person"], from: "2026-11-01", to: "2026-11-30" }, ctx), { peopleDb, indexV2: read, clock: CLOCK, nowMs: NOW });
        expect(order(overMonth)[0]![0]).toBe("person:sam-new");
        const narrow = openV2Gate({ access: makeAccess([{ reach: { account: OPEN, but: [] }, window: null, until_ms: null }]), peopleDb, nowMs: NOW });
        expect(order(executeResolve(parseResolveRequest({ queries: ["Sam"], types: ["person"], date: "2026-11-13" }, ctx), { peopleDb, indexV2: read, clock: CLOCK, nowMs: NOW, gate: narrow, work: new Work(20_000, false) }))).toEqual([
          ["person:sam-new", [["messages", 2]]],
          ["person:sam-old", []],
        ]);
      });
    } finally {
      peopleDb.close();
      cleanup();
    }
  });

  it("never counts a hidden chat's messages in a window, for a person or for me, and agrees with count", () => {
    const { index, cleanup } = makeIndexV2();
    const ACCOUNT = "whatsapp:+15550000001";
    const ME = "phone:+15550000001";
    const PAT = "phone:+15550000081";
    const at = Date.parse("2026-11-13T10:00:00Z");
    index.day("2026-11-13", {
      inputs: "in-sealed",
      mtime_us: 1,
      atoms: [],
      facts: {
        window: dayBounds("2026-11-13", CLOCK),
        facts: [
          ...[0, 1, 2].map((i) => messageFact(`hidden-${i}`, at + i * 60_000, "wa-hidden-group", [PAT, ME], ACCOUNT)),
          messageFact("open-0", at + 10 * 60_000, "wa-pat-dm", [PAT, ME], ACCOUNT),
        ],
      },
    });
    const peopleDb = openPeopleDb([
      { entity_id: "person:self", type: "person", is_self: true, name: "Owner Self", handles: [{ id: ME, kind: "phone", value: "+15550000001" }], score: 10 },
      { entity_id: "person:pat", type: "person", name: "Pat Example", handles: [{ id: PAT, kind: "phone", value: "+15550000081" }], reach: { messages: [4, "2026-11-13", "2026-11-13"] }, score: 5 },
    ]);
    const sealed = openV2Gate({ peopleDb, sealedThreads: ["wa-hidden-group"], nowMs: NOW });
    const inWindow = (res: ReturnType<typeof executeResolve>) => windowCounts((res.sections[0]?.matches[0] ?? res.ids[0])!.window);
    try {
      index.snapshot((read) => {
        const env = { peopleDb, indexV2: read, clock: CLOCK, nowMs: NOW };
        const onDay = (gate?: ReturnType<typeof openV2Gate>) => executeResolve(parseResolveRequest({ queries: ["Pat"], types: ["person"], date: "2026-11-13" }, PARSE), { ...env, ...(gate === undefined ? {} : { gate }) });
        expect(inWindow(onDay())).toEqual([["messages", 4]]);
        expect(inWindow(onDay(sealed))).toEqual([["messages", 1]]);
        expect(inWindow(executeResolve(parseResolveRequest({ queries: ["Pat"], types: ["person"], from: "2026-11-01", to: "2026-11-30" }, PARSE), { ...env, gate: sealed }))).toEqual([["messages", 1]]);
        expect(inWindow(executeResolve(parseResolveRequest({ ids: ["me"], date: "2026-11-13" }, PARSE), { ...env, gate: sealed }))).toEqual([["messages", 1]]);
        const counted = executeCount(parseCountRequest({ collection: "messages", date: "2026-11-13" }, PARSE), { index: read, work: new Work(100_000, false), clock: CLOCK, nowMs: NOW, gate: sealed, peopleDb });
        expect(counted.matchedFacts).toBe(1);
      });
    } finally {
      peopleDb.close();
      cleanup();
    }
  });

  it("keeps the name order for matches the window count could not reach and says they were not counted", () => {
    const { index, cleanup } = makeIndexV2();
    const ACCOUNT = "whatsapp:+15550000001";
    const at = Date.parse("2026-11-13T01:00:00Z");
    const people = ["alpha", "beta", "gamma"].map((name, n) => ({ name, phone: `phone:+1555000009${n}` }));
    index.day("2026-11-13", {
      inputs: "in-busy",
      mtime_us: 1,
      atoms: [],
      facts: {
        window: dayBounds("2026-11-13", CLOCK),
        facts: people.flatMap(({ name, phone }) => Array.from({ length: 300 }, (_, i) => messageFact(`${name}-${i}`, at + i * 60_000, `wa-${name}`, [phone], ACCOUNT))),
      },
    });
    const peopleDb = openPeopleDb(people.map(({ name, phone }, n) => ({
      entity_id: `person:kim-${name}`,
      type: "person" as const,
      name: `Kim ${name}`,
      handles: [{ id: phone, kind: "phone", value: phone.slice("phone:".length) }],
      reach: { messages: [300, "2026-11-13", "2026-11-13"] as const },
      score: 9 - n,
    })));
    try {
      index.snapshot((read) => {
        const res = executeResolve(
          parseResolveRequest({ queries: ["Kim"], types: ["person"], date: "2026-11-13" }, PARSE),
          { peopleDb, indexV2: read, clock: CLOCK, nowMs: NOW, work: new Work(300, false) },
        );
        const matches = res.sections[0]!.matches;
        expect(matches.map((m) => m.entity.entity_id)).toEqual(["person:kim-alpha", "person:kim-beta", "person:kim-gamma"]);
        expect(matches[0]!.window).not.toBe("uncounted");
        expect(matches.slice(1).map((m) => m.window)).toEqual(["uncounted", "uncounted"]);
      });
    } finally {
      peopleDb.close();
      cleanup();
    }
  });
});
