import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHomeFolder } from "@lifestreamprotocol/core";
import { openLedger, type Ledger } from "@lifestreamprotocol/model";
import { afterAll, describe, expect, it } from "vitest";
import { isV2Error, RAM_CURSOR_RE } from "./contract.js";
import {
  applyHandleRemap,
  decodeArrivalMark,
  decodeGroupRowRef,
  encodeArrivalMark,
  encodeGroupRowRef,
  V2CursorBook,
  V2HandleBook,
  type V2HandlesBackend,
} from "./handles.js";

const dir = mkdtempSync(join(tmpdir(), "home-v2-handles-"));
let counter = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function freshLedger(): Ledger {
  const root = join(dir, `home-${counter++}`);
  mkdirSync(root, { recursive: true });
  return openLedger(openHomeFolder(root), { mode: "migrate" });
}

describe("V2HandleBook", () => {
  it("reuses handles idempotently, serves warm hits from RAM LRU, and evicts oldest past capacity", async () => {
    const ledger = freshLedger();
    try {
      let handleLookups = 0;
      let targetLookups = 0;
      const backend: V2HandlesBackend = {
        loadScope: (scope) => ledger.v2Handles.loadScope(scope),
        lookupByHandles: (scope, handles) => {
          handleLookups += 1;
          return ledger.v2Handles.lookupByHandles(scope, handles);
        },
        lookupByTargets: (scope, targetKeys) => {
          targetLookups += 1;
          return ledger.v2Handles.lookupByTargets(scope, targetKeys);
        },
        commitBatch: (input) => ledger.v2Handles.commitBatch(input),
      };

      const book = new V2HandleBook(backend, { maxEntriesPerScope: 3 });
      const scope = "chat:c-lru";
      const s1 = await book.openSession(scope);
      const a1 = s1.stageAllocator();
      await a1.prepareTargets(["person:self", "person:alex", "item:1", "item:2"]);
      expect(targetLookups).toBe(1);

      const pSelf = a1.assign({ prefix: "p", target_key: "person:self", preferZero: true, meta: { kind: "person", entity_id: "person:self", title: "You", is_self: true } });
      const pAlex = a1.assign({ prefix: "p", target_key: "person:alex", meta: { kind: "person", entity_id: "person:alex", title: "Alex Rivera" } });
      const i1 = a1.assign({ prefix: "i", target_key: "item:1", meta: { kind: "item", title: "One", family: "notes", day: "2026-11-18" } });
      const i2 = a1.assign({ prefix: "i", target_key: "item:2", meta: { kind: "item", title: "Two", family: "notes", day: "2026-11-18" } });
      expect([pSelf, pAlex, i1, i2]).toEqual(["p0", "p1", "i1", "i2"]);

      expect(book.cachedCount(scope)).toBe(0);

      const committed = await a1.commit(1_000);
      expect("committed" in committed).toBe(true);
      expect(book.cachedCount(scope)).toBe(3);
      expect(book.cachedEntry(scope, s1.readEpoch, "p0")).toBeUndefined();
      expect(book.cachedEntry(scope, s1.readEpoch, "i2")?.target_key).toBe("item:2");

      const warmResolved = await s1.resolveHandles(["p1", "i1", "i2"]);
      expect(handleLookups).toBe(0);
      expect(warmResolved.size).toBe(3);

      const missResolved = await s1.resolveHandles(["p0"]);
      expect(handleLookups).toBe(1);
      expect(missResolved.get("p0")?.target_key).toBe("person:self");

      const s2 = await book.openSession(scope, s1.readEpoch);
      const a2 = s2.stageAllocator();
      await a2.prepareTargets(["person:alex", "item:2", "item:3"]);
      expect(a2.assign({ prefix: "p", target_key: "person:alex", meta: { kind: "person", entity_id: "person:alex", title: "Alex Rivera" } })).toBe("p1");
      expect(a2.assign({ prefix: "i", target_key: "item:2", meta: { kind: "item", title: "Two", family: "notes", day: "2026-11-18" } })).toBe("i2");
      expect(a2.assign({ prefix: "i", target_key: "item:3", meta: { kind: "item", title: "Three", family: "notes", day: "2026-11-18" } })).toBe("i3");
      const committed2 = await a2.commit(2_000);
      expect("committed" in committed2).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("allocates g0 once per scope and never populates RAM LRU when commit fails epoch/erasure fence", async () => {
    const ledger = freshLedger();
    try {
      const scope = "grant:g-fence";
      const book1 = new V2HandleBook(ledger.v2Handles);
      const s1 = await book1.openSession(scope);
      const a1 = s1.stageAllocator();
      await a1.prepareTargets(["group:payments:INR", "group:payments:USD"], { checkG0: true });
      const g0 = a1.assign({
        prefix: "g",
        target_key: "group:payments:INR",
        preferZero: true,
        meta: { kind: "group", title: "INR total", row_ref: "row.inr", collection: "payments" },
      });
      const g1 = a1.assign({
        prefix: "g",
        target_key: "group:payments:USD",
        preferZero: true,
        meta: { kind: "group", title: "USD total", row_ref: "row.usd", collection: "payments" },
      });
      expect([g0, g1]).toEqual(["g0", "g1"]);
      expect("committed" in (await a1.commit(1_000))).toBe(true);

      const bookCold = new V2HandleBook(ledger.v2Handles);
      const s2 = await bookCold.openSession(scope);
      const a2 = s2.stageAllocator();
      await a2.prepareTargets(["group:stays:total"], { checkG0: true });
      const g2 = a2.assign({
        prefix: "g",
        target_key: "group:stays:total",
        preferZero: true,
        meta: { kind: "group", title: "Stays total", row_ref: "row.stays", collection: "stays" },
      });
      expect(g2).toBe("g2");

      ledger.placeholders.beginErasure();
      const erasingResult = await a2.commit(2_000);
      expect(erasingResult).toEqual({ erasing: true });
      expect(bookCold.cachedCount(scope)).toBe(0);
      ledger.placeholders.endErasure();

      const staleResult = await a2.commit(3_000);
      expect(staleResult).toEqual({ staleEpoch: true });
      expect(bookCold.cachedCount(scope)).toBe(0);
    } finally {
      ledger.close();
    }
  });

  it("never reuses g0 after forget(), reports remapped handles on commit(), applies single-pass remap, and supports evictOlderThan()", async () => {
    const ledger = freshLedger();
    try {
      const scope = "chat:c-remap";
      const book = new V2HandleBook(ledger.v2Handles);
      const s1 = await book.openSession(scope);
      const a1 = s1.stageAllocator();
      await a1.prepareTargets(["group:payments:total"]);
      expect(
        a1.assign({
          prefix: "g",
          target_key: "group:payments:total",
          preferZero: true,
          meta: { kind: "group", title: "Payments total", row_ref: "row.p", collection: "payments" },
        }),
      ).toBe("g0");
      const c1 = await a1.commit(1_000);
      expect("committed" in c1 && c1.remapped.size === 0).toBe(true);

      ledger.placeholders.beginErasure();
      ledger.forget([]);
      ledger.placeholders.endErasure();

      const s2 = await book.openSession(scope);
      const a2 = s2.stageAllocator();
      await a2.prepareTargets(["group:stays:total"]);
      const afterForgetG = a2.assign({
        prefix: "g",
        target_key: "group:stays:total",
        preferZero: true,
        meta: { kind: "group", title: "Stays total", row_ref: "row.s", collection: "stays" },
      });
      expect(afterForgetG).toBe("g1");
      const c2 = await a2.commit(2_000);
      expect("committed" in c2 && c2.remapped.size === 0).toBe(true);

      const s3 = await book.openSession(scope);
      const a3 = s3.stageAllocator();
      const stagedI1 = a3.assign({ prefix: "i", target_key: "item:race:new", meta: { kind: "item", title: "New", family: "notes", day: "2026-11-18" } });
      const stagedI2 = a3.assign({ prefix: "i", target_key: "item:race:second", meta: { kind: "item", title: "Second", family: "notes", day: "2026-11-18" } });
      expect([stagedI1, stagedI2]).toEqual(["i1", "i2"]);

      ledger.v2Handles.commitBatch({
        scope,
        readEpoch: s3.readEpoch,
        nowMs: 2_500,
        entries: [
          { handle: "i1", prefix: "i", target_key: "item:race:other", meta: { kind: "item", title: "Other", family: "notes", day: "2026-11-18" } },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 2, w: 1, g: 2 },
      });

      const c3 = await a3.commit(3_000);
      expect("committed" in c3).toBe(true);
      if (!("committed" in c3)) return;
      expect(c3.remapped.get("i1")).toBe("i3");
      expect(c3.remapped.has("i2")).toBe(false);

      const remapped = applyHandleRemap(
        "1. [i1] First item and [i2] Second item (thread c1)",
        {
          hits: [
            { handle: "i1", text: "See [i2]" },
            { handle: "i2", text: "See [i1]" },
          ],
          refs: { i1: { title: "First" }, i2: { title: "Second" } },
        },
        new Map([["i1", "i2"], ["i2", "i3"]]),
      );
      expect(remapped.text).toBe("1. [i2] First item and [i3] Second item (thread c1)");
      expect(remapped.data).toEqual({
        hits: [
          { handle: "i2", text: "See [i3]" },
          { handle: "i3", text: "See [i2]" },
        ],
        refs: { i2: { title: "First" }, i3: { title: "Second" } },
      });

      const evicted = book.evictOlderThan(2_500);
      expect(evicted).toBe(1);
      expect(book.cachedEntry(scope, s3.readEpoch, "g1")).toBeUndefined();
      expect(book.cachedEntry(scope, s3.readEpoch, "i3")?.target_key).toBe("item:race:new");
    } finally {
      ledger.close();
    }
  });

  it("forwards optional finalize payload directly to backend.commitBatch", async () => {
    const ledger = freshLedger();
    try {
      const received: ({ readonly tag: string } | undefined)[] = [];
      const backend: V2HandlesBackend<{ readonly tag: string }> = {
        loadScope: (scope) => ledger.v2Handles.loadScope(scope),
        lookupByHandles: (scope, handles) => ledger.v2Handles.lookupByHandles(scope, handles),
        lookupByTargets: (scope, targetKeys) => ledger.v2Handles.lookupByTargets(scope, targetKeys),
        commitBatch: (input, finalize) => {
          received.push(finalize);
          return ledger.v2Handles.commitBatch(input);
        },
      };
      const book = new V2HandleBook(backend);
      const session = await book.openSession("chat:c-finalize");
      const allocator = session.stageAllocator();
      allocator.assign({ prefix: "i", target_key: "item:f:1", meta: { kind: "item", title: "One", family: "notes", day: "2026-11-18" } });
      const res = await allocator.commit(1_000, { tag: "call-1" });
      expect("committed" in res).toBe(true);
      expect(received).toEqual([{ tag: "call-1" }]);
    } finally {
      ledger.close();
    }
  });
});

describe("V2CursorBook", () => {
  it("issues monotonic cur_N across epochs, enforces LRU eviction, epoch/scope isolation, and indexRevision check", () => {
    const book = new V2CursorBook({ maxEntries: 2, startAt: 1 });
    const c1 = book.put({ scope: "chat:a", epoch: 1, tool: "search", rawFilter: { query: "flight" }, state: { offset: 20 }, indexRevision: "rev-1", createdMs: 100 });
    const c2 = book.put({ scope: "chat:a", epoch: 1, tool: "read", rawFilter: { date: "2026-11-18" }, state: { page: 2 }, createdMs: 200 });
    expect([c1, c2]).toEqual(["cur_1", "cur_2"]);

    const hit1 = book.get<{ offset: number }>("chat:a", 1, c1, { tool: "search", indexRevision: "rev-1" });
    expect(hit1.state.offset).toBe(20);

    const c3 = book.put({ scope: "chat:b", epoch: 1, tool: "count", rawFilter: { collection: "payments" }, state: { page: 2 }, createdMs: 300 });
    expect(c3).toBe("cur_3");
    expect(book.size).toBe(2);

    expect(() => book.get("chat:a", 1, c2)).toThrowError();
    try {
      book.get("chat:a", 1, c2);
    } catch (err) {
      expect(isV2Error(err) && err.code === "CURSOR_EXPIRED" && err.status === 409).toBe(true);
    }

    try {
      book.get("chat:a", 2, c1);
      expect.unreachable();
    } catch (err) {
      expect(isV2Error(err) && err.code === "CURSOR_EXPIRED").toBe(true);
    }

    try {
      book.get("chat:a", 1, c1, { tool: "read" });
      expect.unreachable();
    } catch (err) {
      expect(isV2Error(err) && err.code === "INVALID_ARGUMENT").toBe(true);
    }

    try {
      book.get("chat:a", 1, c1, { tool: "search", indexRevision: "rev-2" });
      expect.unreachable();
    } catch (err) {
      expect(isV2Error(err) && err.code === "CURSOR_EXPIRED").toBe(true);
    }
    expect(book.peek("chat:a", 1, c1)).toBeUndefined();

    book.evictStaleEpoch(2);
    expect(book.size).toBe(0);

    const cAfterEpoch = book.put({ scope: "chat:a", epoch: 2, tool: "search", rawFilter: { query: "hotel" }, state: { offset: 10 }, createdMs: 400 });
    expect(cAfterEpoch).toBe("cur_4");
    expect(cAfterEpoch).not.toBe("cur_1");
  });

  it("seeds default boot counters above 1 and accepts maxSize without ever reissuing cur_1 across restarts or epoch moves", () => {
    const boot1 = new V2CursorBook({ maxSize: 4 });
    const first = boot1.put({ scope: "chat:boot", epoch: 1, tool: "search", rawFilter: {}, state: {}, createdMs: 100 });
    expect(RAM_CURSOR_RE.test(first)).toBe(true);
    expect(first).not.toBe("cur_1");
    const firstNum = Number(first.slice(4));
    expect(firstNum).toBeGreaterThanOrEqual(10_000_001);

    boot1.evictStaleEpoch(2);
    const second = boot1.put({ scope: "chat:boot", epoch: 2, tool: "search", rawFilter: {}, state: {}, createdMs: 200 });
    expect(second).toBe(`cur_${firstNum + 1}`);
  });
});

describe("row.v2 group ref codec", () => {
  it("round-trips v2 descriptors deterministically and returns null for v1 array refs or invalid strings", () => {
    const desc = {
      collection: "payments",
      group_by: ["payee"],
      key_values: { payee: "IndiGo Airlines", currency: "INR" },
      partition: { key: "currency", value: "INR" },
      from_day: "2026-11-01",
      to_day: "2026-11-29",
    };
    const encoded = encodeGroupRowRef(desc);
    expect(encoded.startsWith("row.")).toBe(true);
    expect(decodeGroupRowRef<typeof desc>(encoded)).toEqual(desc);

    const v1ArrayRef = `row.${Buffer.from(JSON.stringify(["payments", "payee", "Uber"]), "utf8").toString("base64url")}`;
    expect(decodeGroupRowRef(v1ArrayRef)).toBeNull();
    const v1ObjectRef = `row.${Buffer.from(JSON.stringify({ v: 1, collection: "payments" }), "utf8").toString("base64url")}`;
    expect(decodeGroupRowRef(v1ObjectRef)).toBeNull();
    expect(decodeGroupRowRef("record.abc")).toBeNull();
    expect(decodeGroupRowRef("row.!!!not-base64!!!")).toBeNull();
  });
});

describe("mark_ arrival cursor codec", () => {
  it("round-trips canonical stateless arrival marks with floors and optional filter", () => {
    const tokenA = encodeArrivalMark({
      s: 12345,
      t: 1795620000000,
      f: { screen: 12300, messages: 12340 },
      filter: { families: ["voice", "messages", "voice"], sources: ["whatsapp"] },
    });
    expect(tokenA.startsWith("mark_")).toBe(true);

    const tokenB = encodeArrivalMark({
      s: 12345,
      t: 1795620000000,
      f: { messages: 12340, screen: 12300 },
      filter: { sources: ["whatsapp"], families: ["messages", "voice"] },
    });
    expect(tokenA).toBe(tokenB);

    expect(decodeArrivalMark(tokenA)).toEqual({
      s: 12345,
      t: 1795620000000,
      f: { messages: 12340, screen: 12300 },
      filter: { families: ["messages", "voice"], sources: ["whatsapp"] },
    });

    const plain = encodeArrivalMark({ s: 0, t: 0, f: {} });
    expect(decodeArrivalMark(plain)).toEqual({ s: 0, t: 0, f: {} });
  });

  it("rejects malformed arrival mark tokens with INVALID_ARGUMENT", () => {
    const badTokens = [
      "cur_1",
      "mark_",
      "mark_!!!",
      `mark_${Buffer.from("not-json", "utf8").toString("base64url")}`,
      `mark_${Buffer.from(JSON.stringify({ k: "other", s: 1, t: 1, f: {} }), "utf8").toString("base64url")}`,
      `mark_${Buffer.from(JSON.stringify({ k: "arrived", s: -1, t: 1, f: {} }), "utf8").toString("base64url")}`,
      `mark_${Buffer.from(JSON.stringify({ k: "arrived", s: 1, t: 1, f: { messages: -5 } }), "utf8").toString("base64url")}`,
      `mark_${Buffer.from(JSON.stringify({ k: "arrived", s: 1, t: 1, f: {}, extra: 1 }), "utf8").toString("base64url")}`,
    ];
    for (const token of badTokens) {
      let caught: unknown;
      try {
        decodeArrivalMark(token);
      } catch (err) {
        caught = err;
      }
      expect(isV2Error(caught) && caught.code === "INVALID_ARGUMENT", token).toBe(true);
    }
  });
});
