import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
import { openLedger, type Ledger, type NewOutbound } from "@lifestreamprotocol/model";
import { openMarks, type Detector, type NameTable, type Pictures, type PrivacySettings } from "@lifestreamprotocol/privacy";
import { beginIn, endIn, type CallBegin, type CallEnd } from "../access-ledger.js";
import { settleAccess } from "../access-move.js";
import { writeEntityDirectory, type EntityDirInput, type EntityThreadInput } from "../directory.js";
import { serveDoor } from "../door.js";
import { openHiding } from "../hiding.js";
import { HomeFile } from "../home-file.js";
import { machine } from "../machine.js";
import { MODELS_META, type ModelRoute } from "../models.js";
import { peopleFileOf } from "../people.js";
import { PEOPLE, PLACES, preparedDirOf, preparedFileOf, writePrepared } from "../prepared.js";
import { mintPrincipal, SERVER_HEADER } from "../principals.js";
import { homeRegistryModule } from "../programs.js";
import type { IndexedDay } from "../search-index.js";
import { editSettings } from "../test/folder.js";
import { cleanup, LUNA_ROUTE, makeHome } from "../test/support.js";
import { WITHHELD_TERMS } from "../way-out.js";
import { executeV2OnReader, openV2Coordinator, type V2ReaderAsk } from "./call.js";
import { IndexV2, searchV2FileOf, type BurstItemInput, type RecordEntryV2 } from "./index-db.js";
import type { DayDocumentWithSchedule } from "./read.js";
import type { V2CountData, V2ReadFullData, V2ResolveData, V2SearchData } from "./render.js";
import { aliasRows } from "../test/people-db.js";

const roots: string[] = [];
afterAll(() => cleanup(roots));

const UTC: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW_MS = Date.parse("2026-11-30T12:00:00Z");
const HOUR = 3_600_000;
const DAY_28 = "2026-11-28";

const WA_ACCOUNT = "whatsapp:+15550000001";
const WA_SOURCE = `${WA_ACCOUNT}:iphone-aa01`;
const MAIL_ACCOUNT = "gmail:person-a@example.com";
const MAIL_SOURCE = `${MAIL_ACCOUNT}:cloud`;
const PHOTO_ACCOUNT = "apple-photos:local";
const PHOTO_SOURCE = `${PHOTO_ACCOUNT}:iphone-aa01`;

const REMOTE_ROUTE: ModelRoute = LUNA_ROUTE;

const ACCOUNTS = [
  { account: WA_ACCOUNT, category: "messages" },
  { account: MAIL_ACCOUNT, category: "mail" },
  { account: PHOTO_ACCOUNT, category: "photos" },
] as const;

const OBJECT_GUARD: Guard = (content) =>
  typeof content === "object" && content !== null && !Array.isArray(content) ? [] : ["not an object"];
const GUARDS: Record<string, Guard> = {
  msg: OBJECT_GUARD,
  mail: OBJECT_GUARD,
  photo: OBJECT_GUARD,
};

const RAW_JPEG_1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x01]);
const RAW_JPEG_2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x02, 0x02]);
const BLURRED_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x99, 0x99]);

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

function makeAgentPass(root: string, name: string, level: Json): { id: string; token: string } {
  const folder = openHomeFolder(root);
  const token = `synthetic-v2p-${name}`.padEnd(43, "x");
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

async function setupPrivacyHome(opts: { readonly cannotSecondImage?: boolean } = {}) {
  const home = makeHome({ admit: { scopes: ["admit"] }, reader: { scopes: ["read"] } }, roots);
  const folder = openHomeFolder(home.root);
  const machineDir = machine().dir;

  editSettings(home.root, { "model.defaults.hiding": null });

  const tMsg1 = Date.parse("2026-11-28T10:00:00Z");
  const tMsg2 = Date.parse("2026-11-28T10:02:00Z");
  const tKim1 = Date.parse("2026-11-28T10:20:00Z");
  const tJordan1 = Date.parse("2026-11-28T10:40:00Z");
  const tMail = Date.parse("2026-11-28T11:00:00Z");
  const tPhoto = Date.parse("2026-11-28T12:15:00Z");

  const blobs = folder.blobs(join(home.root, "blobs"));
  const img1Hash = blobs.put(RAW_JPEG_1, { mediaType: "image/jpeg" });
  const img2Hash = blobs.put(RAW_JPEG_2, { mediaType: "image/jpeg" });

  const db = openHome(folder, "migrate", { clock: () => NOW_MS - 15 * 60_000 });
  db.commit((tx) => {
    tx.tables.meta.set(DAYS_MARK, "test");
    tx.tables.meta.set(MODELS_META, JSON.stringify({ routes: [REMOTE_ROUTE], runners: [], connections: {} }));
    tx.tables.sources.add({ id: WA_SOURCE, vendor: "meta", connector: "whatsapp", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: MAIL_SOURCE, vendor: "google", connector: "gmail", added_ms: NOW_MS - 24 * HOUR });
    tx.tables.sources.add({ id: PHOTO_SOURCE, vendor: "apple", connector: "apple-photos", added_ms: NOW_MS - 24 * HOUR });
  });

  landRows(db, WA_SOURCE, tMsg1, [
    { kind: "msg", key: "m-alex-1", time: { start_ms: tMsg1, precision: "ms" }, content: { text: "Hey Sam, flight launch checklist is ready with Alex Rivera." } },
    { kind: "msg", key: "m-alex-2", time: { start_ms: tMsg2, precision: "ms" }, content: { text: "Reach Alex Rivera at alex@example.com or +15550000012." } },
    { kind: "msg", key: "m-kim-1", time: { start_ms: tKim1, precision: "ms" }, content: { text: "Alex Kim sent the flight itinerary update." } },
    { kind: "msg", key: "m-jordan-1", time: { start_ms: tJordan1, precision: "ms" }, content: { text: "Jordan Lee confirmed the launch schedule with Alex Rivera (alex@example.com)." } },
  ], "del-wa-priv");

  landRows(db, MAIL_SOURCE, tMail, [
    { kind: "mail", key: "mail-priv-1", time: { start_ms: tMail, precision: "ms" }, content: { subject: "Flight launch brief", body: "Prepared by Alex Rivera (alex@example.com) and Elena SecretSurname." } },
  ], "del-mail-priv");

  landRows(db, PHOTO_SOURCE, tPhoto, [
    {
      kind: "photo",
      key: "ph-priv-1",
      time: { start_ms: tPhoto, precision: "ms" },
      content: { caption: "Team lunch with Alex Rivera." },
      blobs: [img1Hash, img2Hash],
    },
  ], "del-photo-priv");
  db.close();

  const entityEntries: EntityDirInput[] = [
    {
      entity_id: "person:self",
      type: "person",
      is_self: true,
      name: "Sam Owner",
      handles: [{ id: "phone:+15550000001", kind: "phone", value: "+15550000001" }],
      reach: { messages: [4, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tJordan1,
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
      reach: { messages: [2, DAY_28, DAY_28], mails: [1, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tMsg2,
      score: 9.0,
    },
    {
      entity_id: "person:alex-kim",
      type: "person",
      name: "Alex Kim",
      subtitle: "designer",
      handles: [
        { id: "phone:+15550000022", kind: "phone", value: "+15550000022", account: WA_ACCOUNT },
      ],
      reach: { messages: [1, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tKim1,
      score: 8.8,
    },
    {
      entity_id: "person:jordan-lee",
      type: "person",
      name: "Jordan Lee",
      subtitle: "friend",
      handles: [
        { id: "phone:+15550000033", kind: "phone", value: "+15550000033", account: WA_ACCOUNT },
      ],
      reach: { messages: [1, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tJordan1,
      score: 7.5,
    },
    {
      entity_id: "person:elena-secret",
      type: "person",
      name: "Elena SecretSurname",
      subtitle: "advisor",
      handles: [
        { id: "email:elena@example.com", kind: "email", value: "elena@example.com", account: MAIL_ACCOUNT },
      ],
      reach: { mails: [1, DAY_28, DAY_28] },
      thread_count: 0,
      last_ms: tMail,
      score: 6.0,
    },
    {
      entity_id: "thread:wa:alex-1on1",
      type: "thread",
      name: "Alex Rivera",
      subtitle: "whatsapp",
      handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012", account: WA_ACCOUNT }],
      reach: { messages: [2, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tMsg2,
      score: 8.5,
    },
    {
      entity_id: "thread:wa:kim-1on1",
      type: "thread",
      name: "Alex Kim",
      subtitle: "whatsapp",
      handles: [{ id: "phone:+15550000022", kind: "phone", value: "+15550000022", account: WA_ACCOUNT }],
      reach: { messages: [1, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tKim1,
      score: 7.5,
    },
    {
      entity_id: "thread:wa:jordan-1on1",
      type: "thread",
      name: "Jordan Lee",
      subtitle: "whatsapp",
      handles: [{ id: "phone:+15550000033", kind: "phone", value: "+15550000033", account: WA_ACCOUNT }],
      reach: { messages: [1, DAY_28, DAY_28] },
      thread_count: 1,
      last_ms: tJordan1,
      score: 7.0,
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
      msg_count: 2,
      last_ms: tMsg2,
      rank_score: 10,
    },
    {
      person_id: "person:alex-kim",
      thread_key: "wa:kim-1on1",
      kind: "messages",
      source_slug: "whatsapp",
      title: "Alex Kim",
      is_group: false,
      msg_count: 1,
      last_ms: tKim1,
      rank_score: 9,
    },
    {
      person_id: "person:jordan-lee",
      thread_key: "wa:jordan-1on1",
      kind: "messages",
      source_slug: "whatsapp",
      title: "Jordan Lee",
      is_group: false,
      msg_count: 1,
      last_ms: tJordan1,
      rank_score: 8,
    },
  ];

  const nameTable: NameTable = {
    version: "p-priv-1",
    owner: { who: "person:self", shown: "Sam Owner" },
    people: [
      { who: "person:self", is: "human", shown: "Sam Owner", names: ["Sam Owner"], accounts: ["+15550000001"] },
      { who: "person:alex-rivera", is: "human", shown: "Alex Rivera", names: ["Alex Rivera", "Alex", "Rivera"], accounts: ["+15550000012", "alex@example.com"] },
      { who: "person:alex-kim", is: "human", shown: "Alex Kim", names: ["Alex Kim", "Kim"], accounts: ["+15550000022"] },
      { who: "person:jordan-lee", is: "human", shown: "Jordan Lee", names: ["Jordan Lee", "Jordan"], accounts: ["+15550000033"] },
      { who: "person:elena-secret", is: "human", shown: "Elena SecretSurname", names: ["Elena SecretSurname", "SecretSurname"], accounts: ["elena@example.com"] },
    ],
  };

  writePrepared(folder, peopleFileOf(home.root, machineDir), PEOPLE, {
    rows: new Map([["names", new Map([["table", nameTable as unknown as JsonObject]])], ["alias", aliasRows(entityEntries)]]),
    position: "p-priv-1",
    own: (pdb) => writeEntityDirectory(pdb, entityEntries, entityThreads),
  });

  writePrepared(folder, preparedFileOf(preparedDirOf(home.root, machineDir, "places"), "places"), PLACES, {
    rows: new Map(),
    position: "pl-priv-1",
    own: (pdb) => writeEntityDirectory(pdb, [
      {
        entity_id: "place:office",
        type: "place",
        name: "Office",
        subtitle: "Seattle, WA",
        handles: [],
        reach: { stays: [2, DAY_28, DAY_28] },
        thread_count: 0,
        last_ms: tMsg2,
        score: 6,
      },
    ], []),
  });

  const indexFile = searchV2FileOf(home.root, machineDir);
  mkdirSync(join(indexFile, ".."), { recursive: true });
  IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false }).finish();
  const index = IndexV2.write(folder, indexFile, () => true, 0, { clock: UTC, meaning: false });

  const alexBurst: BurstItemInput[] = [
    {
      family: "messages",
      source: WA_SOURCE,
      threadKey: "wa:alex-1on1",
      title: "Alex Rivera",
      record: { source: WA_SOURCE, kind: "msg", key: "m-alex-1" },
      version: "v-a-1",
      start_ms: tMsg1,
      end_ms: tMsg1,
      text: "Hey Sam, flight launch checklist is ready with Alex Rivera.",
      sender: ["phone:+15550000012"],
      who: ["phone:+15550000012"],
    },
    {
      family: "messages",
      source: WA_SOURCE,
      threadKey: "wa:alex-1on1",
      title: "Alex Rivera",
      record: { source: WA_SOURCE, kind: "msg", key: "m-alex-2" },
      version: "v-a-2",
      start_ms: tMsg2,
      end_ms: tMsg2,
      text: "Reach Alex Rivera at alex@example.com or +15550000012.",
      sender: ["phone:+15550000012"],
      who: ["phone:+15550000012"],
    },
  ];
  index.putBurstItems(alexBurst, NOW_MS);
  index.putBurstItems([
    {
      family: "messages",
      source: WA_SOURCE,
      threadKey: "wa:kim-1on1",
      title: "Alex Kim",
      record: { source: WA_SOURCE, kind: "msg", key: "m-kim-1" },
      version: "v-k-1",
      start_ms: tKim1,
      end_ms: tKim1,
      text: "Alex Kim sent the flight itinerary update.",
      sender: ["phone:+15550000022"],
      who: ["phone:+15550000022"],
    },
  ], NOW_MS);
  index.putBurstItems([
    {
      family: "messages",
      source: WA_SOURCE,
      threadKey: "wa:jordan-1on1",
      title: "Jordan Lee",
      record: { source: WA_SOURCE, kind: "msg", key: "m-jordan-1" },
      version: "v-j-1",
      start_ms: tJordan1,
      end_ms: tJordan1,
      text: "Jordan Lee confirmed the launch schedule with Alex Rivera (alex@example.com).",
      sender: ["phone:+15550000033"],
      who: ["phone:+15550000033"],
    },
  ], NOW_MS);

  const standalone: RecordEntryV2[] = [
    {
      record: { source: MAIL_SOURCE, kind: "mail", key: "mail-priv-1" },
      family: "mail",
      version: "v-mail-p1",
      start_ms: tMail,
      end_ms: tMail,
      title: "Flight launch brief",
      text: "Prepared by Alex Rivera (alex@example.com) and Elena SecretSurname.",
      who: ["email:alex@example.com"],
      link: null,
    },
    {
      record: { source: PHOTO_SOURCE, kind: "photo", key: "ph-priv-1" },
      family: "photos",
      version: "v-photo-p1",
      start_ms: tPhoto,
      end_ms: tPhoto,
      title: "Team lunch with Alex Rivera",
      text: "Team lunch with Alex Rivera.",
      who: ["phone:+15550000012"],
      link: null,
    },
  ];
  index.records(standalone, [], { position: { seq: 1, statement: "s-1", reread: 0 } });

  const facts: DayFileFact[] = [
    {
      id: "msg-f1",
      family: "messages",
      of: "messages",
      time_ms: tMsg1,
      start_ms: tMsg1,
      end_ms: tMsg1,
      keys: { chat: "wa:alex-1on1", direction: "received", product: "whatsapp", searchable: "yes" },
      measures: {},
      who: [{ handle: "phone:+15550000012", role: "sender" }],
      from: { units: ["u-a1"], record: { source: WA_SOURCE, kind: "msg", key: "m-alex-1" }, instrument: WA_SOURCE },
      lines: [],
    },
    {
      id: "msg-f2",
      family: "messages",
      of: "messages",
      time_ms: tMsg2,
      start_ms: tMsg2,
      end_ms: tMsg2,
      keys: { chat: "wa:alex-1on1", direction: "received", product: "whatsapp", searchable: "yes" },
      measures: {},
      who: [{ handle: "phone:+15550000012", role: "sender" }],
      from: { units: ["u-a2"], record: { source: WA_SOURCE, kind: "msg", key: "m-alex-2" }, instrument: WA_SOURCE },
      lines: [],
    },
    {
      id: "msg-f3",
      family: "messages",
      of: "messages",
      time_ms: tKim1,
      start_ms: tKim1,
      end_ms: tKim1,
      keys: { chat: "wa:kim-1on1", direction: "received", product: "whatsapp", searchable: "yes" },
      measures: {},
      who: [{ handle: "phone:+15550000022", role: "sender" }],
      from: { units: ["u-k1"], record: { source: WA_SOURCE, kind: "msg", key: "m-kim-1" }, instrument: WA_SOURCE },
      lines: [],
    },
    {
      id: "msg-f4",
      family: "messages",
      of: "messages",
      time_ms: tJordan1,
      start_ms: tJordan1,
      end_ms: tJordan1,
      keys: { chat: "wa:jordan-1on1", direction: "received", product: "whatsapp", searchable: "yes" },
      measures: {},
      who: [{ handle: "phone:+15550000033", role: "sender" }],
      from: { units: ["u-j1"], record: { source: WA_SOURCE, kind: "msg", key: "m-jordan-1" }, instrument: WA_SOURCE },
      lines: [],
    },
  ];
  index.day(DAY_28, dayPayload(DAY_28, facts, [], "print-day28"));
  index.close();
  writeDayDoc(home.root, DAY_28, [
    {
      n: 1,
      family: "messages",
      unit: "wa:alex-1on1",
      units: ["wa:alex-1on1"],
      chat: "wa:alex-1on1",
      start_ms: tMsg1,
      end_ms: tMsg2,
      local_start: null,
      local_end: null,
      flags: [],
      text: "Alex Rivera: Reach Alex Rivera at alex@example.com or +15550000012.",
      names: [
        { start: 0, end: 11, who: "phone:+15550000012" },
        { start: 19, end: 30, who: "phone:+15550000012" },
      ],
    },
    {
      n: 2,
      family: "messages",
      unit: "wa:jordan-1on1",
      units: ["wa:jordan-1on1"],
      chat: "wa:jordan-1on1",
      start_ms: tJordan1,
      end_ms: tJordan1,
      local_start: null,
      local_end: null,
      flags: [],
      text: "Jordan Lee: The launch schedule is confirmed.",
      names: [{ start: 0, end: 10, who: "phone:+15550000033" }],
    },
  ], "print-day28");

  const namesAgent = makeAgentPass(home.root, "NamesAgent", "names");
  const allAgent = makeAgentPass(home.root, "AllAgent", "all");
  const sealedAlexPass = makeAgentPass(home.root, "SealedAlex", "all");
  const sealedExceptPass = makeAgentPass(home.root, "SealedExcept", "none");

  const ledger: Ledger = openLedger(folder, { mode: "write" });
  onTestFinished(() => ledger.close());
  expect(settleAccess({ folder, access: ledger.access, existing: () => ACCOUNTS, now_ms: NOW_MS }).moved).toBe(true);

  const pictures: Pictures = {
    async read(blob) {
      if (opts.cannotSecondImage && blob === img2Hash) return { cannot: "cannot inspect second image" };
      return { lines: [], faces: [] };
    },
    async make(draft) {
      if (opts.cannotSecondImage && draft.blob === img2Hash) return { cannot: "cannot blur second image" };
      return {
        jpeg: new Uint8Array(BLURRED_JPEG),
        recipe: { blob: draft.blob, filled: draft.filled, covered: [], written: [], engine: "fake" },
      };
    },
  };

  const door = await serveDoor(
    home.root,
    { port: 0, max_bundle_bytes: 1 << 30 },
    {
      registry: homeRegistryModule(),
      clock: () => NOW_MS,
      hiding: { pictures },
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
  ): Promise<{ status: number; body: JsonObject }> => {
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
    return { status: response.status, body: await response.json() as JsonObject };
  };

  return {
    home,
    folder,
    machineDir,
    ledger,
    nameTable,
    pictures,
    namesAgent,
    allAgent,
    sealedAlexPass,
    sealedExceptPass,
    img1Hash,
    img2Hash,
    callV2,
  };
}

describe("Retrieval v2 two-sided privacy filter", () => {
  it("1-3: serves /v2/catalog cleanly, hides names/emails/phones across all tools without token corruption, and round-trips [[Person N]] placeholders", async () => {
    const env = await setupPrivacyHome({ cannotSecondImage: true });

    for (const token of [env.namesAgent.token, env.allAgent.token]) {
      const cat = await env.callV2(token, "GET", "/v2/catalog");
      expect(cat.status, JSON.stringify(cat.body)).toBe(200);
      expect(cat.body.ok).toBe(true);
      const catText = String(cat.body.text);
      expect(catText).toContain("whatsapp");
      expect(catText).toContain("gmail");
      expect(catText).not.toContain("person-a@example.com");
      expect(catText).not.toContain("+15550000001");
      expect(catText).not.toContain("Alex Rivera");
    }

    const token = env.allAgent.token;

    const searched = await env.callV2(token, "POST", "/v2/search", { query: "flight" });
    expect(searched.status, JSON.stringify(searched.body)).toBe(200);
    const searchText = String(searched.body.text);
    const searchJson = JSON.stringify(searched.body);
    expect(searchJson).not.toContain("\u0000");
    expect(searchJson).not.toContain("Alex Rivera");
    expect(searchJson).not.toContain("Alex Kim");
    expect(searchJson).not.toContain("alex@example.com");
    expect(searchJson).not.toContain("+15550000012");
    expect(searchJson).not.toContain("SecretSurname");
    expect(searchText).toMatch(/\[c\d+\]/u);
    expect(searchText).toMatch(/\[i\d+\]/u);

    const searchData = searched.body.data as unknown as V2SearchData;
    const threadHit = searchData.hits.find(
      (h) => h.kind === "thread" && h.items.some((item) => item.text.replace(/[«»]/gu, "").includes("checklist")),
    );
    expect(threadHit).toBeDefined();
    if (threadHit === undefined || threadHit.kind !== "thread") throw new Error("expected thread hit");
    expect(threadHit.title).toMatch(/^\[\[Person \d+\]\]$/u);
    expect(threadHit.items.some((item) => item.text.includes("«flight»"))).toBe(true);
    const alexPlaceholder = threadHit.title;

    const cited = searched.body.cited as { handle: string; title?: string }[];
    expect(cited.length).toBeGreaterThan(0);
    expect(JSON.stringify(cited)).not.toContain("Alex Rivera");
    expect(cited.some((c) => c.title === alexPlaceholder)).toBe(true);

    const resolvedByPlaceholder = await env.callV2(token, "POST", "/v2/resolve", { queries: [alexPlaceholder] });
    expect(resolvedByPlaceholder.status, JSON.stringify(resolvedByPlaceholder.body)).toBe(200);
    const resData = resolvedByPlaceholder.body.data as unknown as V2ResolveData;
    const resText = String(resolvedByPlaceholder.body.text);
    expect(resText).not.toContain("Alex Rivera");
    expect(resText).not.toContain("alex@example.com");
    expect(resText).not.toContain("+15550000012");
    expect(resText).toContain(alexPlaceholder);
    expect(resText).toMatch(/\[\[Email \d+\]\]/u);
    expect(resText).toMatch(/\[\[Phone \d+\]\]/u);
    expect(resData.sections[0]?.matches.some((m) => m.type === "person" && m.name === alexPlaceholder)).toBe(true);
    const resCited = resolvedByPlaceholder.body.cited as { handle: string; title?: string }[];
    expect(resCited.some((c) => c.handle.startsWith("p") && c.title === alexPlaceholder)).toBe(true);

    const searchByPerson = await env.callV2(token, "POST", "/v2/search", { people: [alexPlaceholder] });
    expect(searchByPerson.status, JSON.stringify(searchByPerson.body)).toBe(200);
    expect((searchByPerson.body.data as unknown as V2SearchData).hits.length).toBeGreaterThan(0);
    expect(JSON.stringify(searchByPerson.body)).not.toContain("Alex Rivera");

    const searchByQueryPlaceholder = await env.callV2(token, "POST", "/v2/search", { query: alexPlaceholder });
    expect(searchByQueryPlaceholder.status, JSON.stringify(searchByQueryPlaceholder.body)).toBe(200);
    expect((searchByQueryPlaceholder.body.data as unknown as V2SearchData).hits.length).toBeGreaterThan(0);
    expect(String(searchByQueryPlaceholder.body.text)).toContain(alexPlaceholder);
    expect(JSON.stringify(searchByQueryPlaceholder.body)).not.toContain("Alex Rivera");

    const counted = await env.callV2(token, "POST", "/v2/count", {
      collection: "messages",
      group_by: ["person"],
      people: [alexPlaceholder],
    });
    expect(counted.status, JSON.stringify(counted.body)).toBe(200);
    const countData = counted.body.data as unknown as V2CountData;
    expect(countData.matched_total).toBe(2);
    expect(String(counted.body.text)).toContain("[g0]");
    expect(String(counted.body.text)).toContain(alexPlaceholder);
    expect(JSON.stringify(counted.body)).not.toContain("Alex Rivera");
    expect(JSON.stringify(counted.body)).not.toContain("\u0000");

    const readDay = await env.callV2(token, "POST", "/v2/read", {
      date: DAY_28,
      people: [alexPlaceholder],
    });
    expect(readDay.status, JSON.stringify(readDay.body)).toBe(200);
    expect(String(readDay.body.text)).toContain(alexPlaceholder);
    expect(JSON.stringify(readDay.body)).not.toContain("Alex Rivera");
    expect(JSON.stringify(readDay.body)).not.toContain("alex@example.com");

    const photoSearch = await env.callV2(token, "POST", "/v2/search", { query: "lunch" });
    expect(photoSearch.status, JSON.stringify(photoSearch.body)).toBe(200);
    const photoHandle = (photoSearch.body.data as unknown as V2SearchData).hits.find((h) => h.kind === "item")?.handle;
    expect(photoHandle).toBeDefined();

    const photoRead = await env.callV2(token, "POST", "/v2/read", { ids: [photoHandle!], view: "full" });
    expect(photoRead.status, JSON.stringify(photoRead.body)).toBe(200);
    const images = photoRead.body.images as { handle: string; media_type: string; data: string }[];
    expect(images).toHaveLength(1);
    expect(images[0]?.media_type).toBe("image/jpeg");
    expect(Buffer.from(images[0]!.data, "base64").equals(BLURRED_JPEG)).toBe(true);
    const fullData = photoRead.body.data as unknown as V2ReadFullData;
    expect(fullData.records[0]?.images_attached).toBe(1);
    expect(JSON.stringify(photoRead.body)).not.toContain("Alex Rivera");
  });

  it("4-6: refuses unshown-word probes, allows shown words, surfaces not_searched on partial OR, rejects forged placeholders, handles count.where and cursor continuation, and hides AMBIGUOUS_ENTITY candidates", async () => {
    const env = await setupPrivacyHome();
    env.ledger.placeholders.keepLevel("chat:chat-priv-probe", "all", false);

    const withheld = await env.callV2(env.allAgent.token, "POST", "/v2/search", { query: "SecretSurname" });
    expect(withheld.status, JSON.stringify(withheld.body)).toBe(422);
    expect(withheld.body.ok).toBe(false);
    expect(withheld.body.code).toBe("INVALID_ARGUMENT");
    expect(withheld.body.message).toBe(WITHHELD_TERMS);

    const namesPhoneWithheld = await env.callV2(env.namesAgent.token, "POST", "/v2/search", { query: "+15550000012" });
    expect(namesPhoneWithheld.status, JSON.stringify(namesPhoneWithheld.body)).toBe(422);
    expect(namesPhoneWithheld.body.ok).toBe(false);
    expect(namesPhoneWithheld.body.code).toBe("INVALID_ARGUMENT");
    expect(namesPhoneWithheld.body.message).toBe(WITHHELD_TERMS);

    const partialOr = await env.callV2(env.allAgent.token, "POST", "/v2/search", { query: "flight OR SecretSurname" });
    expect(partialOr.status, JSON.stringify(partialOr.body)).toBe(200);
    const partialData = partialOr.body.data as unknown as V2SearchData & { not_searched?: string[] };
    expect(partialData.hits.length).toBeGreaterThan(0);
    expect(partialData.not_searched).toEqual(["SecretSurname"]);
    expect(JSON.stringify(partialOr.body)).not.toContain("Alex Rivera");

    const withShown = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { args: { query: "SecretSurname" }, to: REMOTE_ROUTE.id, shown: ["SecretSurname"] },
      { "lifestream-chat": "chat-priv-probe" },
    );
    expect(withShown.status, JSON.stringify(withShown.body)).toBe(200);
    expect((withShown.body.data as unknown as V2SearchData).hits.length).toBeGreaterThan(0);

    const page1 = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { args: { query: "flight", limit: 1 }, to: REMOTE_ROUTE.id, shown: [] },
      { "lifestream-chat": "chat-priv-probe" },
    );
    expect(page1.status, JSON.stringify(page1.body)).toBe(200);
    const page1Data = page1.body.data as unknown as V2SearchData;
    expect(typeof page1Data.next_cursor).toBe("string");

    const page2 = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { args: { query: "flight", cursor: page1Data.next_cursor, limit: 1 }, to: REMOTE_ROUTE.id, shown: ["flight", "checklist", "itinerary"] },
      { "lifestream-chat": "chat-priv-probe" },
    );
    expect(page2.status, JSON.stringify(page2.body)).toBe(200);
    const page2Data = page2.body.data as unknown as V2SearchData;
    expect(page2Data.query).toBe("flight");
    expect(JSON.stringify(page2.body)).not.toContain("qxzvjwkh");

    const whereWithheld = await env.callV2(env.allAgent.token, "POST", "/v2/count", {
      collection: "messages",
      where: { chat: "=SecretSurname" },
    });
    expect(whereWithheld.status, JSON.stringify(whereWithheld.body)).toBe(422);
    expect(whereWithheld.body.code).toBe("INVALID_ARGUMENT");
    expect(whereWithheld.body.message).toBe(WITHHELD_TERMS);

    const whereExact = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/count",
      { args: { collection: "messages", where: { chat: "=wa:alex-1on1" } }, to: REMOTE_ROUTE.id, shown: ["wa:alex-1on1"] },
      { "lifestream-chat": "chat-priv-probe" },
    );
    expect(whereExact.status, JSON.stringify(whereExact.body)).toBe(200);
    expect((whereExact.body.data as unknown as V2CountData).matched_total).toBe(2);

    const wherePrefix = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/count",
      { args: { collection: "messages", where: { chat: "wa:alex*" } }, to: REMOTE_ROUTE.id, shown: ["wa", "alex"] },
      { "lifestream-chat": "chat-priv-probe" },
    );
    expect(wherePrefix.status, JSON.stringify(wherePrefix.body)).toBe(200);
    expect((wherePrefix.body.data as unknown as V2CountData).matched_total).toBe(2);

    const forged = await env.callV2(env.allAgent.token, "POST", "/v2/search", { people: ["[[Person 999]]"] });
    expect(forged.status, JSON.stringify(forged.body)).toBe(422);
    expect(forged.body.ok).toBe(false);
    expect(forged.body.code).toBe("INVALID_ARGUMENT");
    expect(String(forged.body.message)).toContain("[[Person 999]]");
    expect(String(forged.body.message)).not.toContain("Alex Rivera");

    const ambiguous = await env.callV2(
      env.home.tokens.reader!,
      "POST",
      "/v2/search",
      { args: { people: ["Alex"] }, to: REMOTE_ROUTE.id, shown: ["Alex"] },
      { "lifestream-chat": "chat-priv-probe" },
    );
    expect(ambiguous.status, JSON.stringify(ambiguous.body)).toBe(422);
    expect(ambiguous.body.ok).toBe(false);
    expect(ambiguous.body.code).toBe("AMBIGUOUS_ENTITY");
    const candidates = ambiguous.body.candidates as { handle: string; name: string }[];
    expect(candidates.length).toBeGreaterThanOrEqual(2);
    expect(candidates.every((c) => /^p\d+$/u.test(c.handle))).toBe(true);
    expect(candidates.every((c) => /^\[\[Person \d+\]\]$/u.test(c.name))).toBe(true);
    expect(new Set(candidates.map((c) => c.name)).size).toBe(candidates.length);
    const ambText = JSON.stringify(ambiguous.body);
    expect(ambText).not.toContain("Alex Rivera");
    expect(ambText).not.toContain("Alex Kim");
  });

  it("7-8: enforces reader.sealed (people and except modes) pre-aggregation, blocks probing sealed placeholders, and writes one accurate outbound audit row per call", async () => {
    const env = await setupPrivacyHome();
    const homeFile = new HomeFile(env.folder);
    const blobs = env.folder.blobs(join(env.home.root, "blobs"));
    const privacySettings: PrivacySettings = {
      level: "all",
      chat: "names",
      links: "tokens",
      always: [],
      never: [],
    };
    const detector: Detector = {
      state: () => ({ state: "off" }),
      find: async (passages) => ({ model: { id: "off", file: "", decode: "" }, marks: passages.map(() => []) }),
    };
    const marks = openMarks(env.folder, join(env.home.root, "marks.db"));
    onTestFinished(() => marks.close());

    const writer = {
      epoch: async () => env.ledger.placeholders.epoch(),
      level: (async (table: string, fallback: "none" | "names" | "all" | null) =>
        fallback === null ? env.ledger.placeholders.keptLevel(table) : env.ledger.placeholders.keepLevel(table, fallback, true)) as {
          (scope: string, start: "none" | "names" | "all", pick?: "none" | "names" | "all"): Promise<"none" | "names" | "all">;
          (scope: string, start: null): Promise<"none" | "names" | "all" | null>;
        },
      part: async (scope: string, wanted: Parameters<Ledger["placeholders"]["part"]>[1]) => env.ledger.placeholders.part(scope, wanted),
      save: async (
        part: Parameters<Ledger["placeholders"]["save"]>[0],
        table: Parameters<Ledger["placeholders"]["save"]>[1],
        outbound?: NewOutbound,
      ) => env.ledger.placeholders.save(part, table, outbound),
      outbound: async (row: NewOutbound) => env.ledger.outbound.write(row),
      list: async (filter: Parameters<Ledger["outbound"]["list"]>[0]) => env.ledger.outbound.list(filter),
      begin: async (input: CallBegin) => {
        const begun = beginIn(env.ledger, input);
        if ("moved" in begun) throw new Error("expected moved ledger");
        return begun;
      },
      end: async (input: CallEnd) => endIn(env.ledger, input),
      person: async () => ({ access: undefined }) as never,
      v2Access: async (reader: string) => ({ moved: true as const, access: env.ledger.access.get(reader) }),
      v2LoadScope: async (scope: string) => env.ledger.v2Handles.loadScope(scope),
      v2LookupHandles: async (scope: string, handles: readonly string[]) => env.ledger.v2Handles.lookupByHandles(scope, handles),
      v2LookupTargets: async (scope: string, targets: readonly string[]) => env.ledger.v2Handles.lookupByTargets(scope, targets),
      v2CommitHandles: async (input: Parameters<Ledger["v2Handles"]["commitBatch"]>[0]) => env.ledger.v2Handles.commitBatch(input),
      v2Finalize: async (input: {
        commit: Parameters<Ledger["v2Handles"]["commitBatch"]>[0];
        placeholders?: {
          readonly read: Parameters<Ledger["placeholders"]["save"]>[0];
          readonly answered: Parameters<Ledger["placeholders"]["save"]>[1];
        };
        outbound?: NewOutbound;
        end?: CallEnd;
      }) => env.ledger.together(() => {
        if (input.placeholders !== undefined) {
          const saved = env.ledger.placeholders.save(input.placeholders.read, input.placeholders.answered);
          if ("erased" in saved) return { erasing: true as const };
          if ("dropped" in saved) return { dropped: true as const };
        }
        const res = env.ledger.v2Handles.commitBatch(input.commit);
        if ("committed" in res) {
          if (input.outbound !== undefined) env.ledger.outbound.write(input.outbound);
          if (input.end !== undefined) endIn(env.ledger, input.end);
        }
        return res;
      }),
      v2PruneHandles: async (nowMs: number) => env.ledger.v2Handles.prune(nowMs),
    };

    const hiding = openHiding({
      settings: () => privacySettings,
      names: async (known) => (known === env.nameTable.version ? "same" : env.nameTable),
      detector,
      chosen: () => null,
      hidingFile: () => null,
      pictures: env.pictures,
      marks,
      writer,
      existing: async () => [],
      progress: () => null,
      day: () => UTC,
      clock: () => NOW_MS,
      leavesOf: async () => REMOTE_ROUTE.leaves,
      log: () => undefined,
    });

    const coord = openV2Coordinator({
      writer,
      readers: {
        ask: async (_route: string, opts: { computed: { ask: () => { v2: V2ReaderAsk } } }) => {
          const asked = opts.computed.ask().v2;
          const payload = await executeV2OnReader(asked, {
            folder: env.folder,
            home: homeFile,
            blobs,
            settings: () => ({ day: UTC, unit: "metric" }) as never,
            connectors: [],
            families: [],
            machine: env.machineDir,
            nowMs: NOW_MS,
          });
          return { reply: { body: JSON.stringify(payload) }, epoch: env.ledger.placeholders.epoch().epoch, read: null };
        },
      } as never,
      settling: { feed: { watch: async () => null } } as never,
      machine: env.machineDir,
      day: () => UTC,
      retrieval: () => "v2",
      clock: () => NOW_MS,
      existing: async () => [],
      heldMeta: () => ({ machine: env.machineDir, sites: [], present: [], refused: [], stated: {} }),
      leavesOf: async () => REMOTE_ROUTE.leaves,
      privacyFilter: hiding.v2,
    });

    const { sealedAlexPass, sealedExceptPass } = env;

    const sealedAlexReader = {
      pass: sealedAlexPass.id,
      agent: { name: "SealedAlex", table: `grant:${sealedAlexPass.id}` as const },
      sealed: { people: new Set(["person:alex-rivera"]), handles: [] },
    };

    const sealedCat = await coord.handleCatalog(sealedAlexReader, { signal: new AbortController().signal });
    expect(sealedCat.status, JSON.stringify(sealedCat.body)).toBe(200);

    const sealedCount = await coord.handleTool(
      sealedAlexReader,
      "/v2/count",
      { collection: "messages", group_by: ["person"] },
      { signal: new AbortController().signal },
    );
    expect(sealedCount.status, JSON.stringify(sealedCount.body)).toBe(200);
    const sealedCountData = sealedCount.body.data as unknown as V2CountData;
    expect(sealedCountData.matched_total).toBe(2);
    expect(JSON.stringify(sealedCount.body)).not.toContain("Alex Rivera");

    const sealedSearch = await coord.handleTool(
      sealedAlexReader,
      "/v2/search",
      { query: "flight" },
      { signal: new AbortController().signal },
    );
    expect(sealedSearch.status, JSON.stringify(sealedSearch.body)).toBe(200);
    const sealedSearchText = String(sealedSearch.body.text);
    expect(sealedSearchText).not.toContain("Alex Rivera");
    expect(sealedSearchText).not.toContain("checklist");

    const part = env.ledger.placeholders.part(sealedAlexReader.agent.table, { who: new Set(), keys: new Set(), placeholders: new Set(), words: new Set() });
    const seededTable = {
      ...part.table,
      entries: [
        ...part.table.entries,
        { placeholder: "[[Person 77]]", type: "person" as const, detail: "Alex Rivera", who: "person:alex-rivera", used: 1 },
      ],
    };
    const savedSeed = env.ledger.placeholders.save(part, seededTable);
    expect("saved" in savedSeed).toBe(true);

    const probeSealedPlaceholder = await coord.handleTool(
      sealedAlexReader,
      "/v2/search",
      { query: "[[Person 77]]" },
      { signal: new AbortController().signal },
    );
    expect(probeSealedPlaceholder.status, JSON.stringify(probeSealedPlaceholder.body)).toBe(200);
    expect((probeSealedPlaceholder.body.data as unknown as V2SearchData).hits).toHaveLength(0);

    const resolveSealedPlaceholder = await coord.handleTool(
      sealedAlexReader,
      "/v2/resolve",
      { queries: ["[[Person 77]]", "schedule"] },
      { signal: new AbortController().signal },
    );
    expect(resolveSealedPlaceholder.status, JSON.stringify(resolveSealedPlaceholder.body)).toBe(200);
    const withheldSections = (resolveSealedPlaceholder.body.data as unknown as V2ResolveData).sections;
    expect(withheldSections.map((section) => [section.label, section.withheld === true])).toEqual([["[[Person 77]]", true], ["schedule", false]]);
    expect(String(resolveSealedPlaceholder.body.text)).toContain('### "[[Person 77]]" (withheld for privacy: not searched)');
    expect(String(resolveSealedPlaceholder.body.text)).not.toContain('### "[[Person 77]]" (0 matches)');

    const exceptReader = {
      pass: sealedExceptPass.id,
      agent: { name: "SealedExcept", table: `grant:${sealedExceptPass.id}` as const },
      sealed: { except: new Set(["person:jordan-lee"]) },
    };

    const exceptCount = await coord.handleTool(
      exceptReader,
      "/v2/count",
      { collection: "messages" },
      { signal: new AbortController().signal },
    );
    expect(exceptCount.status, JSON.stringify(exceptCount.body)).toBe(200);
    expect((exceptCount.body.data as unknown as V2CountData).matched_total).toBe(1);

    const exceptResolve = await coord.handleTool(
      exceptReader,
      "/v2/resolve",
      { queries: ["Alex", "Jordan"] },
      { signal: new AbortController().signal },
    );
    expect(exceptResolve.status, JSON.stringify(exceptResolve.body)).toBe(200);
    const exceptResolveData = exceptResolve.body.data as unknown as V2ResolveData;
    expect(exceptResolveData.sections[0]?.matches).toHaveLength(0);
    expect(exceptResolveData.sections[1]?.matches.some((m) => m.type === "person" && m.name === "Jordan Lee")).toBe(true);

    const exceptRead = await coord.handleTool(
      exceptReader,
      "/v2/read",
      { date: DAY_28 },
      { signal: new AbortController().signal },
    );
    expect(exceptRead.status, JSON.stringify(exceptRead.body)).toBe(200);
    expect(String(exceptRead.body.text)).toContain("Jordan Lee");
    expect(String(exceptRead.body.text)).not.toContain("Alex Rivera");
    expect(String(exceptRead.body.text)).not.toContain("alex@example.com");
    expect(String(exceptRead.body.text)).not.toContain("Alex Kim");

    const exceptSearchAllowed = await coord.handleTool(
      exceptReader,
      "/v2/search",
      { query: "schedule" },
      { signal: new AbortController().signal },
    );
    expect(exceptSearchAllowed.status, JSON.stringify(exceptSearchAllowed.body)).toBe(200);
    expect((exceptSearchAllowed.body.data as unknown as V2SearchData).hits.length).toBeGreaterThan(0);
    expect(String(exceptSearchAllowed.body.text)).toContain("Jordan Lee");
    expect(String(exceptSearchAllowed.body.text)).not.toContain("Alex Rivera");
    expect(String(exceptSearchAllowed.body.text)).not.toContain("alex@example.com");

    const exceptSearchSealed = await coord.handleTool(
      exceptReader,
      "/v2/search",
      { query: "Alex Rivera" },
      { signal: new AbortController().signal },
    );
    expect(exceptSearchSealed.status, JSON.stringify(exceptSearchSealed.body)).toBe(200);
    expect((exceptSearchSealed.body.data as unknown as V2SearchData).hits).toHaveLength(0);

    const listed = await writer.list({ from: "2026-11-30", to: "2026-11-30", receiver: "SealedAlex", day: UTC });
    const outboundRows = [...listed.rows].sort((a, b) => a.seq - b.seq);
    expect(outboundRows.map((row) => row.tool)).toEqual(["count", "search", "search", "resolve"]);
    expect(outboundRows[0]?.tool).toBe("count");
    expect(outboundRows[0]?.level).toBe("all");
    expect(outboundRows[0]!.chars).toBeGreaterThan(0);
    expect(outboundRows[0]!.counts.person ?? 0).toBeGreaterThan(0);

    const searchOutbound = outboundRows[1]!;
    expect(searchOutbound.tool).toBe("search");
    expect(searchOutbound.chars).toBeGreaterThan(0);
    expect(searchOutbound.pictures).toBe(0);
    expect(searchOutbound.refs).toBeGreaterThan(0);
  });
});
