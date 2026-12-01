import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dayBounds, openHomeFolder, type DaySettings, type JsonObject } from "@lifestreamprotocol/core";
import { callHandles, callPeoplePart, cardParts, labelsFrom, networksOf, peopleOf, readCard, type DayFileFact } from "@lifestreamprotocol/families";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import type { Access } from "@lifestreamprotocol/privacy";
import { personEntityId, searchEntityDir, type EntityDirInput } from "../directory.js";
import { presenceOver } from "../presence.js";
import { openPeopleDb } from "../test/people-db.js";
import type { IndexedDay } from "../search-index.js";
import { assertWalk, Work } from "../work.js";
import { V2Error } from "./contract.js";
import { openFullV2Gate, openV2Gate } from "./gate.js";
import { IndexV2 } from "./index-db.js";
import {
  loadVisiblePerson,
  loadVisiblePlace,
  LOOKUP_PLACES_SQL,
  LOOKUP_SQL,
  openV2Lookup,
} from "./lookup.js";

const CLOCK: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW = Date.parse("2026-11-29T12:00:00Z");


function makeHandle(handle: string, meta: V2HandleEntry["meta"]): [string, V2HandleEntry] {
  return [
    handle,
    {
      scope: "test",
      handle,
      prefix: handle[0] as V2HandleEntry["prefix"],
      target_key: `target:${handle}`,
      meta,
      created_ms: NOW,
    },
  ];
}

function makeAccess(allow: Access["allow"]): Access {
  return { allow, items: [], not: [], only: [], window: null, hide: "none", shown: [] };
}

describe("v2 concrete lookup", () => {
  const dirs: string[] = [];

  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  function makeIndexV2(): { index: IndexV2; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "lifestream-v2-lookup-"));
    dirs.push(dir);
    mkdirSync(join(dir, "days"), { recursive: true });
    const folder = openHomeFolder(dir);
    const file = join(dir, "machine", "search", "home-1", "index-v2.db");
    IndexV2.write(folder, file, () => true, 0, { clock: CLOCK, meaning: false }).finish();
    const index = IndexV2.write(folder, file, () => true, 0, { clock: CLOCK, meaning: false });
    return { index, cleanup: () => index.close() };
  }

  it("verifies assertWalk and zero SorterOpen on LOOKUP_SQL and LOOKUP_PLACES_SQL", () => {
    const { index, cleanup } = makeIndexV2();
    const placesDb = openPeopleDb([]);
    placesDb.exec(`
      CREATE TABLE area (
        id INTEGER PRIMARY KEY,
        place TEXT,
        city TEXT,
        city_id TEXT,
        region TEXT,
        country TEXT,
        country_code TEXT,
        zone TEXT
      ) STRICT;
    `);
    try {
      index.snapshot((read) => {
        for (const sql of Object.values(LOOKUP_SQL)) {
          assertWalk(read.db, sql);
          const params = new Array((sql.match(/\?/g) ?? []).length).fill(null);
          const opcodes = (read.db.prepare(`EXPLAIN ${sql}`).all(...params) as { opcode: string }[]).map((row) => row.opcode);
          expect(opcodes, sql).not.toContain("SorterOpen");
        }
      });
      for (const sql of Object.values(LOOKUP_PLACES_SQL)) {
        assertWalk(placesDb, sql);
        const params = new Array((sql.match(/\?/g) ?? []).length).fill(null);
        const opcodes = (placesDb.prepare(`EXPLAIN ${sql}`).all(...params) as { opcode: string }[]).map((row) => row.opcode);
        expect(opcodes, sql).not.toContain("SorterOpen");
      }
    } finally {
      placesDb.close();
      cleanup();
    }
  });

  it("resolves person via p0/me, pN handle, clear-winner vs ambiguous, and narrowed visibility", () => {
    const { index, cleanup } = makeIndexV2();
    const tAllowed = Date.parse("2026-10-15T10:00:00Z");
    const facts: DayFileFact[] = [
      {
        id: "m1",
        family: "messages",
        of: "messages",
        time_ms: tAllowed,
        start_ms: tAllowed,
        end_ms: tAllowed,
        keys: { chat: "wa:priya", direction: "received", product: "whatsapp", searchable: "yes" },
        who: [{ handle: "phone:+15550000012", role: "sender" }],
        measures: {},
        lines: [],
        from: { units: ["u1"], record: { source: "whatsapp:+15550000001:mac", kind: "message", key: "k1" }, accounts: ["whatsapp:+15550000001"] },
      },
    ];
    const day: IndexedDay = { inputs: "in-1", mtime_us: 1, atoms: [], facts: { window: dayBounds("2026-10-15", CLOCK), facts } };
    index.day("2026-10-15", day);

    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:self",
          type: "person",
          is_self: true,
          name: "Sam Owner",
          handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
          score: 10,
        },
        {
          entity_id: "person:priya-main",
          type: "person",
          name: "Priya",
          handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012", account: "whatsapp:+15550000001" }],
          reach: { messages: [100, "2025-01-01", "2026-10-15"] },
          score: 12,
        },
        {
          entity_id: "person:priya-other",
          type: "person",
          name: "Priya",
          handles: [{ id: "email:priya2@example.com", kind: "email", value: "priya2@example.com", account: "gmail:secret@example.com" }],
          reach: { mails: [5, "2025-01-01", "2026-10-15"] },
          score: 1,
        },
        {
          entity_id: "person:alex-1",
          type: "person",
          name: "Alex Alpha",
          score: 5,
        },
        {
          entity_id: "person:alex-2",
          type: "person",
          name: "Alex Beta",
          score: 4.5,
        },
      ],
      [
        {
          person_id: "person:priya-main",
          kind: "messages",
          thread_key: "wa:priya",
          title: "Priya",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 100,
          last_ms: tAllowed,
          rank_score: 8,
        },
      ],
    );

    const handles = new Map<string, V2HandleEntry>([
      makeHandle("p1", { kind: "person", entity_id: "person:priya-main", title: "Priya" }),
      makeHandle("p2", { kind: "person", entity_id: "person:priya-other", title: "Priya" }),
    ]);

    try {
      const fullLookup = openV2Lookup({
        peopleDb,
        handles,
        gate: openFullV2Gate(),
        work: new Work(20_000, false),
        clock: CLOCK,
        nowMs: NOW,
      });

      expect(fullLookup.self()?.entity.entity_id).toBe("person:self");
      expect(fullLookup.person("p0", "people").entity.entity_id).toBe("person:self");
      expect(fullLookup.person("me", "people").canonicalHandle).toBe("p0");
      expect(fullLookup.person("p1", "people").entity.entity_id).toBe("person:priya-main");
      expect(fullLookup.person("Priya", "people").entity.entity_id).toBe("person:priya-main");

      let ambigErr: unknown;
      try {
        fullLookup.person("Alex", "people");
      } catch (err) {
        ambigErr = err;
      }
      expect(ambigErr).toBeInstanceOf(V2Error);
      expect((ambigErr as V2Error).code).toBe("AMBIGUOUS_ENTITY");

      index.snapshot((read) => {
        const narrowGate = openV2Gate({
          access: makeAccess([{ reach: { account: "whatsapp:+15550000001", but: [] }, window: null, until_ms: null }]),
          peopleDb,
          nowMs: NOW,
        });
        const narrowStores = {
          peopleDb,
          index: read,
          handles,
          gate: narrowGate,
          work: new Work(20_000, false),
          clock: CLOCK,
          nowMs: NOW,
        };
        const narrowLookup = openV2Lookup(narrowStores);
        const vis = loadVisiblePerson("person:priya-main", narrowStores);
        expect(vis).not.toBeNull();
        expect(vis!.entity.reach).toEqual({ messages: [1, "2026-10-15", "2026-10-15"] });
        expect(loadVisiblePerson("person:priya-other", narrowStores)).toBeNull();

        let outsideErr: unknown;
        try {
          narrowLookup.person("p2", "people");
        } catch (err) {
          outsideErr = err;
        }
        expect(outsideErr).toBeInstanceOf(V2Error);
        expect((outsideErr as V2Error).code).toBe("OUTSIDE_ACCESS");
      });
    } finally {
      peopleDb.close();
      cleanup();
    }
  });

  it("supports threadByKey, thread resolution (cN, iN, pN 1:1), personByContact, and speakerLabel", () => {
    const peopleDb = openPeopleDb(
      [
        {
          entity_id: "person:self",
          type: "person",
          is_self: true,
          name: "Sam Owner",
          handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
          score: 10,
        },
        {
          entity_id: "person:alex",
          type: "person",
          name: "Alex Rivera",
          handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012" }],
          score: 9,
        },
        {
          entity_id: "person:sealed",
          type: "person",
          name: "Sealed Person",
          handles: [{ id: "phone:+15550000099", kind: "phone", value: "+15550000099" }],
          score: 8,
        },
        {
          entity_id: "thread:wa:alex-dm",
          type: "thread",
          name: "Alex Rivera",
          subtitle: "whatsapp",
          thread: { thread_key: "wa:alex-dm", kind: "messages", source_slug: "whatsapp", is_group: false },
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
          msg_count: 25,
          last_ms: NOW,
          rank_score: 7,
        },
        {
          person_id: "person:sealed",
          kind: "messages",
          thread_key: "wa:sealed-dm",
          title: "Sealed Person",
          source_slug: "whatsapp",
          is_group: false,
          msg_count: 10,
          last_ms: NOW,
          rank_score: 6,
        },
      ],
    );

    const handles = new Map<string, V2HandleEntry>([
      makeHandle("p1", { kind: "person", entity_id: "person:alex", title: "Alex Rivera" }),
      makeHandle("c1", { kind: "thread", thread_key: "wa:alex-dm", title: "Alex Rivera", family: "messages", source: "whatsapp:+15550000001", is_group: false }),
      makeHandle("i1", { kind: "item", title: "Message", family: "messages", day: "2026-11-28", chat_key: "wa:alex-dm" }),
      makeHandle("i2", { kind: "item", title: "Note", family: "notes", day: "2026-11-28" }),
    ]);

    try {
      const gate = openV2Gate({ peopleDb, sealed: { people: ["person:sealed"] }, nowMs: NOW });
      const lookup = openV2Lookup({
        peopleDb,
        handles,
        gate,
        work: new Work(20_000, false),
        clock: CLOCK,
        nowMs: NOW,
      });

      const info = lookup.threadByKey("wa:alex-dm");
      expect(info).toBeDefined();
      expect(info!.members).toEqual(["person:alex"]);
      expect(info!.is_group).toBe(false);
      expect(lookup.threadByKey("wa:sealed-dm")).toBeUndefined();

      expect(lookup.thread("c1", "thread")).toMatchObject({ kind: "thread", threadKey: "wa:alex-dm" });
      expect(lookup.thread("i1", "thread")).toMatchObject({ kind: "thread", threadKey: "wa:alex-dm" });
      expect(lookup.thread("p1", "thread", { allowPerson1on1: true })).toMatchObject({ kind: "thread", threadKey: "wa:alex-dm" });
      expect(() => lookup.thread("i2", "thread")).toThrowError(V2Error);

      expect(lookup.personByContact("phone:+15550000001")).toEqual({
        entityId: "person:self",
        name: "Sam Owner",
        isSelf: true,
        handles: ["phone:+15550000001"],
      });
      expect(lookup.personByContact("+15550000012")).toEqual({
        entityId: "person:alex",
        name: "Alex Rivera",
        isSelf: false,
        handles: ["phone:+15550000012"],
      });
      expect(lookup.personByContact("phone:+15550000099")).toBeUndefined();

      expect(lookup.speakerLabel("phone:+15550000001")).toBe("You");
      expect(lookup.speakerLabel("phone:+15550000012")).toBe("Alex Rivera");
      expect(lookup.speakerLabel("phone:+15550000099")).toBeUndefined();
      expect(lookup.sourceSlugOf("whatsapp:+15550000001:mac")).toBe("whatsapp");
    } finally {
      peopleDb.close();
    }
  });

  it("personByContact resolves person: entity IDs directly and refuses fuzzy FTS false positives", () => {
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:alex-kim",
        type: "person",
        name: "Alex Kim",
        handles: [{ id: "email:akim@company.com", kind: "email", value: "akim@company.com" }],
        reach: { messages: [10, "2026-11-01", "2026-11-28"] },
        score: 8,
      },
      {
        entity_id: "person:sealed-one",
        type: "person",
        name: "Sealed Person",
        handles: [{ id: "email:sealed@company.com", kind: "email", value: "sealed@company.com" }],
        reach: { messages: [5, "2026-11-01", "2026-11-28"] },
        score: 6,
      },
    ]);

    try {
      const lookup = openV2Lookup({
        peopleDb,
        gate: openV2Gate({ sealed: { people: ["person:sealed-one"] }, peopleDb, nowMs: NOW }),
        work: new Work(20_000, false),
        clock: CLOCK,
        nowMs: NOW,
      });

      expect(lookup.personByContact("person:alex-kim")).toEqual({
        entityId: "person:alex-kim",
        name: "Alex Kim",
        isSelf: false,
        handles: ["email:akim@company.com"],
      });
      expect(lookup.personByContact("person:sealed-one")).toBeUndefined();
      expect(lookup.personByContact("person:does-not-exist")).toBeUndefined();
      expect(lookup.personByContact("email:akim@company.com")?.entityId).toBe("person:alex-kim");
      expect(lookup.personByContact("alex@company.com")).toBeUndefined();
      expect(lookup.personByContact("email:alex@company.com")).toBeUndefined();
    } finally {
      peopleDb.close();
    }
  });

  it("personByContact reads a phone's person from the alias table, never a name search that groups named by the same digits outrank", () => {
    const groups: EntityDirInput[] = [1, 2, 3, 4, 5, 6].map((n) => ({
      entity_id: `person:email:15550000007-170000000${n}@g.us`,
      type: "person",
      name: `15550000007-170000000${n}`,
      handles: [{ id: `email:15550000007-170000000${n}@g.us`, kind: "email", value: `15550000007-170000000${n}@g.us` }],
      score: 500,
    }));
    const peopleDb = openPeopleDb([
      ...groups,
      {
        entity_id: "person:parent",
        type: "person",
        name: "Robin Example",
        handles: [{ id: "phone:+15550000007", kind: "phone", value: "+15550000007" }],
        score: 3,
      },
    ]);
    try {
      const lookup = openV2Lookup({ peopleDb, gate: openFullV2Gate(), work: new Work(20_000, false), clock: CLOCK, nowMs: NOW });
      expect(lookup.personByContact("+15550000007")?.entityId).toBe("person:parent");
      expect(lookup.personByContact("phone:+15550000007")?.name).toBe("Robin Example");
      expect(lookup.personByContact("15550000007@s.whatsapp.net")?.entityId).toBe("person:parent");
      expect(lookup.personByContact("+15550000008")).toBeUndefined();
    } finally {
      peopleDb.close();
    }
  });

  it("ranks a name's matches by score, not by exact over prefix, and asks which one unless the top is ten times every other", () => {
    const bare = (n: number, score: number): EntityDirInput => ({ entity_id: `person:robin-${n}`, type: "person", name: "Robin", score });
    const peopleDb = openPeopleDb([
      { entity_id: "person:robin-quill", type: "person", name: "Dr Robin Quill", score: 155 },
      bare(1, 58),
      ...[2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => bare(n, 0)),
      { entity_id: "person:sasha-only", type: "person", name: "Sasha Example", score: 0 },
      { entity_id: "person:taylor-main", type: "person", name: "Taylor", score: 500 },
      { entity_id: "person:taylor-other", type: "person", name: "Taylor Example", score: 10 },
    ]);
    try {
      expect(searchEntityDir(peopleDb, "robin", { types: ["person"], limit: 50, threadsPerKind: 0 })[0]!.entity.entity_id).toBe("person:robin-quill");
      const lookup = openV2Lookup({ peopleDb, gate: openFullV2Gate(), work: new Work(20_000, false), clock: CLOCK, nowMs: NOW });
      let ambiguous: unknown;
      try {
        lookup.person("Robin", "people");
      } catch (err) {
        ambiguous = err;
      }
      expect(ambiguous).toBeInstanceOf(V2Error);
      expect((ambiguous as V2Error).code).toBe("AMBIGUOUS_ENTITY");
      expect(lookup.person("Sasha", "people").entity.entity_id).toBe("person:sasha-only");
      expect(lookup.person("Taylor", "people").entity.entity_id).toBe("person:taylor-main");
    } finally {
      peopleDb.close();
    }
  });

  it("lets no prefix match rival a name: one Sam beside a busier Samantha is Sam", () => {
    const peopleDb = openPeopleDb([
      { entity_id: "person:sam", type: "person", name: "Sam", score: 2 },
      { entity_id: "person:samantha", type: "person", name: "Samantha Example", score: 400 },
    ]);
    try {
      const lookup = openV2Lookup({ peopleDb, gate: openFullV2Gate(), work: new Work(20_000, false), clock: CLOCK, nowMs: NOW });
      expect(lookup.person("Sam", "people").entity.entity_id).toBe("person:sam");
    } finally {
      peopleDb.close();
    }
  });

  it("filters by a place's exact name however many busier places share its words", () => {
    const placesDb = openPeopleDb([
      { entity_id: "place:example-coffee", type: "place", name: "Example Coffee", score: 0 },
      ...Array.from({ length: 30 }, (_, n): EntityDirInput => ({
        entity_id: `place:example-coffee-${n}`,
        type: "place",
        name: `Example Coffee Branch ${n}`,
        score: 100 + n,
      })),
    ]);
    try {
      const ranked = searchEntityDir(placesDb, "Example Coffee", { types: ["place"], limit: 25, threadsPerKind: 0 });
      expect(ranked.map((hit) => hit.entity.entity_id)).not.toContain("place:example-coffee");
      const lookup = openV2Lookup({ placesDb, gate: openFullV2Gate(), work: new Work(20_000, false), clock: CLOCK, nowMs: NOW });
      const filter = lookup.place("Example Coffee", "place");
      expect(filter.kind).toBe("entity");
      if (filter.kind === "entity") expect(filter.entity.entity_id).toBe("place:example-coffee");
    } finally {
      placesDb.close();
    }
  });

  it("finds a call party's contact through the alias rows the people job writes", () => {
    const vcard = ["BEGIN:VCARD", "VERSION:3.0", "FN:Mom", "TEL;TYPE=CELL:+1 (555) 000-0001", "END:VCARD"].join("\r\n");
    const card = readCard({ source: "apple-contacts:person-a@example.com:iphone-aa01", key: vcard }, NOW, cardParts({ type: "contacts.card", card: vcard })!);
    const call = { start_ms: NOW, parties: [{ id: "15550000001@s.whatsapp.net", kind: "jid" as const, network: "whatsapp" }] };
    const answer = peopleOf({
      networks: networksOf([]), chats: [], mail: [], calls: [callPeoplePart(call)!], labels: labelsFrom(() => undefined, CLOCK), cards: [card], records: [],
      providers: new Map(), country: "1", own: [], faces: null, photos: [], details: [], day: CLOCK, groups: { words: new Map(), rules: {} },
    });
    const mom = answer.persons.find((person) => person.name === "Mom")!;
    const alias = new Map<string, JsonObject>([...answer.alias].map(([id, person]) => [id, { id: person }]));
    const peopleDb = openPeopleDb(answer.persons.map((person): EntityDirInput => ({ entity_id: personEntityId(person.id), type: "person", name: person.name })), [], alias);
    try {
      const lookup = openV2Lookup({ peopleDb, gate: openFullV2Gate(), work: new Work(20_000, false), clock: CLOCK, nowMs: NOW });
      for (const handle of [...callHandles(call), call.parties[0]!.id, "+15550000001"]) {
        expect(lookup.personByContact(handle)?.entityId, handle).toBe(personEntityId(mom.id));
      }
    } finally {
      peopleDb.close();
    }
  });

  it("resolves saved places, city/country geography area IDs, and offsetAndPlaceAt", () => {
    const placesDb = openPeopleDb([
      {
        entity_id: "place:office",
        type: "place",
        name: "Office",
        subtitle: "Bengaluru, India",
        aliases: ["HQ"],
        reach: { stays: [40, "2026-01-01", "2026-11-28"] },
        score: 9,
      },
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
    const handles = new Map<string, V2HandleEntry>([
      makeHandle("l1", { kind: "place", place_id: "place:office", title: "Office" }),
    ]);

    try {
      const stores = {
        placesDb,
        presence,
        handles,
        gate: openFullV2Gate(),
        work: new Work(20_000, false),
        clock: CLOCK,
        nowMs: NOW,
      };
      const lookup = openV2Lookup(stores);

      const loaded = loadVisiblePlace("place:office", stores);
      expect(loaded?.entity.name).toBe("Office");

      const byHandle = lookup.place("l1", "place");
      expect(byHandle.kind).toBe("entity");
      if (byHandle.kind === "entity") {
        expect(byHandle.entity.entity_id).toBe("place:office");
        expect(byHandle.areaIds).toEqual([1]);
      }

      const byAlias = lookup.place("HQ", "place");
      expect(byAlias.kind).toBe("entity");

      const byCity = lookup.place("London", "place");
      expect(byCity.kind).toBe("geography");
      if (byCity.kind === "geography") {
        expect(byCity.areaIds).toEqual([2]);
      }

      const atBlr = lookup.offsetAndPlaceAt(Date.parse("2026-11-18T10:00:00Z"), "2026-11-18");
      expect(atBlr.offset).toBe("+05:30");
      expect(atBlr.place).toBe("Office, Bengaluru");
    } finally {
      placesDb.close();
    }
  });
});
