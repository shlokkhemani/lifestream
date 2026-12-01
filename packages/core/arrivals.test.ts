import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openHome, openHomeFolder, type ArrivalRow, type Guard, type HomeDb, type Json, type ReaderOutput } from "./index.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);
const object: Guard = (content) => (typeof content === "object" && content !== null && !Array.isArray(content) ? [] : ["not an object"]);
const GUARDS = { msg: object };
const SOURCE = "whatsapp:+15550000001:macbook-pro-0001";

function openWithClock(dir: string, clock: () => number): HomeDb {
  return openHome(openHomeFolder(dir), "migrate", { clock });
}

function read<T>(db: HomeDb, work: (view: ReturnType<HomeDb["view"]>) => T): T {
  const view = db.view();
  try {
    return work(view);
  } finally {
    view.close();
  }
}

describe("arrivals and prints in core", () => {
  const dir = mkdtempSync(join(tmpdir(), "core-arrivals-"));
  const report: Record<string, unknown> = {};

  afterAll(() => {
    writeFileSync(join(dir, "arrivals.json"), `${JSON.stringify(report, null, 2)}\n`);
    if (process.env.LIFESTREAM_KEEP_ARTIFACTS !== "1") rmSync(dir, { recursive: true, force: true });
  });

  it("records arrivals only for new and edited statements, never for repeat, restatement, replay, late, gone, reread-repeat, repair, or undo", () => {
    const homeDir = mkdtempSync(join(dir, "lander-"));
    let now = T0;
    const db = openWithClock(homeDir, () => now);
    const msg = (key: string, text: string): ReaderOutput => ({ kind: "msg", key, content: { text } as Json });
    const gone = (key: string): ReaderOutput => ({ kind: "msg", key, content: null, gone: true });
    const land = (id: string, stated_ms: number, slices: ReaderOutput[][], reread = false) => db.commit((tx) => {
      const run = tx.tables.runs.start({ kind: "import", subject: `${SOURCE} ${id}`, started_ms: stated_ms });
      const landed = slices.map((rows) => tx.records.land(run, { id, source: SOURCE, stated_ms, reread }, rows, GUARDS, { has: () => true }));
      tx.tables.runs.end(run, { ended_ms: stated_ms, outcome: "ok" });
      return { run, landed };
    });
    const all = (): ArrivalRow[] => read(db, (view) => view.tables.arrivals.after(0, 100));

    try {
      expect(read(db, (view) => view.tables.arrivals.top())).toBe(0);
      expect(read(db, (view) => view.tables.arrivals.startOf(T0))).toBe(0);

      now = T0 + 1_000;
      const first = land("d1", T0, [[msg("m1", "hello"), msg("m2", "world"), gone("m3")]]);
      expect(first.landed[0]).toMatchObject({ new: 2, gone: 1 });
      const afterFirst = all();
      expect(afterFirst).toHaveLength(2);
      expect(afterFirst.map((row) => [row.at_ms, row.seq, row.family])).toEqual([
        [T0 + 1_000, 1, null],
        [T0 + 1_000, 2, null],
      ]);

      now = T0 + 2_000;
      const restated = land("d2", T0 + 10_000, [[msg("m1", "hello")]]);
      expect(restated.landed[0]).toMatchObject({ restated: 1 });
      expect(all()).toHaveLength(2);

      now = T0 + 3_000;
      const restatedSameHead = land("d1", T0, [[msg("m1", "hello"), msg("m2", "world")]]);
      expect(restatedSameHead.landed[0]).toMatchObject({ restated: 2 });
      expect(all()).toHaveLength(2);

      now = T0 + 4_000;
      const edited = land("d3", T0 + 20_000, [[msg("m1", "hello edited"), gone("m2")]]);
      expect(edited.landed[0]).toMatchObject({ changed: 1, gone: 1 });
      const afterEdit = all();
      expect(afterEdit).toHaveLength(3);
      expect(afterEdit[2]).toMatchObject({ at_ms: T0 + 4_000, family: null, item: null, input: null });
      expect(read(db, (view) => view.statementAt(afterEdit[2]!.seq!))).toMatchObject({ key: "m1" });

      now = T0 + 4_500;
      const replayed = land("d1", T0, [[msg("m1", "hello")]]);
      expect(replayed.landed[0]).toMatchObject({ replayed: 1 });
      expect(all()).toHaveLength(3);

      now = T0 + 5_000;
      const reopened = land("d4", T0 + 30_000, [[msg("m2", "back")]]);
      expect(reopened.landed[0]).toMatchObject({ changed: 1 });
      expect(all()).toHaveLength(4);

      now = T0 + 6_000;
      const late = land("d-old", T0 + 5_000, [[msg("m1", "stale edit")]]);
      expect(late.landed[0]).toMatchObject({ late: 1 });
      expect(all()).toHaveLength(4);

      now = T0 + 7_000;
      const sliced = land("d-sliced", T0 + 40_000, [[msg("m4", "v1")], [msg("m4", "v2")]]);
      expect(sliced.landed.map((each) => [each.new, each.duplicated])).toEqual([[1, 0], [0, 1]]);
      expect(all()).toHaveLength(5);

      now = T0 + 8_000;
      const rereadRepeat = land("d-sliced", T0 + 40_000, [[msg("m4", "v3")]], true);
      expect(rereadRepeat.landed[0]).toMatchObject({ duplicated: 1 });
      expect(all()).toHaveLength(5);

      now = T0 + 9_000;
      const rereadNew = land("d-sliced", T0 + 40_000, [[msg("m5", "first seen on reread")]], true);
      expect(rereadNew.landed[0]).toMatchObject({ new: 1 });
      expect(all()).toHaveLength(6);

      now = T0 + 10_000;
      const plan = read(db, (view) => view.planRepair({ source: SOURCE, fix: (head) => head.key === "m1" ? { content: { text: "repaired" } } : "keep" }));
      const repairRun = db.commit((tx) => {
        const run = tx.tables.runs.start({ kind: "repair", subject: SOURCE, started_ms: now });
        tx.records.applyRepair(run, plan, { has: () => true });
        return run;
      });
      expect(all()).toHaveLength(6);

      now = T0 + 11_000;
      const undoPlan = read(db, (view) => view.planUndo(repairRun));
      db.commit((tx) => {
        const run = tx.tables.runs.start({ kind: "repair", subject: `undo ${repairRun}`, started_ms: now });
        tx.records.applyRepair(run, undoPlan, { has: () => true });
      });
      expect(all()).toHaveLength(6);

      report.lander = { arrivals: all().length, top: read(db, (view) => view.tables.arrivals.top()) };
    } finally {
      db.close();
    }
  });

  it("supports answered deduplication, paging, startOf across pages, and 30-day pruning", () => {
    const homeDir = mkdtempSync(join(dir, "arrivals-ops-"));
    let now = T0;
    const db = openWithClock(homeDir, () => now);
    try {
      const first = db.commit((tx) => tx.tables.arrivals.answered("voice", "voice:abc", "sha256:in1", T0 + 1_000));
      const dup = db.commit((tx) => tx.tables.arrivals.answered("voice", "voice:abc", "sha256:in1", T0 + 2_000));
      const edited = db.commit((tx) => tx.tables.arrivals.answered("voice", "voice:abc", "sha256:in2", T0 + 3_000));
      const other = db.commit((tx) => tx.tables.arrivals.answered("callaudio", "part:1", "sha256:in1", T0 + 4_000));
      expect([first, dup, edited, other]).toEqual([true, false, true, true]);

      const rows = read(db, (view) => view.tables.arrivals.after(0, 10));
      expect(rows).toEqual([
        { n: 1, at_ms: T0 + 1_000, seq: null, family: "voice", item: "voice:abc", input: "sha256:in1" },
        { n: 2, at_ms: T0 + 3_000, seq: null, family: "voice", item: "voice:abc", input: "sha256:in2" },
        { n: 3, at_ms: T0 + 4_000, seq: null, family: "callaudio", item: "part:1", input: "sha256:in1" },
      ]);
      expect(read(db, (view) => view.tables.arrivals.at(2))).toEqual(rows[1]);
      expect(read(db, (view) => view.tables.arrivals.at(999))).toBeUndefined();
      expect(read(db, (view) => view.tables.arrivals.after(1, 1))).toEqual([rows[1]]);
      expect(read(db, (view) => view.tables.arrivals.top())).toBe(3);

      expect(read(db, (view) => view.tables.arrivals.startOf(T0))).toBe(0);
      expect(read(db, (view) => view.tables.arrivals.startOf(T0 + 1_000))).toBe(0);
      expect(read(db, (view) => view.tables.arrivals.startOf(T0 + 1_001))).toBe(1);
      expect(read(db, (view) => view.tables.arrivals.startOf(T0 + 3_000))).toBe(1);
      expect(read(db, (view) => view.tables.arrivals.startOf(T0 + 4_001))).toBe(3);

      db.commit((tx) => {
        for (let i = 0; i < 600; i++) tx.tables.arrivals.answered("voice", `voice:bulk-${i}`, "sha256:bulk", T0 + 10_000 + i * 1_000);
      });
      const top = read(db, (view) => view.tables.arrivals.top());
      expect(top).toBe(603);
      const cutN = read(db, (view) => view.tables.arrivals.startOf(T0 + 10_000 + 50 * 1_000));
      expect(cutN).toBe(53);
      expect(read(db, (view) => view.tables.arrivals.after(cutN, 1))[0]).toMatchObject({ n: 54, at_ms: T0 + 10_000 + 50 * 1_000 });

      const prunedNone = db.commit((tx) => tx.tables.arrivals.prune(T0 + 1_000 + 30 * DAY_MS));
      expect(prunedNone).toBe(0);
      const pruned = db.commit((tx) => tx.tables.arrivals.prune(T0 + 10_000 + 550 * 1_000 + 30 * DAY_MS));
      expect(pruned).toBe(553);
      const remaining = read(db, (view) => view.tables.arrivals.after(0, 100));
      expect(remaining).toHaveLength(50);
      expect(remaining[0]).toMatchObject({ n: 554, at_ms: T0 + 10_000 + 550 * 1_000 });

      report.ops = { top, cutN, pruned, remaining: remaining.length };
    } finally {
      db.close();
    }
  });

  it("merges prints on (day, inputs) conflict and prunes rows older than 48h while keeping each day's latest inputs", () => {
    const homeDir = mkdtempSync(join(dir, "prints-"));
    const db = openWithClock(homeDir, () => T0);
    try {
      expect(read(db, (view) => view.tables.prints.of("2026-11-26", "in-a"))).toBeUndefined();

      db.commit((tx) => {
        tx.tables.prints.put("2026-11-26", "in-a", { messages: 10, voice: 5 }, 20, T0);
        tx.tables.prints.put("2026-11-26", "in-a", { messages: 8, voice: 9, mail: 4 }, 15, T0 + 1_000);
        tx.tables.prints.put("2026-11-26", "in-a", { messages: 12 }, 25, T0 + 500);
      });
      expect(read(db, (view) => view.tables.prints.of("2026-11-26", "in-a"))).toEqual({
        day: "2026-11-26",
        inputs: "in-a",
        seqs: { mail: 4, messages: 12, voice: 9 },
        n: 25,
        at_ms: T0 + 1_000,
      });

      const pruneAt = T0 + 100 * HOUR_MS;
      const cutoff = pruneAt - 48 * HOUR_MS;
      db.commit((tx) => {
        tx.tables.prints.put("2026-11-20", "only-old", { messages: 1 }, 1, cutoff - 10 * HOUR_MS);
        tx.tables.prints.put("2026-11-21", "old-1", { messages: 1 }, 1, cutoff - 10 * HOUR_MS);
        tx.tables.prints.put("2026-11-21", "old-2", { messages: 2 }, 2, cutoff - 5 * HOUR_MS);
        tx.tables.prints.put("2026-11-22", "old-before-fresh", { messages: 1 }, 1, cutoff - 1);
        tx.tables.prints.put("2026-11-22", "fresh-exact", { messages: 2 }, 2, cutoff);
        tx.tables.prints.put("2026-11-23", "fresh-1", { messages: 1 }, 1, cutoff + HOUR_MS);
        tx.tables.prints.put("2026-11-23", "fresh-2", { messages: 2 }, 2, cutoff + 2 * HOUR_MS);
        tx.tables.prints.put("2026-11-24", "tie-a", { messages: 1 }, 1, cutoff - HOUR_MS);
        tx.tables.prints.put("2026-11-24", "tie-b", { messages: 2 }, 2, cutoff - HOUR_MS);
      });

      const pruned = db.commit((tx) => tx.tables.prints.prune(pruneAt));
      expect(pruned).toBe(3);
      read(db, (view) => {
        expect(view.tables.prints.of("2026-11-26", "in-a")).toBeDefined();
        expect(view.tables.prints.of("2026-11-20", "only-old")).toBeDefined();
        expect(view.tables.prints.of("2026-11-21", "old-1")).toBeUndefined();
        expect(view.tables.prints.of("2026-11-21", "old-2")).toBeDefined();
        expect(view.tables.prints.of("2026-11-22", "old-before-fresh")).toBeUndefined();
        expect(view.tables.prints.of("2026-11-22", "fresh-exact")).toBeDefined();
        expect(view.tables.prints.of("2026-11-23", "fresh-1")).toBeDefined();
        expect(view.tables.prints.of("2026-11-23", "fresh-2")).toBeDefined();
        expect(view.tables.prints.of("2026-11-24", "tie-a")).toBeUndefined();
        expect(view.tables.prints.of("2026-11-24", "tie-b")).toBeDefined();
      });

      report.prints = { pruned };
    } finally {
      db.close();
    }
  });
});
