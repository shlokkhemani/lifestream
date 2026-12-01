import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openHome, openHomeFolder, type EnrichmentRow, type HomeDb, type JobRow, type JsonObject, type ReaderOutput } from "@lifestreamprotocol/core";
import {
  CALL_SUMMARY, CALL_TRANSCRIPT, callaudioFamily, VOICE_TRANSCRIPT, voiceFamily, type Family,
} from "@lifestreamprotocol/families";
import { planKind } from "./asks.js";
import { extractCursor, extractKind, readDayHead, rebuildExtracts, renderKind } from "./derive.js";
import { familyFingerprint, fingerprintParts } from "./due.js";
import { LANE, type HelperEnv, type Kind, type Main, type Running } from "./jobs.js";
import { homeOf } from "./registry.js";
import { effective } from "./settings.js";
import fakeRegistry, { fakeRows } from "./test/fakes.js";
import { artifact, makeRoot, removeRoot } from "./test/harness-root.js";

const DAY = "2026-11-26";
const OTHER_DAY = "2026-11-25";
const SOURCE = "apple-notes:local:device-01";
const CONTACTS = "apple-contacts:local:device-a";
const at = (day: string, hour: number) => Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);
const note = (key: string, text: string, ms: number, extra: JsonObject = {}): ReaderOutput =>
  ({ kind: "note", key, content: { text, at: ms, ...extra }, time: { start_ms: ms, precision: "ms" } });

type PlanChunk = Parameters<NonNullable<typeof planKind.chunk>>[2];
type PlanState = NonNullable<ReturnType<NonNullable<typeof planKind.begin>>>["state"];

function read<T>(db: HomeDb, work: (view: ReturnType<HomeDb["view"]>) => T): T {
  const view = db.view();
  try {
    return work(view);
  } finally {
    view.close();
  }
}

describe("arrival writes in home and families", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) removeRoot(root);
  });

  it("declares told on voice and callaudio without changing family fingerprints", () => {
    const voice = voiceFamily([]);
    const callaudio = callaudioFamily({ zone: "UTC", calls: [], books: [] })([]);
    expect(voice.told).toEqual([VOICE_TRANSCRIPT]);
    expect(callaudio.told).toEqual([CALL_TRANSCRIPT]);
    expect(callaudio.told).not.toContain(CALL_SUMMARY);

    const day = { zone: "UTC", day_start_hour: 0 };
    for (const family of [voice, callaudio]) {
      const { told: _ignored, ...withoutTold } = family;
      expect(fingerprintParts(family, day)).toEqual(fingerprintParts(withoutTold as Family, day));
      expect(familyFingerprint(family, day)).toEqual(familyFingerprint(withoutTold as Family, day));
    }
  });

  it("writes one arrival per (family, item, input_hash) when a told prompt ends, and none on retries, non-told prompts, or stale plans", () => {
    const root = makeRoot("lifestream-arrivals-plan-", { sources: { [SOURCE]: "fake-rows" } });
    roots.push(root);
    let now = Date.UTC(2026, 10, 26, 14, 0, 0);
    const db = openHome(openHomeFolder(root), "migrate", { clock: () => now });
    const voice = voiceFamily([]);
    const callaudio = callaudioFamily({ zone: "UTC", calls: [], books: [] })([]);
    const { told: _noTold, ...plainVoice } = voice;
    const other: Family = { ...plainVoice, name: "other" };
    const main = {
      families: new Map<string, Family>([
        [voice.name, voice],
        [callaudio.name, callaudio],
        ["other", other],
      ]),
      now: () => now,
    } as unknown as Main;

    const putExtract = (family: string, unit: string, reading: string, code: string) => db.commit((tx) => {
      tx.derived.extracts.put({
        family, unit, reading, code, content: { unit }, start_ms: now, end_ms: now, days: [DAY], items: [], seq: 1,
      });
    });

    const runChunk = (family: string, chunk: PlanChunk) => {
      const running: Running<PlanState> = {
        job: { id: 1, kind: "plan", key: family, lane: LANE.live, not_before_ms: 0, started_ms: now } as JobRow,
        state: { planned: 0, set_aside: 0, rows: 0 },
      };
      for (const slice of planKind.chunk!(main, running, chunk)) db.commit((tx) => slice.work(tx));
      return running.state;
    };

    const enrichment = (family: string, item: string, prompt: string, input_hash: string, state: EnrichmentRow["state"], content: EnrichmentRow["content"], reply_key: string | null = "reply-1"): EnrichmentRow => ({
      family, item, prompt, input_hash, reply_key, reused_from: null, content, state,
    });

    try {
      putExtract("voice", "u1", "r1", "2");
      const marks1 = read(db, (view) => view.tables.dirty.marks("voice", "u1"))!;
      now += 1_000;
      runChunk("voice", [{ unit: "u1", marks: marks1 + 99, read: { reading: "r1", code: "2" }, rows: [enrichment("voice", "voice:a", VOICE_TRANSCRIPT, "in-1", "done", "hello")], asks: [], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.after(0, 10))).toEqual([]);

      now += 1_000;
      runChunk("voice", [{ unit: "u1", marks: marks1, read: { reading: "r1", code: "2" }, rows: [], asks: [{ family: "voice", item: "voice:a", prompt: VOICE_TRANSCRIPT, version: 1, input_hash: "in-1", unit: "u1", work_id: "w", at_key: now, started: false, waits: null, retry_ms: now + 60_000, given_up: null, unhideable: null, state: "pending" }], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.after(0, 10))).toEqual([]);

      db.commit((tx) => tx.tables.dirty.wake("voice", "u1"));
      const marks2 = read(db, (view) => view.tables.dirty.marks("voice", "u1"))!;
      now += 1_000;
      runChunk("voice", [{ unit: "u1", marks: marks2, read: { reading: "r1", code: "2" }, rows: [enrichment("voice", "voice:a", VOICE_TRANSCRIPT, "in-1", "done", "first transcript")], asks: [], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.after(0, 10))).toEqual([
        { n: 1, at_ms: now, seq: null, family: "voice", item: "voice:a", input: "in-1" },
      ]);

      db.commit((tx) => tx.tables.dirty.wake("voice", "u1"));
      const marks3 = read(db, (view) => view.tables.dirty.marks("voice", "u1"))!;
      now += 1_000;
      runChunk("voice", [{ unit: "u1", marks: marks3, read: { reading: "r1", code: "2" }, rows: [enrichment("voice", "voice:a", VOICE_TRANSCRIPT, "in-1", "done", "re-asked prompt v2", "reply-2")], asks: [], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.after(0, 10))).toHaveLength(1);

      db.commit((tx) => tx.tables.dirty.wake("voice", "u1"));
      const marks4 = read(db, (view) => view.tables.dirty.marks("voice", "u1"))!;
      now += 1_000;
      runChunk("voice", [{ unit: "u1", marks: marks4, read: { reading: "r1", code: "2" }, rows: [enrichment("voice", "voice:a", VOICE_TRANSCRIPT, "in-2", "done", "edited audio transcript", "reply-3")], asks: [], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.after(0, 10))).toHaveLength(2);
      expect(read(db, (view) => view.tables.arrivals.at(2))).toEqual({ n: 2, at_ms: now, seq: null, family: "voice", item: "voice:a", input: "in-2" });

      putExtract("voice", "u2", "r2", "2");
      const marksU2 = read(db, (view) => view.tables.dirty.marks("voice", "u2"))!;
      now += 1_000;
      runChunk("voice", [{ unit: "u2", marks: marksU2, read: { reading: "r2", code: "2" }, rows: [enrichment("voice", "voice:b", VOICE_TRANSCRIPT, "in-b", "given-up", null, null)], asks: [], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.at(3))).toEqual({ n: 3, at_ms: now, seq: null, family: "voice", item: "voice:b", input: "in-b" });

      putExtract("voice", "u3", "r3", "2");
      const marksU3 = read(db, (view) => view.tables.dirty.marks("voice", "u3"))!;
      now += 1_000;
      runChunk("voice", [{ unit: "u3", marks: marksU3, read: { reading: "r3", code: "2" }, rows: [enrichment("voice", "voice:c", VOICE_TRANSCRIPT, "in-c", "refused", null, null)], asks: [], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.at(4))).toEqual({ n: 4, at_ms: now, seq: null, family: "voice", item: "voice:c", input: "in-c" });

      putExtract("callaudio", "c1", "rc1", "2");
      const marksC1 = read(db, (view) => view.tables.dirty.marks("callaudio", "c1"))!;
      now += 1_000;
      runChunk("callaudio", [{
        unit: "c1", marks: marksC1, read: { reading: "rc1", code: "2" },
        rows: [
          enrichment("callaudio", "call:summary", CALL_SUMMARY, "in-sum", "done", { title: "Call", summary: "Brief" }),
          enrichment("callaudio", "call:part-1", CALL_TRANSCRIPT, "in-part", "done", { segments: [] }),
        ],
        asks: [], gone: [], dropped: [],
      }]);
      expect(read(db, (view) => view.tables.arrivals.after(0, 10))).toHaveLength(5);
      expect(read(db, (view) => view.tables.arrivals.at(5))).toEqual({ n: 5, at_ms: now, seq: null, family: "callaudio", item: "call:part-1", input: "in-part" });

      putExtract("other", "o1", "ro1", "2");
      const marksO1 = read(db, (view) => view.tables.dirty.marks("other", "o1"))!;
      now += 1_000;
      runChunk("other", [{ unit: "o1", marks: marksO1, read: { reading: "ro1", code: "2" }, rows: [enrichment("other", "other:1", VOICE_TRANSCRIPT, "in-o", "done", "ignored")], asks: [], gone: [], dropped: [] }]);
      expect(read(db, (view) => view.tables.arrivals.after(0, 10))).toHaveLength(5);

      artifact(root, "arrivals-plan", { arrivals: read(db, (view) => view.tables.arrivals.after(0, 20)) });
    } finally {
      db.close();
    }
  });

  it("writes prints on both file-written and unchanged renders, omitting labels-only families and families with pending rereads", async () => {
    const root = makeRoot("lifestream-arrivals-render-", {
      sources: { [SOURCE]: "fake-rows", [CONTACTS]: "fake-rows" },
      settings: { "families.notes": { per: "hour" } },
    });
    roots.push(root);
    let now = Date.UTC(2026, 10, 26, 20, 0, 0);
    const settings = effective(root).settings;
    const registry = fakeRegistry(settings, homeOf(openHomeFolder(root)));
    const db = openHome(openHomeFolder(root), "migrate", { clock: () => now });
    const reader = openHome(openHomeFolder(root), "read");
    const blobs = openHomeFolder(root).blobs(join(root, "blobs"));
    const main = {
      folder: openHomeFolder(root), settings, registry, families: new Map(registry.families.map((family) => [family.name, family])), now: () => now,
    } as unknown as Main;
    const env = { folder: openHomeFolder(root), settings, registry, db: reader, blobs, committed: async () => undefined } as unknown as HelperEnv;

    const drive = async <D, C, R, S>(kind: Kind<D, C, R, S>, key: string) => {
      for (let id = 1; ; id++) {
        const job = { id, kind: kind === renderKind as unknown ? "render" : "extract", key, lane: LANE.backfill, not_before_ms: 0, started_ms: now } as JobRow;
        const begun = db.commit((tx) => kind.begin!(main, tx, job));
        if (begun === null) return;
        const running: Running<S> = { job, state: begun.state };
        const steps = kind.helper(env, { job: id, kind: job.kind, key, lane: LANE.backfill, now_ms: now, data: begun.data });
        let next = await steps.next();
        for (; next.done !== true; next = await steps.next()) {
          for (const slice of kind.chunk?.(main, running, next.value) ?? []) {
            slice.settle?.();
            db.commit((tx) => slice.work(tx));
          }
        }
        db.commit((tx) => kind.done(main, tx, running, next.value as R));
        if (running.again === undefined) return;
      }
    };

    let deliveries = 0;
    const land = (rows: ReaderOutput[]) => db.commit((tx) => {
      const run = tx.tables.runs.start({ kind: "import", subject: SOURCE, started_ms: now });
      tx.records.land(run, { id: `${SOURCE}/${++deliveries}`, source: SOURCE, stated_ms: now }, rows, fakeRows.kinds, { has: () => true });
      tx.tables.runs.end(run, { ended_ms: now, outcome: "ok" });
    });

    try {
      db.commit((tx) => {
        for (const family of registry.families) rebuildExtracts(tx, family.name, now);
      });

      land([note("n1", "first day note", at(DAY, 10))]);
      for (const family of registry.families) await drive(extractKind, family.name);
      await drive(renderKind, "days");

      const firstInputs = readDayHead(openHomeFolder(root), DAY)!.inputs;
      const firstPrint = read(db, (view) => view.tables.prints.of(DAY, firstInputs));
      expect(firstPrint).toBeDefined();
      expect(firstPrint!.seqs).not.toHaveProperty("labels");
      expect(firstPrint!.seqs.notes).toBe(1);
      expect(firstPrint!.seqs).toHaveProperty("screen");
      expect(firstPrint!.n).toBe(1);

      now += 60_000;
      land([note("n2", "previous day note", at(OTHER_DAY, 10))]);
      await drive(extractKind, "notes");
      db.commit((tx) => tx.tables.dirty.days([DAY]));
      await drive(renderKind, "days");

      const secondInputs = readDayHead(openHomeFolder(root), DAY)!.inputs;
      expect(secondInputs).toBe(firstInputs);
      const secondPrint = read(db, (view) => view.tables.prints.of(DAY, firstInputs));
      expect(secondPrint).toMatchObject({
        day: DAY,
        inputs: firstInputs,
        n: 2,
        at_ms: now,
      });
      expect(secondPrint!.seqs.notes).toBe(2);

      now += 60_000;
      land([note("n3", "carried unit note", at(DAY, 11))]);
      await drive(extractKind, "notes");
      db.commit((tx) => {
        tx.records.carryUnits("notes", ["u-carried"]);
        tx.tables.dirty.days([DAY]);
      });
      await drive(renderKind, "days");

      const thirdInputs = readDayHead(openHomeFolder(root), DAY)!.inputs;
      expect(thirdInputs).not.toBe(firstInputs);
      const thirdPrint = read(db, (view) => view.tables.prints.of(DAY, thirdInputs));
      expect(thirdPrint).toBeDefined();
      expect(thirdPrint!.seqs).not.toHaveProperty("notes");
      expect(thirdPrint!.seqs).toHaveProperty("screen");
      expect(thirdPrint!.n).toBe(3);

      now += 60_000;
      db.commit((tx) => {
        tx.tables.cursors.move(extractCursor("notes"), { reread: tx.records.newestReread(), at_ms: now });
        tx.tables.dirty.days([DAY]);
      });
      await drive(renderKind, "days");

      const fourthPrint = read(db, (view) => view.tables.prints.of(DAY, thirdInputs));
      expect(fourthPrint!.seqs.notes).toBe(3);

      artifact(root, "arrivals-render", { firstPrint, secondPrint, thirdPrint, fourthPrint });
    } finally {
      reader.close();
      db.close();
    }
  });
});
