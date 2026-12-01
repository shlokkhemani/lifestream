import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openHomeFolder, type DaySettings, type JsonObject, type RecordRef } from "@lifestreamprotocol/core";
import { openLedger, type Ledger } from "@lifestreamprotocol/model";
import { readRef } from "../refs.js";
import type { TimeWindow } from "./contract.js";
import {
  DraftCollector,
  stripNullBytes,
  substituteDraftTokens,
  type SerializedReadImage,
  type V2Draft,
} from "./draft.js";
import {
  encodeGroupRowRef,
  V2CursorBook,
  V2HandleBook,
  type V2HandleAllocator,
  type V2HandlesBackend,
} from "./handles.js";
import { buildCategoryMap, mintDraft } from "./mint.js";
import { toReadDraft } from "./reader.js";
import type { ReadItemEntry, ReadResult } from "./read.js";
import type { V2CountData, V2ReadEntityData, V2ReadItemsData, V2SearchData } from "./render.js";

const dir = mkdtempSync(join(tmpdir(), "home-v2-mint-"));
let seq = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const UTC: DaySettings = { zone: "UTC", day_start_hour: 0 };
const NOW_MS = Date.parse("2026-11-30T12:00:00Z");

function freshLedger(): Ledger {
  const root = join(dir, `home-${seq++}`);
  mkdirSync(root, { recursive: true });
  return openLedger(openHomeFolder(root), { mode: "migrate" });
}

function makeBook(ledger: Ledger): V2HandleBook {
  const backend: V2HandlesBackend = {
    loadScope: (scope) => ledger.v2Handles.loadScope(scope),
    lookupByHandles: (scope, handles) => ledger.v2Handles.lookupByHandles(scope, handles),
    lookupByTargets: (scope, targetKeys) => ledger.v2Handles.lookupByTargets(scope, targetKeys),
    commitBatch: (input) => ledger.v2Handles.commitBatch(input),
  };
  return new V2HandleBook(backend);
}

describe("V2Draft and mintDraft", () => {
  it("prepares all 6 ref kinds in one pass including thread and episode handles inside entity recent_items", async () => {
    const ledger = freshLedger();
    try {
      const book = makeBook(ledger);
      const cursorBook = new V2CursorBook({ startAt: 100 });
      const scope = "grant:mint-all-6";

      const seedSession = await book.openSession(scope);
      const seedAlloc = seedSession.stageAllocator();
      await seedAlloc.prepareTargets(["person:alex-rivera", "thread:wa:alex-1on1", "episode:42"]);
      const pAlex = seedAlloc.assign({
        prefix: "p",
        target_key: "person:alex-rivera",
        meta: { kind: "person", entity_id: "person:alex-rivera", title: "Alex Rivera" },
      });
      const cThread = seedAlloc.assign({
        prefix: "c",
        target_key: "thread:wa:alex-1on1",
        meta: {
          kind: "thread",
          thread_key: "wa:alex-1on1",
          title: "Alex Rivera",
          family: "messages",
          source: "whatsapp:+15550000001:iphone-aa01",
        },
      });
      const wEpisode = seedAlloc.assign({
        prefix: "w",
        target_key: "episode:42",
        meta: {
          kind: "episode",
          episode_id: "42",
          machine: "macbook-pro-0001",
          day: "2026-11-28",
          app: "Cursor",
          title: "Cursor architecture.ts",
          start_ms: Date.parse("2026-11-28T10:05:00Z"),
          end_ms: Date.parse("2026-11-28T10:15:00Z"),
        },
      });
      expect([pAlex, cThread, wEpisode]).toEqual(["p1", "c1", "w1"]);
      const seedCommit = await seedAlloc.commit(NOW_MS);
      expect("committed" in seedCommit).toBe(true);

      book.clear();

      const msgRecord: RecordRef = { source: "whatsapp:+15550000001:iphone-aa01", kind: "msg", key: "m-1" };
      const readRes: ReadResult = {
        view: "summary",
        targetKind: "ids",
        entities: [
          {
            kind: "person",
            handle: "p1",
            entityId: "person:alex-rivera",
            name: "Alex Rivera",
            subtitle: "colleague",
            handles: [{ kind: "phone", value: "+15550000012" }],
            reach: { messages: [3, "2026-11-28", "2026-11-28"] },
            threads: [],
            recentItems: [
              {
                family: "messages",
                source: "whatsapp:+15550000001:iphone-aa01",
                sourceSlug: "whatsapp",
                day: "2026-11-28",
                startMs: Date.parse("2026-11-28T10:00:00Z"),
                endMs: Date.parse("2026-11-28T10:00:00Z"),
                dateOnly: false,
                localOffset: "+00:00",
                threadKey: "wa:alex-1on1",
                threadTitle: "Alex Rivera",
                sender: "Alex Rivera",
                text: "See you at the terminal gate.",
                record: msgRecord,
              },
              {
                family: "screen",
                source: "mac-screen:macbook-pro-0001",
                sourceSlug: "Cursor",
                day: "2026-11-28",
                startMs: Date.parse("2026-11-28T10:05:00Z"),
                endMs: Date.parse("2026-11-28T10:15:00Z"),
                dateOnly: false,
                localOffset: "+00:00",
                episodeId: 42,
                screen: { app: "Cursor", name: "architecture.ts", machine: "macbook-pro-0001", activeTenths: 6_000 },
                text: "Cursor \"architecture.ts\"",
              },
            ],
          },
        ],
        images: [],
        omittedImages: 0,
        outsideAccess: false,
      };

      const draft = toReadDraft({
        req: {
          target: { kind: "ids", ids: ["p1"] },
          view: "summary",
          view_explicit: false,
          people_mode: "any",
          order: "chronological",
          max_chars: 12_000,
          max_images: 0,
          include_history: false,
        },
        res: readRes,
        hydratedImages: [],
        clock: UTC,
        nowMs: NOW_MS,
        defaultMachine: "macbook-pro-0001",
        resolvedHandles: new Map(),
        threadInfo: () => ({ source: "whatsapp:+15550000001:iphone-aa01", family: "messages", isGroup: false }),
        episodeMachine: (id) => (id === 42 ? "macbook-pro-0001" : undefined),
        indexRevision: "gen1:1",
      });

      const preparedLists: string[][] = [];
      const session = await book.openSession(scope);
      const rawAlloc = session.stageAllocator();
      const spyingAlloc: V2HandleAllocator = {
        async prepareTargets(targetKeys, opts) {
          preparedLists.push([...targetKeys]);
          await rawAlloc.prepareTargets(targetKeys, opts);
        },
        assign: (candidate) => rawAlloc.assign(candidate),
        commit: (nowMs, fin) => rawAlloc.commit(nowMs, fin),
      };

      const minted = await mintDraft({
        draft,
        scope,
        epoch: session.readEpoch,
        rawFilter: { ids: ["p1"] },
        allocator: spyingAlloc,
        cursorBook,
        categoryMap: buildCategoryMap([{ account: "whatsapp:+15550000001", category: "messages" }]),
        clock: UTC,
        nowMs: NOW_MS + 1000,
      });

      expect(preparedLists).toHaveLength(1);
      expect(preparedLists[0]).toContain("thread:wa:alex-1on1");
      expect(preparedLists[0]).toContain("episode:42");
      expect(preparedLists[0]).toContain(`record:${msgRecord.source}\0${msgRecord.kind}\0${msgRecord.key}`);

      const entityData = minted.wire.data as V2ReadEntityData;
      const entries = entityData.days?.[0]?.entries ?? [];
      expect(entries).toHaveLength(2);
      const msgEntry = entries.find((e) => e.kind === "item");
      const screenEntry = entries.find((e) => e.kind === "screen");
      expect(msgEntry?.kind === "item" ? msgEntry.thread_handle : undefined).toBe("c1");
      expect(screenEntry?.handle).toBe("w1");
      expect(minted.wire.text).toContain("[c1]");
      expect(minted.wire.text).toContain("[w1]");

      const committed = await spyingAlloc.commit(NOW_MS + 1000);
      expect("committed" in committed && committed.remapped.size).toBe(0);
    } finally {
      ledger.close();
    }
  });

  it("assigns g0 on first count total and g1 on subsequent count after g0 is used", async () => {
    const ledger = freshLedger();
    try {
      const book = makeBook(ledger);
      const cursorBook = new V2CursorBook({ startAt: 200 });
      const scope = "grant:mint-g0";

      const buildCountDraft = (collection: "payments" | "workouts", value: string): V2Draft<V2CountData> => {
        const collector = new DraftCollector();
        const rowRef = encodeGroupRowRef({ collection, scope: value });
        const tok = collector.ref({
          kind: "group",
          rowRef,
          title: `${collection} total`,
          collection,
          preferZero: true,
        });
        return {
          tool: "count",
          data: {
            collection,
            op_spec: "count",
            scope_label: "all time",
            matched_total: 3,
            totals: [{ value, facts: 3, handle: tok }],
            next_cursor: null,
          },
          refs: collector.refs,
          cursors: collector.cursors,
          indexRevision: "gen1:1",
        };
      };

      const s1 = await book.openSession(scope);
      const a1 = s1.stageAllocator();
      const first = await mintDraft({
        draft: buildCountDraft("payments", "3"),
        scope,
        epoch: s1.readEpoch,
        rawFilter: { collection: "payments" },
        allocator: a1,
        cursorBook,
        categoryMap: new Map(),
        clock: UTC,
        nowMs: NOW_MS,
      });
      expect(first.wire.data.totals?.[0]?.handle).toBe("g0");
      expect(first.wire.text).toContain("[g0]");
      const c1 = await a1.commit(NOW_MS);
      expect("committed" in c1).toBe(true);

      book.clear();

      const s2 = await book.openSession(scope);
      const a2 = s2.stageAllocator();
      const second = await mintDraft({
        draft: buildCountDraft("workouts", "5"),
        scope,
        epoch: s2.readEpoch,
        rawFilter: { collection: "workouts" },
        allocator: a2,
        cursorBook,
        categoryMap: new Map(),
        clock: UTC,
        nowMs: NOW_MS + 1000,
      });
      expect(second.wire.data.totals?.[0]?.handle).toBe("g1");
      expect(second.wire.text).toContain("[g1]");
      const c2 = await a2.commit(NOW_MS + 1000);
      expect("committed" in c2).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("resolves targetRefToken to minted handle on entity read cursors", async () => {
    const ledger = freshLedger();
    try {
      const book = makeBook(ledger);
      const cursorBook = new V2CursorBook({ startAt: 300 });
      const scope = "grant:mint-cursor-target";

      const collector = new DraftCollector();
      const personTok = collector.ref({
        kind: "person",
        entityId: "person:alex-rivera",
        title: "Alex Rivera",
        contactHandleIds: ["phone:+15550000012"],
      });
      const curTok = collector.cursor({
        tool: "read",
        state: { kind: "window_items", key: { day: "2026-11-28", dated: false, ms: 0, id: "atom-5" }, resume: "after", imageOffset: 0 },
        targetRefToken: personTok,
      });

      const draft: V2Draft<V2ReadEntityData> = {
        tool: "read",
        data: {
          kind: "entity",
          handle: personTok,
          entity_type: "person",
          name: "Alex Rivera",
          next_cursor: curTok,
        },
        refs: collector.refs,
        cursors: collector.cursors,
        indexRevision: "gen1:2",
      };

      const session = await book.openSession(scope);
      const alloc = session.stageAllocator();
      const minted = await mintDraft({
        draft,
        scope,
        epoch: session.readEpoch,
        rawFilter: { ids: ["p1"] },
        allocator: alloc,
        cursorBook,
        categoryMap: new Map(),
        clock: UTC,
        nowMs: NOW_MS,
      });

      expect(minted.wire.data.handle).toBe("p1");
      expect(minted.wire.data.next_cursor).toBe("cur_300");
      expect(minted.wire.text).toContain("[p1]");
      expect(minted.wire.text).toContain("next_cursor: cur_300");

      const entry = cursorBook.peek(scope, session.readEpoch, "cur_300");
      expect(entry?.targetId).toBe("p1");
      expect(entry?.indexRevision).toBe("gen1:2");
    } finally {
      ledger.close();
    }
  });

  it("derives valid CallItem and OutboundRef entries across all 6 ref kinds and strips forged null tokens", async () => {
    const ledger = freshLedger();
    try {
      const book = makeBook(ledger);
      const cursorBook = new V2CursorBook({ startAt: 400 });
      const scope = "grant:mint-audit-all-6";

      const collector = new DraftCollector();
      const rec: RecordRef = { source: "gmail:person-a@example.com:cloud", kind: "mail", key: "mail-1" };
      const rowRef = encodeGroupRowRef({ collection: "payments" });

      const pTok = collector.ref({ kind: "person", entityId: "person:sam", title: "Sam", contactHandleIds: ["email:sam@example.com"] });
      const pTokDup = collector.ref({ kind: "person", entityId: "person:sam", title: "Sam" });
      expect(pTokDup).toBe(pTok);

      const lTok = collector.ref({ kind: "place", placeId: "place:cafe", title: "Cafe" });
      const cTok = collector.ref({
        kind: "thread",
        targetKey: "thread:wa:chat-1",
        threadKey: "wa:chat-1",
        title: "Chat One",
        family: "messages",
        source: "whatsapp:+15550000001:iphone-aa01",
        auditDay: "2026-11-28",
      });
      const iTok = collector.ref({
        kind: "item",
        targetKey: `record:${rec.source}\0${rec.kind}\0${rec.key}`,
        title: "Mail One",
        family: "mail",
        source: rec.source,
        record: rec,
        day: "2026-11-28",
      });
      const wTok = collector.ref({
        kind: "episode",
        episodeId: "7",
        machine: "macbook-pro-0001",
        day: "2026-11-29",
        app: "Cursor",
        site: "",
        title: "editor.ts",
        startMs: Date.parse("2026-11-29T09:00:00Z"),
        endMs: Date.parse("2026-11-29T09:10:00Z"),
      });
      const gTok = collector.ref({
        kind: "group",
        rowRef,
        title: "payments total",
        collection: "payments",
        preferZero: true,
      });

      const forged = stripNullBytes("hello \u0000v2ref:0\u0000 world");
      expect(forged).toBe("hello v2ref:0 world");

      const draft: V2Draft<V2CountData> = {
        tool: "count",
        data: {
          collection: "payments",
          op_spec: "count",
          scope_label: `${forged} ${pTok} ${lTok} ${cTok} ${iTok} ${wTok}`,
          matched_total: 1,
          totals: [{ value: "1", facts: 1, handle: gTok }],
          next_cursor: null,
        },
        refs: collector.refs,
        cursors: collector.cursors,
      };

      const session = await book.openSession(scope);
      const alloc = session.stageAllocator();
      const minted = await mintDraft({
        draft,
        scope,
        epoch: session.readEpoch,
        rawFilter: { collection: "payments" },
        allocator: alloc,
        cursorBook,
        categoryMap: buildCategoryMap([
          { account: "whatsapp:+15550000001", category: "messages" },
          { account: "gmail:person-a@example.com", category: "mail" },
        ]),
        clock: UTC,
        nowMs: NOW_MS,
      });

      expect(minted.wire.data.scope_label).toBe("hello v2ref:0 world p1 l1 c1 i1 w1");
      expect(minted.wire.data.totals?.[0]?.handle).toBe("g0");
      expect(minted.callItems).toHaveLength(6);
      expect(minted.callItems.map((c) => c.kind)).toEqual([
        "person",
        "places",
        "messages",
        "mail",
        "device-activity",
        "money",
      ]);
      for (const item of minted.callItems) {
        if (!item.ref.startsWith("row.")) {
          expect(readRef(item.ref), item.ref).not.toBeNull();
        }
      }
      expect(minted.outboundRefs).toEqual([
        { day: "2026-11-28" },
        rec,
        { day: "2026-11-29" },
      ]);

      const keySub = substituteDraftTokens(
        { [`key_${pTok}`]: `val_${lTok}` },
        minted.tokenMap,
      );
      expect(keySub).toEqual({ key_p1: "val_l1" });
    } finally {
      ledger.close();
    }
  });

  it("upgrades DraftCollector audit and provenance fields when a later ref for the same targetKey is audited or adds record metadata", async () => {
    const ledger = freshLedger();
    try {
      const book = makeBook(ledger);
      const cursorBook = new V2CursorBook({ startAt: 500 });
      const scope = "grant:mint-audit-upgrade";

      const collector = new DraftCollector();
      const rec: RecordRef = { source: "apple-notes:person-a@example.com:mac", kind: "note", key: "note-42" };
      const itemKey = `record:${rec.source}\0${rec.kind}\0${rec.key}`;
      const photoBlob = `sha256:${"b".repeat(64)}`;

      const itemTok1 = collector.ref({
        kind: "item",
        targetKey: itemKey,
        title: "Design Note",
        family: "notes",
        day: "2026-11-29",
        audit: false,
      });
      const itemTok2 = collector.ref({
        kind: "item",
        targetKey: itemKey,
        title: "Design Note",
        family: "notes",
        source: rec.source,
        record: rec,
        imageBlob: photoBlob,
        day: "2026-11-29",
      });
      const itemTok3 = collector.ref({
        kind: "item",
        targetKey: itemKey,
        title: "Design Note",
        family: "notes",
        day: "2026-11-29",
        audit: false,
      });
      expect(itemTok2).toBe(itemTok1);
      expect(itemTok3).toBe(itemTok1);

      const personTok1 = collector.ref({
        kind: "person",
        entityId: "person:jordan",
        title: "Jordan Lee",
        contactHandleIds: [],
        audit: false,
      });
      const personTok2 = collector.ref({
        kind: "person",
        entityId: "person:jordan",
        title: "Jordan Lee",
        contactHandleIds: ["email:jordan@example.com"],
      });
      const personTok3 = collector.ref({
        kind: "person",
        entityId: "person:jordan",
        title: "Jordan Lee",
        contactHandleIds: ["phone:+15550000099"],
        audit: false,
      });
      expect(personTok2).toBe(personTok1);
      expect(personTok3).toBe(personTok1);

      const quietPlaceTok1 = collector.ref({
        kind: "place",
        placeId: "place:quiet",
        title: "Quiet Room",
        audit: false,
      });
      const quietPlaceTok2 = collector.ref({
        kind: "place",
        placeId: "place:quiet",
        title: "Quiet Room",
        subtitle: "Floor 2",
        audit: false,
      });
      expect(quietPlaceTok2).toBe(quietPlaceTok1);

      const draft: V2Draft<V2CountData> = {
        tool: "count",
        data: {
          collection: "payments",
          op_spec: "count",
          scope_label: `${itemTok1} ${personTok1} ${quietPlaceTok1}`,
          matched_total: 1,
          totals: [],
          next_cursor: null,
        },
        refs: collector.refs,
        cursors: collector.cursors,
      };

      const session = await book.openSession(scope);
      const alloc = session.stageAllocator();
      const minted = await mintDraft({
        draft,
        scope,
        epoch: session.readEpoch,
        rawFilter: { collection: "payments" },
        allocator: alloc,
        cursorBook,
        categoryMap: buildCategoryMap([{ account: "apple-notes:person-a@example.com", category: "notes" }]),
        clock: UTC,
        nowMs: NOW_MS,
      });

      expect(minted.callItems).toHaveLength(2);
      const recAudit = minted.callItems.find((c) => c.source === rec.source && c.key === rec.key);
      expect(recAudit).toBeDefined();
      expect(minted.outboundRefs).toContainEqual(rec);
      const personAudit = minted.callItems.find((c) => c.kind === "person");
      expect(personAudit).toBeDefined();
      expect(readRef(personAudit!.ref)).toEqual({ kind: "person", parts: { handle: "email:jordan@example.com" } });
      expect(minted.wire.cited).toEqual([
        { handle: "i1", title: "Design Note" },
        { handle: "p1", title: "Jordan Lee" },
        { handle: "l1", title: "Quiet Room" },
      ]);
      const committed = await alloc.commit(NOW_MS);
      expect("committed" in committed).toBe(true);
      const storedItem = ledger.v2Handles.lookupByHandles(scope, ["i1"]).entries[0];
      expect(storedItem?.meta.kind === "item" ? storedItem.meta.image_blob : undefined).toBe(photoBlob);
    } finally {
      ledger.close();
    }
  });

  it("re-substitutes draft tokens on handle collision without corrupting literal handles inside record text", async () => {
    const ledger = freshLedger();
    try {
      const book = makeBook(ledger);
      const cursorBook = new V2CursorBook({ startAt: 600 });
      const scope = "grant:mint-remap";

      const collector = new DraftCollector();
      const itemTok = collector.ref({
        kind: "item",
        targetKey: "record:apple-photos:person-a@example.com:iphone\0photo\0ph-1",
        title: "Beach Sunset",
        family: "photos",
        day: "2026-11-29",
      });
      const personTok = collector.ref({
        kind: "person",
        entityId: "person:sam-dev",
        title: "Sam Dev",
      });
      const curTok = collector.cursor({
        tool: "read",
        state: {
          kind: "full_slice",
          targetHandle: itemTok,
          charOffset: 100,
          versionHash: "v1",
          remainingChars: 200,
        },
        targetRefToken: itemTok,
      });

      const draft: V2Draft<V2SearchData> = {
        tool: "search",
        data: {
          query: "p1 bug",
          order: "relevance",
          group_by: "none",
          matched_items: 1,
          next_cursor: curTok,
          hits: [
            {
              kind: "item",
              handle: itemTok,
              family: "notes",
              source: "notes",
              day: "2026-11-29",
              text: `fixed p1 bug and i1 regression with ${personTok}`,
              full: true,
              total_chars: 42,
            },
          ],
        },
        refs: collector.refs,
        cursors: collector.cursors,
        images: [
          {
            hash: "h-1",
            mediaType: "image/jpeg",
            dataBase64: "AAAA",
            sourceHandle: itemTok,
          },
          {
            hash: "h-2",
            mediaType: "image/jpeg",
            dataBase64: "BBBB",
          },
        ],
        indexRevision: "gen1:3",
      };

      const session = await book.openSession(scope);
      const alloc = session.stageAllocator();
      const minted = await mintDraft({
        draft,
        scope,
        epoch: session.readEpoch,
        rawFilter: { ids: ["i1"] },
        allocator: alloc,
        cursorBook,
        categoryMap: new Map(),
        clock: UTC,
        nowMs: NOW_MS,
      });

      expect(minted.wire.data.hits[0]?.handle).toBe("i1");
      expect(minted.wire.cited).toEqual([
        { handle: "i1", title: "Beach Sunset" },
        { handle: "p1", title: "Sam Dev" },
      ]);
      expect(minted.wire.images.map((im) => im.handle)).toEqual(["i1", "img_2"]);
      expect(minted.mintedCursorIds).toEqual(["cur_600"]);
      expect(cursorBook.peek(scope, session.readEpoch, "cur_600")?.targetId).toBe("i1");

      const remappedWire = minted.applyRemap(new Map([["i1", "i9"], ["p1", "p7"]]));

      expect(remappedWire.data.hits[0]?.handle).toBe("i9");
      expect(remappedWire.data.hits[0]?.kind === "item" ? remappedWire.data.hits[0].text : "").toBe("fixed p1 bug and i1 regression with p7");
      expect(remappedWire.text).toContain("[i9]");
      expect(remappedWire.text).toContain("fixed p1 bug and i1 regression with p7");
      expect(remappedWire.cited).toEqual([
        { handle: "i9", title: "Beach Sunset" },
        { handle: "p7", title: "Sam Dev" },
      ]);
      expect(remappedWire.images.map((im) => im.handle)).toEqual(["i9", "img_2"]);
      const remappedCursorId = remappedWire.data.next_cursor!;
      expect(remappedCursorId).toBe("cur_601");
      expect(remappedWire.text).toContain(`next_cursor: ${remappedCursorId}`);
      const updatedCursor = cursorBook.peek<{ readonly targetHandle?: string }>(scope, session.readEpoch, remappedCursorId);
      expect(updatedCursor?.targetId).toBe("i9");
      expect(updatedCursor?.state.targetHandle).toBe("i9");
    } finally {
      ledger.close();
    }
  });

  it("sets closed: true only on immutable text-only past reads", () => {
    const baseItems: ReadResult = {
      view: "items",
      targetKind: "window",
      time: {
        source: "date",
        from_ms: Date.parse("2026-11-28T00:00:00Z"),
        to_ms: Date.parse("2026-11-28T23:59:59.999Z"),
        to_exclusive_ms: Date.parse("2026-11-29T00:00:00Z"),
        from_day: "2026-11-28",
        to_day: "2026-11-28",
        from_kind: "day",
        to_kind: "day",
        anchored_now: false,
      },
      items: [
        {
          family: "notes",
          source: "notes:local:mac",
          sourceSlug: "notes",
          day: "2026-11-28",
          startMs: Date.parse("2026-11-28T09:00:00Z"),
          endMs: Date.parse("2026-11-28T09:00:00Z"),
          dateOnly: false,
          localOffset: "+00:00",
          text: "Past note",
        },
      ],
      images: [],
      omittedImages: 0,
      outsideAccess: false,
    };

    const closedDraft = toReadDraft({
      req: {
        target: { kind: "window", time: baseItems.time! },
        view: "items",
        view_explicit: false,
        people_mode: "any",
        max_chars: 12_000,
        max_images: 6,
        include_history: false,
      },
      res: baseItems,
      hydratedImages: [],
      clock: UTC,
      nowMs: NOW_MS,
      defaultMachine: "macbook-pro-0001",
      resolvedHandles: new Map(),
      threadInfo: () => ({}),
      episodeMachine: () => undefined,
      indexRevision: "gen1:1",
    });
    expect((closedDraft.data as V2ReadItemsData & { closed?: true }).closed).toBe(true);

    const todayDraft = toReadDraft({
      req: {
        target: {
          kind: "window",
          time: {
            ...baseItems.time!,
            from_day: "2026-11-30",
            to_day: "2026-11-30",
            from_ms: Date.parse("2026-11-30T00:00:00Z"),
            to_ms: Date.parse("2026-11-30T23:59:59.999Z"),
            to_exclusive_ms: Date.parse("2026-12-01T00:00:00Z"),
          },
        },
        view: "items",
        view_explicit: false,
        people_mode: "any",
        max_chars: 12_000,
        max_images: 6,
        include_history: false,
      },
      res: {
        ...baseItems,
        time: {
          ...baseItems.time!,
          from_day: "2026-11-30",
          to_day: "2026-11-30",
          from_ms: Date.parse("2026-11-30T00:00:00Z"),
          to_ms: Date.parse("2026-11-30T23:59:59.999Z"),
          to_exclusive_ms: Date.parse("2026-12-01T00:00:00Z"),
        },
      },
      hydratedImages: [],
      clock: UTC,
      nowMs: NOW_MS,
      defaultMachine: "macbook-pro-0001",
      resolvedHandles: new Map(),
      threadInfo: () => ({}),
      episodeMachine: () => undefined,
      indexRevision: "gen1:1",
    });
    expect((todayDraft.data as V2ReadItemsData & { closed?: true }).closed).toBeUndefined();

    const withImagesDraft = toReadDraft({
      req: {
        target: { kind: "window", time: baseItems.time! },
        view: "items",
        view_explicit: false,
        people_mode: "any",
        max_chars: 12_000,
        max_images: 6,
        include_history: false,
      },
      res: { ...baseItems, omittedImages: 1 },
      hydratedImages: [],
      clock: UTC,
      nowMs: NOW_MS,
      defaultMachine: "macbook-pro-0001",
      resolvedHandles: new Map(),
      threadInfo: () => ({}),
      episodeMachine: () => undefined,
      indexRevision: "gen1:1",
    });
    expect((withImagesDraft.data as V2ReadItemsData & { closed?: true }).closed).toBeUndefined();

    const withPendingDraft = toReadDraft({
      req: {
        target: { kind: "window", time: baseItems.time! },
        view: "items",
        view_explicit: false,
        people_mode: "any",
        max_chars: 12_000,
        max_images: 6,
        include_history: false,
      },
      res: { ...baseItems, pendingDays: ["2026-11-28"] } as ReadResult,
      hydratedImages: [],
      clock: UTC,
      nowMs: NOW_MS,
      defaultMachine: "macbook-pro-0001",
      resolvedHandles: new Map(),
      threadInfo: () => ({}),
      episodeMachine: () => undefined,
      indexRevision: "gen1:1",
    });
    expect((withPendingDraft.data as V2ReadItemsData & { closed?: true }).closed).toBeUndefined();
  });
});

describe("a read page printed by mintDraft", () => {
  const DAY = "2026-11-28";
  const at = (minute: number): number => Date.parse(`${DAY}T08:00:00Z`) + minute * 60_000;
  const windowFrom = (fromMs: number): TimeWindow => ({
    source: "range",
    from_ms: fromMs,
    to_ms: Date.parse(`${DAY}T23:59:59.999Z`),
    to_exclusive_ms: Date.parse("2026-11-29T00:00:00Z"),
    from_day: DAY,
    to_day: DAY,
    anchored_now: false,
  });
  const photo = (i: number, startMs: number, endMs: number, text: string): ReadItemEntry => ({
    family: "photos",
    source: "apple-photos:user-a:iphone",
    sourceSlug: "apple-photos",
    day: DAY,
    startMs,
    endMs,
    dateOnly: false,
    localOffset: "+00:00",
    text,
    record: { source: "apple-photos:user-a:iphone", kind: "photo", key: `ph-${i}` },
  });
  const windowRow = (i: number): JsonObject => ({ key: { day: DAY, dated: false, ms: at(i), id: `k${i}` }, resume: "after", imageOffset: 0 });

  async function mintRead(res: ReadResult, maxChars: number, hydratedImages: readonly SerializedReadImage[] = []) {
    const ledger = freshLedger();
    try {
      const draft = toReadDraft({
        req: { target: { kind: "window", time: res.time! }, view: "items", view_explicit: false, people_mode: "any", max_chars: maxChars, max_images: 40, include_history: false },
        res,
        hydratedImages,
        clock: UTC,
        nowMs: NOW_MS,
        defaultMachine: "macbook-pro-0001",
        resolvedHandles: new Map(),
        threadInfo: () => ({}),
        episodeMachine: () => undefined,
        indexRevision: "gen1:1",
      });
      const session = await makeBook(ledger).openSession("grant:read-page");
      return await mintDraft({
        draft,
        scope: "grant:read-page",
        epoch: session.readEpoch,
        rawFilter: {},
        allocator: session.stageAllocator(),
        cursorBook: new V2CursorBook({ startAt: 900 }),
        categoryMap: new Map(),
        clock: UTC,
        nowMs: NOW_MS,
      });
    } finally {
      ledger.close();
    }
  }

  it("sends the pictures of printed rows only, so a row the printer cut sends its picture on the page that prints it", async () => {
    const items = Array.from({ length: 30 }, (_, i) => photo(i, at(i), at(i), `Photo ${i} ${"p".repeat(150)}`));
    const res: ReadResult = {
      view: "items",
      targetKind: "window",
      time: windowFrom(at(0)),
      items,
      paging: { grow: "forward", rows: items.map((_, i) => windowRow(i)), next: { kind: "window_items", key: { day: DAY, dated: false, ms: at(0), id: "k0" }, resume: "after", imageOffset: 0 } },
      images: [],
      omittedImages: 0,
      outsideAccess: false,
    };
    const pictures = items.map((_, i): SerializedReadImage => ({ hash: `h${i}`, mediaType: "image/jpeg", dataBase64: Buffer.from(`picture-${i}`).toString("base64"), row: i }));

    const minted = await mintRead(res, 2000, pictures);
    const data = minted.wire.data as V2ReadItemsData;
    const printed = data.days.flatMap((day) => day.entries.map((entry) => entry.handle));
    expect(printed.length).toBeGreaterThan(0);
    expect(printed.length).toBeLessThan(items.length);
    expect(data.next_cursor).toEqual(expect.any(String));
    expect(minted.wire.images.map((image) => image.handle)).toEqual(printed);
    expect(minted.wire.images.map((image) => Buffer.from(image.data, "base64").toString())).toEqual(printed.map((_, i) => `picture-${i}`));
  });

  it("prints the span of a line that started before the window, and only the start of a line inside it", async () => {
    const res: ReadResult = {
      view: "items",
      targetKind: "window",
      time: windowFrom(at(60)),
      items: [photo(0, at(30), at(100), "Long shoot"), photo(1, at(120), at(125), "Quick snap")],
      paging: { grow: "forward", rows: [windowRow(0), windowRow(1)] },
      images: [],
      omittedImages: 0,
      outsideAccess: false,
    };

    const minted = await mintRead(res, 12_000);
    expect(minted.wire.text).toMatch(/^08:30–09:40 \[i\d+\] photos · apple-photos: Long shoot$/mu);
    expect(minted.wire.text).toMatch(/^10:00 \[i\d+\] photos · apple-photos: Quick snap$/mu);
  });
});
