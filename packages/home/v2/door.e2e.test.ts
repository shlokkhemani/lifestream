import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import {
  DAYS_MARK,
  openHome,
  openHomeFolder,
  type DaySettings,
  type Guard,
  type HomeDb,
  type Json,
  type JsonObject,
  type ReaderOutput,
  type RecordRef,
} from "@lifestreamprotocol/core";
import type { DayAtom, DayFileFact } from "@lifestreamprotocol/families";
import { openLedger, type Ledger } from "@lifestreamprotocol/model";
import type { Access } from "@lifestreamprotocol/privacy";
import { fullAccess } from "../access.js";
import { settleAccess } from "../access-move.js";
import { writeEntityDirectory, type EntityDirInput, type EntityThreadInput } from "../directory.js";
import { serveDoor } from "../door.js";
import { HomeFile } from "../home-file.js";
import { machine } from "../machine.js";
import { MODELS_META, type ModelRoute } from "../models.js";
import { peopleFileOf } from "../people.js";
import { PEOPLE, PLACES, preparedDirOf, preparedFileOf, writePrepared } from "../prepared.js";
import { mintPrincipal, SERVER_HEADER } from "../principals.js";
import { homeRegistryModule } from "../programs.js";
import { readRef } from "../refs.js";
import type { IndexedDay } from "../search-index.js";
import { editSettings } from "../test/folder.js";
import { cleanup, LUNA_ROUTE, makeHome } from "../test/support.js";
import { executeV2OnReader, openV2Coordinator, V2_CATALOG_ROUTE, type V2PrivacySeam, type V2ReaderAsk } from "./call.js";
import { DraftCollector, type V2Draft, type V2ReaderPayload } from "./draft.js";
import { IndexV2, searchV2FileOf, type BurstItemInput, type RecordEntryV2 } from "./index-db.js";
import type { DayDocumentWithSchedule } from "./read.js";
import type { V2ReadEntityData, V2SearchData } from "./render.js";
import { ScreenV2Index, screenV2FileOf } from "./screen-db.js";
import { aliasRows } from "../test/people-db.js";

const roots: string[] = [];
afterAll(() => cleanup(roots));

const UTC: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW_MS = Date.parse("2026-11-30T12:00:00Z");
const HOUR = 3_600_000;
const DAY_28 = "2026-11-28";
const DAY_30 = "2026-11-30";

const WA_ACCOUNT = "whatsapp:+15550000001";
const WA_SOURCE = `${WA_ACCOUNT}:iphone-aa01`;
const WA2_ACCOUNT = "whatsapp:+15550000099";
const WA2_SOURCE = `${WA2_ACCOUNT}:iphone-aa01`;
const MAIL_ACCOUNT = "gmail:person-a@example.com";
const MAIL_SOURCE = `${MAIL_ACCOUNT}:cloud`;
const HEALTH_ACCOUNT = "whoop:person-a@example.com";
const HEALTH_SOURCE = `${HEALTH_ACCOUNT}:cloud`;
const MONEY_ACCOUNT = "monarch:person-a@example.com";
const MONEY_SOURCE = `${MONEY_ACCOUNT}:cloud`;
const VOICE_ACCOUNT = "voice-notes:local";
const VOICE_SOURCE = `${VOICE_ACCOUNT}:iphone-aa01`;
const PHOTO_ACCOUNT = "apple-photos:local";
const PHOTO_SOURCE = `${PHOTO_ACCOUNT}:iphone-aa01`;

const LOCAL_ROUTE: ModelRoute = {
  id: "ollama:qwen-local",
  transport: "ollama",
  model: "qwen-local",
  name: "Qwen Local",
  input: ["text"],
  output: "text",
  tools: true,
  timed: false,
  context_tokens: null,
  thinking: [],
  chat: "door",
  suggested: [],
  offered: true,
  runner: { unit: "macbook-pro-0001", name: "Mac", battery: false },
  leaves: null,
  where: "On this Mac",
  cost: "free",
  request: { effort: "low", sampling: null, timeout_ms: 120_000 },
  state: "ready",
  line: null,
};

const REMOTE_ROUTE: ModelRoute = LUNA_ROUTE;

const ACCOUNTS = [
  { account: WA_ACCOUNT, category: "messages" },
  { account: WA2_ACCOUNT, category: "messages" },
  { account: MAIL_ACCOUNT, category: "mail" },
  { account: HEALTH_ACCOUNT, category: "health" },
  { account: MONEY_ACCOUNT, category: "money" },
  { account: VOICE_ACCOUNT, category: "voice" },
  { account: PHOTO_ACCOUNT, category: "photos" },
] as const;

const OBJECT_GUARD: Guard = (content) =>
  typeof content === "object" && content !== null && !Array.isArray(content) ? [] : ["not an object"];
const GUARDS: Record<string, Guard> = {
  msg: OBJECT_GUARD,
  mail: OBJECT_GUARD,
  workout: OBJECT_GUARD,
  txn: OBJECT_GUARD,
  voice: OBJECT_GUARD,
  photo: OBJECT_GUARD,
};

const JPEG_BYTES_1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x01]);
const PNG_BYTES_1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x01]);
const JPEG_BYTES_2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x02, 0x02]);
const PDF_BYTES = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n", "latin1");
const M4A_BYTES = Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from("ftypM4A ", "latin1"), Buffer.alloc(24, 0x11)]);

function landRows(db: HomeDb, source: string, statedMs: number, rows: readonly ReaderOutput[], delivId: string): void {
  db.commit((tx) => {
    const run = tx.tables.runs.start({ kind: "import", subject: source, started_ms: statedMs });
    tx.records.land(run, { id: delivId, source, stated_ms: statedMs }, rows, GUARDS, { has: () => true });
    tx.tables.runs.end(run, { ended_ms: statedMs, outcome: "ok" });
  });
}

function dayPayload(day: string, facts: DayFileFact[], atoms: IndexedDay["atoms"], inputs: string): IndexedDay {
  const startMs = Date.parse(`${day}T00:00:00Z`);
  const endMs = startMs + 86_400_000;
  return {
    inputs,
    mtime_us: Date.parse(`${day}T23:59:00Z`) * 1000,
    atoms,
    facts: { window: { start_ms: startMs, end_ms: endMs }, facts },
  };
}

function writeDayDoc(root: string, day: string, atoms: DayAtom[], inputs: string): void {
  mkdirSync(join(root, "days"), { recursive: true });
  const startMs = Date.parse(`${day}T00:00:00Z`);
  const doc: DayDocumentWithSchedule = {
    day,
    zone: "UTC",
    day_start_hour: 0,
    window: { start_ms: startMs, end_ms: startMs + 86_400_000 },
    renderer: "test",
    inputs,
    counts: { total: atoms.length, per_family: {} },
    coverage: [],
    atoms,
    facts: [],
  };
  writeFileSync(join(root, "days", `${day}.day.json`), JSON.stringify(doc), "utf8");
}

function makeAgentPass(
  root: string,
  name: string,
  level: Json,
): { id: string; token: string } {
  const folder = openHomeFolder(root);
  const token = `synthetic-v2-${name}`.padEnd(43, "x");
  const minted = mintPrincipal(folder, {
    unit: "agent",
    kind: "agent",
    scopes: ["read"],
    token,
    now_ms: NOW_MS,
    granted: {
      agent: {
        name,
        via: "pass",
        from: null,
        checked: false,
        client_id: null,
        resource: null,
        level,
      } as never,
    },
  });
  return { id: minted.principal.id, token };
}

async function setupV2DoorHome() {
  const home = makeHome({ admit: { scopes: ["admit"] }, reader: { scopes: ["read"] } }, roots);
  const folder = openHomeFolder(home.root);
  const machineDir = machine().dir;

  editSettings(home.root, { "model.defaults.hiding": null });

  const tMsg1 = Date.parse("2026-11-28T10:00:00Z");
  const tMsg2 = Date.parse("2026-11-28T10:02:00Z");
  const tMsg3 = Date.parse("2026-11-28T10:04:00Z");
  const tWa2Msg = Date.parse("2026-11-28T10:30:00Z");
  const tMail = Date.parse("2026-11-28T11:00:00Z");
  const tPhoto = Date.parse("2026-11-28T12:15:00Z");
  const tHealth = Date.parse("2026-11-28T07:30:00Z");
  const tPay1 = Date.parse("2026-11-28T09:15:00Z");
  const tPay2 = Date.parse("2026-11-28T14:20:00Z");
  const tPay3 = Date.parse("2026-11-28T17:45:00Z");
  const tVoice1 = NOW_MS - 20 * 60_000;

  const blobs = folder.blobs(join(home.root, "blobs"));
  const audioHash = blobs.put(M4A_BYTES, { mediaType: "audio/mp4" });
  const pdfHash = blobs.put(PDF_BYTES, { mediaType: "application/pdf" });
  const jpg1Hash = blobs.put(JPEG_BYTES_1, { mediaType: "image/jpeg" });
  const png1Hash = blobs.put(PNG_BYTES_1, { mediaType: "image/png" });
  const jpg2Hash = blobs.put(JPEG_BYTES_2, { mediaType: "image/jpeg" });

  let dbClock = NOW_MS - 15 * 60_000;
  const db = openHome(folder, "migrate", { clock: () => dbClock });
  db.commit((tx) => {
    tx.tables.meta.set(DAYS_MARK, "test");
    tx.tables.meta.set(MODELS_META, JSON.stringify({ routes: [LOCAL_ROUTE, REMOTE_ROUTE], runners: [], connections: {} }));
    tx.tables.sources.add({ id: WA_SOURCE, vendor: "meta", connector: "whatsapp", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: WA2_SOURCE, vendor: "meta", connector: "whatsapp", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: MAIL_SOURCE, vendor: "google", connector: "gmail", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: HEALTH_SOURCE, vendor: "whoop", connector: "whoop", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: MONEY_SOURCE, vendor: "monarch", connector: "monarch", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: VOICE_SOURCE, vendor: "lifestream", connector: "voice-notes", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: PHOTO_SOURCE, vendor: "apple", connector: "apple-photos", added_ms: NOW_MS - 24 * HOUR });
  });

  landRows(db, WA_SOURCE, tMsg1, [
    { kind: "msg", key: "m-1", time: { start_ms: tMsg1, precision: "ms" }, content: { text: "Hey Sam, checking on the itinerary." } },
    { kind: "msg", key: "m-2", time: { start_ms: tMsg2, precision: "ms" }, content: { text: "Got the flight confirmation number AB1234 for Thursday morning." } },
    { kind: "msg", key: "m-3", time: { start_ms: tMsg3, precision: "ms" }, content: { text: "See you at the terminal gate." } },
  ], "del-wa-1");

  landRows(db, WA2_SOURCE, tWa2Msg, [
    { kind: "msg", key: "w2-1", time: { start_ms: tWa2Msg, precision: "ms" }, content: { text: "Secondary account thread note for budget review." } },
  ], "del-wa2-1");

  landRows(db, MAIL_SOURCE, tMail, [
    { kind: "mail", key: "mail-1", time: { start_ms: tMail, precision: "ms" }, content: { subject: "Flight confirmation receipt", body: "Airline flight confirmation AB1234 issued." } },
  ], "del-mail-1");

  landRows(db, PHOTO_SOURCE, tPhoto, [
    {
      kind: "photo",
      key: "ph-mixed-1",
      time: { start_ms: tPhoto, precision: "ms" },
      content: { caption: "Whiteboard architecture sketch gallery." },
      blobs: [audioHash, pdfHash, jpg1Hash, png1Hash, jpg2Hash],
    },
  ], "del-photo-1");

  landRows(db, HEALTH_SOURCE, tHealth, [
    { kind: "workout", key: "wk-1", time: { start_ms: tHealth, precision: "ms" }, content: { sport: "run", minutes: 30, text: "Morning recovery run heart rate." } },
  ], "del-health-1");

  landRows(db, MONEY_SOURCE, tPay1, [
    { kind: "txn", key: "pay-1", time: { start_ms: tPay1, precision: "ms" }, content: { payee: "Coffee Roasters", amount: "5.50", currency: "USD" } },
    { kind: "txn", key: "pay-2", time: { start_ms: tPay2, precision: "ms" }, content: { payee: "Coffee Roasters", amount: "4.50", currency: "USD" } },
    { kind: "txn", key: "pay-3", time: { start_ms: tPay3, precision: "ms" }, content: { payee: "Metro Transit", amount: "12.00", currency: "USD" } },
  ], "del-money-1");

  dbClock = NOW_MS - 12 * 60_000;
  landRows(db, VOICE_SOURCE, dbClock, [
    { kind: "voice", key: "vn-1", time: { start_ms: tVoice1, precision: "ms" }, content: { duration_s: 12, text: "Pick up groceries on the way home." } },
  ], "del-voice-1");

  db.commit((tx) => {
    const topN = tx.tables.arrivals.top();
    const topArrival = tx.tables.arrivals.at(topN);
    const voiceSeq = topArrival?.seq ?? topN;
    tx.tables.prints.put(DAY_30, "print-v1", { voice: voiceSeq }, topN, NOW_MS - 10 * 60_000);
  });
  db.close();

  const entityEntries: EntityDirInput[] = [
    {
      entity_id: "person:self",
      type: "person",
      is_self: true,
      name: "Sam Owner",
      handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
      reach: { messages: [10, DAY_28, DAY_30] },
      thread_count: 1,
      last_ms: tMsg3,
      score: 10,
    },
    {
      entity_id: "person:alex-rivera",
      type: "person",
      name: "Alex Rivera",
      subtitle: "colleague",
      handles: [
        { id: "phone:+15550000012", kind: "phone", value: "+15550000012", account: WA_ACCOUNT },
        { id: "email:alex@example.com", kind: "email", value: "alex@example.com", account: MAIL_ACCOUNT },
      ],
      reach: { messages: [3, DAY_28, DAY_28], mails: [1, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tMsg3,
      score: 9.5,
    },
    {
      entity_id: "thread:wa:alex-1on1",
      type: "thread",
      name: "Alex Rivera",
      subtitle: "whatsapp",
      handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012", account: WA_ACCOUNT }],
      reach: { messages: [3, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tMsg3,
      score: 8.5,
    },
  ];
  const entityThreads: EntityThreadInput[] = [
    {
      person_id: "person:alex-rivera",
      thread_key: "wa:alex-1on1",
      kind: "messages",
      source_slug: "whatsapp",
      title: "Alex Rivera",
      is_group: false,
      msg_count: 3,
      last_ms: tMsg3,
      rank_score: 10,
    },
  ];

  writePrepared(folder, peopleFileOf(home.root, machineDir), PEOPLE, {
    rows: new Map([["names", new Map([["table", {
      owner: { who: "person:self", shown: "Sam Owner" },
      people: [
        { who: "person:self", is: "human", shown: "Sam Owner", names: ["Sam Owner"], accounts: [] },
        { who: "person:alex-rivera", is: "human", shown: "Alex Rivera", names: ["Alex Rivera"], accounts: [] },
      ],
    } as unknown as JsonObject]])], ["alias", aliasRows(entityEntries)]]),
    position: "p1",
    own: (pdb) => writeEntityDirectory(pdb, entityEntries, entityThreads),
  });

  writePrepared(folder, preparedFileOf(preparedDirOf(home.root, machineDir, "places"), "places"), PLACES, {
    rows: new Map(),
    position: "pl1",
    own: (pdb) => writeEntityDirectory(pdb, [
      {
        entity_id: "place:downtown-cafe",
        type: "place",
        name: "Downtown Cafe",
        subtitle: "Seattle, WA",
        handles: [],
        reach: { stays: [2, DAY_28, DAY_30] },
        thread_count: 0,
        last_ms: tMsg3,
        score: 6,
      },
    ], []),
  });

  const indexFile = searchV2FileOf(home.root, machineDir);
  mkdirSync(join(indexFile, ".."), { recursive: true });
  IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false }).finish();
  const index = IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false });

  const waBurst: BurstItemInput[] = [
    {
      family: "messages",
      source: WA_SOURCE,
      threadKey: "wa:alex-1on1",
      title: "Alex Rivera",
      record: { source: WA_SOURCE, kind: "msg", key: "m-1" },
      version: "v-m-1",
      start_ms: tMsg1,
      end_ms: tMsg1,
      text: "Hey Sam, checking on the itinerary.",
      sender: ["phone:+15550000012"],
      who: ["phone:+15550000012"],
    },
    {
      family: "messages",
      source: WA_SOURCE,
      threadKey: "wa:alex-1on1",
      title: "Alex Rivera",
      record: { source: WA_SOURCE, kind: "msg", key: "m-2" },
      version: "v-m-2",
      start_ms: tMsg2,
      end_ms: tMsg2,
      text: "Got the flight confirmation number AB1234 for Thursday morning.",
      sender: ["phone:+15550000012"],
      who: ["phone:+15550000012"],
    },
    {
      family: "messages",
      source: WA_SOURCE,
      threadKey: "wa:alex-1on1",
      title: "Alex Rivera",
      record: { source: WA_SOURCE, kind: "msg", key: "m-3" },
      version: "v-m-3",
      start_ms: tMsg3,
      end_ms: tMsg3,
      text: "See you at the terminal gate.",
      sender: ["phone:+15550000001"],
      who: ["phone:+15550000012"],
    },
  ];
  index.putBurstItems(waBurst, NOW_MS);
  index.putBurstItems([
    {
      family: "messages",
      source: WA2_SOURCE,
      threadKey: "wa:pat-1on1",
      title: "Pat Secondary",
      record: { source: WA2_SOURCE, kind: "msg", key: "w2-1" },
      version: "v-w2-1",
      start_ms: tWa2Msg,
      end_ms: tWa2Msg,
      text: "Secondary account thread note for budget review.",
      sender: ["phone:+15550000098"],
      who: ["phone:+15550000098"],
    },
  ], NOW_MS);

  const standaloneRecords: RecordEntryV2[] = [
    {
      record: { source: MAIL_SOURCE, kind: "mail", key: "mail-1" },
      family: "mail",
      version: "v-mail-1",
      start_ms: tMail,
      end_ms: tMail,
      title: "Flight confirmation receipt",
      text: "Airline flight confirmation AB1234 issued for Alex Rivera.",
      who: ["email:alex@example.com"],
      link: null,
    },
    {
      record: { source: PHOTO_SOURCE, kind: "photo", key: "ph-mixed-1" },
      family: "photos",
      version: "v-photo-1",
      start_ms: tPhoto,
      end_ms: tPhoto,
      title: "Whiteboard architecture sketch",
      text: "Whiteboard architecture sketch gallery.",
      who: [],
      link: null,
    },
    {
      record: { source: HEALTH_SOURCE, kind: "workout", key: "wk-1" },
      family: "health",
      version: "v-wk-1",
      start_ms: tHealth,
      end_ms: tHealth + 30 * 60_000,
      title: "Morning run",
      text: "Morning recovery run heart rate steady.",
      who: [],
      link: null,
    },
  ];
  index.records(standaloneRecords, [], { position: { seq: 2, statement: "s-2", reread: 0 } });

  const payRef1: RecordRef = { source: MONEY_SOURCE, kind: "txn", key: "pay-1" };
  const payRef2: RecordRef = { source: MONEY_SOURCE, kind: "txn", key: "pay-2" };
  const payRef3: RecordRef = { source: MONEY_SOURCE, kind: "txn", key: "pay-3" };
  const wkRef1: RecordRef = { source: HEALTH_SOURCE, kind: "workout", key: "wk-1" };

  const day28Facts: DayFileFact[] = [
    {
      id: "pay-1",
      family: "money",
      of: "payments",
      time_ms: tPay1,
      start_ms: tPay1,
      end_ms: tPay1,
      keys: { payee: "Coffee Roasters", currency: "USD", direction: "out", kind: "purchase" },
      measures: { amount: "5.50" },
      who: [],
      from: { units: ["u-pay-1"], record: payRef1, instrument: MONEY_SOURCE },
      lines: [],
    },
    {
      id: "pay-2",
      family: "money",
      of: "payments",
      time_ms: tPay2,
      start_ms: tPay2,
      end_ms: tPay2,
      keys: { payee: "Coffee Roasters", currency: "USD", direction: "out", kind: "purchase" },
      measures: { amount: "4.50" },
      who: [],
      from: { units: ["u-pay-2"], record: payRef2, instrument: MONEY_SOURCE },
      lines: [],
    },
    {
      id: "pay-3",
      family: "money",
      of: "payments",
      time_ms: tPay3,
      start_ms: tPay3,
      end_ms: tPay3,
      keys: { payee: "Metro Transit", currency: "USD", direction: "out", kind: "purchase" },
      measures: { amount: "12.00" },
      who: [],
      from: { units: ["u-pay-3"], record: payRef3, instrument: MONEY_SOURCE },
      lines: [],
    },
    {
      id: "wk-1",
      family: "health",
      of: "workouts",
      time_ms: tHealth,
      start_ms: tHealth,
      end_ms: tHealth + 30 * 60_000,
      keys: { sport: "run", instrument: "whoop" },
      measures: { minutes: 30, km: 5 },
      who: [],
      from: { units: ["u-wk-1"], record: wkRef1, instrument: HEALTH_SOURCE },
      lines: [],
    },
  ];
  index.day(DAY_28, dayPayload(DAY_28, day28Facts, [], "print-day28"));

  const voice1Ref: RecordRef = { source: VOICE_SOURCE, kind: "voice", key: "vn-1" };
  const day30AtomsV1: IndexedDay["atoms"] = [
    {
      n: 1,
      family: "voice",
      unit: "voice:vn-1",
      record: voice1Ref,
      start_ms: tVoice1,
      end_ms: tVoice1,
      text: "Pick up groceries on the way home.",
    },
  ];
  index.day(DAY_30, dayPayload(DAY_30, [], day30AtomsV1, "print-v1"));
  index.close();

  const day30DocAtomsV1: DayAtom[] = [
    {
      n: 1,
      family: "voice",
      unit: "voice:vn-1",
      record: voice1Ref,
      start_ms: tVoice1,
      end_ms: tVoice1,
      text: "Pick up groceries on the way home.",
    } as DayAtom,
  ];
  writeDayDoc(home.root, DAY_30, day30DocAtomsV1, "print-v1");

  const openAgent = makeAgentPass(home.root, "OpenAgent", "none");
  const narrowAgent = makeAgentPass(home.root, "NarrowAgent", "none");
  const namesAgent = makeAgentPass(home.root, "NamesAgent", "names");
  const allHiddenAgent = makeAgentPass(home.root, "AllHiddenAgent", "all");

  const ledger: Ledger = openLedger(folder, { mode: "write" });
  onTestFinished(() => ledger.close());

  const narrowAccess: Access = {
    ...fullAccess("none"),
    allow: [
      { reach: { account: WA_ACCOUNT, but: [] }, window: null, until_ms: null },
      { reach: { account: MAIL_ACCOUNT, but: [] }, window: null, until_ms: null },
    ],
  };
  expect(settleAccess({ folder, access: ledger.access, existing: () => ACCOUNTS, now_ms: NOW_MS }).moved).toBe(true);
  ledger.access.change(
    narrowAgent.id,
    { from: 1, what: "narrowed", lines: narrowAccess as unknown as Json, covers: [WA_ACCOUNT, MAIL_ACCOUNT] },
    { at_ms: NOW_MS, by: "person", device: "Mac" },
  );

  const logs: JsonObject[] = [];
  let now = NOW_MS;
  const door = await serveDoor(
    home.root,
    { port: 0, max_bundle_bytes: 1 << 30 },
    {
      registry: homeRegistryModule(),
      log: (raw) => {
        try {
          logs.push(JSON.parse(raw) as JsonObject);
        } catch {}
      },
      clock: () => now,
    },
  );
  onTestFinished(() => door.close());

  const baseUrl = `http://127.0.0.1:${door.port}`;

  const callV2 = async (
    token: string,
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; headers: Headers; body: JsonObject }> => {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      [SERVER_HEADER]: home.tokens.admit!,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders,
    };
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, headers: response.headers, body: await response.json() as JsonObject };
  };

  const landNewVoiceArrival = (): void => {
    now += 60_000;
    const tVoice2 = now - 5_000;
    const voice2Ref: RecordRef = { source: VOICE_SOURCE, kind: "voice", key: "vn-2" };
    const wdb = openHome(folder, "migrate", { clock: () => now });
    try {
      landRows(wdb, VOICE_SOURCE, now, [
        { kind: "voice", key: "vn-2", time: { start_ms: tVoice2, precision: "ms" }, content: { duration_s: 8, text: "Confirm hotel reservation for Friday." } },
      ], "del-voice-2");
      wdb.commit((tx) => {
        const topN = tx.tables.arrivals.top();
        const topArrival = tx.tables.arrivals.at(topN);
        const voiceSeq = topArrival?.seq ?? topN;
        tx.tables.prints.put(DAY_30, "print-v2", { voice: voiceSeq }, topN, now);
      });
    } finally {
      wdb.close();
    }
    const idx = IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false });
    try {
      const atomsV2: IndexedDay["atoms"] = [
        ...day30AtomsV1,
        {
          n: 2,
          family: "voice",
          unit: "voice:vn-2",
          record: voice2Ref,
          start_ms: tVoice2,
          end_ms: tVoice2,
          text: "Confirm hotel reservation for Friday.",
        },
      ];
      idx.day(DAY_30, dayPayload(DAY_30, [], atomsV2, "print-v2"));
    } finally {
      idx.close();
    }
    writeDayDoc(home.root, DAY_30, [
      ...day30DocAtomsV1,
      {
        n: 2,
        family: "voice",
        unit: "voice:vn-2",
        record: voice2Ref,
        start_ms: tVoice2,
        end_ms: tVoice2,
        text: "Confirm hotel reservation for Friday.",
      } as DayAtom,
    ], "print-v2");
  };

  const bumpIndexRevision = (): void => {
    const idx = IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false });
    try {
      idx.records([
        {
          record: { source: MAIL_SOURCE, kind: "mail", key: "mail-bump-1" },
          family: "mail",
          version: "v-mail-bump-1",
          start_ms: tMail + 60_000,
          end_ms: tMail + 60_000,
          title: "Unrelated incremental mail",
          text: "Weekly digest update unrelated to travel.",
          who: [],
          link: null,
        },
      ], [], { position: { seq: 99, statement: "s-99", reread: 0 } });
    } finally {
      idx.close();
    }
  };

  return {
    home,
    folder,
    ledger,
    door,
    baseUrl,
    logs,
    openAgent,
    narrowAgent,
    namesAgent,
    allHiddenAgent,
    callV2,
    landNewVoiceArrival,
    bumpIndexRevision,
    now: () => now,
  };
}

describe("Retrieval v2 Door HTTP endpoints", () => {
  it("GET /v2/catalog returns access-gated catalog text and JSON", async () => {
    const env = await setupV2DoorHome();

    const openRes = await env.callV2(env.openAgent.token, "GET", "/v2/catalog");
    expect(openRes.status, JSON.stringify(openRes.body)).toBe(200);
    expect(openRes.body.ok).toBe(true);
    expect(typeof openRes.body.text).toBe("string");
    expect(openRes.body.images).toEqual([]);
    const openData = openRes.body.data as {
      snapshot_day: string;
      zone: string;
      families: { family: string; sources: string[] }[];
    };
    expect(openData.snapshot_day).toBe(DAY_30);
    expect(openData.zone).toBe("UTC");
    const openFamilies = openData.families.map((f) => f.family);
    expect(openFamilies).toContain("messages");
    expect(openFamilies).toContain("mail");
    expect(openFamilies).toContain("money");
    expect(openFamilies).toContain("health");
    expect(String(openRes.body.text)).toContain("payments");
    expect(String(openRes.body.text)).toContain("workouts");

    const narrowRes = await env.callV2(env.narrowAgent.token, "GET", "/v2/catalog");
    expect(narrowRes.status, JSON.stringify(narrowRes.body)).toBe(200);
    expect(narrowRes.body.ok).toBe(true);
    const narrowData = narrowRes.body.data as {
      families: { family: string }[];
    };
    const narrowFamilies = narrowData.families.map((f) => f.family);
    expect(narrowFamilies).toContain("messages");
    expect(narrowFamilies).toContain("mail");
    expect(narrowFamilies).not.toContain("health");
    expect(narrowFamilies).not.toContain("money");
    expect(String(narrowRes.body.text)).not.toContain("payments");
    expect(String(narrowRes.body.text)).not.toContain("workouts");
  });

  it("runs full resolve, search, count, read, drill-down, coercion, cursor validation, and arrived watermark journey", async () => {
    const env = await setupV2DoorHome();
    const token = env.openAgent.token;

    const resolved = await env.callV2(token, "POST", "/v2/resolve", { queries: ["Alex"] });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    expect(resolved.body.ok).toBe(true);
    const resolveData = resolved.body.data as {
      sections: { label: string; matches: { handle: string; type: string; name: string; threads?: { handle: string }[] }[] }[];
    };
    const alexMatch = resolveData.sections[0]?.matches.find((m) => m.name === "Alex Rivera" && m.type === "person");
    expect(alexMatch).toBeDefined();
    expect(alexMatch!.handle).toBe("p1");
    expect(String(resolved.body.text)).toContain("[p1]");
    expect(resolved.body.cited).toEqual(expect.arrayContaining([{ handle: "p1", title: "Alex Rivera" }]));

    const rdb = new Database(join(env.home.root, "replies", "replies.db"), { readonly: true });
    try {
      const rows = rdb.prepare("SELECT handle, target_key FROM v2_handle_entries WHERE scope = ?").all(`grant:${env.openAgent.id}`) as {
        handle: string;
        target_key: string;
      }[];
      expect(rows.some((r) => r.handle === "p1" && r.target_key === "person:alex-rivera")).toBe(true);
    } finally {
      rdb.close();
    }

    const resolvedAgain = await env.callV2(token, "POST", "/v2/resolve", { queries: ["Alex"] });
    expect(resolvedAgain.status, JSON.stringify(resolvedAgain.body)).toBe(200);
    const repeatMatch = (resolvedAgain.body.data as typeof resolveData).sections[0]?.matches.find((m) => m.name === "Alex Rivera" && m.type === "person");
    expect(repeatMatch?.handle).toBe("p1");

    const searched = await env.callV2(token, "POST", "/v2/search", {
      query: "flight confirmation",
      people: ["p1"],
    });
    expect(searched.status, JSON.stringify(searched.body)).toBe(200);
    expect(searched.body.ok).toBe(true);
    const searchData = searched.body.data as {
      hits: ({ kind: "thread"; handle: string; items: { handle: string; text: string }[] } | { kind: "item"; handle: string; text: string })[];
    };
    const threadHit = searchData.hits.find((h): h is { kind: "thread"; handle: string; items: { handle: string; text: string }[] } => h.kind === "thread");
    expect(threadHit).toBeDefined();
    const msgHandle = threadHit!.items[0]!.handle;
    expect(msgHandle).toMatch(/^i\d+$/u);
    expect(String(searched.body.text)).toContain(`[${msgHandle}]`);
    expect(String(searched.body.text)).toContain("Alex Rivera");
    expect(String(searched.body.text)).toMatch(/«.*flight.*»|\(full\)/iu);

    const pagedSearch = await env.callV2(token, "POST", "/v2/search", {
      query: "flight confirmation",
      limit: 1,
    });
    expect(pagedSearch.status, JSON.stringify(pagedSearch.body)).toBe(200);
    const nextCursor = (pagedSearch.body.data as { next_cursor?: string | null }).next_cursor;
    expect(typeof nextCursor).toBe("string");
    expect(nextCursor!.startsWith("cur_")).toBe(true);

    env.bumpIndexRevision();

    const page2 = await env.callV2(token, "POST", "/v2/search", {
      cursor: nextCursor,
      limit: 1,
    });
    expect(page2.status, JSON.stringify(page2.body)).toBe(200);

    const mutated = await env.callV2(token, "POST", "/v2/search", {
      cursor: nextCursor,
      query: "mutated query",
    });
    expect(mutated.status).toBe(422);
    expect(mutated.body.ok).toBe(false);
    expect(mutated.body.code).toBe("INVALID_ARGUMENT");

    const counted = await env.callV2(token, "POST", "/v2/count", {
      collection: "payments",
      measure: "amount",
      op: "sum",
      group_by: ["payee"],
    });
    expect(counted.status, JSON.stringify(counted.body)).toBe(200);
    expect(counted.body.ok).toBe(true);
    expect(String(counted.body.text)).toContain("|");
    expect(String(counted.body.text)).toContain("[g0]");
    const countData = counted.body.data as {
      totals: { handle: string; facts: number; value: string }[];
      table?: { kind: string; rows: { handle: string; cells: string[] }[] };
    };
    expect(countData.totals[0]?.handle).toBe("g0");
    expect(countData.totals[0]?.facts).toBe(3);
    const coffeeRow = countData.table?.rows.find((r) => r.cells.some((c) => c.includes("Coffee Roasters")));
    expect(coffeeRow).toBeDefined();
    expect(coffeeRow!.handle).toMatch(/^g\d+$/u);

    const drilled = await env.callV2(token, "POST", "/v2/read", { ids: [coffeeRow!.handle] });
    expect(drilled.status, JSON.stringify(drilled.body)).toBe(200);
    expect(drilled.body.ok).toBe(true);
    expect(String(drilled.body.text)).toContain("Coffee Roasters");
    expect(String(drilled.body.text)).not.toContain("Metro Transit");

    const contextRead = await env.callV2(token, "POST", "/v2/read", { ids: [msgHandle] });
    expect(contextRead.status, JSON.stringify(contextRead.body)).toBe(200);
    expect(contextRead.body.ok).toBe(true);
    expect((contextRead.body.data as { closed?: boolean }).closed).toBe(true);
    expect(String(contextRead.body.text)).toContain("★");
    expect(String(contextRead.body.text)).toContain("AB1234");
    expect(String(contextRead.body.text)).toContain("itinerary");

    const coercedThread = await env.callV2(token, "POST", "/v2/read", { thread: msgHandle });
    expect(coercedThread.status, JSON.stringify(coercedThread.body)).toBe(200);
    expect(coercedThread.body.ok).toBe(true);
    expect(String(coercedThread.body.text)).toContain("AB1234");

    const arrived1 = await env.callV2(token, "POST", "/v2/read", { arrived: "1h" });
    expect(arrived1.status, JSON.stringify(arrived1.body)).toBe(200);
    expect(arrived1.body.ok).toBe(true);
    expect(String(arrived1.body.text)).toContain("Pick up groceries on the way home.");
    const mark1 = (arrived1.body.data as { mark?: string }).mark;
    expect(typeof mark1).toBe("string");
    expect(mark1!.startsWith("mark_")).toBe(true);

    env.landNewVoiceArrival();
    const arrived2 = await env.callV2(token, "POST", "/v2/read", { cursor: mark1 });
    expect(arrived2.status, JSON.stringify(arrived2.body)).toBe(200);
    expect(arrived2.body.ok).toBe(true);
    expect(String(arrived2.body.text)).toContain("Confirm hotel reservation for Friday.");
    expect(String(arrived2.body.text)).not.toContain("Pick up groceries on the way home.");
    const mark2 = (arrived2.body.data as { mark?: string }).mark;
    expect(typeof mark2).toBe("string");
    expect(mark2).not.toBe(mark1);

    const rdbItems = new Database(join(env.home.root, "replies", "replies.db"), { readonly: true });
    try {
      const itemRows = rdbItems.prepare("SELECT ref, kind FROM call_items").all() as { ref: string; kind: string }[];
      expect(itemRows.length).toBeGreaterThan(0);
      for (const row of itemRows) {
        if (!row.ref.startsWith("row.")) {
          expect(readRef(row.ref), row.ref).not.toBeNull();
        }
      }
    } finally {
      rdbItems.close();
    }
  });

  it("executes 3 concurrent /v2/* calls on the same scope with zero handle collisions and clean audit logs", async () => {
    const env = await setupV2DoorHome();
    const token = env.openAgent.token;

    const [r1, r2, r3] = await Promise.all([
      env.callV2(token, "POST", "/v2/resolve", { queries: ["Alex"] }),
      env.callV2(token, "POST", "/v2/search", { query: "flight confirmation" }),
      env.callV2(token, "POST", "/v2/count", { collection: "payments", measure: "amount", op: "sum", group_by: ["payee"] }),
    ]);

    expect(r1.status, JSON.stringify(r1.body)).toBe(200);
    expect(r2.status, JSON.stringify(r2.body)).toBe(200);
    expect(r3.status, JSON.stringify(r3.body)).toBe(200);

    const rdb = new Database(join(env.home.root, "replies", "replies.db"), { readonly: true });
    try {
      const scope = `grant:${env.openAgent.id}`;
      const entries = rdb.prepare("SELECT handle, target_key FROM v2_handle_entries WHERE scope = ?").all(scope) as {
        handle: string;
        target_key: string;
      }[];
      expect(entries.length).toBeGreaterThan(0);
      expect(new Set(entries.map((e) => e.handle)).size).toBe(entries.length);
      expect(new Set(entries.map((e) => e.target_key)).size).toBe(entries.length);

      const calls = rdb.prepare("SELECT tool, result FROM calls WHERE reader = ?").all(env.openAgent.id) as {
        tool: string;
        result: string;
      }[];
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => c.result === "answered")).toBe(true);

      const outbounds = rdb.prepare("SELECT tool, what FROM outbound WHERE by = ?").all(env.openAgent.id) as {
        tool: string;
        what: string;
      }[];
      expect(outbounds).toHaveLength(3);
      expect(outbounds.every((o) => o.what === "read")).toBe(true);
    } finally {
      rdb.close();
    }
  });

  it("enforces THROUGH_SERVER, PRINCIPAL_SCOPE, fail-closed hidden/sealed guards, live narrow Access revocation, and unconditional door.log telemetry", async () => {
    const env = await setupV2DoorHome();

    const noServerHeader = await fetch(`${env.baseUrl}/v2/catalog`, {
      method: "GET",
      headers: { authorization: `Bearer ${env.openAgent.token}` },
    });
    expect(noServerHeader.status).toBe(403);
    const noServerBody = await noServerHeader.json() as JsonObject;
    expect(noServerBody.ok).toBe(false);
    expect(noServerBody.code).toBe("THROUGH_SERVER");

    const noServerPost = await fetch(`${env.baseUrl}/v2/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.openAgent.token}`, "content-type": "application/json" },
      body: JSON.stringify({ query: "flight" }),
    });
    expect(noServerPost.status).toBe(403);
    const noServerPostBody = await noServerPost.json() as JsonObject;
    expect(noServerPostBody.ok).toBe(false);
    expect(noServerPostBody.code).toBe("THROUGH_SERVER");

    const barePersonCatalog = await env.callV2(env.home.tokens.reader!, "GET", "/v2/catalog");
    expect(barePersonCatalog.status, JSON.stringify(barePersonCatalog.body)).toBe(403);
    expect(barePersonCatalog.body.ok).toBe(false);
    expect(barePersonCatalog.body.code).toBe("PRINCIPAL_SCOPE");

    const barePersonSearch = await env.callV2(env.home.tokens.reader!, "POST", "/v2/search", { query: "flight" });
    expect(barePersonSearch.status, JSON.stringify(barePersonSearch.body)).toBe(403);
    expect(barePersonSearch.body.ok).toBe(false);
    expect(barePersonSearch.body.code).toBe("PRINCIPAL_SCOPE");

    const namesCat = await env.callV2(env.namesAgent.token, "GET", "/v2/catalog");
    expect(namesCat.status, JSON.stringify(namesCat.body)).toBe(200);
    expect(namesCat.body.ok).toBe(true);
    expect(String(namesCat.body.text)).not.toContain("person-a@example.com");

    const namesSearch = await env.callV2(env.namesAgent.token, "POST", "/v2/search", { query: "flight" });
    expect(namesSearch.status, JSON.stringify(namesSearch.body)).toBe(200);
    expect(namesSearch.body.ok).toBe(true);
    expect(String(namesSearch.body.text)).not.toContain("AB1234");
    expect(String(namesSearch.body.text)).toContain("[[Number");

    const allCat = await env.callV2(env.allHiddenAgent.token, "GET", "/v2/catalog");
    expect(allCat.status, JSON.stringify(allCat.body)).toBe(200);
    expect(allCat.body.ok).toBe(true);
    expect(String(allCat.body.text)).not.toContain("person-a@example.com");

    const allSearch = await env.callV2(env.allHiddenAgent.token, "POST", "/v2/search", { query: "flight" });
    expect(allSearch.status, JSON.stringify(allSearch.body)).toBe(200);
    expect(allSearch.body.ok).toBe(true);
    expect(String(allSearch.body.text)).not.toContain("Alex Rivera");
    expect(String(allSearch.body.text)).toContain("[[Person");
    expect(String(allSearch.body.text)).not.toContain("AB1234");
    expect(String(allSearch.body.text)).toContain("[[Number");

    const sealedCoordinator = openV2Coordinator({
      writer: {
        epoch: async () => ({ epoch: 1, erasing: false }),
        begin: async () => ({
          id: "call-sealed",
          seq: 1,
          session: 1,
          epoch: 1,
          news: undefined,
          access: { reader: "ask", version: 1, lines: fullAccess("none") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        end: async () => true,
        v2Access: async () => ({
          moved: true,
          access: { reader: "ask", version: 1, lines: fullAccess("none") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        v2LoadScope: async () => ({ scope: "chat:sealed-chat", counters: { p: 1, c: 1, l: 1, i: 1, w: 1, g: 1 }, isNewScope: true, epoch: 1 }),
        v2LookupHandles: async () => ({ entries: [], epoch: 1 }),
        v2LookupTargets: async () => ({ entries: [], epoch: 1 }),
        v2CommitHandles: async () => ({ committed: true, entries: [], counters: { p: 0, c: 0, l: 0, i: 0, w: 0, g: 0 } }),
        v2Finalize: async () => ({ committed: true, entries: [], counters: { p: 0, c: 0, l: 0, i: 0, w: 0, g: 0 } }),
        v2PruneHandles: async () => ({ grantScopesPruned: 0, chatScopesPruned: 0, entriesDeleted: 0 }),
      },
      readers: {
        ask: async () => {
          throw new Error("sealed reader must fail closed before reader dispatch");
        },
      } as never,
      settling: { feed: { watch: async () => null } } as never,
      machine: machine().dir,
      day: () => UTC,
      retrieval: () => "v2",
      clock: () => NOW_MS,
      existing: async () => [],
      heldMeta: () => ({ machine: machine().dir, sites: [], present: [], refused: [], stated: {} }),
      leavesOf: async () => null,
    });
    const sealedOutcome = await sealedCoordinator.handleCatalog(
      { pass: "p-00000001", agent: null, turn: { table: "chat:sealed-chat", level: "none" }, sealed: { people: new Set(["person:alex-rivera"]), handles: [] } },
      { signal: new AbortController().signal },
    );
    expect(sealedOutcome.status).toBe(403);
    expect(sealedOutcome.body.ok).toBe(false);
    expect(sealedOutcome.body.code).toBe("OUTSIDE_ACCESS");
    expect(sealedOutcome.body.gate).toBe("privacy");

    const narrowSearch = await env.callV2(env.narrowAgent.token, "POST", "/v2/search", { query: "recovery run" });
    expect(narrowSearch.status, JSON.stringify(narrowSearch.body)).toBe(200);
    expect((narrowSearch.body.data as { hits: unknown[] }).hits).toHaveLength(0);

    const healthSearch = await env.callV2(env.openAgent.token, "POST", "/v2/search", { query: "recovery run" });
    expect(healthSearch.status, JSON.stringify({ body: healthSearch.body, log: env.logs.at(-1) })).toBe(200);
    const healthHit = (healthSearch.body.data as { hits: { handle: string }[] }).hits[0];
    expect(healthHit).toBeDefined();
    const healthHandle = healthHit!.handle;

    const wa1Search = await env.callV2(env.openAgent.token, "POST", "/v2/search", { query: "flight confirmation" });
    expect(wa1Search.status, JSON.stringify({ body: wa1Search.body, log: env.logs.at(-1) })).toBe(200);
    const wa1ThreadHandle = (wa1Search.body.data as { hits: { kind: string; handle: string }[] }).hits.find((h) => h.kind === "thread")?.handle;
    expect(wa1ThreadHandle).toMatch(/^c\d+$/u);

    const wa2Search = await env.callV2(env.openAgent.token, "POST", "/v2/search", { query: "budget review" });
    expect(wa2Search.status, JSON.stringify({ body: wa2Search.body, log: env.logs.at(-1) })).toBe(200);
    const wa2ThreadHandle = (wa2Search.body.data as { hits: { kind: string; handle: string }[] }).hits.find((h) => h.kind === "thread")?.handle;
    expect(wa2ThreadHandle).toMatch(/^c\d+$/u);

    const narrowedForOpen: Access = {
      ...fullAccess("none"),
      allow: [
        { reach: { account: WA_ACCOUNT, but: [] }, window: null, until_ms: null },
        { reach: { account: MAIL_ACCOUNT, but: [] }, window: null, until_ms: null },
      ],
    };
    const currentOpenAccess = env.ledger.access.get(env.openAgent.id)!;
    env.ledger.access.change(
      env.openAgent.id,
      { from: currentOpenAccess.version, what: "narrowed", lines: narrowedForOpen as unknown as Json, covers: [WA_ACCOUNT, MAIL_ACCOUNT] },
      { at_ms: env.now() + 1, by: "person", device: "Mac" },
    );

    const revokedRead = await env.callV2(env.openAgent.token, "POST", "/v2/read", { ids: [healthHandle] });
    expect(revokedRead.status, JSON.stringify(revokedRead.body)).toBe(403);
    expect(revokedRead.body.ok).toBe(false);
    expect(revokedRead.body.code).toBe("OUTSIDE_ACCESS");

    const revokedAccountThread = await env.callV2(env.openAgent.token, "POST", "/v2/read", { thread: wa2ThreadHandle });
    expect(revokedAccountThread.status, JSON.stringify(revokedAccountThread.body)).toBe(403);
    expect(revokedAccountThread.body.ok).toBe(false);
    expect(revokedAccountThread.body.code).toBe("OUTSIDE_ACCESS");

    const allowedAccountThread = await env.callV2(env.openAgent.token, "POST", "/v2/read", { thread: wa1ThreadHandle });
    expect(allowedAccountThread.status, JSON.stringify(allowedAccountThread.body)).toBe(200);
    expect(allowedAccountThread.body.ok).toBe(true);

    const v2Logs = env.logs.filter((entry) => typeof entry.route === "string" && entry.route.startsWith("/v2/"));
    expect(v2Logs.length).toBeGreaterThanOrEqual(6);
    const okCatalogLog = v2Logs.find((entry) => entry.route === V2_CATALOG_ROUTE && entry.status === 200);
    expect(okCatalogLog).toBeDefined();
    expect(okCatalogLog!.caller).toBe("mcp");
    expect(typeof okCatalogLog!.total_ms).toBe("number");
    expect(typeof okCatalogLog!.queued_ms).toBe("number");
    expect(typeof okCatalogLog!.req_bytes).toBe("number");
    expect(typeof okCatalogLog!.resp_chars).toBe("number");
    expect(typeof okCatalogLog!.images_returned).toBe("number");
    expect(typeof okCatalogLog!.items_returned).toBe("number");
    expect(typeof okCatalogLog!.capped).toBe("boolean");

    const okSearchLog = v2Logs.find((entry) => entry.route === "/v2/search" && entry.status === 200);
    expect(okSearchLog).toBeDefined();
    expect(typeof okSearchLog!.rows_walked).toBe("number");
    expect(typeof okSearchLog!.sql_ms).toBe("number");
    expect(typeof okSearchLog!.total_ms).toBe("number");
  });

  it("handles Chat local vs remote model privacy levels, outbound logging, and invalid routes", async () => {
    const env = await setupV2DoorHome();
    env.ledger.placeholders.keepLevel("chat:chat-names-01", "names", false);
    env.ledger.placeholders.keepLevel("chat:chat-open-01", "none", false);

    const localCat = await env.callV2(
      env.home.tokens.reader!,
      "GET",
      `/v2/catalog?to=${encodeURIComponent(LOCAL_ROUTE.id)}`,
      undefined,
      { "lifestream-chat": "chat-names-01" },
    );
    expect(localCat.status, JSON.stringify(localCat.body)).toBe(200);
    expect(localCat.body.ok).toBe(true);

    const localSearch = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { query: "flight confirmation", to: LOCAL_ROUTE.id },
      { "lifestream-chat": "chat-names-01" },
    );
    expect(localSearch.status, JSON.stringify(localSearch.body)).toBe(200);
    expect(localSearch.body.ok).toBe(true);

    const remoteOnNames = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { query: "flight confirmation", to: REMOTE_ROUTE.id },
      { "lifestream-chat": "chat-names-01" },
    );
    expect(remoteOnNames.status, JSON.stringify(remoteOnNames.body)).toBe(200);
    expect(remoteOnNames.body.ok).toBe(true);
    expect(String(remoteOnNames.body.text)).not.toContain("AB1234");
    expect(String(remoteOnNames.body.text)).toContain("[[Number");

    const remoteOnNone = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { args: { query: "flight confirmation" }, to: REMOTE_ROUTE.id },
      { "lifestream-chat": "chat-open-01" },
    );
    expect(remoteOnNone.status, JSON.stringify(remoteOnNone.body)).toBe(200);
    expect(remoteOnNone.body.ok).toBe(true);

    const badTo = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { query: "flight confirmation", to: "unknown:missing-route" },
      { "lifestream-chat": "chat-open-01" },
    );
    expect(badTo.status, JSON.stringify(badTo.body)).toBe(422);
    expect(badTo.body.ok).toBe(false);
    expect(badTo.body.code).toBe("INVALID_ARGUMENT");

    const rdb = new Database(join(env.home.root, "replies", "replies.db"), { readonly: true });
    try {
      const outbounds = rdb.prepare("SELECT receiver, route, by, level FROM outbound WHERE route IS NOT NULL ORDER BY seq ASC").all() as {
        receiver: string;
        route: string | null;
        by: string;
        level: string;
      }[];
      expect(outbounds).toHaveLength(2);
      expect(outbounds[0]?.receiver).toBe(REMOTE_ROUTE.leaves);
      expect(outbounds[0]?.route).toBe(REMOTE_ROUTE.id);
      expect(outbounds[0]?.level).toBe("names");
      expect(outbounds[1]?.receiver).toBe(REMOTE_ROUTE.leaves);
      expect(outbounds[1]?.route).toBe(REMOTE_ROUTE.id);
      expect(outbounds[1]?.level).toBe("none");

      const refusedCalls = rdb.prepare("SELECT result, tool FROM calls WHERE reader = 'ask' AND result = 'refused'").all() as {
        result: string;
        tool: string;
      }[];
      expect(refusedCalls.length).toBeGreaterThanOrEqual(1);
    } finally {
      rdb.close();
    }
  });

  it("skips non-image blobs and paginates valid images under max_images", async () => {
    const env = await setupV2DoorHome();
    const token = env.openAgent.token;

    const photoSearch = await env.callV2(token, "POST", "/v2/search", { query: "Whiteboard architecture sketch" });
    expect(photoSearch.status, JSON.stringify({ body: photoSearch.body, log: env.logs.at(-1) })).toBe(200);
    const photoHit = (photoSearch.body.data as { hits: { kind: string; handle: string }[] }).hits.find((h) => h.kind === "item");
    expect(photoHit).toBeDefined();
    const photoHandle = photoHit!.handle;

    const page1 = await env.callV2(token, "POST", "/v2/read", { ids: [photoHandle], view: "full", max_images: 2 });
    expect(page1.status, JSON.stringify(page1.body)).toBe(200);
    expect(page1.body.ok).toBe(true);
    const images1 = page1.body.images as { handle: string; media_type: string; data: string }[];
    expect(images1).toHaveLength(2);
    const rec1 = (page1.body.data as { records: { images_attached?: number; images_omitted?: number; images_next_cursor?: string | null }[] }).records[0]!;
    expect(rec1.images_attached).toBe(2);
    expect(rec1.images_omitted).toBe(1);
    expect(typeof rec1.images_next_cursor).toBe("string");

    const page2 = await env.callV2(token, "POST", "/v2/read", { cursor: rec1.images_next_cursor });
    expect(page2.status, JSON.stringify(page2.body)).toBe(200);
    expect(page2.body.ok).toBe(true);
    const images2 = page2.body.images as { handle: string; media_type: string; data: string }[];
    expect(images2).toHaveLength(1);

    const allImages = [...images1, ...images2];
    expect(allImages).toHaveLength(3);
    expect(allImages.map((img) => img.media_type).sort()).toEqual(["image/jpeg", "image/jpeg", "image/png"]);
    const allBuffers = allImages.map((img) => Buffer.from(img.data, "base64"));
    expect(allBuffers.some((buf) => buf.equals(JPEG_BYTES_1))).toBe(true);
    expect(allBuffers.some((buf) => buf.equals(PNG_BYTES_1))).toBe(true);
    expect(allBuffers.some((buf) => buf.equals(JPEG_BYTES_2))).toBe(true);
    expect(allBuffers.some((buf) => buf.equals(PDF_BYTES))).toBe(false);
    expect(allBuffers.some((buf) => buf.equals(M4A_BYTES))).toBe(false);
  });

  it("mints and persists valid cN and wN handles from entity recent_items for follow-up /v2/read calls", async () => {
    const env = await setupV2DoorHome();
    const token = env.openAgent.token;
    const machineDir = machine().dir;
    const screenFile = screenV2FileOf(env.home.root, machineDir);
    const tEp = Date.parse("2026-11-28T10:10:00Z");
    const seg = {
      machine: machineDir,
      version: "seg-e2e-1",
      start_ms: tEp,
      frames: [
        {
          t: tEp,
          app: "Cursor",
          site: null,
          title: "lifestream — itinerary-notes.md",
          lines: ["Reviewing flight AB1234 with Alex Rivera on Thursday."],
        },
      ],
    };
    ScreenV2Index.write(env.folder, screenFile, { days: UTC, meaning: false }, () => true).finish();
    const screenIdx = ScreenV2Index.write(env.folder, screenFile, { days: UTC, meaning: false }, () => true);
    try {
      screenIdx.apply([seg], { segments: () => [seg] });
    } finally {
      screenIdx.close();
    }

    const resolved = await env.callV2(token, "POST", "/v2/resolve", { queries: ["Alex"] });
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    const resolveData = resolved.body.data as {
      sections: { matches: { handle: string; type: string; name: string }[] }[];
    };
    const alexHandle = resolveData.sections[0]!.matches.find((m) => m.type === "person" && m.name === "Alex Rivera")!.handle;

    const entityRead = await env.callV2(token, "POST", "/v2/read", { ids: [alexHandle] });
    expect(entityRead.status, JSON.stringify(entityRead.body)).toBe(200);
    const entityData = entityRead.body.data as unknown as V2ReadEntityData;
    const msgEntry = entityData.days?.flatMap((d) => d.entries).find((e) => e.kind === "item" && e.thread_handle !== undefined);
    expect(msgEntry).toBeDefined();
    const threadHandle = msgEntry!.kind === "item" ? msgEntry!.thread_handle! : "";
    expect(threadHandle).toMatch(/^c\d+$/u);

    const followUpThread = await env.callV2(token, "POST", "/v2/read", { ids: [threadHandle] });
    expect(followUpThread.status, JSON.stringify(followUpThread.body)).toBe(200);
    expect(String(followUpThread.body.text)).toContain("AB1234");

    const screenSearch = await env.callV2(token, "POST", "/v2/search", { query: "itinerary-notes" });
    expect(screenSearch.status, JSON.stringify(screenSearch.body)).toBe(200);
    const screenHit = (screenSearch.body.data as unknown as V2SearchData).hits.find((h) => h.kind === "screen");
    expect(screenHit).toBeDefined();
    expect(screenHit!.handle).toMatch(/^w\d+$/u);

    const followUpScreen = await env.callV2(token, "POST", "/v2/read", { ids: [screenHit!.handle] });
    expect(followUpScreen.status, JSON.stringify(followUpScreen.body)).toBe(200);
    expect(String(followUpScreen.body.text)).toContain("AB1234");

    const collector = new DraftCollector();
    const itemTok = collector.ref({
      kind: "item",
      targetKey: `record:${WA_SOURCE}\0msg\0m-1`,
      title: "Alex Rivera",
      family: "messages",
      source: WA_SOURCE,
      record: { source: WA_SOURCE, kind: "msg", key: "m-1" },
      day: DAY_28,
      atMs: Date.parse("2026-11-28T10:00:00Z"),
      chatKey: "wa:alex-1on1",
      opensDay: DAY_28,
    });
    const threadTok = collector.ref({
      kind: "thread",
      targetKey: "thread:wa:alex-1on1",
      threadKey: "wa:alex-1on1",
      title: "Alex Rivera",
      family: "messages",
      source: WA_SOURCE,
      opensDay: DAY_28,
      audit: false,
    });
    const epTok = collector.ref({
      kind: "episode",
      episodeId: "1",
      machine: machineDir,
      day: DAY_28,
      app: "Cursor",
      title: "lifestream — itinerary-notes.md",
      startMs: tEp,
      endMs: tEp + 60_000,
      opensDay: DAY_28,
    });
    const mixedEntityDraft: V2Draft<V2ReadEntityData> = {
      tool: "read",
      data: {
        kind: "entity",
        handle: "p1",
        entity_type: "person",
        name: "Alex Rivera",
        days: [
          {
            day: DAY_28,
            weekday: "Sat",
            offset: "+00:00",
            entries: [
              {
                kind: "item",
                handle: itemTok,
                time: "10:00",
                offset: "+00:00",
                family: "messages",
                source: "whatsapp",
                thread_handle: threadTok,
                speaker: "Alex Rivera",
                text: "Hey Sam, checking on the itinerary.",
              },
              {
                kind: "screen",
                handle: epTok,
                time_span: "10:10",
                offset: "+00:00",
                app: "Cursor",
                title: "lifestream — itinerary-notes.md",
                machine: machineDir,
                active_tenths: 600,
              },
            ],
          },
        ],
        next_cursor: null,
      },
      refs: collector.refs,
      cursors: collector.cursors,
      indexRevision: "gen1:1",
    };

    const mixedPass = `${env.openAgent.id}-mixed`;
    const scope = `grant:${mixedPass}` as const;
    const ledgerEpoch = () => env.ledger.placeholders.epoch().epoch;
    const seededEntries = new Map<string, { handle: string; target_key: string }>([
      ["p1", { handle: "p1", target_key: "person:alex-rivera" }],
    ]);
    const coord = openV2Coordinator({
      writer: {
        epoch: async () => ({ epoch: ledgerEpoch(), erasing: false }),
        begin: async () => ({
          id: "call-mixed-entity",
          seq: 1,
          session: 1,
          epoch: ledgerEpoch(),
          news: undefined,
          access: { reader: mixedPass, version: 1, lines: fullAccess("none") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        end: async () => true,
        v2Access: async () => ({
          moved: true,
          access: { reader: mixedPass, version: 1, lines: fullAccess("none") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        v2LoadScope: async (s) => env.ledger.v2Handles.loadScope(s),
        v2LookupHandles: async (s, hs) => {
          const base = env.ledger.v2Handles.lookupByHandles(s, hs);
          for (const h of hs) {
            const seeded = seededEntries.get(h);
            if (seeded !== undefined && !base.entries.some((e) => e.handle === h)) {
              base.entries.push({
                scope: s,
                handle: seeded.handle,
                prefix: "p",
                target_key: seeded.target_key,
                meta: { kind: "person", entity_id: seeded.target_key, title: "Alex Rivera" },
                created_ms: NOW_MS,
              });
            }
          }
          return base;
        },
        v2LookupTargets: async (s, ts) => env.ledger.v2Handles.lookupByTargets(s, ts),
        v2CommitHandles: async (input) => env.ledger.v2Handles.commitBatch(input),
        v2Finalize: async (input) => env.ledger.v2Handles.commitBatch(input.commit),
        v2PruneHandles: async (nowMs) => env.ledger.v2Handles.prune(nowMs),
      },
      readers: {
        ask: async (): Promise<{ reply: { body: string }; epoch: number; read: null }> => {
          const payload: V2ReaderPayload = {
            kind: "draft",
            draft: mixedEntityDraft,
            telemetry: { capped: false, itemsReturned: 1 },
          };
          return { reply: { body: JSON.stringify(payload) }, epoch: ledgerEpoch(), read: null };
        },
      } as never,
      settling: { feed: { watch: async () => null } } as never,
      machine: machineDir,
      day: () => UTC,
      retrieval: () => "v2",
      clock: () => NOW_MS,
      existing: async () => [],
      heldMeta: () => ({ machine: machineDir, sites: [], present: [], refused: [], stated: {} }),
      leavesOf: async () => null,
    });

    const mixedOutcome = await coord.handleTool(
      { pass: mixedPass, agent: { name: "MixedAgent", table: scope } },
      "/v2/read",
      { ids: ["p1"] },
      { signal: new AbortController().signal },
    );
    expect(mixedOutcome.status, JSON.stringify(mixedOutcome.body)).toBe(200);
    const mixedData = mixedOutcome.body.data as unknown as V2ReadEntityData;
    const mixedEntries = mixedData.days?.[0]?.entries ?? [];
    const mixedC = mixedEntries[0]?.kind === "item" ? mixedEntries[0].thread_handle : undefined;
    const mixedW = mixedEntries[1]?.handle;
    expect(mixedC).toMatch(/^c\d+$/u);
    expect(mixedW).toMatch(/^w\d+$/u);

    const persisted = env.ledger.v2Handles.lookupByHandles(scope, [mixedC!, mixedW!]);
    expect(persisted.entries.map((e) => e.handle).sort()).toEqual([mixedC!, mixedW!].sort());
  });

  it("invokes V2PrivacySeam wayIn before reader dispatch and wayOut on complete V2Draft before handle minting", async () => {
    const env = await setupV2DoorHome();
    const machineDir = machine().dir;
    const events: string[] = [];
    let seenSpeakersInWayOut: string[] = [];
    let seenTokensInWayOut: string[] = [];

    const privacySeam: V2PrivacySeam = {
      async wayIn(ctx, tool, rawArgs) {
        events.push(`wayIn:${tool}:${ctx.level}`);
        return {
          args: { ...rawArgs, query: "flight confirmation" },
          sealed: null,
        };
      },
      async wayOut(ctx, tool, draft) {
        events.push(`wayOut:${tool}:${ctx.level}`);
        if (tool === "search") {
          const searchData = draft.data as V2SearchData;
          for (const hit of searchData.hits) {
            seenTokensInWayOut.push(hit.handle);
            if (hit.kind === "thread") {
              for (const item of hit.items) {
                if (item.speaker !== undefined) seenSpeakersInWayOut.push(item.speaker);
              }
            }
          }
          const redactedHits = searchData.hits.map((hit) =>
            hit.kind === "thread"
              ? {
                  ...hit,
                  title: "Person A",
                  items: hit.items.map((item) => ({
                    ...item,
                    ...(item.speaker === undefined ? {} : { speaker: item.speaker === "Alex Rivera" ? "Person A" : item.speaker }),
                  })),
                }
              : hit,
          );
          return {
            draft: {
              ...draft,
              data: { ...searchData, hits: redactedHits } as unknown as typeof draft.data,
            },
          };
        }
        return { draft };
      },
      async wayOutError(ctx, tool, error) {
        events.push(`wayOutError:${tool}:${ctx.level}`);
        return error;
      },
    };

    const scope = `grant:${env.namesAgent.id}` as const;
    const privacyEpoch = () => env.ledger.placeholders.epoch().epoch;
    const homeFile = new HomeFile(env.folder);
    const blobs = env.folder.blobs(join(env.home.root, "blobs"));
    const coord = openV2Coordinator({
      writer: {
        epoch: async () => ({ epoch: privacyEpoch(), erasing: false }),
        begin: async () => ({
          id: "call-privacy-seam",
          seq: 1,
          session: 1,
          epoch: privacyEpoch(),
          news: undefined,
          access: { reader: env.namesAgent.id, version: 1, lines: fullAccess("names") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        end: async () => true,
        v2Access: async () => ({
          moved: true,
          access: { reader: env.namesAgent.id, version: 1, lines: fullAccess("names") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        v2LoadScope: async (s) => env.ledger.v2Handles.loadScope(s),
        v2LookupHandles: async (s, hs) => env.ledger.v2Handles.lookupByHandles(s, hs),
        v2LookupTargets: async (s, ts) => env.ledger.v2Handles.lookupByTargets(s, ts),
        v2CommitHandles: async (input) => env.ledger.v2Handles.commitBatch(input),
        v2Finalize: async (input) => env.ledger.v2Handles.commitBatch(input.commit),
        v2PruneHandles: async (nowMs) => env.ledger.v2Handles.prune(nowMs),
      },
      readers: {
        ask: async (_route: string, opts: { computed: { ask: () => { v2: V2ReaderAsk } } }) => {
          const asked = opts.computed.ask().v2;
          const queryText = (asked.args as { query?: string } | undefined)?.query ?? "";
          events.push(`reader:${queryText}`);
          const payload = await executeV2OnReader(asked, {
            folder: env.folder,
            home: homeFile,
            blobs,
            settings: () => ({ day: UTC, unit: "metric" }) as never,
            connectors: [],
            families: [],
            machine: machineDir,
            nowMs: NOW_MS,
          });
          return { reply: { body: JSON.stringify(payload) }, epoch: privacyEpoch(), read: null };
        },
      } as never,
      settling: { feed: { watch: async () => null } } as never,
      machine: machineDir,
      day: () => UTC,
      retrieval: () => "v2",
      clock: () => NOW_MS,
      existing: async () => [],
      heldMeta: () => ({ machine: machineDir, sites: [], present: [], refused: [], stated: {} }),
      leavesOf: async () => null,
      privacyFilter: privacySeam,
    });

    const outcome = await coord.handleTool(
      { pass: env.namesAgent.id, agent: { name: "NamesAgent", table: scope } },
      "/v2/search",
      { query: "placeholder query" },
      { signal: new AbortController().signal },
    );

    expect(outcome.status, JSON.stringify(outcome.body)).toBe(200);
    expect(events).toEqual([
      "wayIn:search:names",
      "reader:flight confirmation",
      "wayOut:search:names",
    ]);
    expect(seenSpeakersInWayOut).toContain("Alex Rivera");
    expect(seenTokensInWayOut.length).toBeGreaterThan(0);
    expect(seenTokensInWayOut.every((t) => t.startsWith("\u0000v2ref:"))).toBe(true);
    expect(String(outcome.body.text)).toContain("Person A");
    expect(String(outcome.body.text)).toContain("[c1]");
    expect(String(outcome.body.text)).toContain("[i1]");
  });

  it("passes Chat shown placeholders into privacyFilter.wayIn and routes post-wayIn parse errors through privacyFilter.wayOutError", async () => {
    const env = await setupV2DoorHome();
    const machineDir = machine().dir;
    const observedShown: (readonly string[] | undefined)[] = [];
    const filteredErrors: string[] = [];

    const privacySeam: V2PrivacySeam = {
      async wayIn(ctx, _tool, rawArgs) {
        observedShown.push(ctx.shown);
        if (rawArgs.date === "[[Person 1]]") {
          return { args: { ...rawArgs, date: "Alex Rivera" }, sealed: null };
        }
        return { args: { ...rawArgs, query: "flight confirmation" }, sealed: null };
      },
      async wayOut(_ctx, _tool, draft) {
        return { draft };
      },
      async wayOutError(_ctx, _tool, error) {
        filteredErrors.push(error.message);
        return {
          ...error,
          message: error.message.replaceAll("Alex Rivera", "[[Person 1]]"),
        };
      },
    };

    const chatScope = "chat:chat-shown-01" as const;
    const privacyEpoch = () => env.ledger.placeholders.epoch().epoch;
    const coord = openV2Coordinator({
      writer: {
        epoch: async () => ({ epoch: privacyEpoch(), erasing: false }),
        begin: async () => ({
          id: "call-chat-privacy",
          seq: 1,
          session: 1,
          epoch: privacyEpoch(),
          news: undefined,
          access: { reader: "ask", version: 1, lines: fullAccess("names") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        end: async () => true,
        v2Access: async () => ({
          moved: true,
          access: { reader: "ask", version: 1, lines: fullAccess("names") as unknown as Json, covers: [], at_ms: NOW_MS },
        }),
        v2LoadScope: async (s) => env.ledger.v2Handles.loadScope(s),
        v2LookupHandles: async (s, hs) => env.ledger.v2Handles.lookupByHandles(s, hs),
        v2LookupTargets: async (s, ts) => env.ledger.v2Handles.lookupByTargets(s, ts),
        v2CommitHandles: async (input) => env.ledger.v2Handles.commitBatch(input),
        v2Finalize: async (input) => env.ledger.v2Handles.commitBatch(input.commit),
        v2PruneHandles: async (nowMs) => env.ledger.v2Handles.prune(nowMs),
      },
      readers: {
        ask: async () => {
          throw new Error("reader should not be called on parse error");
        },
      } as never,
      settling: { feed: { watch: async () => null } } as never,
      machine: machineDir,
      day: () => UTC,
      retrieval: () => "v2",
      clock: () => NOW_MS,
      existing: async () => [],
      heldMeta: () => ({ machine: machineDir, sites: [], present: [], refused: [], stated: {} }),
      leavesOf: async () => REMOTE_ROUTE.leaves,
      privacyFilter: privacySeam,
    });

    const chatReader = {
      pass: "turn-pass-1",
      agent: null,
      turn: { table: chatScope, level: "names" as const },
    };

    const wrappedErr = await coord.handleTool(
      chatReader,
      "/v2/search",
      { args: { date: "[[Person 1]]" }, to: REMOTE_ROUTE.id, shown: ["[[Person 1]]", "[[Email 1]]"] },
      { signal: new AbortController().signal },
    );
    expect(wrappedErr.status).toBe(422);
    expect(wrappedErr.body.code).toBe("INVALID_ARGUMENT");
    expect(String(wrappedErr.body.message)).not.toContain("Alex Rivera");
    expect(String(wrappedErr.body.text)).not.toContain("Alex Rivera");
    expect(observedShown).toEqual([["[[Person 1]]", "[[Email 1]]"]]);
    expect(filteredErrors).toHaveLength(1);

    const flatErr = await coord.handleTool(
      chatReader,
      "/v2/search",
      { date: "[[Person 1]]", to: REMOTE_ROUTE.id, shown: ["[[Person 2]]"] },
      { signal: new AbortController().signal },
    );
    expect(flatErr.status).toBe(422);
    expect(flatErr.body.code).toBe("INVALID_ARGUMENT");
    expect(observedShown).toEqual([["[[Person 1]]", "[[Email 1]]"], ["[[Person 2]]"]]);
    expect(filteredErrors).toHaveLength(2);
  });
});
