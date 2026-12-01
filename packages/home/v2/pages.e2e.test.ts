import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import {
  civilDay,
  DAYS_MARK,
  openHome,
  openHomeFolder,
  type DaySettings,
  type Guard,
  type HomeDb,
  type JsonObject,
  type ReaderOutput,
  type RecordRef,
} from "@lifestreamprotocol/core";
import type { DayFileFact } from "@lifestreamprotocol/families";
import { writeEntityDirectory, type EntityDirInput, type EntityThreadInput } from "../directory.js";
import { serveDoor } from "../door.js";
import { machine } from "../machine.js";
import { PAGES } from "../pages.js";
import { peopleFileOf } from "../people.js";
import { PEOPLE, PLACES, preparedDirOf, preparedFileOf, writePrepared } from "../prepared.js";
import { homeRegistryModule } from "../programs.js";
import { makeRef, personRef } from "../refs.js";
import type { ScreenSegment, ScreenSource } from "../screen-index.js";
import { ROUTES } from "../search-contract.js";
import type { IndexedDay } from "../search-index.js";
import { editSettings } from "../test/folder.js";
import { cleanup, makeHome } from "../test/support.js";
import type { V2GroupDescriptor } from "./count.js";
import { encodeGroupRowRef } from "./handles.js";
import { IndexV2, searchV2FileOf, type BurstItemInput, type RecordEntryV2 } from "./index-db.js";
import { ScreenV2Index, screenV2FileOf } from "./screen-db.js";
import { aliasRows } from "../test/people-db.js";

const roots: string[] = [];
afterAll(() => cleanup(roots));

const UTC: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW_MS = Date.parse("2026-11-30T12:00:00Z");
const HOUR = 3_600_000;
const MIN = 60_000;
const SEG = 5 * MIN;
const DAY_20 = "2026-11-20";
const DAY_28 = "2026-11-28";
const DAY_29 = "2026-11-29";
const DAY_OCT = "2026-10-15";

const WA_SOURCE = "whatsapp:+15550000001:iphone-aa01";
const MAIL_SOURCE = "gmail:person-a@example.com:cloud";
const SPOTIFY_SOURCE = "spotify:person-a@example.com:cloud";
const MONEY_SOURCE = "monarch:person-a@example.com:cloud";
const SCREEN_SOURCE = "mac-screen:local:macbook-pro-0001";

const OBJECT_GUARD: Guard = (content) =>
  typeof content === "object" && content !== null && !Array.isArray(content) ? [] : ["not an object"];
const GUARDS: Record<string, Guard> = {
  msg: OBJECT_GUARD,
  mail: OBJECT_GUARD,
  play: OBJECT_GUARD,
  txn: OBJECT_GUARD,
};

function landRows(db: HomeDb, source: string, statedMs: number, rows: readonly ReaderOutput[], delivId: string): void {
  db.commit((tx) => {
    const run = tx.tables.runs.start({ kind: "import", subject: source, started_ms: statedMs });
    tx.records.land(run, { id: delivId, source, stated_ms: statedMs }, rows, GUARDS, { has: () => true });
    tx.tables.runs.end(run, { ended_ms: statedMs, outcome: "ok" });
  });
}

function dayPayload(day: string, facts: DayFileFact[], atoms: IndexedDay["atoms"], inputs: string): IndexedDay {
  const startMs = Date.parse(`${day}T00:00:00Z`);
  return {
    inputs,
    mtime_us: Date.parse(`${day}T23:59:00Z`) * 1000,
    atoms,
    facts: { window: { start_ms: startMs, end_ms: startMs + 86_400_000 }, facts },
  };
}

function screenSourceOf(segments: readonly ScreenSegment[]): ScreenSource {
  return {
    segments: (m, day) => segments.filter((segment) => segment.machine === m && civilDay(segment.start_ms, UTC) === day),
  };
}

async function setupPagesHome() {
  const home = makeHome({ admit: { scopes: ["admit"] }, reader: { scopes: ["read"] } }, roots);
  const folder = openHomeFolder(home.root);
  const machineDir = machine().dir;
  editSettings(home.root, { "day.zone": "UTC", "model.defaults.hiding": null });

  const db = openHome(folder, "migrate", { clock: () => NOW_MS });
  db.commit((tx) => {
    tx.tables.meta.set(DAYS_MARK, "test");
    tx.tables.sources.add({ id: WA_SOURCE, vendor: "meta", connector: "whatsapp", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: MAIL_SOURCE, vendor: "google", connector: "gmail", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: SPOTIFY_SOURCE, vendor: "spotify", connector: "spotify", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: MONEY_SOURCE, vendor: "monarch", connector: "monarch", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: SCREEN_SOURCE, vendor: "lifestream", connector: "mac-screen", added_ms: NOW_MS - 24 * HOUR });
  });

  const msgRecords: ReaderOutput[] = [];
  const burstItems: BurstItemInput[] = [];
  const baseMsgMs = Date.parse("2026-11-28T08:00:00Z");
  for (let i = 0; i < 45; i++) {
    const at = baseMsgMs + i * 6 * MIN;
    const key = `m-${String(i).padStart(3, "0")}`;
    msgRecords.push({ kind: "msg", key, time: { start_ms: at, precision: "ms" }, content: { text: `Lantern beacon note ${i}` } });
    burstItems.push({
      family: "messages",
      source: WA_SOURCE,
      threadKey: "whatsapp:alex-1on1",
      title: "Alex Rivera",
      record: { source: WA_SOURCE, kind: "msg", key },
      version: `v-${key}`,
      start_ms: at,
      end_ms: at,
      text: `Lantern beacon note ${i}`,
      sender: ["phone:+15550000012"],
      who: ["phone:+15550000012"],
    });
  }
  landRows(db, WA_SOURCE, NOW_MS - HOUR, msgRecords, "del-wa");

  const mailMs = Date.parse("2026-11-28T11:30:00Z");
  landRows(db, MAIL_SOURCE, NOW_MS - HOUR, [
    { kind: "mail", key: "mail-1", time: { start_ms: mailMs, precision: "ms" }, content: { subject: "Lantern Harbor Itinerary", body: "Meet at the lantern pier at dusk." } },
  ], "del-mail");
  db.close();

  const entityEntries: EntityDirInput[] = [
    {
      entity_id: "person:alex-rivera",
      type: "person",
      name: "Alex Rivera",
      subtitle: "colleague",
      handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012" }],
      reach: { messages: [45, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: baseMsgMs + 44 * 6 * MIN,
      score: 10,
    },
  ];
  const entityThreads: EntityThreadInput[] = [
    {
      person_id: "person:alex-rivera",
      thread_key: "whatsapp:alex-1on1",
      kind: "messages",
      source_slug: "whatsapp",
      title: "Alex Rivera",
      is_group: false,
      msg_count: 45,
      last_ms: baseMsgMs + 44 * 6 * MIN,
      rank_score: 10,
    },
  ];

  writePrepared(folder, peopleFileOf(home.root, machineDir), PEOPLE, {
    rows: new Map([["alias", aliasRows(entityEntries)]]),
    position: "p1",
    own: (pdb) => writeEntityDirectory(pdb, entityEntries, entityThreads),
  });

  writePrepared(folder, preparedFileOf(preparedDirOf(home.root, machineDir, "places"), "places"), PLACES, {
    rows: new Map(),
    position: "pl1",
    own: (pdb) => writeEntityDirectory(pdb, [
      {
        entity_id: "place:harbor-studio",
        type: "place",
        name: "Harbor Studio",
        subtitle: "Seattle, WA",
        handles: [],
        reach: { stays: [14, DAY_OCT, DAY_29] },
        thread_count: 0,
        last_ms: NOW_MS - HOUR,
        score: 8,
      },
    ], []),
  });

  const indexFile = searchV2FileOf(home.root, machineDir);
  mkdirSync(dirname(indexFile), { recursive: true });
  IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false }).finish();
  const index = IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false });

  index.putBurstItems(burstItems, NOW_MS);
  const mailRec: RecordEntryV2 = {
    record: { source: MAIL_SOURCE, kind: "mail", key: "mail-1" },
    family: "mail",
    version: "v-mail-1",
    start_ms: mailMs,
    end_ms: mailMs,
    title: "Lantern Harbor Itinerary",
    text: "Meet at the lantern pier at dusk.",
    who: ["email:alex@example.com"],
    link: null,
  };
  index.records([mailRec], [], { position: { seq: 10, statement: "s-10", reread: 0 } });

  const octPlays: DayFileFact[] = [];
  const octBase = Date.parse("2026-10-15T10:00:00Z");
  for (let i = 0; i < 15; i++) {
    const at = octBase + i * 5 * MIN;
    octPlays.push({
      id: `plays:oct-${String(i).padStart(3, "0")}`,
      family: "listening",
      of: "plays",
      time_ms: at,
      start_ms: at,
      end_ms: at + 3 * MIN,
      keys: { track: "Lantern Song", artist: "Night Band", album: "Beacon Nights", app: "spotify" },
      measures: { times: 1, minutes: 3 },
      who: [],
      from: { units: [`listening/oct-${i}`], instrument: SPOTIFY_SOURCE },
      lines: [],
    });
  }
  index.day(DAY_OCT, dayPayload(DAY_OCT, octPlays, [], "in-oct"));

  const novPlays: DayFileFact[] = [];
  const novBase = Date.parse("2026-11-28T09:00:00Z");
  for (let i = 0; i < 45; i++) {
    const at = novBase + i * 4 * MIN;
    novPlays.push({
      id: `plays:nov-${String(i).padStart(3, "0")}`,
      family: "listening",
      of: "plays",
      time_ms: at,
      start_ms: at,
      end_ms: at + 3 * MIN,
      keys: { track: "Lantern Song", artist: "Night Band", album: "Beacon Nights", app: "spotify" },
      measures: { times: 1, minutes: 3 },
      who: [],
      from: { units: [`listening/nov-${i}`], instrument: SPOTIFY_SOURCE },
      lines: [],
    });
  }
  for (let i = 0; i < 3; i++) {
    const at = Date.parse("2026-11-28T18:00:00Z") + i * 5 * MIN;
    novPlays.push({
      id: `plays:solo-${i}`,
      family: "listening",
      of: "plays",
      time_ms: at,
      start_ms: at,
      end_ms: at + 2 * MIN,
      keys: { track: "Lantern Song", app: "spotify" },
      measures: { times: 2, minutes: 4 },
      who: [],
      from: { units: [`listening/solo-${i}`], instrument: SPOTIFY_SOURCE },
      lines: [],
    });
  }

  const payFacts: DayFileFact[] = [];
  const payBase = Date.parse("2026-11-28T12:00:00Z");
  for (let i = 0; i < 55; i++) {
    const at = payBase + i * MIN;
    const rec: RecordRef = { source: MONEY_SOURCE, kind: "txn", key: `pay-${i}` };
    payFacts.push({
      id: `payments:p-${String(i).padStart(3, "0")}`,
      family: "money",
      of: "payments",
      time_ms: at,
      start_ms: at,
      end_ms: at,
      keys: { payee: "Harbor Coffee", currency: "USD", direction: "debit" },
      measures: { amount: "5.25" },
      who: [],
      from: { units: [`money/p-${i}`], record: rec, instrument: MONEY_SOURCE },
      lines: [],
    });
  }
  payFacts.push({
    id: "payments:metro-1",
    family: "money",
    of: "payments",
    time_ms: Date.parse("2026-11-28T16:00:00Z"),
    start_ms: Date.parse("2026-11-28T16:00:00Z"),
    end_ms: Date.parse("2026-11-28T16:00:00Z"),
    keys: { payee: "Metro Transit", currency: "USD", direction: "debit" },
    measures: { amount: "12.00" },
    who: [],
    from: { units: ["money/metro-1"], instrument: MONEY_SOURCE },
    lines: [],
  });
  index.day(DAY_28, dayPayload(DAY_28, [...novPlays, ...payFacts], [], "in-28"));

  const day20Plays: DayFileFact[] = [
    {
      id: "plays:other-1",
      family: "listening",
      of: "plays",
      time_ms: Date.parse("2026-11-20T14:00:00Z"),
      start_ms: Date.parse("2026-11-20T14:00:00Z"),
      end_ms: Date.parse("2026-11-20T14:03:00Z"),
      keys: { track: "Lantern Echo", artist: "Daylight", app: "spotify" },
      measures: { times: 4, minutes: 12 },
      who: [],
      from: { units: ["listening/other-1"], instrument: SPOTIFY_SOURCE },
      lines: [],
    },
  ];
  index.day(DAY_20, dayPayload(DAY_20, day20Plays, [], "in-20"));
  index.close();

  const screenFile = screenV2FileOf(home.root, machineDir);
  mkdirSync(dirname(screenFile), { recursive: true });
  ScreenV2Index.write(folder, screenFile, { days: UTC, meaning: false }, () => true).finish();
  const screenIdx = ScreenV2Index.write(folder, screenFile, { days: UTC, meaning: false }, () => true);
  const segs: ScreenSegment[] = [];
  const screenBase = Date.parse("2026-11-29T08:00:00Z");
  for (let i = 0; i < 24; i++) {
    const start = screenBase + i * (SEG + 6 * MIN);
    segs.push({
      machine: "macbook-pro-0001",
      version: `seg-${i}`,
      start_ms: start,
      frames: [
        {
          t: start,
          app: "Cursor",
          site: null,
          title: `Lantern Doc ${i}`,
          lines: [`Drafting lantern design section ${i} on screen`],
        },
      ],
    });
  }
  screenIdx.apply(segs, screenSourceOf(segs), { seq: 10, statement: "s-10", reread: 0 });
  screenIdx.close();

  const door = await serveDoor(
    home.root,
    { port: 0, max_bundle_bytes: 1 << 30 },
    { registry: homeRegistryModule(), log: () => undefined, clock: () => NOW_MS },
  );
  onTestFinished(() => door.close());

  const get = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${door.port}${path}`, {
      headers: { authorization: `Bearer ${home.tokens.reader!}` },
    });
    const text = await response.text();
    return {
      status: response.status,
      etag: response.headers.get("etag"),
      body: text === "" ? null : (JSON.parse(text) as Record<string, any>),
    };
  };

  return { home, get, indexFile };
}

describe("Wave 4B home pages over Retrieval v2", () => {
  it("serves PAGES.search, PAGES.searchKind (hits, listening, screen + cursor), and /v1/search/state over v2 stores", async () => {
    const { get } = await setupPagesHome();

    const stateRes = await get("/v1/search/state");
    expect(stateRes.status).toBe(200);
    const parsedState = ROUTES["/v1/search/state"].answer.parse(stateRes.body);
    expect(parsedState.record.building).toBeNull();
    expect(parsedState.screen.building).toBeNull();
    expect(parsedState.screen.bytes).toBeGreaterThan(0);
    expect(parsedState.screen.words_indexed_through).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/u);

    const searchRes = await get(`${PAGES.search.route}?query=lantern`);
    expect(searchRes.status, JSON.stringify(searchRes.body)).toBe(200);
    const searchBody = PAGES.search.shape.parse(searchRes.body);
    expect(searchBody.reading).toBeNull();
    expect(searchBody.nothing).toBeNull();
    expect(searchBody.total.n).toBeGreaterThan(0);
    expect(searchBody.held).toEqual({ first: DAY_OCT, last: DAY_29 });
    const families = searchBody.kinds.map((k) => k.family);
    expect(families).toEqual(expect.arrayContaining(["messages", "mail", "listening", "screen"]));

    const listeningSection = searchBody.kinds.find((k) => k.family === "listening")!;
    expect(listeningSection.rows.some((r) => r.kind === "track" && r.title === "Lantern Song")).toBe(true);

    const screenSection = searchBody.kinds.find((k) => k.family === "screen")!;
    expect(screenSection.rows.some((r) => r.kind === "sitting")).toBe(true);

    const personSearch = await get(`${PAGES.search.route}?query=Alex`);
    expect(personSearch.status).toBe(200);
    const personBody = PAGES.search.shape.parse(personSearch.body);
    expect(personBody.top.some((row) => row.kind === "person" && row.name === "Alex Rivera")).toBe(true);

    const placeSearch = await get(`${PAGES.search.route}?query=Harbor%20Studio`);
    expect(placeSearch.status).toBe(200);
    const placeBody = PAGES.search.shape.parse(placeSearch.body);
    expect(placeBody.top.some((row) => row.kind === "place" && row.name === "Harbor Studio")).toBe(true);

    const daySearch = await get(`${PAGES.search.route}?query=yesterday`);
    expect(daySearch.status).toBe(200);
    const dayBody = PAGES.search.shape.parse(daySearch.body);
    expect(dayBody.top[0]).toEqual({ kind: "date", when: { kind: "day", day: DAY_29 }, opens: { page: "days", day: DAY_29, focus: null } });

    const msgPage1Res = await get(`${PAGES.searchKind.route}?query=lantern&see=messages`);
    expect(msgPage1Res.status).toBe(200);
    const msgPage1 = PAGES.searchKind.shape.parse(msgPage1Res.body);
    expect(msgPage1.family).toBe("messages");
    expect(msgPage1.rows.length).toBe(40);
    expect(msgPage1.next).not.toBeNull();

    const msgPage2Res = await get(`${PAGES.searchKind.route}?cursor=${encodeURIComponent(msgPage1.next!)}`);
    expect(msgPage2Res.status).toBe(200);
    const msgPage2 = PAGES.searchKind.shape.parse(msgPage2Res.body);
    expect(msgPage2.family).toBe("messages");
    expect(msgPage2.rows.length).toBe(5);
    expect(msgPage2.next).toBeNull();

    const listenPageRes = await get(`${PAGES.searchKind.route}?query=lantern&see=listening`);
    expect(listenPageRes.status).toBe(200);
    const listenPage = PAGES.searchKind.shape.parse(listenPageRes.body);
    expect(listenPage.family).toBe("listening");
    expect(listenPage.rows.length).toBeGreaterThanOrEqual(2);
    expect(listenPage.rows.every((r) => r.kind === "track")).toBe(true);

    const screenPage1Res = await get(`${PAGES.searchKind.route}?query=lantern&see=screen`);
    expect(screenPage1Res.status).toBe(200);
    const screenPage1 = PAGES.searchKind.shape.parse(screenPage1Res.body);
    expect(screenPage1.family).toBe("screen");
    expect(screenPage1.rows.length).toBe(20);
    expect(screenPage1.next).not.toBeNull();

    const screenPage2Res = await get(`${PAGES.searchKind.route}?cursor=${encodeURIComponent(screenPage1.next!)}`);
    expect(screenPage2Res.status).toBe(200);
    const screenPage2 = PAGES.searchKind.shape.parse(screenPage2Res.body);
    expect(screenPage2.rows.length).toBe(4);
    expect(screenPage2.next).toBeNull();
  });

  it("serves PAGES.track with artist, without artist (empty-artist only), 12-month bars, and cursor pagination", async () => {
    const { get } = await setupPagesHome();

    const missing = await get(PAGES.track.route);
    expect(missing.status).toBe(422);

    const page1Res = await get(`${PAGES.track.route}?track=${encodeURIComponent("Lantern Song")}&artist=${encodeURIComponent("Night Band")}`);
    expect(page1Res.status, JSON.stringify(page1Res.body)).toBe(200);
    const page1 = PAGES.track.shape.parse(page1Res.body);
    expect(page1.track).toBe("Lantern Song");
    expect(page1.artist).toBe("Night Band");
    expect(page1.album).toBe("Beacon Nights");
    expect(page1.total).toBe(60);
    expect(page1.first_day).toBe(DAY_OCT);
    expect(page1.last_day).toBe(DAY_28);
    expect(page1.bars.length).toBe(12);
    expect(page1.bars.at(-1)).toEqual({ month: "2026-11", plays: 45 });
    expect(page1.bars.at(-2)).toEqual({ month: "2026-10", plays: 15 });
    expect(page1.plays.length).toBe(50);
    expect(page1.plays[0]!.at_ms).toBeGreaterThan(page1.plays.at(-1)!.at_ms);
    expect(page1.plays[0]!.app).toBe("Spotify");
    expect(page1.next).not.toBeNull();

    const page2Res = await get(`${PAGES.track.route}?track=${encodeURIComponent("Lantern Song")}&artist=${encodeURIComponent("Night Band")}&cursor=${encodeURIComponent(page1.next!)}`);
    expect(page2Res.status, JSON.stringify(page2Res.body)).toBe(200);
    const page2 = PAGES.track.shape.parse(page2Res.body);
    expect(page2.plays.length).toBe(10);
    expect(page2.next).toBeNull();
    expect(page2.plays[0]!.at_ms).toBeLessThan(page1.plays.at(-1)!.at_ms);

    const noArtistRes = await get(`${PAGES.track.route}?track=${encodeURIComponent("Lantern Song")}`);
    expect(noArtistRes.status, JSON.stringify(noArtistRes.body)).toBe(200);
    const noArtist = PAGES.track.shape.parse(noArtistRes.body);
    expect(noArtist.artist).toBeNull();
    expect(noArtist.total).toBe(6);
    expect(noArtist.plays.length).toBe(3);
    expect(noArtist.plays.every((p) => p.times === 2)).toBe(true);
    expect(noArtist.first_day).toBe(DAY_28);
    expect(noArtist.last_day).toBe(DAY_28);
    expect(noArtist.next).toBeNull();
  });

  it("serves PAGES.citation for v2 row refs (with drift and pagination), legacy v1 row refs on index-v2.db, and gone on corrupt/erased tokens", async () => {
    const { get } = await setupPagesHome();

    const missing = await get(PAGES.citation.route);
    expect(missing.status).toBe(422);

    const v2Descriptor: V2GroupDescriptor & { readonly n: number } = {
      version: 2,
      collection: "payments",
      time: { source: "unbounded", from_ms: null, to_ms: null, to_exclusive_ms: null, anchored_now: false },
      extraWhere: { payee: "Harbor Coffee" },
      partition: { key: "currency", value: "USD" },
      measure: "amount",
      n: 60,
    };
    const v2Ref = encodeGroupRowRef(v2Descriptor);

    const cit1Res = await get(`${PAGES.citation.route}?ref=${encodeURIComponent(v2Ref)}`);
    expect(cit1Res.status, JSON.stringify(cit1Res.body)).toBe(200);
    const cit1 = PAGES.citation.shape.parse(cit1Res.body);
    expect(cit1.opened.kind).toBe("facts");
    if (cit1.opened.kind === "facts") {
      expect(cit1.opened.n).toBe(60);
      expect(cit1.opened.now).toBe(55);
      expect(cit1.opened.columns).toContain("payee");
      expect(cit1.opened.columns).toContain("amount");
      expect(cit1.opened.rows.length).toBe(50);
      expect(cit1.opened.rows[0]!.length).toBe(cit1.opened.columns.length);
      expect(cit1.opened.next).not.toBeNull();

      const cit2Res = await get(`${PAGES.citation.route}?ref=${encodeURIComponent(v2Ref)}&cursor=${encodeURIComponent(cit1.opened.next!)}`);
      expect(cit2Res.status, JSON.stringify(cit2Res.body)).toBe(200);
      const cit2 = PAGES.citation.shape.parse(cit2Res.body);
      expect(cit2.opened.kind).toBe("facts");
      if (cit2.opened.kind === "facts") {
        expect(cit2.opened.rows.length).toBe(5);
        expect(cit2.opened.next).toBeNull();
      }
    }

    const v1Ref = makeRef("row", {
      ask: { of: "payments", measure: "amount", op: "sum", by: ["payee"] },
      kept: {},
      scope: { g: ["Metro Transit"], p: "USD" },
      n: 1,
    });
    const v1Res = await get(`${PAGES.citation.route}?ref=${encodeURIComponent(v1Ref)}`);
    expect(v1Res.status, JSON.stringify(v1Res.body)).toBe(200);
    const v1Body = PAGES.citation.shape.parse(v1Res.body);
    expect(v1Body.opened.kind).toBe("facts");
    if (v1Body.opened.kind === "facts") {
      expect(v1Body.opened.n).toBe(1);
      expect(v1Body.opened.now).toBeNull();
      expect(v1Body.opened.rows.length).toBe(1);
      expect(v1Body.opened.rows[0]!).toContain("Metro Transit");
      expect(v1Body.opened.next).toBeNull();
    }

    const erasedRef = encodeGroupRowRef({
      version: 2,
      collection: "payments",
      time: { source: "unbounded", from_ms: null, to_ms: null, to_exclusive_ms: null, anchored_now: false },
      extraWhere: { payee: "Deleted Vendor" },
      n: 3,
    });
    const erasedRes = await get(`${PAGES.citation.route}?ref=${encodeURIComponent(erasedRef)}`);
    expect(erasedRes.status).toBe(200);
    expect(PAGES.citation.shape.parse(erasedRes.body).opened).toEqual({ kind: "gone" });

    const corruptRes = await get(`${PAGES.citation.route}?ref=row.not-valid-base64!!!`);
    expect(corruptRes.status).toBe(200);
    expect(PAGES.citation.shape.parse(corruptRes.body).opened).toEqual({ kind: "gone" });
  });

  it("serves /v1/describe for v2 group, place, person, and 1:1 chat refs, handles >200-char queries, and keeps cursors stable across incremental writes", async () => {
    const { home, get, indexFile } = await setupPagesHome();

    const groupWithN = encodeGroupRowRef({
      version: 2,
      collection: "payments",
      time: { source: "unbounded", from_ms: null, to_ms: null, to_exclusive_ms: null, anchored_now: false },
      extraWhere: { payee: "Harbor Coffee" },
      partition: { key: "currency", value: "USD" },
      n: 55,
    });
    const groupWithoutN = encodeGroupRowRef({
      version: 2,
      collection: "payments",
      time: { source: "unbounded", from_ms: null, to_ms: null, to_exclusive_ms: null, anchored_now: false },
      extraWhere: { payee: "Harbor Coffee" },
      partition: { key: "currency", value: "USD" },
    });
    const placeRef = makeRef("place", { id: "harbor-studio" });
    const alexPersonRef = personRef({ id: "alex-rivera", handles: ["phone:+15550000012"] });
    const alexChatRef = makeRef("chat", { key: "whatsapp:alex-1on1" });

    const descQuery = new URLSearchParams([
      ["ref", groupWithN],
      ["ref", groupWithoutN],
      ["ref", placeRef],
      ["ref", alexPersonRef],
      ["ref", alexChatRef],
    ]);
    const descRes = await get(`/v1/describe?${descQuery}`);
    expect(descRes.status, JSON.stringify(descRes.body)).toBe(200);
    const desc = ROUTES["/v1/describe"].answer.parse(descRes.body);
    expect(desc.described).toHaveLength(5);
    expect(desc.described[0]).toMatchObject({ kind: "row", asked: "payments", n: 55 });
    expect(desc.described[1]).toMatchObject({ kind: "row", asked: "payments", n: 55 });
    expect(desc.described[2]).toEqual({
      ref: placeRef,
      kind: "place",
      name: "Harbor Studio",
      opens: { page: "places", id: "harbor-studio" },
    });
    expect(desc.described[3]).toMatchObject({
      ref: alexPersonRef,
      kind: "person",
      name: "Alex Rivera",
      opens: { page: "people", person: "alex-rivera" },
    });
    expect(desc.described[4]).toMatchObject({
      ref: alexChatRef,
      kind: "chat",
      name: "Alex Rivera",
      opens: { page: "people", id: "whatsapp:alex-1on1", person: "alex-rivera" },
    });

    const longQuery = `lantern ${"word ".repeat(50)}beacon`;
    expect(longQuery.length).toBeGreaterThan(200);
    const longRes = await get(`${PAGES.search.route}?query=${encodeURIComponent(longQuery)}`);
    expect(longRes.status, JSON.stringify(longRes.body)).toBe(200);
    PAGES.search.shape.parse(longRes.body);

    const msgPage1 = PAGES.searchKind.shape.parse((await get(`${PAGES.searchKind.route}?query=lantern&see=messages`)).body);
    expect(msgPage1.next).not.toBeNull();
    const trackPage1 = PAGES.track.shape.parse((await get(`${PAGES.track.route}?track=${encodeURIComponent("Lantern Song")}&artist=${encodeURIComponent("Night Band")}`)).body);
    expect(trackPage1.next).not.toBeNull();
    const citPage1 = PAGES.citation.shape.parse((await get(`${PAGES.citation.route}?ref=${encodeURIComponent(groupWithN)}`)).body);
    expect(citPage1.opened.kind).toBe("facts");
    const citNext = citPage1.opened.kind === "facts" ? citPage1.opened.next : null;
    expect(citNext).not.toBeNull();

    const folder = openHomeFolder(home.root);
    const writer = IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false });
    writer.records([], [], { position: { seq: 11, statement: "s-11", reread: 0 } }, true);
    writer.close();

    const msgPage2Res = await get(`${PAGES.searchKind.route}?cursor=${encodeURIComponent(msgPage1.next!)}`);
    expect(msgPage2Res.status, JSON.stringify(msgPage2Res.body)).toBe(200);
    expect(PAGES.searchKind.shape.parse(msgPage2Res.body).rows.length).toBe(5);

    const trackPage2Res = await get(`${PAGES.track.route}?track=${encodeURIComponent("Lantern Song")}&artist=${encodeURIComponent("Night Band")}&cursor=${encodeURIComponent(trackPage1.next!)}`);
    expect(trackPage2Res.status, JSON.stringify(trackPage2Res.body)).toBe(200);
    expect(PAGES.track.shape.parse(trackPage2Res.body).plays.length).toBe(10);

    const citPage2Res = await get(`${PAGES.citation.route}?ref=${encodeURIComponent(groupWithN)}&cursor=${encodeURIComponent(citNext!)}`);
    expect(citPage2Res.status, JSON.stringify(citPage2Res.body)).toBe(200);
    const citPage2 = PAGES.citation.shape.parse(citPage2Res.body);
    expect(citPage2.opened.kind).toBe("facts");
    if (citPage2.opened.kind === "facts") {
      expect(citPage2.opened.n).toBe(55);
      expect(citPage2.opened.now).toBeNull();
      expect(citPage2.opened.rows.length).toBe(5);
    }
  });
});
