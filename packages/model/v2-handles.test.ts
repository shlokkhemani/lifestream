import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { openHomeFolder, Schema } from "@lifestreamprotocol/core";
import { afterAll, describe, expect, it } from "vitest";
import { ledgerSchema, openLedger, type Ledger } from "./ledger.js";
import { CHAT_RETENTION_MS, emptyV2Counters, GRANT_RETENTION_MS, type NewV2HandleEntry } from "./v2-handles.js";

const dir = mkdtempSync(join(tmpdir(), "model-v2-handles-"));
let counter = 0;

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function freshLedger(): { path: string; ledger: Ledger } {
  const root = join(dir, `home-${counter++}`);
  mkdirSync(root, { recursive: true });
  const ledger = openLedger(openHomeFolder(root), { mode: "migrate" });
  return { path: ledger.path, ledger };
}

function upTo(version: number): Schema {
  return new Schema({
    name: ledgerSchema.name,
    file: ledgerSchema.file,
    base: ledgerSchema.base,
    baseline: ledgerSchema.baseline,
    migrations: ledgerSchema.migrations.slice(0, version - ledgerSchema.base),
    small: [...ledgerSchema.small],
    indexed: [...ledgerSchema.indexed],
    foreignKeys: true,
  });
}

describe("v2 handle ledger", () => {
  it("migrates from v17 to v18 creating v2_handle_scopes, v2_handle_entries, and index", () => {
    const root = join(dir, `migrate-${counter++}`);
    const dbPath = join(root, "replies", "replies.db");
    mkdirSync(dirname(dbPath), { recursive: true });
    const raw = new Database(dbPath);
    try {
      upTo(17).open(raw, "migrate");
      raw.prepare("INSERT INTO prompts (hash, version, text) VALUES ('sha256:p1', 'v1', 'Synthetic prompt.')").run();
    } finally {
      raw.close();
    }

    const ledger = openLedger(openHomeFolder(root), { mode: "migrate" });
    try {
      expect(ledgerSchema.latest).toBe(18);
      expect(ledgerSchema.indexed.has(18)).toBe(true);
      expect(ledger.text("sha256:p1")).toBe("Synthetic prompt.");
      const loaded = ledger.v2Handles.loadScope("chat:c-1");
      expect(loaded).toEqual({ scope: "chat:c-1", epoch: 0, counters: emptyV2Counters(), isNewScope: true });
    } finally {
      ledger.close();
    }

    const check = new Database(dbPath, { readonly: true });
    try {
      const names = (check.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'v2_handle%' ORDER BY name").pluck().all() as string[]);
      expect(names).toEqual(["v2_handle_entries", "v2_handle_scopes", "v2_handle_scopes_updated"]);
    } finally {
      check.close();
    }
  });

  it("commits all 6 handle prefixes, preserves monotonic counters, and resolves target_key idempotently", () => {
    const { ledger } = freshLedger();
    try {
      const scope = "chat:c-alpha";
      const loaded = ledger.v2Handles.loadScope(scope);
      const batch: NewV2HandleEntry[] = [
        { handle: "p0", prefix: "p", target_key: "person:self", meta: { kind: "person", entity_id: "person:self", title: "You", is_self: true } },
        { handle: "p1", prefix: "p", target_key: "person:alex", meta: { kind: "person", entity_id: "person:alex", title: "Alex Rivera", role: "person", subtitle: "colleague" } },
        { handle: "c1", prefix: "c", target_key: "thread:wa:alex", meta: { kind: "thread", thread_key: "wa:alex", title: "Alex Rivera", family: "messages", source: "whatsapp" } },
        { handle: "l1", prefix: "l", target_key: "place:office", meta: { kind: "place", place_id: "place:office", title: "Office", subtitle: "Bengaluru, India" } },
        {
          handle: "i1",
          prefix: "i",
          target_key: "item:callaudio:rec-1",
          meta: {
            kind: "item",
            title: "Call with Alex Rivera",
            family: "callaudio",
            unit: "u:callaudio:1",
            record: { source: "mac-audio:macbook-pro-0001", kind: "call", key: "call-1" },
            item: "seg-3",
            day: "2026-11-18",
            at_ms: 1794990000000,
            from_s: 42,
            chat_key: "wa:alex",
            opens: { page: "days", day: "2026-11-18", focus: "u:callaudio:1" },
          },
        },
        {
          handle: "w1",
          prefix: "w",
          target_key: "episode:macbook-pro-0001:ep-1",
          meta: {
            kind: "episode",
            episode_id: "ep-1",
            machine: "macbook-pro-0001",
            day: "2026-11-18",
            app: "Arc",
            site: "makemytrip.example",
            title: "MakeMyTrip — Flights BLR to DEL",
            start_ms: 1794989520000,
            end_ms: 1794989820000,
            matched_at_ms: 1794989700000,
          },
        },
        {
          handle: "g0",
          prefix: "g",
          target_key: "group:payments:total:INR",
          meta: { kind: "group", title: "Payments total (INR)", row_ref: "row.synthetic", collection: "payments", sources: ["hdfc"] },
        },
      ];

      const res1 = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: loaded.epoch,
        nowMs: 1_000,
        entries: batch,
        nextCounters: { p: 2, c: 2, l: 2, i: 2, w: 2, g: 1 },
      });
      expect("committed" in res1).toBe(true);
      if (!("committed" in res1)) return;
      expect(res1.entries.map((e) => e.handle)).toEqual(["p0", "p1", "c1", "l1", "i1", "w1", "g0"]);
      expect(res1.counters).toEqual({ p: 2, c: 2, l: 2, i: 2, w: 2, g: 1 });

      const byHandle = ledger.v2Handles.lookupByHandles(scope, ["p0", "i1", "w1", "g0", "i999"]);
      expect(byHandle.epoch).toBe(loaded.epoch);
      expect(byHandle.entries.map((e) => e.handle).sort()).toEqual(["g0", "i1", "p0", "w1"]);
      const i1 = byHandle.entries.find((e) => e.handle === "i1")!;
      expect(i1.meta.kind).toBe("item");
      if (i1.meta.kind === "item") {
        expect(i1.meta.from_s).toBe(42);
        expect(i1.meta.opens).toEqual({ page: "days", day: "2026-11-18", focus: "u:callaudio:1" });
      }

      const byTarget = ledger.v2Handles.lookupByTargets(scope, ["person:alex", "episode:macbook-pro-0001:ep-1", "missing"]);
      expect(byTarget.entries.map((e) => e.handle).sort()).toEqual(["p1", "w1"]);

      const res2 = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: loaded.epoch,
        nowMs: 2_000,
        entries: [
          { handle: "p99", prefix: "p", target_key: "person:alex", meta: { kind: "person", entity_id: "person:alex", title: "Alex Rivera" } },
          { handle: "g0", prefix: "g", target_key: "group:stays:total", meta: { kind: "group", title: "Stays total", row_ref: "row.stays", collection: "stays" } },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 1, w: 1, g: 1 },
      });
      expect("committed" in res2).toBe(true);
      if (!("committed" in res2)) return;
      expect(res2.entries.map((e) => [e.target_key, e.handle])).toEqual([
        ["person:alex", "p1"],
        ["group:stays:total", "g1"],
      ]);
      expect(res2.counters).toEqual({ p: 2, c: 2, l: 2, i: 2, w: 2, g: 2 });
    } finally {
      ledger.close();
    }
  });

  it("handles batched lookups beyond 200 keys", () => {
    const { ledger } = freshLedger();
    try {
      const scope = "grant:g-large";
      const loaded = ledger.v2Handles.loadScope(scope);
      const entries: NewV2HandleEntry[] = [];
      for (let idx = 1; idx <= 260; idx++) {
        entries.push({
          handle: `i${idx}`,
          prefix: "i",
          target_key: `item:msg:${idx}`,
          meta: { kind: "item", title: `Message ${idx}`, family: "messages", day: "2026-11-18" },
        });
      }
      const res = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: loaded.epoch,
        nowMs: 5_000,
        entries,
        nextCounters: { p: 1, c: 1, l: 1, i: 261, w: 1, g: 1 },
      });
      expect("committed" in res).toBe(true);

      const handles = entries.map((e) => e.handle);
      const targets = entries.map((e) => e.target_key);
      expect(ledger.v2Handles.lookupByHandles(scope, handles).entries).toHaveLength(260);
      expect(ledger.v2Handles.lookupByTargets(scope, targets).entries).toHaveLength(260);
    } finally {
      ledger.close();
    }
  });

  it("fences commitBatch against stale epoch and active erasure", () => {
    const { ledger } = freshLedger();
    try {
      const scope = "chat:c-fence";
      const loaded = ledger.v2Handles.loadScope(scope);
      const entry: NewV2HandleEntry = {
        handle: "i1",
        prefix: "i",
        target_key: "item:fence:1",
        meta: { kind: "item", title: "Fenced", family: "notes", day: "2026-11-18" },
      };

      ledger.placeholders.beginErasure();
      const duringErasure = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: loaded.epoch,
        nowMs: 1_000,
        entries: [entry],
        nextCounters: { p: 1, c: 1, l: 1, i: 2, w: 1, g: 1 },
      });
      expect(duringErasure).toEqual({ erasing: true });
      ledger.placeholders.endErasure();

      const afterErasure = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: loaded.epoch,
        nowMs: 2_000,
        entries: [entry],
        nextCounters: { p: 1, c: 1, l: 1, i: 2, w: 1, g: 1 },
      });
      expect(afterErasure).toEqual({ staleEpoch: true });
      expect(ledger.v2Handles.lookupByHandles(scope, ["i1"]).entries).toEqual([]);

      const fresh = ledger.v2Handles.loadScope(scope);
      expect(fresh.epoch).toBeGreaterThan(loaded.epoch);
      const ok = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: fresh.epoch,
        nowMs: 3_000,
        entries: [entry],
        nextCounters: { p: 1, c: 1, l: 1, i: 2, w: 1, g: 1 },
      });
      expect("committed" in ok).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it("prunes grant:* after 30d and chat:* after 90d while preserving monotonic next_* counters", () => {
    const { ledger } = freshLedger();
    try {
      const baseMs = 1_700_000_000_000;
      const nowMs = baseMs + 100 * 86_400_000;
      const epoch = ledger.placeholders.epoch().epoch;

      const commitOne = (scope: string, updatedMs: number, prefixCount: number) => {
        const res = ledger.v2Handles.commitBatch({
          scope,
          readEpoch: epoch,
          nowMs: updatedMs,
          entries: [
            { handle: `i${prefixCount}`, prefix: "i", target_key: `item:${scope}:1`, meta: { kind: "item", title: "A", family: "notes", day: "2026-10-01" } },
            { handle: `i${prefixCount + 1}`, prefix: "i", target_key: `item:${scope}:2`, meta: { kind: "item", title: "B", family: "notes", day: "2026-10-01" } },
          ],
          nextCounters: { p: 1, c: 1, l: 1, i: prefixCount + 2, w: 1, g: 1 },
        });
        expect("committed" in res).toBe(true);
      };

      commitOne("grant:old", nowMs - GRANT_RETENTION_MS - 1_000, 10);
      commitOne("grant:fresh", nowMs - GRANT_RETENTION_MS + 60_000, 5);
      commitOne("chat:mid", nowMs - GRANT_RETENTION_MS - 10 * 86_400_000, 7);
      commitOne("chat:old", nowMs - CHAT_RETENTION_MS - 1_000, 20);

      const pruned = ledger.v2Handles.prune(nowMs);
      expect(pruned).toEqual({ grantScopesPruned: 1, chatScopesPruned: 1, entriesDeleted: 4 });

      expect(ledger.v2Handles.lookupByHandles("grant:old", ["i10", "i11"]).entries).toEqual([]);
      expect(ledger.v2Handles.lookupByHandles("chat:old", ["i20", "i21"]).entries).toEqual([]);
      expect(ledger.v2Handles.lookupByHandles("grant:fresh", ["i5", "i6"]).entries).toHaveLength(2);
      expect(ledger.v2Handles.lookupByHandles("chat:mid", ["i7", "i8"]).entries).toHaveLength(2);

      expect(ledger.v2Handles.loadScope("grant:old").counters.i).toBe(12);
      expect(ledger.v2Handles.loadScope("chat:old").counters.i).toBe(22);

      const secondPrune = ledger.v2Handles.prune(nowMs);
      expect(secondPrune).toEqual({ grantScopesPruned: 0, chatScopesPruned: 0, entriesDeleted: 0 });
    } finally {
      ledger.close();
    }
  });

  it("wipes all v2_handle_entries on ledger.forget() while preserving v2_handle_scopes.next_*", () => {
    const { ledger } = freshLedger();
    try {
      const epoch = ledger.placeholders.epoch().epoch;
      for (const scope of ["chat:c-erase", "grant:g-erase"]) {
        const res = ledger.v2Handles.commitBatch({
          scope,
          readEpoch: epoch,
          nowMs: 10_000,
          entries: [
            { handle: "p3", prefix: "p", target_key: `person:${scope}`, meta: { kind: "person", entity_id: "person:a", title: "Alex Rivera" } },
            { handle: "i5", prefix: "i", target_key: `item:${scope}`, meta: { kind: "item", title: "Note", family: "notes", day: "2026-11-18" } },
          ],
          nextCounters: { p: 4, c: 1, l: 1, i: 6, w: 1, g: 1 },
        });
        expect("committed" in res).toBe(true);
      }

      ledger.placeholders.beginErasure();
      ledger.forget([]);
      ledger.placeholders.endErasure();

      for (const scope of ["chat:c-erase", "grant:g-erase"]) {
        expect(ledger.v2Handles.lookupByHandles(scope, ["p3", "i5"]).entries).toEqual([]);
        const loaded = ledger.v2Handles.loadScope(scope);
        expect(loaded.counters.p).toBe(4);
        expect(loaded.counters.i).toBe(6);
        expect(loaded.isNewScope).toBe(false);
      }
    } finally {
      ledger.close();
    }
  });

  it("never reissues g0 after forget() or prune() once a scope row exists", () => {
    const { ledger } = freshLedger();
    try {
      const scope = "grant:g-no-reuse";
      const loaded1 = ledger.v2Handles.loadScope(scope);
      expect(loaded1.isNewScope).toBe(true);
      const first = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: loaded1.epoch,
        nowMs: 1_000,
        entries: [
          {
            handle: "g0",
            prefix: "g",
            target_key: "group:payments:total",
            meta: { kind: "group", title: "Payments total", row_ref: "row.p1", collection: "payments" },
          },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 1, w: 1, g: 1 },
      });
      expect("committed" in first && first.entries[0]!.handle === "g0").toBe(true);

      ledger.placeholders.beginErasure();
      ledger.forget([]);
      ledger.placeholders.endErasure();

      const loaded2 = ledger.v2Handles.loadScope(scope);
      expect(loaded2.isNewScope).toBe(false);
      const second = ledger.v2Handles.commitBatch({
        scope,
        readEpoch: loaded2.epoch,
        nowMs: 2_000,
        entries: [
          {
            handle: "g0",
            prefix: "g",
            target_key: "group:stays:total",
            meta: { kind: "group", title: "Stays total", row_ref: "row.s1", collection: "stays" },
          },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 1, w: 1, g: 1 },
      });
      expect("committed" in second).toBe(true);
      if (!("committed" in second)) return;
      expect(second.entries[0]!.handle).toBe("g1");
      expect(second.counters.g).toBe(2);
    } finally {
      ledger.close();
    }
  });

  it("prunes aged entries inside active grant:* (>30d) and chat:* (>90d) scopes while keeping fresh entries and counters", () => {
    const { ledger } = freshLedger();
    try {
      const nowMs = 1_750_000_000_000;
      const epoch = ledger.placeholders.epoch().epoch;

      const grantScope = "grant:active-mcp";
      ledger.v2Handles.commitBatch({
        scope: grantScope,
        readEpoch: epoch,
        nowMs: nowMs - GRANT_RETENTION_MS - 5_000,
        entries: [
          { handle: "i1", prefix: "i", target_key: "item:grant:old", meta: { kind: "item", title: "Old", family: "notes", day: "2026-09-01" } },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 2, w: 1, g: 1 },
      });
      ledger.v2Handles.commitBatch({
        scope: grantScope,
        readEpoch: epoch,
        nowMs: nowMs - 1_000,
        entries: [
          { handle: "i2", prefix: "i", target_key: "item:grant:fresh", meta: { kind: "item", title: "Fresh", family: "notes", day: "2026-11-29" } },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 3, w: 1, g: 1 },
      });

      const chatScope = "chat:active-session";
      ledger.v2Handles.commitBatch({
        scope: chatScope,
        readEpoch: epoch,
        nowMs: nowMs - CHAT_RETENTION_MS - 5_000,
        entries: [
          { handle: "i1", prefix: "i", target_key: "item:chat:old", meta: { kind: "item", title: "Old chat", family: "notes", day: "2026-07-01" } },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 2, w: 1, g: 1 },
      });
      ledger.v2Handles.commitBatch({
        scope: chatScope,
        readEpoch: epoch,
        nowMs: nowMs - 1_000,
        entries: [
          { handle: "i2", prefix: "i", target_key: "item:chat:fresh", meta: { kind: "item", title: "Fresh chat", family: "notes", day: "2026-11-29" } },
        ],
        nextCounters: { p: 1, c: 1, l: 1, i: 3, w: 1, g: 1 },
      });

      const pruned = ledger.v2Handles.prune(nowMs);
      expect(pruned).toEqual({ grantScopesPruned: 0, chatScopesPruned: 0, entriesDeleted: 2 });
      expect(ledger.v2Handles.lookupByHandles(grantScope, ["i1", "i2"]).entries.map((e) => e.handle)).toEqual(["i2"]);
      expect(ledger.v2Handles.lookupByHandles(chatScope, ["i1", "i2"]).entries.map((e) => e.handle)).toEqual(["i2"]);
      expect(ledger.v2Handles.loadScope(grantScope).counters.i).toBe(3);
      expect(ledger.v2Handles.loadScope(chatScope).counters.i).toBe(3);
    } finally {
      ledger.close();
    }
  });
});
