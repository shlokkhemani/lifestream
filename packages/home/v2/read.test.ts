import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  civilDay,
  openHome,
  openHomeFolder,
  type DaySettings,
  type Guard,
  type HomeDb,
  type HomeFolder,
  type ReaderOutput,
  type RecordRef,
} from "@lifestreamprotocol/core";
import type { DayAtom, DayFileFact, Family } from "@lifestreamprotocol/families";
import { openLedger, type V2HandleEntry } from "@lifestreamprotocol/model";
import type { Access } from "@lifestreamprotocol/privacy";
import { ENTITY_DIR_OWN, writeEntityDirectory } from "../directory.js";
import { openPeopleDb } from "../test/people-db.js";
import { presenceOver, type Presence } from "../presence.js";
import { Refusal } from "../refusal.js";
import type { ScreenSegment, ScreenSource } from "../screen-index.js";
import { assertPoint, assertWalk, Work } from "../work.js";
import { parseCountRequest, parseReadRequest, V2Error, type ParseContext, type ParsedReadRequest } from "./contract.js";
import { executeCount } from "./count.js";
import { openFullV2Gate, openV2Gate, type V2Gate } from "./gate.js";
import type { V2ReadWireData } from "./draft.js";
import {
  decodeArrivalMark as handlesDecodeArrivalMark,
  encodeArrivalMark as handlesEncodeArrivalMark,
  encodeGroupRowRef,
  V2CursorBook,
  V2HandleBook,
} from "./handles.js";
import { IndexV2, type BurstItemInput } from "./index-db.js";
import { recomputeThreadActivity } from "./lookup.js";
import {
  decodeArrivalMark,
  encodeArrivalMark,
  executeRead,
  READ_INDEX_DAY_INPUTS_SQL,
  READ_RECENT_DAY_TOTALS_SQL,
  READ_RECENT_UNITS_SQL,
  READ_THREAD_DAY_UNITS_SQL,
  type DayDocumentWithSchedule,
  type ReadCursorState,
  type ReadEnv,
  type V2ReadImage,
} from "./read.js";
import { mintDraft } from "./mint.js";
import { toReadDraft } from "./reader.js";
import type { V2ReadData, V2ReadFullData, V2ReadSummaryData } from "./render.js";
import { readScreenV2, ScreenV2Index } from "./screen-db.js";

const CLOCK_UTC: DaySettings = { zone: "UTC", day_start_hour: 0 };
const ALL = () => true;
const NOW_MS = Date.parse("2026-11-30T12:00:00Z");
const PARSE_CTX: ParseContext = { now_ms: NOW_MS, settings: CLOCK_UTC };

function makeAccess(allow: Access["allow"], window: Access["window"] = null): Access {
  return { allow, items: [], not: [], only: [], window, hide: "none", shown: [] };
}

function makeHandle(handle: string, meta: V2HandleEntry["meta"], targetKey: string): V2HandleEntry {
  return {
    scope: "test",
    handle,
    prefix: handle[0] as V2HandleEntry["prefix"],
    target_key: targetKey,
    meta,
    created_ms: NOW_MS,
  };
}

const OBJECT_GUARD: Guard = (content) =>
  typeof content === "object" && content !== null && !Array.isArray(content) ? [] : ["not an object"];
const TEST_GUARDS: Record<string, Guard> = {
  note: OBJECT_GUARD,
  photo: OBJECT_GUARD,
  "voice-note": OBJECT_GUARD,
  fix: OBJECT_GUARD,
  event: OBJECT_GUARD,
};

let scratch: string;
let folder: HomeFolder;
let indexDbFile: string;
let screenDbFile: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "lifestream-v2-read-"));
  mkdirSync(join(scratch, "days"), { recursive: true });
  folder = openHomeFolder(scratch);
  indexDbFile = join(scratch, "machine", "search", "home-1", "index-v2.db");
  screenDbFile = join(scratch, "machine", "search", "home-1", "screen-v2.db");
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function openFreshIndex(): IndexV2 {
  const index = IndexV2.write(folder, indexDbFile, ALL, 0, { clock: CLOCK_UTC, meaning: false });
  index.finish();
  return IndexV2.write(folder, indexDbFile, ALL, 0, { clock: CLOCK_UTC, meaning: false });
}

function landRows(db: HomeDb, source: string, statedMs: number, rows: readonly ReaderOutput[], delivId = `${source}@${statedMs}`): void {
  db.commit((tx) => {
    const run = tx.tables.runs.start({ kind: "import", subject: source, started_ms: statedMs });
    tx.records.land(run, { id: delivId, source, stated_ms: statedMs }, rows, TEST_GUARDS, { has: () => true });
    tx.tables.runs.end(run, { ended_ms: statedMs, outcome: "ok" });
  });
}

function writeDayDoc(day: string, atoms: DayAtom[], opts: { scheduled?: boolean; inputs?: string } = {}): void {
  const startMs = Date.parse(`${day}T00:00:00Z`);
  const doc: DayDocumentWithSchedule = {
    day,
    zone: "UTC",
    day_start_hour: 0,
    window: { start_ms: startMs, end_ms: startMs + 86_400_000 },
    renderer: "test",
    inputs: opts.inputs ?? `inputs-${day}`,
    counts: { total: atoms.length, per_family: {} },
    coverage: [],
    atoms,
    facts: [],
    ...(opts.scheduled === true ? { scheduled: true } : {}),
  };
  writeFileSync(join(scratch, "days", `${day}.day.json`), JSON.stringify(doc), "utf8");
}

function readDayDoc(day: string): DayDocumentWithSchedule | null {
  try {
    return JSON.parse(readFileSync(join(scratch, "days", `${day}.day.json`), "utf8")) as DayDocumentWithSchedule;
  } catch {
    return null;
  }
}

interface PrintedCursor {
  readonly id: string;
  readonly state: ReadCursorState;
}

interface PrintedPage {
  readonly text: string;
  readonly block: V2ReadData;
  readonly lines: readonly string[];
  readonly prev?: PrintedCursor;
  readonly next?: PrintedCursor;
}

interface PagePrinter {
  print(req: ParsedReadRequest, env: ReadEnv, state?: ReadCursorState): Promise<PrintedPage>;
  handles(list: readonly string[]): Map<string, V2HandleEntry>;
  close(): void;
}

function linesOf(block: V2ReadData): string[] {
  if (block.kind === "context") return block.days.flatMap((day) => day.items.map((item) => item.text));
  if (block.kind === "items" || block.kind === "group" || block.kind === "entity") {
    return (block.days ?? []).flatMap((day) => day.entries.map((entry) => (entry.kind === "screen" ? `${entry.app} ${entry.title}` : entry.text)));
  }
  return [];
}

function openPagePrinter(): PagePrinter {
  const ledger = openLedger(folder, { mode: "migrate" });
  const book = new V2HandleBook({
    loadScope: (scope) => ledger.v2Handles.loadScope(scope),
    lookupByHandles: (scope, handles) => ledger.v2Handles.lookupByHandles(scope, handles),
    lookupByTargets: (scope, targetKeys) => ledger.v2Handles.lookupByTargets(scope, targetKeys),
    commitBatch: (input) => ledger.v2Handles.commitBatch(input),
  });
  const cursorBook = new V2CursorBook({ startAt: 1 });
  const scope = "grant:read-pages";
  return {
    async print(req, env, state) {
      const res = executeRead(req, env, state);
      const draft = toReadDraft({
        req,
        res,
        hydratedImages: [],
        clock: CLOCK_UTC,
        nowMs: NOW_MS,
        defaultMachine: "macbook-pro-0001",
        resolvedHandles: env.handles ?? new Map(),
        threadInfo: () => ({}),
        episodeMachine: () => undefined,
        indexRevision: "gen1:1",
      });
      const session = await book.openSession(scope);
      const allocator = session.stageAllocator();
      const minted = await mintDraft({
        draft,
        scope,
        epoch: session.readEpoch,
        rawFilter: {},
        allocator,
        cursorBook,
        categoryMap: new Map(),
        clock: CLOCK_UTC,
        nowMs: NOW_MS,
      });
      await allocator.commit(NOW_MS);
      const data = minted.wire.data as V2ReadWireData;
      const block = "blocks" in data ? data.blocks[0]! : data;
      const cursorOf = (id: string | null | undefined): PrintedCursor | undefined =>
        id === null || id === undefined ? undefined : { id, state: cursorBook.get<ReadCursorState>(scope, session.readEpoch, id).state };
      const prev = "prev_cursor" in block ? cursorOf(block.prev_cursor) : undefined;
      const next = "next_cursor" in block ? cursorOf(block.next_cursor) : undefined;
      return {
        text: minted.wire.text,
        block,
        lines: linesOf(block),
        ...(prev === undefined ? {} : { prev }),
        ...(next === undefined ? {} : { next }),
      };
    },
    handles: (list) => new Map(ledger.v2Handles.lookupByHandles(scope, list).entries.map((entry) => [entry.handle, entry])),
    close: () => ledger.close(),
  };
}

function cursorRequest(cursor: PrintedCursor, maxChars: number): ParsedReadRequest {
  return { ...parseReadRequest({ cursor: cursor.id }, PARSE_CTX), max_chars: maxChars };
}

function shortAtom(day: string, n: number, minute: number, text: string): DayAtom {
  const ms = Date.parse(`${day}T08:00:00Z`) + minute * 60_000;
  return {
    n,
    family: "calendar",
    unit: `cal-${text}`,
    units: [`cal-${text}`],
    start_ms: ms,
    end_ms: ms,
    local_start: null,
    local_end: null,
    flags: [],
    text,
    record: { source: "google-calendar:person-a@example.com:cloud", kind: "event", key: `ev-${text}` },
  };
}

function writeSplitScreenRun(): { screenDb: Database.Database; chunks: { episode_id: number; active_tenths: number }[]; t0: number } {
  const screenFolder = openHomeFolder(dirname(screenDbFile));
  ScreenV2Index.write(screenFolder, screenDbFile, { days: CLOCK_UTC, meaning: false }, ALL).finish();
  const screenWriter = ScreenV2Index.write(screenFolder, screenDbFile, { days: CLOCK_UTC, meaning: false }, ALL);
  const t0 = Date.parse("2026-11-20T08:00:00Z");
  const segments: ScreenSegment[] = [{
    machine: "macbook-pro-0001",
    version: "split-run",
    start_ms: t0,
    end_ms: t0 + 65_000,
    frames: Array.from({ length: 12 }, (_, f) => ({
      t: t0 + f * 5_000,
      app: "Arc",
      site: "docs.example.com",
      title: "Long Architecture Spec",
      lines: Array.from({ length: 4 }, (_, l) => `Section ${f}.${l}: ${"x".repeat(120)} token_${f}_${l}`),
    })),
  }];
  screenWriter.apply(segments, { segments: (machine, day) => segments.filter((s) => s.machine === machine && civilDay(s.start_ms, CLOCK_UTC) === day) });
  screenWriter.finish();
  screenWriter.close();
  const screenDb = readScreenV2(screenFolder, screenDbFile)!;
  const chunks = screenDb.prepare("SELECT episode_id, active_tenths FROM screen_episode ORDER BY episode_id").all() as { episode_id: number; active_tenths: number }[];
  return { screenDb, chunks, t0 };
}

function splitRunHandle(chunks: readonly { episode_id: number }[], t0: number): Map<string, V2HandleEntry> {
  return new Map([
    ["w1", makeHandle("w1", {
      kind: "episode",
      episode_id: String(chunks.at(-1)!.episode_id),
      app: "Arc",
      title: "Long Architecture Spec",
      machine: "macbook-pro-0001",
      day: "2026-11-20",
      start_ms: t0,
      end_ms: t0 + 65_000,
    }, `episode:${chunks.at(-1)!.episode_id}`)],
  ]);
}

function makeEnv(index: IndexV2, overrides: Partial<ReadEnv> = {}): { env: ReadEnv; end: () => void } {
  const held = index.hold();
  const env: ReadEnv = {
    caller: "mcp",
    index: held.read,
    work: new Work(500_000, false),
    clock: CLOCK_UTC,
    nowMs: NOW_MS,
    readDayDoc,
    ...overrides,
  };
  return { env, end: held.end };
}

describe("read.ts SQL plan verification and context water-filling", () => {
  it("passes assertWalk and assertPoint for read SQL queries", () => {
    const index = openFreshIndex();
    try {
      const held = index.hold();
      try {
        assertWalk(held.read.db, READ_THREAD_DAY_UNITS_SQL);
        assertWalk(held.read.db, READ_RECENT_DAY_TOTALS_SQL);
        assertWalk(held.read.db, READ_RECENT_UNITS_SQL);
        assertPoint(held.read.db, READ_INDEX_DAY_INPUTS_SQL);
      } finally {
        held.end();
      }
    } finally {
      index.close();
    }
  });

  it("coalesces anchors within gap <= 3, prints both anchors, and anchors the printed page's cursors on its first and last printed items", async () => {
    const index = openFreshIndex();
    const peopleDb = openPeopleDb([], [{
      person_id: "person:alex",
      kind: "messages",
      thread_key: "chat-waterfill",
      title: "Alex Rivera",
      source_slug: "whatsapp",
      is_group: false,
      msg_count: 40,
      last_ms: Date.parse("2026-11-18T11:00:00Z"),
      rank_score: 1,
    }]);
    const printer = openPagePrinter();
    try {
      const base = Date.parse("2026-11-18T10:00:00Z");
      const burstItems: BurstItemInput[] = Array.from({ length: 40 }, (_, i) => ({
        family: "messages",
        source: "whatsapp:+15550000001:mac",
        threadKey: "chat-waterfill",
        record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: `m-${i}` },
        start_ms: base + i * 60_000,
        sender: [i % 2 === 0 ? "phone:+15550000002" : "phone:+15550000001"],
        who: ["phone:+15550000001", "phone:+15550000002"],
        text: `Message number ${i} ${"x".repeat(120)}`,
      }));
      index.putBurstItems(burstItems, base + 5_000_000);

      const handles = new Map<string, V2HandleEntry>([
        ["i15", makeHandle("i15", {
          kind: "item",
          family: "messages",
          title: "m-15",
          day: "2026-11-18",
          chat_key: "chat-waterfill",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m-15" },
          at_ms: base + 15 * 60_000,
        }, "rec:m-15")],
        ["i17", makeHandle("i17", {
          kind: "item",
          family: "messages",
          title: "m-17",
          day: "2026-11-18",
          chat_key: "chat-waterfill",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "m-17" },
          at_ms: base + 17 * 60_000,
        }, "rec:m-17")],
      ]);

      const { env, end } = makeEnv(index, {
        peopleDb,
        handles,
      });

      const res = executeRead(parseReadRequest({ ids: ["i15", "i17"], max_chars: 2000 }, PARSE_CTX), env);
      expect(res.view).toBe("context");
      expect(res.contextGroups).toHaveLength(1);
      expect(res.contextGroups![0]!.anchorHandles).toEqual(["i15", "i17"]);

      const page = await printer.print(parseReadRequest({ ids: ["i15", "i17"], max_chars: 2000 }, PARSE_CTX), env);
      expect(page.block.kind).toBe("context");
      expect(page.text.length).toBeLessThanOrEqual(2000);
      expect(page.text).not.toContain("truncated");
      expect(page.text.match(/★/gu)).toHaveLength(2);
      const printedIdx = page.lines.map((line) => Number(/Message number (\d+)/u.exec(line)![1]));
      expect(printedIdx).toContain(15);
      expect(printedIdx).toContain(17);
      expect(printedIdx).toEqual(Array.from({ length: printedIdx.length }, (_, i) => printedIdx[0]! + i));
      expect(printedIdx[0]).toBeGreaterThan(0);
      expect(printedIdx.at(-1)).toBeLessThan(39);
      expect(printedIdx.at(-1)! - 17).toBeGreaterThanOrEqual(15 - printedIdx[0]!);

      expect(page.prev?.state).toMatchObject({ kind: "thread_page", direction: "prev", boundaryAtMs: base + printedIdx[0]! * 60_000 });
      expect(page.next?.state).toMatchObject({ kind: "thread_page", direction: "next", boundaryAtMs: base + printedIdx.at(-1)! * 60_000 });

      const prevPage = executeRead(parseReadRequest({ cursor: "cur_1", max_chars: 2000 }, PARSE_CTX), env, page.prev!.state);
      expect(prevPage.items!.length).toBeGreaterThan(0);
      expect(prevPage.items!.at(-1)!.record?.key).toBe(`m-${printedIdx[0]! - 1}`);
      end();
    } finally {
      printer.close();
      peopleDb.close();
      index.close();
    }
  });
});

describe("pages decided where the text is final", () => {
  it("prints a window whose lines run far longer than their text as whole lines, and its cursors cover every entry once", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      const day = "2026-11-20";
      const texts = Array.from({ length: 30 }, (_, i) => `e${i}`);
      writeDayDoc(day, texts.map((text, i) => shortAtom(day, i + 1, i, text)));
      const { env, end } = makeEnv(index);

      const printed: string[] = [];
      let page = await printer.print({ ...parseReadRequest({ date: day, families: ["calendar"] }, PARSE_CTX), max_chars: 600 }, env);
      let pages = 1;
      for (;;) {
        expect(page.text).not.toContain("truncated");
        expect(page.text.length).toBeLessThanOrEqual(600);
        expect(page.lines.length).toBeGreaterThan(0);
        printed.push(...page.lines);
        if (page.next === undefined || pages > 20) break;
        page = await printer.print(cursorRequest(page.next, 600), env, page.next.state);
        pages += 1;
      }
      expect(pages).toBeGreaterThan(2);
      expect(printed).toEqual(texts);
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("keeps its place when a record lands between two pages: nothing before the cursor repeats, nothing after it is lost", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      const day = "2026-11-20";
      const texts = Array.from({ length: 30 }, (_, i) => `e${i}`);
      const atoms = texts.map((text, i) => shortAtom(day, i + 2, i * 2, text));
      writeDayDoc(day, atoms);
      const { env, end } = makeEnv(index);

      const first = await printer.print({ ...parseReadRequest({ date: day, families: ["calendar"] }, PARSE_CTX), max_chars: 600 }, env);
      expect(first.next).toBeDefined();
      const seen = first.lines.length;
      expect(seen).toBeLessThan(texts.length);

      writeDayDoc(day, [
        shortAtom(day, 1, -30, "landed-before"),
        ...atoms,
        shortAtom(day, 99, 59, "landed-after"),
      ]);

      const printed = [...first.lines];
      let page = first;
      let pages = 1;
      while (page.next !== undefined && pages <= 20) {
        page = await printer.print(cursorRequest(page.next, 600), env, page.next.state);
        expect(page.text).not.toContain("truncated");
        printed.push(...page.lines);
        pages += 1;
      }
      expect(new Set(printed).size).toBe(printed.length);
      expect(printed).not.toContain("landed-before");
      expect(printed.filter((line) => line === "landed-after")).toHaveLength(1);
      expect(printed.filter((line) => line !== "landed-after")).toEqual(texts);
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("pages a thread from its newest end back to its first message, every message printed once", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      const base = Date.parse("2026-11-18T10:00:00Z");
      index.putBurstItems(Array.from({ length: 40 }, (_, i) => ({
        family: "messages",
        source: "whatsapp:+15550000001:mac",
        threadKey: "wa-pages",
        record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: `t-${i}` },
        start_ms: base + i * 60_000,
        sender: ["phone:+15550000002"],
        who: ["phone:+15550000001", "phone:+15550000002"],
        text: `t${i}`,
      })), base + 5_000_000);
      const handles = new Map<string, V2HandleEntry>([
        ["c1", makeHandle("c1", {
          kind: "thread",
          thread_key: "wa-pages",
          title: "Paging Chat",
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          is_group: false,
        }, "thread:wa-pages")],
      ]);
      const { env, end } = makeEnv(index, { handles });

      const pagesNewestFirst: string[][] = [];
      let page = await printer.print({ ...parseReadRequest({ thread: "c1" }, PARSE_CTX), max_chars: 700 }, env);
      for (;;) {
        expect(page.text).not.toContain("truncated");
        expect(page.text.length).toBeLessThanOrEqual(700);
        pagesNewestFirst.push([...page.lines]);
        if (page.prev === undefined || pagesNewestFirst.length > 20) break;
        page = await printer.print(cursorRequest(page.prev, 700), env, page.prev.state);
      }
      expect(pagesNewestFirst.length).toBeGreaterThan(2);
      expect(pagesNewestFirst[0]!.at(-1)).toBe("t39");
      expect(pagesNewestFirst.reverse().flat()).toEqual(Array.from({ length: 40 }, (_, i) => `t${i}`));
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("lists a size-split screen run as one row with its real active time, only when screen is named, and its handle opens the whole run", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    const { screenDb, chunks, t0 } = writeSplitScreenRun();
    try {
      expect(chunks.length).toBeGreaterThanOrEqual(2);
      const activeTenths = chunks.reduce((sum, chunk) => sum + chunk.active_tenths, 0);
      expect(activeTenths).toBeGreaterThan(0);
      writeDayDoc("2026-11-20", [shortAtom("2026-11-20", 1, 30, "standup")]);
      const { env, end } = makeEnv(index, { screenDb });

      const open = executeRead(parseReadRequest({ date: "2026-11-20" }, PARSE_CTX), env);
      expect(open.items!.map((item) => item.text)).toEqual(["standup"]);
      expect(open.items!.some((item) => item.family === "screen")).toBe(false);

      const named = executeRead(parseReadRequest({ date: "2026-11-20", families: ["screen"] }, PARSE_CTX), env);
      expect(named.items).toHaveLength(1);
      expect(named.items![0]!.screen).toEqual({ app: "Arc", name: "Long Architecture Spec", machine: "macbook-pro-0001", activeTenths });

      const bySource = executeRead(parseReadRequest({ date: "2026-11-20", sources: ["mac-screen"] }, PARSE_CTX), env);
      expect(bySource.items!.filter((item) => item.screen !== undefined)).toHaveLength(1);

      const page = await printer.print(parseReadRequest({ date: "2026-11-20", families: ["screen"] }, PARSE_CTX), env);
      const minutes = Math.round(activeTenths / 600);
      const activity = minutes < 1 ? "under 1 min active" : `${minutes} min active`;
      expect(page.text).toMatch(new RegExp(`\\[w\\d+\\] screen · Arc "Long Architecture Spec" \\(macbook-pro-0001 · ${activity}\\)`, "u"));
      expect(page.text.match(/ screen · /gu)).toHaveLength(1);
      end();

      const { env: runEnv, end: endRun } = makeEnv(index, { screenDb, handles: splitRunHandle(chunks, t0) });
      const lines: string[] = [];
      let run = await printer.print({ ...parseReadRequest({ thread: "w1", order: "oldest" }, PARSE_CTX), max_chars: 2000 }, runEnv);
      let pages = 1;
      for (;;) {
        expect(run.text).not.toContain("truncated");
        lines.push(...run.lines);
        if (run.next === undefined || pages > 20) break;
        run = await printer.print(cursorRequest(run.next, 2000), runEnv, run.next.state);
        pages += 1;
      }
      expect(lines[0]).toContain("token_0_0");
      expect(lines.at(-1)).toContain("token_11_3");
      expect(new Set(lines).size).toBe(lines.length);
      expect(lines).toHaveLength(48);
      endRun();
    } finally {
      screenDb.close();
      printer.close();
      index.close();
    }
  });
  it("pages a screen run newest first, then back up by its prev cursors, every line printed exactly once each way", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    const { screenDb, chunks, t0 } = writeSplitScreenRun();
    try {
      const { env, end } = makeEnv(index, { screenDb, handles: splitRunHandle(chunks, t0) });
      const tokenOf = (line: string): string => /token_\d+_\d+/u.exec(line)![0];
      const ask = (cursor?: PrintedCursor): ParsedReadRequest => ({
        ...parseReadRequest({ thread: "w1", order: "newest", ...(cursor === undefined ? {} : { cursor: cursor.id }) }, PARSE_CTX),
        max_chars: 2000,
      });

      const down: string[][] = [];
      let page = await printer.print(ask(), env);
      for (;;) {
        expect(page.text).not.toContain("truncated");
        down.push(page.lines.map(tokenOf));
        if (page.next === undefined || down.length > 20) break;
        page = await printer.print(ask(page.next), env, page.next.state);
      }
      expect(down.length).toBeGreaterThan(2);
      expect(down[0]![0]).toBe("token_11_3");
      expect(down.at(-1)!.at(-1)).toBe("token_0_0");
      expect(new Set(down.flat()).size).toBe(48);
      expect(down.flat()).toHaveLength(48);

      const up: string[][] = [down.at(-1)!];
      while (page.prev !== undefined && up.length <= 20) {
        page = await printer.print(ask(page.prev), env, page.prev.state);
        expect(page.text).not.toContain("truncated");
        up.unshift(page.lines.map(tokenOf));
      }
      expect(up.flat()).toEqual(down.flat());
      end();
    } finally {
      screenDb.close();
      printer.close();
      index.close();
    }
  });

  it("refuses a day whose screen pieces run past the read's budget instead of leaving the rest out", () => {
    const index = openFreshIndex();
    const { screenDb, chunks } = writeSplitScreenRun();
    try {
      const { env, end } = makeEnv(index, { screenDb });
      const ask = parseReadRequest({ date: "2026-11-20", families: ["screen"] }, PARSE_CTX);
      expect(executeRead(ask, env).items).toHaveLength(1);

      let refusal: unknown;
      try {
        executeRead(ask, { ...env, work: new Work(chunks.length + 1, false) });
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(Refusal);
      expect((refusal as Refusal).code).toBe("TOO_BROAD");
      end();
    } finally {
      screenDb.close();
      index.close();
    }
  });

  it("pages a daily summary the printer cuts, every day printed once and in order", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      const days = Array.from({ length: 10 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")}`);
      for (const day of days) {
        writeDayDoc(day, Array.from({ length: 3 }, (_, n) => shortAtom(day, n + 1, n * 10, `${day} plan ${n} ${"s".repeat(100)}`)));
      }
      const { env, end } = makeEnv(index);

      const printed: string[] = [];
      let page = await printer.print({ ...parseReadRequest({ from: days[0]!, to: days.at(-1)!, view: "summary" }, PARSE_CTX), max_chars: 900 }, env);
      let pages = 1;
      for (;;) {
        expect(page.block.kind).toBe("summary");
        expect(page.text).not.toContain("truncated");
        expect(page.text.length).toBeLessThanOrEqual(900);
        printed.push(...((page.block as V2ReadSummaryData).days ?? []).map((day) => day.day));
        if (page.next === undefined || pages > 20) break;
        page = await printer.print(cursorRequest(page.next, 900), env, page.next.state);
        pages += 1;
      }
      expect(pages).toBeGreaterThan(2);
      expect(printed).toEqual(days);
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("pages a group the printer cuts, every row printed once and in order", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      const base = Date.parse("2026-11-20T09:00:00Z");
      index.day("2026-11-20", {
        inputs: "inp-pages-g",
        mtime_us: base * 1000,
        atoms: [],
        facts: {
          window: { start_ms: Date.parse("2026-11-20T00:00:00Z"), end_ms: Date.parse("2026-11-21T00:00:00Z") },
          facts: Array.from({ length: 30 }, (_, i) => ({
            id: `pay-pg-${i}`,
            family: "money",
            of: "payments",
            time_ms: base + i * 60_000,
            start_ms: base + i * 60_000,
            end_ms: base + i * 60_000,
            keys: { payee: "Blue Tokai Coffee Roasters", account: "hdfc-1", direction: "debit", channel: "upi", currency: "INR" },
            measures: { amount: `${i + 1}.00` },
            who: [],
            from: { units: [`mpg-${i}`], record: { source: "hdfc:user-a:export", kind: "txn", key: `txn-pg-${i}` } },
            lines: [],
          })),
        },
      });
      const held = index.hold();
      const countRes = executeCount(
        parseCountRequest({ collection: "payments", measure: "amount", op: "sum", group_by: ["payee"] }, PARSE_CTX),
        { index: held.read, work: new Work(100_000, false), clock: CLOCK_UTC, nowMs: NOW_MS },
      );
      held.end();
      const handles = new Map<string, V2HandleEntry>([
        ["g1", makeHandle("g1", { kind: "group", collection: "payments", title: "Blue Tokai", row_ref: encodeGroupRowRef(countRes.rows[0]!.descriptor) }, "group:g1")],
      ]);
      const { env, end } = makeEnv(index, { handles });

      const printed: string[] = [];
      let page = await printer.print({ ...parseReadRequest({ ids: ["g1"], order: "chronological" }, PARSE_CTX), max_chars: 1200 }, env);
      let pages = 1;
      for (;;) {
        expect(page.text).not.toContain("truncated");
        expect(page.text.length).toBeLessThanOrEqual(1200);
        printed.push(...page.lines);
        if (page.next === undefined || pages > 30) break;
        page = await printer.print(cursorRequest(page.next, 1200), env, page.next.state);
        pages += 1;
      }
      expect(pages).toBeGreaterThan(2);
      expect(printed.map((line) => Number(/amount=(\d+)/u.exec(line)![1]))).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
      end();
    } finally {
      printer.close();
      index.close();
    }
  });
});

describe("full view slicing, edit history, versionHash CURSOR_EXPIRED, and max_images vision cursor", () => {
  it("slices long full text cleanly, rejects stale versionHash with 409, reads include_history newest-first, and paginates >6 images", () => {
    let clockMs = NOW_MS - 500_000;
    const homeDb = openHome(folder, "migrate", { clock: () => clockMs });
    const index = openFreshIndex();
    try {
      const source = "apple-notes:user-a:mac";
      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: source, vendor: "apple", connector: "apple-notes", added_ms: NOW_MS - 10_000_000 });
      });
      landRows(homeDb, source, clockMs, [{
        kind: "note",
        key: "note-1",
        time: { start_ms: clockMs, precision: "ms" },
        content: { title: "Draft 1", text: "Initial version body." },
      }], "del-1");

      clockMs = NOW_MS - 200_000;
      landRows(homeDb, source, clockMs, [{
        kind: "note",
        key: "note-1",
        time: { start_ms: clockMs, precision: "ms" },
        content: { title: "Draft 2", text: "Second edited revision body." },
      }], "del-2");

      clockMs = NOW_MS - 100_000;
      landRows(homeDb, source, clockMs, [{
        kind: "note",
        key: "note-1",
        time: { start_ms: clockMs, precision: "ms" },
        content: {
          title: "Final Note",
          text: `${"Paragraph one content. ".repeat(70)}\n\n${"Paragraph two content. ".repeat(70)}`,
        },
      }], "del-3");

      const ref: RecordRef = { source, kind: "note", key: "note-1" };
      const photoBlobs = Array.from({ length: 9 }, (_, i) => ({
        hash: `blob-${i}`,
        mediaType: "image/jpeg",
        caption: `Photo ${i}`,
      }));
      const handles = new Map<string, V2HandleEntry>([
        ["i1", makeHandle("i1", { kind: "item", family: "notes", title: "Final Note", record: ref, day: "2026-11-30" }, "rec:note-1")],
        ["i2", makeHandle("i2", {
          kind: "item",
          family: "photos",
          title: "Album set",
          record: { source: "apple-photos:user-a:iphone", kind: "photo", key: "album-1" },
          day: "2026-11-30",
        }, "rec:album-1")],
      ]);

      let page1NextCursor: ReturnType<typeof executeRead>["nextCursorState"];
      const view1 = homeDb.view();
      try {
        const { env, end } = makeEnv(index, {
          view: view1,
          handles,
          recordBlobs: (rec) => (rec.key === "album-1" ? photoBlobs : []),
          readBlobImage: (hash): V2ReadImage => ({ hash, mediaType: "image/jpeg", data: Buffer.from(hash) }),
        });

        const page1 = executeRead(parseReadRequest({ ids: ["i1"], include_history: true, max_chars: 2000 }, PARSE_CTX), env);
        page1NextCursor = page1.nextCursorState;
        expect(page1.view).toBe("full");
        expect(page1.fullBlocks).toHaveLength(1);
        const block1 = page1.fullBlocks![0]!;
        expect(block1.truncated).toBe(true);
        expect(block1.versionsMeta?.priorCount).toBe(2);
        expect(block1.priorVersions!.map((v) => v.text)).toEqual([
          "Draft 2\n\nSecond edited revision body.",
          "Draft 1\n\nInitial version body.",
        ]);
        expect(page1.nextCursorState?.kind).toBe("full_slice");

        const page2 = executeRead(parseReadRequest({ cursor: "cur_1", max_chars: 2000 }, PARSE_CTX), env, page1.nextCursorState);
        expect(page2.fullBlocks![0]!.truncated).toBe(false);
        expect(block1.text + page2.fullBlocks![0]!.text).toContain("Paragraph two content.");
        end();
      } finally {
        view1.close();
      }

      clockMs = NOW_MS - 50_000;
      landRows(homeDb, source, clockMs, [{
        kind: "note",
        key: "note-1",
        time: { start_ms: clockMs, precision: "ms" },
        content: { title: "Mutated", text: "Changed mid-pagination." },
      }], "del-4");

      const view2 = homeDb.view();
      try {
        const { env: env2, end: end2 } = makeEnv(index, {
          view: view2,
          handles,
        });
        let expiredErr: V2Error | undefined;
        try {
          executeRead(parseReadRequest({ cursor: "cur_1", max_chars: 2000 }, PARSE_CTX), env2, page1NextCursor);
        } catch (err) {
          expiredErr = err as V2Error;
        }
        expect(expiredErr).toBeInstanceOf(V2Error);
        expect(expiredErr!.code).toBe("CURSOR_EXPIRED");
        expect(expiredErr!.status).toBe(409);
        end2();
      } finally {
        view2.close();
      }

      const imgRef: RecordRef = { source: "apple-photos:user-a:iphone", kind: "photo", key: "album-1" };
      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: imgRef.source, vendor: "apple", connector: "apple-photos", added_ms: NOW_MS - 10_000_000 });
      });
      landRows(homeDb, imgRef.source, clockMs, [{
        kind: "photo",
        key: "album-1",
        time: { start_ms: clockMs, precision: "ms" },
        content: { caption: "Album set" },
      }], "del-img-1");

      const view3 = homeDb.view();
      try {
        const { env: env3, end: end3 } = makeEnv(index, {
          view: view3,
          handles,
            recordBlobs: (rec) => (rec.key === "album-1" ? photoBlobs : []),
            readBlobImage: (hash): V2ReadImage => ({ hash, mediaType: "image/jpeg", data: Buffer.from(hash) }),
          });
          const imgPage1 = executeRead(parseReadRequest({ ids: ["i2"], max_images: 6 }, PARSE_CTX), env3);
          expect(imgPage1.images).toHaveLength(6);
          expect(imgPage1.omittedImages).toBe(3);
          expect(imgPage1.nextCursorState?.kind).toBe("images_page");

          const imgPage2 = executeRead(parseReadRequest({ ids: ["i2"], max_images: 6 }, PARSE_CTX), env3, imgPage1.nextCursorState);
          expect(imgPage2.images).toHaveLength(3);
          expect(imgPage2.omittedImages).toBe(0);
          end3();
        } finally {
          view3.close();
        }
    } finally {
      index.close();
      homeDb.close();
    }
  });
});

describe("scale-adaptive summary, scheduled future days, last freshness, Chat self-exclusion, screen episodes, directory entities, and [gN] drill-down", () => {
  it("renders <=21d daily summaries, >21d weekly summaries with away cities, future scheduled days, and Chat ask self-exclusion", () => {
    const index = openFreshIndex();
    try {
      const startDay = "2026-11-01";
      const placed: [string, number, boolean][] = [];
      for (let i = 0; i < 28; i++) {
        const d = `2026-11-${String(i + 1).padStart(2, "0")}`;
        const ms = Date.parse(`${d}T10:00:00Z`);
        const isAway = d === "2026-11-14" || d === "2026-11-15";
        placed.push([d, isAway ? 2 : 1, false]);
        writeDayDoc(d, [
          {
            n: 1,
            family: "calendar",
            unit: `cal-${d}`,
            units: [`cal-${d}`],
            start_ms: ms,
            end_ms: ms + 3_600_000,
            local_start: "10:00",
            local_end: "11:00",
            flags: [],
            text: isAway ? "Mysuru Royal Orchid check-in" : `Standup ${d}`,
            record: { source: "google-calendar:user-a:cloud", kind: "event", key: `ev-${d}` },
          },
          {
            n: 2,
            family: "ai",
            unit: `ask-${d}`,
            units: [`ask-${d}`],
            start_ms: ms + 600_000,
            end_ms: ms + 600_000,
            local_start: "10:10",
            local_end: "10:10",
            flags: [],
            text: "Internal Ask chat turn",
            record: { source: "ask:local:home-1", kind: "turn", key: `ask-${d}` },
          },
        ]);
      }
      writeDayDoc("2026-12-05", [
        {
          n: 1,
          family: "calendar",
          unit: "cal-future",
          units: ["cal-future"],
          start_ms: Date.parse("2026-12-05T07:15:00Z"),
          end_ms: Date.parse("2026-12-05T10:00:00Z"),
          local_start: "07:15",
          local_end: "10:00",
          flags: [],
          text: "Flight 6E-402 BLR to DEL",
          record: { source: "google-calendar:user-a:cloud", kind: "event", key: "ev-future" },
        },
      ], { scheduled: true });

      const presence: Presence = presenceOver({
        version: "v1",
        areas: [
          { id: 1, place: "Home", city: "Bengaluru", city_id: "blr", region: "Karnataka", country: "India", country_code: "IN", zone: "UTC" },
          { id: 2, place: "Royal Orchid", city: "Mysuru", city_id: "mys", region: "Karnataka", country: "India", country_code: "IN", zone: "UTC" },
        ],
        pieces: [],
        placed,
      });

      const { env: chatEnv, end: endChat } = makeEnv(index, { caller: "chat", presence });

      const daily = executeRead(parseReadRequest({ from: "2026-11-10", to: "2026-11-15", view: "summary" }, PARSE_CTX), chatEnv);
      expect(daily.daySummaries).toHaveLength(6);
      expect(daily.weekSummaries).toBeUndefined();
      expect(daily.daySummaries![0]!.bullets["ai"]).toBeUndefined();

      const explicitAsk = executeRead(parseReadRequest({ date: "2026-11-10", sources: ["ask"] }, PARSE_CTX), chatEnv);
      expect(explicitAsk.items).toHaveLength(1);
      expect(explicitAsk.items![0]!.sourceSlug).toBe("ask");

      const weekly = executeRead(parseReadRequest({ from: startDay, to: "2026-11-28", view: "summary" }, PARSE_CTX), chatEnv);
      expect(weekly.daySummaries).toBeUndefined();
      expect(weekly.weekSummaries!.length).toBeGreaterThanOrEqual(4);
      const awayPlace = weekly.weekSummaries!.flatMap((w) => w.places).find((p) => p.away);
      expect(awayPlace).toMatchObject({ label: "Mysuru · Royal Orchid", fromDay: "2026-11-14", toDay: "2026-11-15", away: true });

      const future = executeRead(parseReadRequest({ date: "2026-12-05" }, PARSE_CTX), chatEnv);
      expect(future.scheduled).toBe(true);
      expect(future.items).toHaveLength(1);
      expect(future.items![0]!.scheduled).toBe(true);
      endChat();
    } finally {
      index.close();
    }
  });

  it("returns scoped freshness and date_only items on last, opens wN screen episodes, p1 entities, and [gN] count groups", () => {
    const homeDb = openHome(folder, "migrate", { clock: () => NOW_MS });
    const index = openFreshIndex();
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:alex",
        type: "person",
        name: "Alex Rivera",
        subtitle: "colleague",
        handles: [{ id: "phone:+15550000012", kind: "phone", value: "+15550000012" }],
        reach: { messages: [10, "2026-01-01", "2026-11-29"] },
      },
    ], [
      {
        person_id: "person:alex",
        kind: "messages",
        thread_key: "wa-alex",
        title: "Alex Rivera",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 10,
        last_ms: NOW_MS - 3_600_000,
        rank_score: 1,
      },
    ]);

    const screenFolder = openHomeFolder(dirname(screenDbFile));
    ScreenV2Index.write(screenFolder, screenDbFile, { days: CLOCK_UTC, meaning: false }, ALL).finish();
    const screenWriter = ScreenV2Index.write(screenFolder, screenDbFile, { days: CLOCK_UTC, meaning: false }, ALL);
    const segments: ScreenSegment[] = [{
      machine: "macbook-pro-0001",
      version: "seg-1",
      start_ms: NOW_MS - 1_200_000,
      end_ms: NOW_MS - 900_000,
      frames: [{
        t: NOW_MS - 1_100_000,
        app: "Arc",
        title: "Flights BLR to DEL",
        site: "flights.example",
        lines: ["Fare summary 6E-402 Total 6420 INR", "Instant confirmation"],
      }],
    }];
    const screenSrc: ScreenSource = {
      segments: (machine, day) => segments.filter((s) => s.machine === machine && civilDay(s.start_ms, CLOCK_UTC) === day),
    };
    screenWriter.apply(segments, screenSrc);
    screenWriter.finish();
    screenWriter.close();
    const screenReadDb = readScreenV2(screenFolder, screenDbFile)!;

    try {
      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: "whatsapp:+15550000001:mac", vendor: "meta", connector: "whatsapp", added_ms: NOW_MS - 86_400_000 });
        tx.tables.sources.advance("whatsapp:+15550000001:mac", NOW_MS - 5 * 60_000);
        tx.tables.sources.add({ id: "gmail:user-a@example.com:cloud", vendor: "google", connector: "gmail", added_ms: NOW_MS - 86_400_000 });
        tx.tables.sources.advance("gmail:user-a@example.com:cloud", NOW_MS - 90 * 60_000);
      });

      writeDayDoc("2026-11-30", [
        {
          n: 1,
          family: "calendar",
          unit: "cal-allday",
          units: ["cal-allday"],
          start_ms: Date.parse("2026-11-30T00:00:00Z"),
          end_ms: Date.parse("2026-12-01T00:00:00Z"),
          local_start: null,
          local_end: null,
          flags: ["date_only"],
          text: "Weekend On-Call",
          record: { source: "google-calendar:user-a:cloud", kind: "event", key: "oncall" },
        },
      ]);

      const tPay = NOW_MS - 3_600_000;
      index.day("2026-11-30", {
        inputs: "inp-30",
        mtime_us: tPay * 1000,
        atoms: [],
        facts: {
          window: { start_ms: Date.parse("2026-11-30T00:00:00Z"), end_ms: Date.parse("2026-12-01T00:00:00Z") },
          facts: [{
            id: "pay-grp-1",
            family: "money",
            of: "payments",
            time_ms: tPay,
            start_ms: tPay,
            end_ms: tPay,
            keys: { payee: "Uber", account: "hdfc-1", direction: "debit", channel: "upi", currency: "INR" },
            measures: { amount: "280.00" },
            who: [],
            from: { units: ["m1"], record: { source: "hdfc:user-a:export", kind: "txn", key: "uber-1" } },
            lines: [],
          }],
        },
      });

      const held = index.hold();
      const countRes = executeCount(
        parseCountRequest({ collection: "payments", measure: "amount", op: "sum", group_by: ["payee"] }, PARSE_CTX),
        { index: held.read, work: new Work(100_000, false), clock: CLOCK_UTC, nowMs: NOW_MS },
      );
      held.end();
      const groupDescriptor = countRes.rows[0]!.descriptor;

      const epRow = screenReadDb.prepare("SELECT episode_id FROM screen_episode LIMIT 1").get() as { episode_id: number };

      const handles = new Map<string, V2HandleEntry>([
        ["w1", makeHandle("w1", {
          kind: "episode",
          episode_id: String(epRow.episode_id),
          app: "Chrome",
          title: "Uber",
          machine: "mac-1",
          day: "2026-11-30",
          start_ms: NOW_MS - 40 * 60_000,
          end_ms: NOW_MS - 35 * 60_000,
        }, `episode:${epRow.episode_id}`)],
        ["p1", makeHandle("p1", { kind: "person", entity_id: "person:alex", title: "Alex Rivera", role: "person" }, "person:alex")],
        ["g1", makeHandle("g1", {
          kind: "group",
          collection: "payments",
          title: "Uber",
          row_ref: encodeGroupRowRef(groupDescriptor),
        }, "group:g1")],
      ]);

      const view = homeDb.view();
      try {
        const { env, end } = makeEnv(index, {
          view,
          screenDb: screenReadDb,
          peopleDb,
          handles,
        });

        const lastRes = executeRead(parseReadRequest({ last: "2h" }, PARSE_CTX), env);
        expect(lastRes.freshness?.syncedRecentCount).toBe(1);
        expect(lastRes.freshness?.lagging).toHaveLength(1);
        expect(lastRes.freshness?.lagging[0]!.product).toBe("gmail");
        expect(lastRes.items!.some((i) => i.dateOnly && i.text === "Weekend On-Call")).toBe(true);
        expect(lastRes.items!.some((i) => i.family === "screen")).toBe(false);
        const screenRes = executeRead(parseReadRequest({ last: "2h", families: ["screen"] }, PARSE_CTX), env);
        expect(screenRes.items!.filter((i) => i.screen !== undefined)).toHaveLength(1);

        const epRes = executeRead(parseReadRequest({ thread: "w1" }, PARSE_CTX), env);
        expect(epRes.items!.map((i) => i.text)).toContain("Instant confirmation");

        const entRes = executeRead(parseReadRequest({ ids: ["p1"] }, PARSE_CTX), env);
        expect(entRes.entities![0]!.name).toBe("Alex Rivera");
        expect(entRes.entities![0]!.threads).toHaveLength(1);

        const grpRes = executeRead(parseReadRequest({ ids: ["g1"] }, PARSE_CTX), env);
        expect(grpRes.items).toHaveLength(1);
        expect(grpRes.items![0]!.text).toContain("Uber");
        end();
      } finally {
        view.close();
      }
    } finally {
      screenReadDb.close();
      peopleDb.close();
      index.close();
      homeDb.close();
    }
  });
});

describe("single-watermark arrived reader", () => {
  const voiceFamily: Family = {
    name: "voice",
    inputs: [{ sources: { product: ["iphone-voice"] }, kinds: ["voice-note"], role: "evidence" }],
    told: ["VOICE_TRANSCRIPT"],
  } as unknown as Family;
  const locationFamily: Family = {
    name: "physical",
    inputs: [{ sources: { product: ["iphone-location"] }, kinds: ["fix"], role: "evidence" }],
  } as unknown as Family;

  it("gates readiness strictly on index-v2 print inputs, handles pending->changed transcripts, old->also, outsideAccess without floor, and >24h reset without 409", () => {
    let clockMs = NOW_MS - 15 * 60_000;
    const homeDb = openHome(folder, "migrate", { clock: () => clockMs });
    const index = openFreshIndex();
    try {
      const voiceSource = "iphone-voice:user-a:iphone";
      const locSource = "iphone-location:user-a:iphone";
      const secretSource = "iphone-voice:secret:iphone";
      const day = "2026-11-30";
      const tVoice = NOW_MS - 20 * 60_000;
      const tOld = NOW_MS - 48 * 3_600_000;

      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: voiceSource, vendor: "apple", connector: "iphone-voice", added_ms: NOW_MS - 86_400_000 });
        tx.tables.sources.add({ id: locSource, vendor: "apple", connector: "iphone-location", added_ms: NOW_MS - 86_400_000 });
        tx.tables.sources.add({ id: secretSource, vendor: "apple", connector: "iphone-voice", added_ms: NOW_MS - 86_400_000 });
      });

      landRows(homeDb, voiceSource, clockMs, [{
        kind: "voice-note",
        key: "vn-1",
        time: { start_ms: tVoice, precision: "ms" },
        content: { duration_s: 15 },
      }], "del-v1");

      clockMs = NOW_MS - 10 * 60_000;
      landRows(homeDb, locSource, clockMs, [{
        kind: "fix",
        key: "old-loc-1",
        time: { start_ms: tOld, precision: "ms" },
        content: { lat: 12.9, lon: 77.6 },
      }], "del-l1");

      clockMs = NOW_MS - 8 * 60_000;
      landRows(homeDb, secretSource, clockMs, [{
        kind: "voice-note",
        key: "vn-secret",
        time: { start_ms: tVoice, precision: "ms" },
        content: { duration_s: 5 },
      }], "del-s1");

      let voiceSeq = 0;
      homeDb.commit((tx) => {
        const firstArrival = tx.tables.arrivals.at(1)!;
        voiceSeq = firstArrival.seq ?? 1;
        const topN = tx.tables.arrivals.top();

        tx.tables.asks.put({
          family: "voice",
          item: "voice:vn-1",
          prompt: "VOICE_TRANSCRIPT",
          version: 1,
          input_hash: "inh-1",
          unit: "vn-unit-1",
          work_id: "w1",
          at_key: tVoice,
          started: false,
          waits: null,
          retry_ms: null,
          given_up: null,
          unhideable: null,
          state: "pending",
        });
        tx.derived.extracts.put({
          family: "voice",
          unit: "vn-unit-1",
          reading: "r1",
          code: "c1",
          content: {},
          start_ms: tVoice,
          end_ms: tVoice,
          days: [day],
          items: ["voice:vn-1"],
          seq: voiceSeq,
        });
        tx.tables.prints.put(day, "print-v1", { voice: voiceSeq }, topN, NOW_MS - 5 * 60_000);
      });

      const gate = openV2Gate({
        access: makeAccess([
          { reach: { account: "iphone-voice:user-a", but: [] }, window: null, until_ms: null },
          { reach: { account: "iphone-location:user-a", but: [] }, window: null, until_ms: null },
        ]),
        nowMs: NOW_MS,
      });

      const v1 = homeDb.view();
      let heldMark: string;
      try {
        const { env, end } = makeEnv(index, {
          view: v1,
          gate,
          families: [voiceFamily, locationFamily],
        });
        const firstLook = executeRead(parseReadRequest({ arrived: "1h" }, PARSE_CTX), env);
        expect(firstLook.arrived!.lines).toHaveLength(0);
        expect(firstLook.arrived!.also).toEqual([
          { product: "iphone-location", n: 1, fromMs: tOld, toMs: tOld },
        ]);
        expect(firstLook.arrived!.outsideAccess).toBe(true);
        heldMark = firstLook.arrived!.mark;
        end();
      } finally {
        v1.close();
      }

      index.day(day, {
        inputs: "print-v1",
        mtime_us: NOW_MS * 1000,
        atoms: [{
          n: 1,
          family: "voice",
          unit: "vn-unit-1",
          start_ms: tVoice,
          end_ms: tVoice,
          text: "Voice note 15s (pending transcript)",
          record: { source: voiceSource, kind: "voice-note", key: "vn-1" },
          item: "voice:vn-1",
        }],
      });

      const v2 = homeDb.view();
      let afterPendingMark: string;
      try {
        const { env, end } = makeEnv(index, {
          view: v2,
          gate,
          families: [voiceFamily, locationFamily],
        });
        const secondLook = executeRead(parseReadRequest({ cursor: heldMark }, PARSE_CTX), env);
        expect(secondLook.arrived!.lines).toHaveLength(1);
        expect(secondLook.arrived!.lines[0]).toMatchObject({
          family: "voice",
          item: "voice:vn-1",
          transcript: "pending",
        });
        afterPendingMark = secondLook.arrived!.mark;
        end();
      } finally {
        v2.close();
      }

      homeDb.commit((tx) => {
        tx.derived.enrichments.put({
          family: "voice",
          item: "voice:vn-1",
          prompt: "VOICE_TRANSCRIPT",
          input_hash: "inh-1",
          reply_key: "rep-1",
          reused_from: null,
          content: { text: "Remember to book the dentist." },
          state: "done",
        });
        tx.tables.arrivals.answered("voice", "voice:vn-1", "inh-1", NOW_MS - 60_000);
        const topNow = tx.tables.arrivals.top();
        tx.tables.prints.put(day, "print-v2", { voice: voiceSeq }, topNow, NOW_MS - 30_000);
      });

      index.day(day, {
        inputs: "print-v2",
        mtime_us: (NOW_MS + 1000) * 1000,
        atoms: [{
          n: 1,
          family: "voice",
          unit: "vn-unit-1",
          start_ms: tVoice,
          end_ms: tVoice,
          text: "Voice note: Remember to book the dentist.",
          record: { source: voiceSource, kind: "voice-note", key: "vn-1" },
          item: "voice:vn-1",
        }],
      });

      const v3 = homeDb.view();
      try {
        const { env, end } = makeEnv(index, {
          view: v3,
          gate,
          families: [voiceFamily, locationFamily],
        });
        const thirdLook = executeRead(parseReadRequest({ cursor: afterPendingMark }, PARSE_CTX), env);
        expect(thirdLook.arrived!.lines).toHaveLength(0);
        expect(thirdLook.arrived!.changed).toHaveLength(1);
        expect(thirdLook.arrived!.changed[0]!.text).toContain("Remember to book the dentist.");
        expect(thirdLook.arrived!.changed[0]!.transcript).toBeUndefined();

        const expiredMark = encodeArrivalMark({ s: 1, t: NOW_MS - 30 * 3_600_000, f: {} });
        const resetLook = executeRead(parseReadRequest({ cursor: expiredMark }, PARSE_CTX), env);
        expect(resetLook.arrived!.reset).toBeDefined();
        expect(resetLook.arrived!.lines.length + resetLook.arrived!.changed.length).toBeGreaterThan(0);

        const wrongHomeMark = encodeArrivalMark({ s: 1, t: NOW_MS - 1_000, f: {} });
        const wrongHomeLook = executeRead(parseReadRequest({ cursor: wrongHomeMark }, PARSE_CTX), env);
        expect(wrongHomeLook.arrived!.reset).toBeDefined();
        end();
      } finally {
        v3.close();
      }
    } finally {
      index.close();
      homeDb.close();
    }
  });
});

describe("Wave 2C review fixes for read.ts", () => {
  it("P0 #1: never falls back to .day.json when search_units slices were removed by gate/sealed, and gates+seals fallback .day.json via peopleDb", () => {
    const index = openFreshIndex();
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:sealed-one",
        type: "person",
        name: "Morgan Cole",
        subtitle: "private",
        handles: [{ id: "phone:+15550000099", kind: "phone", value: "+15550000099" }],
        reach: { messages: [5, "2026-11-10", "2026-11-18"] },
      },
    ], [
      {
        person_id: "person:sealed-one",
        kind: "messages",
        thread_key: "wa-sealed-1on1",
        title: "Morgan Cole",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 5,
        last_ms: Date.parse("2026-11-18T12:00:00Z"),
        rank_score: 1,
      },
    ]);

    try {
      const day = "2026-11-18";
      const t0 = Date.parse(`${day}T10:00:00Z`);
      index.putBurstItems([{
        family: "messages",
        source: "whatsapp:+15550000001:mac",
        threadKey: "wa-gated-chat",
        record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "secret-1" },
        start_ms: t0,
        sender: ["phone:+15550000022"],
        who: ["phone:+15550000001", "phone:+15550000022"],
        text: "Indexed private message",
      }], t0 + 60_000);

      writeDayDoc(day, [
        {
          n: 1,
          family: "messages",
          unit: "wa-gated-chat",
          units: ["wa-gated-chat"],
          chat: "wa-gated-chat",
          start_ms: t0,
          end_ms: t0,
          local_start: "10:00",
          local_end: "10:00",
          flags: [],
          text: "Day-file fallback that must NOT leak",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "secret-1" },
        },
        {
          n: 2,
          family: "messages",
          unit: "wa-fallback-only",
          units: ["wa-fallback-only"],
          chat: "wa-fallback-only",
          start_ms: t0 + 60_000,
          end_ms: t0 + 60_000,
          local_start: "10:01",
          local_end: "10:01",
          flags: [],
          text: "Fallback denied by allowsRecord",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "deny-rec" },
        },
        {
          n: 3,
          family: "messages",
          unit: "wa-fallback-only",
          units: ["wa-fallback-only"],
          chat: "wa-fallback-only",
          start_ms: t0 + 120_000,
          end_ms: t0 + 120_000,
          local_start: "10:02",
          local_end: "10:02",
          flags: [],
          text: "Fallback mentioning sealed person",
          names: [{ start: 0, end: 6, who: "phone:+15550000099" }],
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "sealed-mention" },
        },
        {
          n: 4,
          family: "messages",
          unit: "wa-fallback-only",
          units: ["wa-fallback-only"],
          chat: "wa-fallback-only",
          start_ms: t0 + 180_000,
          end_ms: t0 + 180_000,
          local_start: "10:03",
          local_end: "10:03",
          flags: [],
          text: "Allowed fallback message",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "ok-rec" },
        },
      ]);

      const gatedHandles = new Map<string, V2HandleEntry>([
        ["c1", makeHandle("c1", {
          kind: "thread",
          thread_key: "wa-gated-chat",
          title: "Gated Chat",
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          is_group: false,
        }, "thread:wa-gated-chat")],
      ]);
      const gatedGate: V2Gate = {
        ...openFullV2Gate(),
        open: false,
        isNarrowed: true,
        allowsRecord: (rec) => rec.key !== "secret-1",
      };
      const { env: gatedEnv, end: endGated } = makeEnv(index, {
        gate: gatedGate,
        handles: gatedHandles,
      });
      const gatedRes = executeRead(parseReadRequest({ thread: "c1" }, PARSE_CTX), gatedEnv);
      expect(gatedRes.items).toHaveLength(0);
      expect(gatedRes.outsideAccess).toBe(true);
      endGated();

      const sealedOnlyGate = openV2Gate({
        peopleDb,
        sealed: { people: ["person:sealed-one"] },
        nowMs: NOW_MS,
      });
      const sealedAndRecordGate: V2Gate = {
        ...sealedOnlyGate,
        open: false,
        isNarrowed: true,
        allowsRecord: (rec) => rec.key !== "deny-rec",
      };
      const fallbackHandles = new Map<string, V2HandleEntry>([
        ["i1", makeHandle("i1", {
          kind: "item",
          family: "messages",
          title: "ok-rec",
          day,
          chat_key: "wa-fallback-only",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "ok-rec" },
          at_ms: t0 + 180_000,
        }, "rec:ok-rec")],
      ]);
      const { env: sealedFallbackEnv, end: endSealedFallback } = makeEnv(index, {
        peopleDb,
        gate: sealedAndRecordGate,
        handles: fallbackHandles,
      });
      const fallbackRes = executeRead(parseReadRequest({ ids: ["i1"] }, PARSE_CTX), sealedFallbackEnv);
      const texts = fallbackRes.contextGroups![0]!.items.map((it) => it.text);
      expect(texts).toEqual(["Allowed fallback message"]);
      expect(fallbackRes.outsideAccess).toBe(true);

      const sealedWindow = executeRead(parseReadRequest({ date: day }, PARSE_CTX), {
        ...sealedFallbackEnv,
        gate: sealedOnlyGate,
      });
      expect(sealedWindow.items!.some((it) => it.text.includes("sealed person"))).toBe(false);
      expect(sealedWindow.outsideAccess).toBe(false);
      endSealedFallback();
    } finally {
      peopleDb.close();
      index.close();
    }
  });

  it("P0 #2: gates and seals person and place entity reads in executeEntityTarget", () => {
    const index = openFreshIndex();
    const placesDb = new Database(":memory:");
    for (const ddl of ENTITY_DIR_OWN) placesDb.exec(ddl);

    const t0 = Date.parse("2026-11-28T10:00:00Z");
    const peopleDb = openPeopleDb([
      {
        entity_id: "person:sealed-p",
        type: "person",
        name: "Hidden Person",
        handles: [{ id: "phone:+15550000077", kind: "phone", value: "+15550000077" }],
        reach: { messages: [3, "2026-11-01", "2026-11-28"] },
      },
      {
        entity_id: "person:mixed-p",
        type: "person",
        name: "Taylor Reed",
        handles: [
          { id: "phone:+15550000081", kind: "phone", value: "+15550000081", account: "whatsapp:+15550000001" },
          { id: "email:taylor@example.com", kind: "email", value: "taylor@example.com", account: "gmail:secret@example.com" },
        ],
        reach: { messages: [100, "2025-01-01", "2026-11-28"], email: [50, "2025-01-01", "2026-11-28"] },
      },
      {
        entity_id: "person:blocked-p",
        type: "person",
        name: "Casey North",
        handles: [{ id: "email:casey@example.com", kind: "email", value: "casey@example.com", account: "gmail:secret@example.com" }],
        reach: { email: [20, "2026-01-01", "2026-11-28"] },
      },
    ], [
      {
        person_id: "person:mixed-p",
        kind: "messages",
        thread_key: "wa-taylor",
        title: "Taylor Reed",
        source_slug: "whatsapp",
        is_group: false,
        msg_count: 100,
        last_ms: t0,
        rank_score: 2,
      },
      {
        person_id: "person:mixed-p",
        kind: "messages",
        thread_key: "gm-taylor-secret",
        title: "Confidential thread",
        source_slug: "gmail",
        is_group: false,
        msg_count: 50,
        last_ms: t0,
        rank_score: 1,
      },
      {
        person_id: "person:blocked-p",
        kind: "messages",
        thread_key: "gm-casey-secret",
        title: "Secret email",
        source_slug: "gmail",
        is_group: false,
        msg_count: 20,
        last_ms: t0,
        rank_score: 1,
      },
    ]);

    writeEntityDirectory(placesDb, [
      {
        entity_id: "place:cafe",
        type: "place",
        name: "Third Wave Cafe",
        handles: [],
        reach: { stays: [12, "2026-01-01", "2026-11-28"] },
      },
    ], []);

    try {
      index.putBurstItems([
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa-taylor",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "tw-1" },
          start_ms: t0,
          sender: ["phone:+15550000081"],
          who: ["phone:+15550000001", "phone:+15550000081"],
          text: "Visible WhatsApp ping",
        },
        {
          family: "email",
          source: "gmail:secret@example.com:cloud",
          threadKey: "gm-taylor-secret",
          record: { source: "gmail:secret@example.com:cloud", kind: "msg", key: "tg-1" },
          start_ms: t0,
          sender: ["email:taylor@example.com"],
          who: ["email:taylor@example.com"],
          text: "Secret Gmail thread",
        },
        {
          family: "email",
          source: "gmail:secret@example.com:cloud",
          threadKey: "gm-casey-secret",
          record: { source: "gmail:secret@example.com:cloud", kind: "msg", key: "cg-1" },
          start_ms: t0,
          sender: ["email:casey@example.com"],
          who: ["email:casey@example.com"],
          text: "Blocked Gmail thread",
        },
      ], t0 + 10_000);

      writeDayDoc("2026-11-28", [
        {
          n: 1,
          family: "physical",
          unit: "stay-1",
          units: ["stay-1"],
          start_ms: t0,
          end_ms: t0 + 3_600_000,
          local_start: "10:00",
          local_end: "11:00",
          flags: [],
          text: "Third Wave Cafe (1h)",
          record: { source: "iphone-location:user-a:iphone", kind: "stay", key: "s-1" },
        },
        {
          n: 2,
          family: "ai",
          unit: "ask-1",
          units: ["ask-1"],
          start_ms: t0 + 600_000,
          end_ms: t0 + 600_000,
          local_start: "10:10",
          local_end: "10:10",
          flags: [],
          text: "Chat self turn at cafe",
          record: { source: "ask:local:home-1", kind: "turn", key: "a-1" },
        },
        {
          n: 3,
          family: "messages",
          unit: "msg-sealed",
          units: ["msg-sealed"],
          start_ms: t0 + 900_000,
          end_ms: t0 + 900_000,
          local_start: "10:15",
          local_end: "10:15",
          flags: [],
          text: "Message with sealed person at cafe",
          names: [{ start: 0, end: 7, who: "phone:+15550000077" }],
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "ms-1" },
        },
      ]);

      const presence: Presence = presenceOver({
        version: "v1",
        areas: [{ id: 1, place: "Third Wave Cafe", city: "Bengaluru", city_id: "blr", region: "Karnataka", country: "India", country_code: "IN", zone: "UTC" }],
        pieces: [],
        placed: [["2026-11-28", 1, false]],
      });

      const handles = new Map<string, V2HandleEntry>([
        ["p1", makeHandle("p1", { kind: "person", entity_id: "person:sealed-p", title: "Hidden Person", role: "person" }, "person:sealed-p")],
        ["p2", makeHandle("p2", { kind: "person", entity_id: "person:mixed-p", title: "Taylor Reed", role: "person" }, "person:mixed-p")],
        ["p3", makeHandle("p3", { kind: "person", entity_id: "person:blocked-p", title: "Casey North", role: "person" }, "person:blocked-p")],
        ["l1", makeHandle("l1", { kind: "place", place_id: "place:cafe", title: "Third Wave Cafe" }, "place:cafe")],
      ]);

      const narrowSealedGate = openV2Gate({
        access: makeAccess([{ reach: { account: "whatsapp:+15550000001", but: [] }, window: null, until_ms: null }]),
        sealed: { people: ["person:sealed-p"] },
        peopleDb,
        nowMs: NOW_MS,
      });

      const { env, end } = makeEnv(index, {
        caller: "chat",
        peopleDb,
        placesDb,
        presence,
        handles,
        gate: narrowSealedGate,
      });

      let sealedErr: V2Error | undefined;
      try {
        executeRead(parseReadRequest({ ids: ["p1"] }, PARSE_CTX), env);
      } catch (err) {
        sealedErr = err as V2Error;
      }
      expect(sealedErr).toBeInstanceOf(V2Error);
      expect(sealedErr!.code).toBe("ENTITY_NOT_FOUND");
      expect(sealedErr!.status).toBe(404);

      const mixedRes = executeRead(parseReadRequest({ ids: ["p2"] }, PARSE_CTX), env);
      expect(mixedRes.outsideAccess).toBe(true);
      const taylor = mixedRes.entities![0]!;
      expect(taylor.handles.map((h) => h.value)).toEqual(["+15550000081"]);
      expect(taylor.threads.map((t) => [t.thread_key, t.msg_count])).toEqual([["wa-taylor", 1]]);
      expect(taylor.reach["email"]).toBeUndefined();
      expect(taylor.reach["messages"]?.[0]).toBe(1);

      let blockedPersonErr: V2Error | undefined;
      try {
        executeRead(parseReadRequest({ ids: ["p3"] }, PARSE_CTX), env);
      } catch (err) {
        blockedPersonErr = err as V2Error;
      }
      expect(blockedPersonErr).toBeInstanceOf(V2Error);
      expect(blockedPersonErr!.code).toBe("OUTSIDE_ACCESS");
      expect(blockedPersonErr!.status).toBe(403);

      let blockedPlaceErr: V2Error | undefined;
      try {
        executeRead(parseReadRequest({ ids: ["l1"] }, PARSE_CTX), env);
      } catch (err) {
        blockedPlaceErr = err as V2Error;
      }
      expect(blockedPlaceErr).toBeInstanceOf(V2Error);
      expect(blockedPlaceErr!.code).toBe("OUTSIDE_ACCESS");
      expect(blockedPlaceErr!.status).toBe(403);

      const placeAllowedRes = executeRead(parseReadRequest({ ids: ["l1"], view: "items" }, PARSE_CTX), {
        ...env,
        gate: openV2Gate({
          sealed: { people: ["person:sealed-p"] },
          peopleDb,
          nowMs: NOW_MS,
        }),
      });
      const placeTexts = placeAllowedRes.entities![0]!.recentItems.map((it) => it.text);
      expect(placeTexts).toEqual(["Third Wave Cafe (1h)"]);
      end();
    } finally {
      placesDb.close();
      peopleDb.close();
      index.close();
    }
  });

  it("P0 #3 & full P2: gates+seals all executeFullIds branches including target.day and include_history, and preserves remainingHandles + images", () => {
    let clockMs = NOW_MS - 300_000;
    const homeDb = openHome(folder, "migrate", { clock: () => clockMs });
    const index = openFreshIndex();
    try {
      const noteSource = "apple-notes:user-a:mac";
      const day = "2026-11-30";
      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: noteSource, vendor: "apple", connector: "apple-notes", added_ms: NOW_MS - 86_400_000 });
      });

      landRows(homeDb, noteSource, clockMs, [{
        kind: "note",
        key: "hist-note",
        time: { start_ms: clockMs, precision: "ms" },
        content: { title: "Early Private Draft", text: "Outside time window revision." },
      }], "del-h1");

      clockMs = NOW_MS - 60_000;
      landRows(homeDb, noteSource, clockMs, [{
        kind: "note",
        key: "hist-note",
        time: { start_ms: clockMs, precision: "ms" },
        content: { title: "Current Draft", text: "Visible revision body." },
      }], "del-h2");

      landRows(homeDb, noteSource, clockMs, [{
        kind: "note",
        key: "long-1",
        time: { start_ms: clockMs, precision: "ms" },
        content: { title: "Long One", text: "Alpha paragraph. ".repeat(120) },
      }, {
        kind: "note",
        key: "long-2",
        time: { start_ms: clockMs, precision: "ms" },
        content: { title: "Long Two", text: "Beta second note content." },
      }], "del-long");

      writeDayDoc(day, [
        {
          n: 1,
          family: "notes",
          unit: "day-atom-secret",
          units: ["day-atom-secret"],
          start_ms: clockMs,
          end_ms: clockMs,
          local_start: "11:59",
          local_end: "11:59",
          flags: [],
          text: "Secret day-only atom",
          accounts: ["apple-notes:secret"],
          record: { source: "apple-notes:secret:mac", kind: "note", key: "sec-1" },
        },
        {
          n: 2,
          family: "notes",
          unit: "day-atom-sealed",
          units: ["day-atom-sealed"],
          start_ms: clockMs,
          end_ms: clockMs,
          local_start: "11:59",
          local_end: "11:59",
          flags: [],
          text: "Sealed day-only atom",
          names: [{ start: 0, end: 6, who: "phone:+15550000099" }],
          record: { source: noteSource, kind: "note", key: "seal-1" },
        },
      ]);

      const handles = new Map<string, V2HandleEntry>([
        ["i91", makeHandle("i91", { kind: "item", family: "notes", title: "sec", day, unit: "day-atom-secret" }, "day:day-atom-secret")],
        ["i92", makeHandle("i92", { kind: "item", family: "notes", title: "seal", day, unit: "day-atom-sealed" }, "day:day-atom-sealed")],
        ["i93", makeHandle("i93", { kind: "item", family: "notes", title: "hist", day, record: { source: noteSource, kind: "note", key: "hist-note" } }, "rec:hist-note")],
        ["i94", makeHandle("i94", { kind: "item", family: "notes", title: "long-1", day, record: { source: noteSource, kind: "note", key: "long-1" } }, "rec:long-1")],
        ["i95", makeHandle("i95", { kind: "item", family: "notes", title: "long-2", day, record: { source: noteSource, kind: "note", key: "long-2" } }, "rec:long-2")],
      ]);

      const view = homeDb.view();
      try {
        const { env, end } = makeEnv(index, {
          view,
          handles,
          gate: openV2Gate({
            access: makeAccess([{ reach: { account: "apple-notes:user-a", but: [] }, window: { since_ms: NOW_MS - 120_000 }, until_ms: null }]),
            sealedHandles: ["phone:+15550000099"],
            nowMs: NOW_MS,
          }),
          recordBlobs: (rec) => (rec.key === "long-1"
            ? Array.from({ length: 8 }, (_, idx) => ({ hash: `lb-${idx}`, mediaType: "image/jpeg" }))
            : []),
          readBlobImage: (hash): V2ReadImage => ({ hash, mediaType: "image/jpeg", data: Buffer.from(hash) }),
        });

        let dayAccessErr: V2Error | undefined;
        try {
          executeRead(parseReadRequest({ ids: ["i91"], view: "full" }, PARSE_CTX), env);
        } catch (err) {
          dayAccessErr = err as V2Error;
        }
        expect(dayAccessErr).toBeInstanceOf(V2Error);
        expect(dayAccessErr!.code).toBe("OUTSIDE_ACCESS");
        expect(dayAccessErr!.status).toBe(403);

        let daySealedErr: V2Error | undefined;
        try {
          executeRead(parseReadRequest({ ids: ["i92"], view: "full" }, PARSE_CTX), env);
        } catch (err) {
          daySealedErr = err as V2Error;
        }
        expect(daySealedErr).toBeInstanceOf(V2Error);
        expect(daySealedErr!.code).toBe("ENTITY_NOT_FOUND");
        expect(daySealedErr!.status).toBe(404);

        const histRes = executeRead(parseReadRequest({ ids: ["i93"], view: "full", include_history: true }, PARSE_CTX), env);
        expect(histRes.outsideAccess).toBe(true);
        expect(histRes.fullBlocks![0]!.priorVersions).toHaveLength(0);

        const page1 = executeRead(
          { ...parseReadRequest({ ids: ["i94", "i95"], view: "full", max_images: 6 }, PARSE_CTX), max_chars: 1500 },
          env,
        );
        expect(page1.nextCursorState?.kind).toBe("full_slice");
        expect(page1.images).toHaveLength(6);
        expect(page1.omittedImages).toBe(2);

        const collectedHandles = new Set(page1.fullBlocks!.map((b) => b.handle));
        let collectedImages = page1.images.length;
        let cur = page1.nextCursorState;
        let safety = 0;
        while (cur !== undefined && safety < 10) {
          safety += 1;
          const next = executeRead({ ...parseReadRequest({ cursor: "cur_1", max_images: 6 }, PARSE_CTX), max_chars: 1500 }, env, cur);
          for (const b of next.fullBlocks ?? []) collectedHandles.add(b.handle);
          collectedImages += next.images.length;
          cur = next.nextCursorState;
        }
        expect(collectedHandles.has("i94")).toBe(true);
        expect(collectedHandles.has("i95")).toBe(true);
        expect(collectedImages).toBe(8);
        end();
      } finally {
        view.close();
      }
    } finally {
      index.close();
      homeDb.close();
    }
  });

  it("P1 #14: pages [gN] with zero skipped items, supports mixed ids with [gN], and maps family from COLLECTION_CATALOG", () => {
    const index = openFreshIndex();
    try {
      const base = Date.parse("2026-11-20T09:00:00Z");
      index.day("2026-11-20", {
        inputs: "inp-g",
        mtime_us: base * 1000,
        atoms: [],
        facts: {
          window: { start_ms: Date.parse("2026-11-20T00:00:00Z"), end_ms: Date.parse("2026-11-21T00:00:00Z") },
          facts: Array.from({ length: 6 }, (_, i) => ({
            id: `pay-g-${i}`,
            family: "money",
            of: "payments",
            time_ms: base + i * 60_000,
            start_ms: base + i * 60_000,
            end_ms: base + i * 60_000,
            keys: { payee: "Blue Tokai Coffee Roasters", account: "hdfc-1", direction: "debit", channel: "upi", currency: "INR" },
            measures: { amount: `${(i + 1) * 100}.00` },
            who: [],
            from: { units: [`m-${i}`], record: { source: "hdfc:user-a:export", kind: "txn", key: `txn-${i}` } },
            lines: [],
          })),
        },
      });
      index.putBurstItems([{
        family: "messages",
        source: "whatsapp:+15550000001:mac",
        threadKey: "wa-coffee",
        record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "mc-1" },
        start_ms: base,
        sender: ["phone:+15550000001"],
        who: ["phone:+15550000001"],
        text: "Coffee meetup at 9am",
      }], base + 10_000);

      const held = index.hold();
      const countRes = executeCount(
        parseCountRequest({ collection: "payments", measure: "amount", op: "sum", group_by: ["payee"] }, PARSE_CTX),
        { index: held.read, work: new Work(100_000, false), clock: CLOCK_UTC, nowMs: NOW_MS },
      );
      held.end();
      const desc = countRes.rows[0]!.descriptor;

      const handles = new Map<string, V2HandleEntry>([
        ["g1", makeHandle("g1", { kind: "group", collection: "payments", title: "Blue Tokai", row_ref: encodeGroupRowRef(desc) }, "group:g1")],
        ["i1", makeHandle("i1", {
          kind: "item",
          family: "messages",
          title: "mc-1",
          day: "2026-11-20",
          chat_key: "wa-coffee",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "mc-1" },
          at_ms: base,
        }, "rec:mc-1")],
      ]);

      const { env, end } = makeEnv(index, { handles });

      const seenKeys: string[] = [];
      let cur = undefined;
      let page = executeRead({ ...parseReadRequest({ ids: ["g1"], order: "chronological" }, PARSE_CTX), max_chars: 1000 }, env);
      for (const it of page.items!) {
        expect(it.family).toBe("money");
        seenKeys.push(it.record!.key);
      }
      cur = page.nextCursorState;
      let pages = 1;
      while (cur !== undefined && pages < 10) {
        pages += 1;
        page = executeRead({ ...parseReadRequest({ cursor: "cur_1" }, PARSE_CTX), max_chars: 1000 }, env, cur);
        for (const it of page.items!) {
          expect(it.family).toBe("money");
          seenKeys.push(it.record!.key);
        }
        cur = page.nextCursorState;
      }
      expect(seenKeys).toEqual(["txn-0", "txn-1", "txn-2", "txn-3", "txn-4", "txn-5"]);

      const mixed = executeRead(parseReadRequest({ ids: ["i1", "g1"], max_chars: 4000 }, PARSE_CTX), env);
      expect(mixed.contextGroups).toHaveLength(1);
      expect(mixed.items!.length).toBeGreaterThan(0);
      expect(mixed.items!.every((it) => it.family === "money")).toBe(true);
      end();
    } finally {
      index.close();
    }
  });

  it("P1 #15 & #16 + arrived P2s: preserves re-walked floors on page break, unifies mark_ codec with handles.ts, supports future calendar & tight Work", () => {
    let clockMs = NOW_MS - 30 * 60_000;
    const homeDb = openHome(folder, "migrate", { clock: () => clockMs });
    const index = openFreshIndex();

    const voiceFamily: Family = {
      name: "voice",
      inputs: [{ sources: { product: ["iphone-voice"] }, kinds: ["voice-note"], role: "evidence" }],
      told: ["VOICE_TRANSCRIPT"],
    } as unknown as Family;
    const calendarFamily: Family = {
      name: "calendar",
      inputs: [{ sources: { product: ["google-calendar"] }, kinds: ["event"], role: "evidence" }],
    } as unknown as Family;

    try {
      const roundtrip = encodeArrivalMark({
        s: 42,
        t: NOW_MS - 1_000,
        f: { voice: 12 },
        filter: { families: ["voice"], sources: ["iphone-voice"] },
      });
      const viaHandles = handlesDecodeArrivalMark(roundtrip);
      expect(viaHandles).toEqual({
        s: 42,
        t: NOW_MS - 1_000,
        f: { voice: 12 },
        filter: { families: ["voice"], sources: ["iphone-voice"] },
      });
      const fromHandles = handlesEncodeArrivalMark({
        s: 42,
        t: NOW_MS - 1_000,
        f: { voice: 12 },
        filter: { families: ["voice"], sources: ["iphone-voice"] },
      });
      expect(decodeArrivalMark(fromHandles)).toEqual({
        s: 42,
        t: NOW_MS - 1_000,
        f: { voice: 12 },
        filter: { families: ["voice"], sources: ["iphone-voice"] },
      });

      const voiceSource = "iphone-voice:user-a:iphone";
      const calSource = "google-calendar:user-a:cloud";
      const today = "2026-11-30";
      const futureDay = "2026-12-08";

      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: voiceSource, vendor: "apple", connector: "iphone-voice", added_ms: NOW_MS - 86_400_000 });
        tx.tables.sources.add({ id: calSource, vendor: "google", connector: "google-calendar", added_ms: NOW_MS - 86_400_000 });
      });

      for (let i = 1; i <= 4; i++) {
        clockMs = NOW_MS - (25 - i * 2) * 60_000;
        landRows(homeDb, voiceSource, clockMs, [{
          kind: "voice-note",
          key: `vn-rewalk-${i}`,
          time: { start_ms: clockMs, precision: "ms" },
          content: { duration_s: 30 },
        }], `del-rw-${i}`);
      }
      clockMs = NOW_MS - 5 * 60_000;
      const futureMs = Date.parse(`${futureDay}T14:00:00Z`);
      landRows(homeDb, calSource, clockMs, [{
        kind: "event",
        key: "ev-future-1",
        time: { start_ms: futureMs, precision: "ms" },
        content: { title: "Future Dentist" },
      }], "del-cal-f1");

      let topN = 0;
      let topAtMs = 0;
      let maxVoiceSeq = 0;
      let calSeq = 0;
      const inspectView = homeDb.view();
      try {
        topN = inspectView.tables.arrivals.top();
        topAtMs = inspectView.tables.arrivals.at(topN)!.at_ms;
        for (let n = 1; n <= topN; n++) {
          const row = inspectView.tables.arrivals.at(n);
          if (row?.seq != null) {
            const st = inspectView.statementAt(row.seq);
            if (st?.source === voiceSource) maxVoiceSeq = Math.max(maxVoiceSeq, row.seq);
            if (st?.source === calSource) calSeq = Math.max(calSeq, row.seq);
          }
        }
      } finally {
        inspectView.close();
      }
      homeDb.commit((tx) => {
        tx.tables.prints.put(today, "print-rw-all", { voice: maxVoiceSeq }, topN, NOW_MS - 1_000);
      });

      index.day(today, {
        inputs: "print-rw-all",
        mtime_us: NOW_MS * 1000,
        atoms: [1, 2, 3, 4].map((i) => ({
          n: i,
          family: "voice",
          unit: `u-rw-${i}`,
          start_ms: NOW_MS - (25 - i * 2) * 60_000,
          end_ms: NOW_MS - (25 - i * 2) * 60_000,
          text: `Voice memo ${i} ${"z".repeat(480)}`,
          record: { source: voiceSource, kind: "voice-note", key: `vn-rewalk-${i}` },
          item: `voice:vn-rewalk-${i}`,
        })),
      });
      index.putBurstItems([{
        family: "calendar",
        source: calSource,
        threadKey: "cal-future",
        record: { source: calSource, kind: "event", key: "ev-future-1" },
        start_ms: futureMs,
        text: "Future Dentist Appointment",
      }], NOW_MS);

      const view = homeDb.view();
      try {
        const { env: rawEnv, end } = makeEnv(index, {
          view,
          families: [voiceFamily, calendarFamily],
        });
        const env: ReadEnv = {
          ...rawEnv,
          index: { ...rawEnv.index, seq: calSeq },
        };

        const heldFloorMark = encodeArrivalMark({
          s: topN,
          t: topAtMs,
          f: { voice: 1 },
        });

        const p1 = executeRead({ ...parseReadRequest({ cursor: heldFloorMark }, PARSE_CTX), max_chars: 1000 }, env);
        expect(p1.arrived!.moreWaiting).toBe(true);
        expect(p1.arrived!.lines.length).toBeGreaterThanOrEqual(1);
        expect(p1.arrived!.lines.length).toBeLessThan(4);
        const decodedP1 = decodeArrivalMark(p1.arrived!.mark);
        expect(decodedP1.s).toBe(topN);
        expect(decodedP1.f["voice"]).toBeDefined();
        expect(decodedP1.f["voice"]!).toBeGreaterThan(1);
        expect(decodedP1.f["voice"]!).toBeLessThanOrEqual(topN);

        const seenVoiceKeys = new Set(p1.arrived!.lines.map((l) => l.record?.key));
        let curMark = p1.arrived!.mark;
        for (let step = 0; step < 6; step++) {
          const next = executeRead({ ...parseReadRequest({ cursor: curMark }, PARSE_CTX), max_chars: 1000 }, env);
          for (const l of next.arrived!.lines) seenVoiceKeys.add(l.record?.key);
          curMark = next.arrived!.mark;
          if (!next.arrived!.moreWaiting) break;
        }
        expect([...seenVoiceKeys].sort()).toEqual(["vn-rewalk-1", "vn-rewalk-2", "vn-rewalk-3", "vn-rewalk-4"]);

        const futureLook = executeRead(parseReadRequest({ arrived: "1h", families: ["calendar"] }, PARSE_CTX), env);
        expect(futureLook.arrived!.lines).toHaveLength(1);
        expect(futureLook.arrived!.lines[0]!.scheduled).toBe(true);
        expect(decodeArrivalMark(futureLook.arrived!.mark).f["calendar"]).toBeUndefined();

        const expiredScoped = encodeArrivalMark({
          s: 1,
          t: NOW_MS - 30 * 3_600_000,
          f: {},
          filter: { families: ["calendar"] },
        });
        const resetScoped = executeRead(parseReadRequest({ cursor: expiredScoped }, PARSE_CTX), env);
        expect(resetScoped.arrived!.reset).toBeDefined();
        expect(resetScoped.arrived!.lines.every((l) => l.family === "calendar")).toBe(true);

        const tightEnv: ReadEnv = { ...env, work: new Work(2, false) };
        const tightLook = executeRead(parseReadRequest({ arrived: "1h" }, PARSE_CTX), tightEnv);
        expect(tightLook.arrived!.moreWaiting).toBe(true);
        end();
      } finally {
        view.close();
      }
    } finally {
      index.close();
      homeDb.close();
    }
  });

  it("P1 #17, #18, #19 & P2s: paginates summary, reads days and images lazily, resumes cursor-only, skips missing context anchors, and computes real lastItemMs", () => {
    const homeDb = openHome(folder, "migrate", { clock: () => NOW_MS });
    const index = openFreshIndex();
    try {
      for (let i = 1; i <= 10; i++) {
        const d = `2026-11-${String(i).padStart(2, "0")}`;
        const ms = Date.parse(`${d}T10:00:00Z`);
        writeDayDoc(d, [
          {
            n: 1,
            family: "photos",
            unit: `ph-${d}`,
            units: [`ph-${d}`],
            start_ms: ms,
            end_ms: ms,
            local_start: "10:00",
            local_end: "10:00",
            flags: [],
            pictures: 4,
            text: `Day ${d} gallery ${"p".repeat(350)}`,
            record: { source: "apple-photos:user-a:iphone", kind: "photo", key: `k-${d}` },
          },
        ]);
      }

      const dayReads: string[] = [];
      const blobReads: string[] = [];

      const { env, end } = makeEnv(index, {
        readDayDoc: (d) => {
          dayReads.push(d);
          return readDayDoc(d);
        },
        recordBlobs: (rec) => Array.from({ length: 4 }, (_, idx) => ({ hash: `${rec.key}-b${idx}`, mediaType: "image/jpeg" })),
        readBlobImage: (hash): V2ReadImage => {
          blobReads.push(hash);
          return { hash, mediaType: "image/jpeg", data: Buffer.from(hash) };
        },
      });

      const sum1 = executeRead(
        { ...parseReadRequest({ from: "2026-11-01", to: "2026-11-10", view: "summary" }, PARSE_CTX), max_chars: 1000 },
        env,
      );
      expect(sum1.nextCursorState?.kind).toBe("summary_page");
      expect(blobReads).toHaveLength(0);
      expect(dayReads.length).toBeLessThan(10);

      const sumDays = [...sum1.daySummaries!.map((s) => s.day)];
      let sumCur = sum1.nextCursorState;
      let guard = 0;
      while (sumCur !== undefined && guard < 15) {
        guard += 1;
        const nextSum = executeRead({ ...parseReadRequest({ cursor: "cur_1" }, PARSE_CTX), max_chars: 1000 }, env, sumCur);
        sumDays.push(...nextSum.daySummaries!.map((s) => s.day));
        sumCur = nextSum.nextCursorState;
      }
      expect(sumDays).toHaveLength(10);
      expect(blobReads).toHaveLength(0);

      dayReads.length = 0;
      blobReads.length = 0;
      const win1 = executeRead(
        { ...parseReadRequest({ from: "2026-11-01", to: "2026-11-10", view: "items", max_images: 3 }, PARSE_CTX), max_chars: 1200 },
        env,
      );
      expect(win1.images).toHaveLength(3);
      expect(blobReads).toHaveLength(3);
      expect(dayReads).toEqual(["2026-11-01"]);
      expect(win1.nextCursorState?.kind).toBe("window_items");

      const win2 = executeRead(
        { ...parseReadRequest({ cursor: "cur_1", max_images: 3 }, PARSE_CTX), max_chars: 1200 },
        env,
        win1.nextCursorState,
      );
      expect(win2.images.length).toBeGreaterThan(0);
      end();

      const tEarly = Date.parse("2026-01-05T10:00:00Z");
      const tLate = Date.parse("2026-11-25T10:00:00Z");
      index.putBurstItems([
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa-span",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "sp-1" },
          start_ms: tEarly,
          sender: ["phone:+15550000001"],
          who: ["phone:+15550000001"],
          text: "Early January message",
        },
        {
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          threadKey: "wa-span",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "sp-2" },
          start_ms: tLate,
          sender: ["phone:+15550000001"],
          who: ["phone:+15550000001"],
          text: "Late November message",
        },
      ], NOW_MS);

      const ctxHandles = new Map<string, V2HandleEntry>([
        ["i96", makeHandle("i96", {
          kind: "item",
          family: "messages",
          title: "missing",
          day: "2026-11-25",
          chat_key: "wa-span",
          record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: "nonexistent-key" },
        }, "rec:nonexistent")],
        ["c97", makeHandle("c97", {
          kind: "thread",
          thread_key: "wa-other",
          title: "Other Chat",
          family: "messages",
          source: "whatsapp:+15550000001:mac",
          is_group: false,
        }, "thread:wa-other")],
      ]);
      const { env: ctxEnv, end: endCtx } = makeEnv(index, {
        handles: ctxHandles,
      });
      const missingRes = executeRead(parseReadRequest({ ids: ["i96"] }, PARSE_CTX), ctxEnv);
      expect(missingRes.contextGroups).toHaveLength(0);

      let mismatchErr: V2Error | undefined;
      try {
        executeRead(
          parseReadRequest({ thread: "c97", cursor: "cur_1" }, PARSE_CTX),
          ctxEnv,
          { kind: "thread_page", threadKey: "wa-span", direction: "prev", boundaryDay: "2026-11-25", boundarySlot: 0, boundaryItemIdx: 0, boundaryAtMs: tLate },
        );
      } catch (err) {
        mismatchErr = err as V2Error;
      }
      expect(mismatchErr).toBeInstanceOf(V2Error);
      expect(mismatchErr!.code).toBe("INVALID_ARGUMENT");
      expect(mismatchErr!.status).toBe(422);
      endCtx();

      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: "gmail:lag-empty@example.com:cloud", vendor: "google", connector: "gmail", added_ms: NOW_MS - 86_400_000 });
        tx.tables.sources.advance("gmail:lag-empty@example.com:cloud", NOW_MS - 2 * 3_600_000);
        tx.tables.sources.add({ id: "apple-notes:lag-item@example.com:mac", vendor: "apple", connector: "apple-notes", added_ms: NOW_MS - 86_400_000 });
        tx.tables.sources.advance("apple-notes:lag-item@example.com:mac", NOW_MS - 2 * 3_600_000);
      });
      const itemAtMs = NOW_MS - 5 * 3_600_000;
      landRows(homeDb, "apple-notes:lag-item@example.com:mac", itemAtMs, [{
        kind: "note",
        key: "lag-n1",
        time: { start_ms: itemAtMs, precision: "ms" },
        content: { title: "Older item", text: "Body" },
      }], "del-lag-1");

      const view = homeDb.view();
      try {
        const { env: freshEnv, end: endFresh } = makeEnv(index, { view });
        const freshRes = executeRead(parseReadRequest({ last: "2h" }, PARSE_CTX), freshEnv);
        const emptyLag = freshRes.freshness!.lagging.find((l) => l.id === "gmail:lag-empty@example.com:cloud");
        const itemLag = freshRes.freshness!.lagging.find((l) => l.id === "apple-notes:lag-item@example.com:mac");
        expect(emptyLag?.lastItemMs).toBeNull();
        expect(itemLag?.lastItemMs).toBe(itemAtMs);
        expect(itemLag?.lastItemMs).not.toBe(itemLag?.lastSyncMs);
        endFresh();
      } finally {
        view.close();
      }
    } finally {
      index.close();
      homeDb.close();
    }
  });

  it("emits next_cursor in toReadDraft for multi-id full reads with remainingHandles even when current target finishes cleanly, and opens subsequent ids and their images on resume", () => {
    const homeDb = openHome(folder, "migrate", { clock: () => NOW_MS });
    const index = openFreshIndex();
    try {
      const noteSource = "apple-notes:person-a@example.com:mac";
      homeDb.commit((tx) => {
        tx.tables.sources.add({ id: noteSource, vendor: "apple", connector: "apple-notes", added_ms: NOW_MS - 10_000_000 });
      });
      landRows(homeDb, noteSource, NOW_MS - 60_000, [
        {
          kind: "note",
          key: "clean-1",
          time: { start_ms: NOW_MS - 60_000, precision: "ms" },
          content: { title: "Note One", text: "Alpha ".repeat(15) },
        },
        {
          kind: "note",
          key: "clean-2",
          time: { start_ms: NOW_MS - 50_000, precision: "ms" },
          content: { title: "Note Two", text: "Beta ".repeat(15) },
        },
        {
          kind: "note",
          key: "clean-3",
          time: { start_ms: NOW_MS - 40_000, precision: "ms" },
          content: { title: "Note Three", text: "Gamma ".repeat(15) },
        },
        {
          kind: "note",
          key: "trunc-1",
          time: { start_ms: NOW_MS - 30_000, precision: "ms" },
          content: { title: "Long One", text: "Delta ".repeat(200) },
        },
      ], "del-multi-full");

      const handles = new Map<string, V2HandleEntry>([
        ["i1", makeHandle("i1", { kind: "item", family: "notes", title: "Note One", day: "2026-11-30", record: { source: noteSource, kind: "note", key: "clean-1" } }, "rec:clean-1")],
        ["i2", makeHandle("i2", { kind: "item", family: "notes", title: "Note Two", day: "2026-11-30", record: { source: noteSource, kind: "note", key: "clean-2" } }, "rec:clean-2")],
        ["i3", makeHandle("i3", { kind: "item", family: "notes", title: "Note Three", day: "2026-11-30", record: { source: noteSource, kind: "note", key: "clean-3" } }, "rec:clean-3")],
        ["i4", makeHandle("i4", { kind: "item", family: "notes", title: "Long One", day: "2026-11-30", record: { source: noteSource, kind: "note", key: "trunc-1" } }, "rec:trunc-1")],
      ]);

      const view = homeDb.view();
      try {
        const { env, end } = makeEnv(index, {
          view,
          handles,
          recordBlobs: (rec) => (rec.key === "clean-2" ? [{ hash: "img-clean-2", mediaType: "image/jpeg" }] : []),
          readBlobImage: (hash): V2ReadImage => ({ hash, mediaType: "image/jpeg", data: Buffer.from(hash) }),
        });

        const cleanReq = { ...parseReadRequest({ ids: ["i1", "i2", "i3"], view: "full", max_images: 4 }, PARSE_CTX), max_chars: 400 };
        const page1 = executeRead(cleanReq, env);
        expect(page1.fullBlocks).toHaveLength(1);
        expect(page1.fullBlocks![0]!.handle).toBe("i1");
        expect(page1.fullBlocks![0]!.truncated).toBe(false);
        expect(page1.nextCursorState).toMatchObject({
          kind: "full_slice",
          targetHandle: "i2",
          charOffset: 0,
          remainingHandles: ["i3"],
        });

        const draft1 = toReadDraft({
          req: cleanReq,
          res: page1,
          hydratedImages: [],
          clock: CLOCK_UTC,
          nowMs: NOW_MS,
          defaultMachine: "macbook-pro-0001",
          resolvedHandles: handles,
          threadInfo: () => ({}),
          episodeMachine: () => undefined,
          indexRevision: "gen1:1",
        });
        const fullData1 = draft1.data as V2ReadFullData;
        expect(fullData1.records[0]!.next_cursor).toBeDefined();
        expect(draft1.cursors).toHaveLength(1);
        const draftCursor1 = draft1.cursors[0]!.state as unknown as ReadCursorState;
        expect(draftCursor1).toMatchObject({
          kind: "full_slice",
          targetHandle: "i2",
          remainingHandles: ["i3"],
        });

        const page2 = executeRead({ ...parseReadRequest({ cursor: "cur_1", max_images: 4 }, PARSE_CTX), max_chars: 400 }, env, draftCursor1);
        expect(page2.fullBlocks).toHaveLength(1);
        expect(page2.fullBlocks![0]!.handle).toBe("i2");
        expect(page2.fullBlocks![0]!.truncated).toBe(false);
        expect(page2.images.map((im) => im.hash)).toEqual(["img-clean-2"]);
        expect(page2.nextCursorState).toMatchObject({
          kind: "full_slice",
          targetHandle: "i3",
          charOffset: 0,
        });

        const draft2 = toReadDraft({
          req: cleanReq,
          res: page2,
          hydratedImages: [],
          clock: CLOCK_UTC,
          nowMs: NOW_MS,
          defaultMachine: "macbook-pro-0001",
          resolvedHandles: handles,
          threadInfo: () => ({}),
          episodeMachine: () => undefined,
          indexRevision: "gen1:1",
        });
        const draftCursor2 = draft2.cursors[0]!.state as unknown as ReadCursorState;
        const page3 = executeRead({ ...parseReadRequest({ cursor: "cur_2", max_images: 4 }, PARSE_CTX), max_chars: 500 }, env, draftCursor2);
        expect(page3.fullBlocks).toHaveLength(1);
        expect(page3.fullBlocks![0]!.handle).toBe("i3");
        expect(page3.fullBlocks![0]!.truncated).toBe(false);
        expect(page3.nextCursorState).toBeUndefined();

        const truncReq = { ...parseReadRequest({ ids: ["i4", "i3"], view: "full" }, PARSE_CTX), max_chars: 600 };
        const truncPage1 = executeRead(truncReq, env);
        expect(truncPage1.fullBlocks![0]!.truncated).toBe(true);
        const truncDraft1 = toReadDraft({
          req: truncReq,
          res: truncPage1,
          hydratedImages: [],
          clock: CLOCK_UTC,
          nowMs: NOW_MS,
          defaultMachine: "macbook-pro-0001",
          resolvedHandles: handles,
          threadInfo: () => ({}),
          episodeMachine: () => undefined,
          indexRevision: "gen1:1",
        });
        expect(truncDraft1.cursors[0]!.state).toMatchObject({
          kind: "full_slice",
          targetHandle: "i4",
          remainingHandles: ["i3"],
        });

        const seenHandles = new Set<string>(truncPage1.fullBlocks!.map((b) => b.handle));
        let cur: ReadCursorState | undefined = truncDraft1.cursors[0]!.state as unknown as ReadCursorState;
        let guard = 0;
        while (cur !== undefined && guard < 10) {
          guard += 1;
          const next = executeRead({ ...parseReadRequest({ cursor: "cur_9" }, PARSE_CTX), max_chars: 2000 }, env, cur);
          for (const b of next.fullBlocks ?? []) seenHandles.add(b.handle);
          cur = next.nextCursorState;
        }
        expect([...seenHandles].sort()).toEqual(["i3", "i4"]);
        end();
      } finally {
        view.close();
      }
    } finally {
      index.close();
      homeDb.close();
    }
  });
});

describe("a call's turns that rest on the recorder and the call history", () => {
  const RECORDER = "mac-audio:macbook-pro-0001";
  const CALLS = "calls:person-a@example.com";
  const THREAD = "callaudio:call-1";

  it("are read and counted by a reader allowed both accounts, and by none allowed the recorder alone, under a thread named by the recorder", () => {
    const index = openFreshIndex();
    try {
      const at = Date.parse("2026-11-18T10:00:00Z");
      const call: DayFileFact = {
        id: "callaudio:call-1", family: "callaudio", of: "callaudio", time_ms: at, start_ms: at, end_ms: at + 180_000, keys: { call: "phone" }, measures: {},
        who: [{ handle: "phone:+15550000002", role: "attendee" }], from: { units: [THREAD], accounts: [RECORDER, CALLS] }, lines: [1, 2],
      };
      index.day("2026-11-18", {
        inputs: "sha256:call-1",
        mtime_us: 100,
        atoms: [
          { n: 1, family: "callaudio", unit: THREAD, start_ms: at, end_ms: at + 60_000, text: "Person B: a synthetic turn", accounts: [RECORDER] },
          { n: 2, family: "callaudio", unit: THREAD, start_ms: at + 120_000, end_ms: at + 180_000, text: "You: another synthetic turn", accounts: [RECORDER] },
        ],
        facts: { window: { start_ms: Date.parse("2026-11-18T00:00:00Z"), end_ms: Date.parse("2026-11-19T00:00:00Z") }, facts: [call] },
      });
      const thread = makeHandle("c1", { kind: "thread", thread_key: THREAD, title: "A synthetic call", family: "callaudio", source: "mac-audio", is_group: false }, `thread:${THREAD}`);
      const served = (allowed: readonly string[]) => {
        const gate = openV2Gate({ access: makeAccess(allowed.map((account) => ({ reach: { account, but: [] }, window: null, until_ms: null }))), nowMs: NOW_MS });
        const { env, end } = makeEnv(index, { gate, handles: new Map([["c1", thread]]) });
        try {
          const read = executeRead(parseReadRequest({ thread: "c1" }, PARSE_CTX), env);
          return {
            handle: gate.allowsEntry(thread, { indexV2: env.index, work: env.work }),
            read: read.items?.length,
            outside: read.outsideAccess,
            counted: recomputeThreadActivity(env.index, THREAD, "callaudio", gate, CLOCK_UTC, new Work(10_000, false)).count,
          };
        } finally {
          end();
        }
      };
      expect(served([RECORDER, CALLS])).toEqual({ handle: true, read: 2, outside: false, counted: 2 });
      expect(served([RECORDER])).toEqual({ handle: false, read: 0, outside: true, counted: 0 });
      const held = index.hold();
      try {
        expect(held.read.db.prepare("SELECT source, accounts FROM search_units WHERE thread_key = ?").all(THREAD)).toEqual([
          { source: "", accounts: `${CALLS}\x1e${RECORDER}` },
        ]);
      } finally {
        held.end();
      }
    } finally {
      index.close();
    }
  });
});

describe("a window read across days whose budget runs out on a day's screen", () => {
  const ask = parseReadRequest({ from: "2026-11-20", to: "2026-11-21", families: ["calendar", "screen"], order: "oldest" }, PARSE_CTX);
  const spentOn = (day: string, work: Work) => (d: string) => {
    if (d === day) work.reserve(work.left + 1);
    return readDayDoc(d);
  };

  it("ends the page at the last row of the days before it, with a cursor to go on from", () => {
    writeDayDoc("2026-11-20", [shortAtom("2026-11-20", 1, 30, "standup")]);
    const { screenDb } = writeSplitScreenRun();
    const index = openFreshIndex();
    try {
      const work = new Work(500_000, false);
      const { env, end } = makeEnv(index, { work, screenDb, readDayDoc: spentOn("2026-11-21", work) });
      try {
        const page = executeRead(ask, env);
        expect({
          rows: page.items?.map((item) => [item.day, item.family]),
          next: page.nextCursorState?.kind,
          from: page.nextCursorState?.kind === "window_items" ? page.nextCursorState.key.day : null,
        }).toEqual({
          rows: [["2026-11-20", "screen"], ["2026-11-20", "calendar"]],
          next: "window_items",
          from: "2026-11-20",
        });
      } finally {
        end();
      }
    } finally {
      screenDb.close();
      index.close();
    }
  });

  it("refuses as too broad when the budget runs out on the page's first day", () => {
    writeDayDoc("2026-11-20", [shortAtom("2026-11-20", 1, 30, "standup")]);
    const { screenDb } = writeSplitScreenRun();
    const index = openFreshIndex();
    try {
      const work = new Work(500_000, false);
      const { env, end } = makeEnv(index, { work, screenDb, readDayDoc: spentOn("2026-11-20", work) });
      try {
        expect(() => executeRead(ask, env)).toThrow(Refusal);
      } finally {
        end();
      }
    } finally {
      screenDb.close();
      index.close();
    }
  });
});

describe("a day's first page: each stream whole while it fits its share, else one line that opens it", () => {
  const DAY = "2026-11-20";
  const at = (hh: number, mm = 0, day = DAY): number => Date.parse(`${day}T00:00:00Z`) + (hh * 60 + mm) * 60_000;
  const HEALTH = "apple-health:user-a";
  const CHAT_ACCOUNT = "whatsapp:+15550000001";

  function lineAtom(n: number, fields: Partial<DayAtom> & Pick<DayAtom, "family" | "unit" | "text">): DayAtom {
    return {
      n,
      units: [fields.unit],
      start_ms: null,
      end_ms: null,
      local_start: null,
      local_end: null,
      flags: [],
      ...fields,
    };
  }

  function atomsOf(list: readonly (Partial<DayAtom> & Pick<DayAtom, "family" | "unit" | "text">)[]): DayAtom[] {
    return list.map((fields, i) => lineAtom(i + 1, fields));
  }

  function busyDay(samples = 300): DayAtom[] {
    const atoms: (Partial<DayAtom> & Pick<DayAtom, "family" | "unit" | "text">)[] = [];
    atoms.push({ family: "health", unit: "vitals-day", text: "Heart rate 61 today against 65 over the 3 days before", flags: ["heading"] });
    atoms.push({ family: "physical", unit: "stay-home", text: "At Place Alpha", start_ms: at(0), end_ms: at(8) });
    atoms.push({ family: "physical", unit: "stay-home", text: "Walking at Place Alpha", start_ms: at(6), end_ms: at(6, 20) });
    atoms.push({ family: "physical", unit: "stay-gym", text: "At Gym Beta", start_ms: at(10), end_ms: at(11, 30) });
    atoms.push({
      family: "health", unit: "workout-1", text: "workout — weightlifting, 70 min", start_ms: at(10, 5), end_ms: at(11, 15),
      record: { source: "whoop:person-a@example.com:cloud", kind: "workout", key: "w-1" },
    });
    atoms.push({
      family: "calendar", unit: "event-1", text: "Event Planning sync", start_ms: at(23, 30), end_ms: at(23, 59),
      record: { source: "google-calendar:person-a@example.com:cloud", kind: "event", key: "ev-1" },
    });
    for (let i = 0; i < samples; i++) {
      atoms.push({ family: "health", unit: `hr-${i}`, text: `hr 70–76 avg 72 sample ${i}`, start_ms: at(0, i * 4), end_ms: at(0, i * 4 + 2), block: { key: "health/heart", title: "Heart rate" } });
    }
    for (let i = 0; i < 6; i++) {
      atoms.push({
        family: "messages", unit: "chat-a", text: `Alex Rivera: synthetic note ${i}`, start_ms: at(9, i), end_ms: null, chat: "chat-a",
        block: { key: "chat-a", title: "Alex Rivera" }, record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: `a-${i}` },
      });
    }
    for (let i = 0; i < 2; i++) {
      atoms.push({
        family: "messages", unit: "chat-b", text: `Sam Lee: synthetic reply ${i}`, start_ms: at(20, i), end_ms: null, chat: "chat-b",
        block: { key: "chat-b", title: "Sam Lee" }, record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: `b-${i}` },
      });
    }
    atoms.push({ family: "messages", unit: "chat-c", text: "Group Gamma · 14 messages", chat: "chat-c", flags: ["no_time"], block: { key: "chat-c", title: "You were quiet in" } });
    const call = { key: "callaudio:call-1", title: "Call with Sam Lee" };
    for (let i = 0; i < 3; i++) {
      atoms.push({
        family: "callaudio", unit: "call-1", text: `Sam Lee: synthetic turn ${i}`, start_ms: at(18, 16 + i * 5), end_ms: at(18, 18 + i * 5), chat: call.key, block: call,
        record: { source: "mac-audio:macbook-pro-0001:local", kind: "part", key: `p-${i}` }, item: `part-${i}`,
      });
    }
    atoms.push({
      family: "callaudio", unit: "call-1", text: "Call with Sam Lee, 20 min: Planning", start_ms: at(18, 16), end_ms: at(18, 36), chat: call.key, block: call,
      record: { source: "mac-audio:macbook-pro-0001:local", kind: "part", key: "p-0" }, item: "stretch-1",
    });
    for (let i = 0; i < 60; i++) {
      atoms.push({ family: "screen", unit: `sitting-${i}`, text: `Did: drafted synthetic document part ${i} ${"x".repeat(200)}`, start_ms: at(12, i), end_ms: at(12, i + 1) });
    }
    for (let i = 0; i < 3; i++) {
      atoms.push({
        family: "mail", unit: `mail-${i}`, text: `Receipt ${i} from example-shop`, start_ms: at(7, i * 10), end_ms: null,
        record: { source: "gmail:person-a@example.com:cloud", kind: "mailmsg", key: `m-${i}` },
      });
    }
    atoms.push({
      family: "plain", unit: "commit-1", text: "Pushed a synthetic commit", start_ms: at(15), end_ms: null,
      record: { source: "github:person-a:cloud", kind: "commit", key: "c-1" },
    });
    return atomsOf(atoms);
  }

  it("prints a line per call and chat, a line for each stream over its share, then every stream that fits whole in time order", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      writeDayDoc(DAY, busyDay());
      const { env, end } = makeEnv(index);
      const page = await printer.print(parseReadRequest({ date: DAY, view: "items" }, PARSE_CTX), env);
      expect(page.next).toBeUndefined();
      expect(page.text.length).toBeLessThanOrEqual(12_000);
      if (page.block.kind !== "items") throw new Error(`expected an items block, got ${page.block.kind}`);
      const entries = page.block.days.flatMap((day) => day.entries);
      const kinds = entries.map((entry) => entry.kind);
      expect(kinds.lastIndexOf("digest")).toBeLessThan(kinds.indexOf("item"));

      const digests = entries.flatMap((entry) => (entry.kind === "digest" ? [entry] : []));
      expect(digests.map((entry) => entry.text)).toEqual([
        "Call with Sam Lee, 20 min: Planning · 3 transcript lines",
        "Alex Rivera · 6 messages",
        "Sam Lee · 2 messages",
        "Group Gamma · 14 messages (you were quiet)",
        "60 lines",
        "300 lines",
      ]);
      expect(digests.slice(0, 4).every((entry) => entry.handle !== undefined && /^c\d+$/u.test(entry.handle))).toBe(true);
      expect(digests.slice(4).map((entry) => [entry.family, entry.open_families, entry.open_sources])).toEqual([
        ["screen", ["screen"], undefined],
        ["health", ["health"], ["health"]],
      ]);

      expect(page.lines.slice(digests.length)).toEqual([
        "Heart rate 61 today against 65 over the 3 days before",
        "At Place Alpha",
        "Walking at Place Alpha",
        "Receipt 0 from example-shop",
        "Receipt 1 from example-shop",
        "Receipt 2 from example-shop",
        "At Gym Beta",
        "workout — weightlifting, 70 min",
        "Pushed a synthetic commit",
        "Event Planning sync",
      ]);
      expect(page.text).toContain("summarised (");
      expect(page.text).toContain("timeline:");
      expect(page.text).toContain('(read this day with families ["screen"])');
      expect(page.text).toContain('(read this day with families ["health"] and sources ["health"])');
      expect(page.text).not.toContain("Did: drafted");
      expect(page.text).not.toContain("hr 70–76");
      expect(page.text).not.toContain("synthetic note");
      expect(page.text).not.toContain("synthetic turn");
      expect(page.text.match(/Call with Sam Lee/gu)).toHaveLength(1);
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("prints a light day whole: three health samples are three lines, never a summary", () => {
    const index = openFreshIndex();
    try {
      writeDayDoc(DAY, atomsOf([
        { family: "physical", unit: "stay-home", text: "At Place Alpha", start_ms: at(0), end_ms: at(8) },
        ...[0, 1, 2].map((i) => ({ family: "health", unit: `hr-${i}`, text: `hr sample ${i}`, start_ms: at(9, i), end_ms: at(9, i + 1) })),
      ]));
      const { env, end } = makeEnv(index);
      const res = executeRead(parseReadRequest({ date: DAY }, PARSE_CTX), env);
      expect(res.items!.every((item) => item.digest === undefined)).toBe(true);
      expect(res.items!.map((item) => item.text)).toEqual(["At Place Alpha", "hr sample 0", "hr sample 1", "hr sample 2"]);
      end();
    } finally {
      index.close();
    }
  });

  it("keeps every explicit filter as it was: a family named lists its lines whole", () => {
    const index = openFreshIndex();
    try {
      writeDayDoc(DAY, busyDay());
      const { env, end } = makeEnv(index);
      const health = executeRead(parseReadRequest({ date: DAY, families: ["health"] }, PARSE_CTX), env);
      expect(health.items!.every((item) => item.digest === undefined)).toBe(true);
      expect(health.items!.filter((item) => item.text.startsWith("hr 70–76"))).toHaveLength(300);
      expect(health.items!.some((item) => item.text.startsWith("Heart rate 61"))).toBe(false);
      const samples = executeRead(parseReadRequest({ date: DAY, families: ["health"], sources: ["health"] }, PARSE_CTX), env);
      expect(samples.items!.every((item) => item.text.startsWith("hr 70–76"))).toBe(true);
      const newest = executeRead(parseReadRequest({ date: DAY, order: "newest" }, PARSE_CTX), env);
      expect(newest.items!.every((item) => item.digest === undefined)).toBe(true);
      const summary = executeRead(parseReadRequest({ date: DAY, view: "summary" }, PARSE_CTX), env);
      expect(summary.daySummaries).toHaveLength(1);
      end();
    } finally {
      index.close();
    }
  });

  it("resumes a page cut inside the summaries with the rest of them, then the timeline, each line once", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      const title = (i: number): string => `Chat ${String(i).padStart(2, "0")} ${"with a long synthetic title ".repeat(3).trim()}`;
      const chats = Array.from({ length: 30 }, (_, i) => [8, 9].map((hh) => ({
        family: "messages", unit: `chat-${i}`, text: `Synthetic hello ${hh}`, start_ms: at(hh, i), end_ms: null, chat: `chat-${i}`,
        block: { key: `chat-${i}`, title: title(i) }, record: { source: "whatsapp:+15550000001:mac", kind: "msg", key: `q-${i}-${hh}` },
      }))).flat();
      writeDayDoc(DAY, [
        ...atomsOf([
          { family: "health", unit: "vitals-day", text: "Heart rate 61 today", flags: ["heading"] },
          ...chats,
          ...Array.from({ length: 60 }, (_, i) => ({ family: "screen", unit: `sitting-${i}`, text: `Did: synthetic screen work ${i}`, start_ms: at(12, i), end_ms: at(12, i + 1) })),
        ]),
        ...[0, 1, 2].map((i) => shortAtom(DAY, 500 + i, i, `event-${i}`)),
      ]);
      const { env, end } = makeEnv(index);

      const pagesOf: string[][] = [];
      let page = await printer.print({ ...parseReadRequest({ date: DAY }, PARSE_CTX), max_chars: 2_000 }, env);
      for (;;) {
        expect(page.text.length).toBeLessThanOrEqual(2_000);
        pagesOf.push([...page.lines]);
        if (page.next === undefined || pagesOf.length > 20) break;
        expect(page.next.state).toMatchObject({ kind: "window_items", window: { day_page: { budget: 2_000 } } });
        page = await printer.print(cursorRequest(page.next, 2_000), env, page.next.state);
      }
      expect(pagesOf.length).toBeGreaterThan(1);
      expect(pagesOf[0]).not.toContain("11 more chats");
      expect(pagesOf.flat()).toEqual([
        ...Array.from({ length: 19 }, (_, i) => `${title(i)} · 2 messages`),
        "11 more chats",
        "3 lines",
        "60 lines",
        "Heart rate 61 today",
      ]);
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("gives every line its own handle, and each handle opens its own line, a place's stay and its walk as two", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      writeDayDoc(DAY, busyDay(24));
      const { env, end } = makeEnv(index);
      const page = await printer.print(parseReadRequest({ date: DAY, families: ["physical", "health"] }, PARSE_CTX), env);
      if (page.block.kind !== "items") throw new Error(`expected an items block, got ${page.block.kind}`);
      const items = page.block.days.flatMap((day) => day.entries).flatMap((entry) => (entry.kind === "item" ? [entry] : []));
      expect(items.length).toBe(28);
      expect(new Set(items.map((entry) => entry.handle)).size).toBe(items.length);

      const dayPage = await printer.print(parseReadRequest({ date: DAY }, PARSE_CTX), env);
      if (dayPage.block.kind !== "items") throw new Error(`expected an items block, got ${dayPage.block.kind}`);
      const heading = dayPage.block.days.flatMap((day) => day.entries).find((entry) => entry.kind === "item" && entry.text.startsWith("Heart rate 61"));
      const opened = [...items, ...(heading?.kind === "item" ? [heading] : [])];
      expect(opened).toHaveLength(29);

      const handles = printer.handles(opened.map((entry) => entry.handle));
      for (const entry of opened) {
        const res = executeRead(parseReadRequest({ ids: [entry.handle], view: "full" }, PARSE_CTX), { ...env, handles });
        expect(res.fullBlocks?.map((block) => block.text)).toEqual([entry.text]);
      }
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("gives two lines of one unit at one time, and a heading beside an untimed line of its unit, a handle each", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      writeDayDoc(DAY, atomsOf([
        { family: "health", unit: "vitals-day", text: "Heart rate 61 today", flags: ["heading"] },
        { family: "health", unit: "vitals-day", text: "Resting heart rate 58", flags: ["no_time"] },
        { family: "physical", unit: "stay-home", text: "At Place Alpha", start_ms: at(0), end_ms: at(8) },
        { family: "physical", unit: "stay-home", text: "Left Place Alpha", start_ms: at(0), end_ms: at(0, 5) },
      ]));
      const { env, end } = makeEnv(index);
      const page = await printer.print(parseReadRequest({ date: DAY }, PARSE_CTX), env);
      if (page.block.kind !== "items") throw new Error(`expected an items block, got ${page.block.kind}`);
      const items = page.block.days.flatMap((day) => day.entries).flatMap((entry) => (entry.kind === "item" ? [entry] : []));
      expect(items.map((entry) => entry.text).sort()).toEqual(["At Place Alpha", "Heart rate 61 today", "Left Place Alpha", "Resting heart rate 58"]);
      expect(new Set(items.map((entry) => entry.handle)).size).toBe(4);

      const handles = printer.handles(items.map((entry) => entry.handle));
      for (const entry of items) {
        const res = executeRead(parseReadRequest({ ids: [entry.handle], view: "full" }, PARSE_CTX), { ...env, handles });
        expect(res.fullBlocks?.map((block) => block.text)).toEqual([entry.text]);
      }
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("says a line's handle is not found once its line is gone from the day, never opening another line of its unit", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      const lines = (second: string) => atomsOf([
        { family: "physical", unit: "stay-home", text: "At Place Alpha", start_ms: at(0), end_ms: at(8) },
        { family: "physical", unit: "stay-home", text: second, start_ms: at(0), end_ms: at(0, 5) },
      ]);
      writeDayDoc(DAY, lines("Left Place Alpha"));
      const { env, end } = makeEnv(index);
      const page = await printer.print(parseReadRequest({ date: DAY }, PARSE_CTX), env);
      if (page.block.kind !== "items") throw new Error(`expected an items block, got ${page.block.kind}`);
      const left = page.block.days.flatMap((day) => day.entries).find((entry) => entry.kind === "item" && entry.text === "Left Place Alpha");
      if (left?.kind !== "item") throw new Error("expected the line printed");
      const handles = printer.handles([left.handle]);

      writeDayDoc(DAY, lines("Left Place Alpha by car"));
      expect(() => executeRead(parseReadRequest({ ids: [left.handle], view: "full" }, PARSE_CTX), { ...env, handles })).toThrow(/not found/u);
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("opens a line's handle for a reader narrowed to its account though its unit holds a colon", async () => {
    const index = openFreshIndex();
    const printer = openPagePrinter();
    try {
      writeDayDoc(DAY, atomsOf([
        { family: "health", unit: `apple-health/sample:user-a:iphone/hr-1`, text: "hr 64 at ten", start_ms: at(10), end_ms: at(10, 5), accounts: [HEALTH] },
      ]));
      const gate = openV2Gate({ access: makeAccess([{ reach: { account: HEALTH, but: [] }, window: null, until_ms: null }]), nowMs: NOW_MS });
      const { env, end } = makeEnv(index, { gate });
      const page = await printer.print(parseReadRequest({ date: DAY }, PARSE_CTX), env);
      if (page.block.kind !== "items") throw new Error(`expected an items block, got ${page.block.kind}`);
      const line = page.block.days.flatMap((day) => day.entries).find((entry) => entry.kind === "item");
      if (line?.kind !== "item") throw new Error("expected the line printed");
      const handles = printer.handles([line.handle]);
      expect(gate.allowsEntry(handles.get(line.handle)!)).toBe(true);
      const res = executeRead(parseReadRequest({ ids: [line.handle], view: "full" }, PARSE_CTX), { ...env, handles });
      expect(res.fullBlocks?.map((block) => block.text)).toEqual(["hr 64 at ten"]);
      end();
    } finally {
      printer.close();
      index.close();
    }
  });

  it("holds a day's untimed lines, its headings among them, to the reader's window at the day's start", () => {
    const index = openFreshIndex();
    try {
      const EARLY = "2026-10-10";
      const dayOf = (day: string): DayAtom[] => atomsOf([
        { family: "health", unit: "vitals-day", text: `Heart rate 58 on ${day}`, flags: ["heading"], accounts: [HEALTH] },
        { family: "health", unit: "hr-1", text: `hr sample on ${day}`, start_ms: at(10, 0, day), end_ms: at(10, 5, day), accounts: [HEALTH] },
        { family: "messages", unit: "chat-q", text: `Group Gamma on ${day} · 14 messages`, chat: "chat-q", flags: ["no_time"], accounts: [CHAT_ACCOUNT], block: { key: "chat-q", title: "You were quiet in" } },
      ]);
      writeDayDoc(EARLY, dayOf(EARLY));
      writeDayDoc(DAY, dayOf(DAY));
      const since = { since_ms: Date.parse("2026-11-01T00:00:00Z") };
      const gate = openV2Gate({
        access: makeAccess([
          { reach: { account: HEALTH, but: [] }, window: since, until_ms: null },
          { reach: { account: CHAT_ACCOUNT, but: [] }, window: since, until_ms: null },
        ]),
        nowMs: NOW_MS,
      });
      const { env, end } = makeEnv(index, { gate });

      const early = executeRead(parseReadRequest({ date: EARLY }, PARSE_CTX), env);
      expect(early.items).toEqual([]);
      expect(early.outsideAccess).toBe(true);
      const earlyChats = executeRead(parseReadRequest({ date: EARLY, families: ["messages"] }, PARSE_CTX), env);
      expect(earlyChats.items).toEqual([]);
      expect(earlyChats.outsideAccess).toBe(true);

      const late = executeRead(parseReadRequest({ date: DAY }, PARSE_CTX), env);
      expect(late.items!.map((item) => item.text).sort()).toEqual([`Group Gamma on ${DAY} · 14 messages`, `Heart rate 58 on ${DAY}`, `hr sample on ${DAY}`]);
      end();
    } finally {
      index.close();
    }
  });
});
