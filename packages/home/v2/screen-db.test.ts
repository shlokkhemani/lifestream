import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, describe, expect, it } from "vitest";
import { civilDay, openHomeFolder, type DaySettings } from "@lifestreamprotocol/core";
import type { Embedder } from "../embedder.js";
import type { ScreenFrame, ScreenSegment, ScreenSource } from "../screen-index.js";
import { rowBytesOf, sketchRowBytesOf } from "../screen-scan-wasm.js";
import { nearest, scopeOf, sliceAndNormalize, vectorFileOf, VectorScan } from "../screen-vectors.js";
import { assertPoint, assertWalk, Work } from "../work.js";
import {
  appTag,
  embedPassV2,
  EPISODE_BODY_POINT_SQL,
  EPISODE_POINT_SQL,
  EPISODE_RUN_OF_SQL,
  EPISODE_RUNS_BY_DAY_SQL,
  EPISODES_BY_HASH_SQL,
  EPISODES_BY_MACHINE_DAY_SQL,
  EPISODES_BY_RANGE_ASC_SQL,
  EPISODES_BY_RANGE_DESC_SQL,
  EPISODES_NEAR_RUN_SQL,
  extractFrameLines,
  ftsWalkSql,
  getEpisode,
  LINE_FLAG_AX,
  LINE_FLAG_CELL,
  LINE_FLAG_HEADING,
  LINE_FLAG_LINK,
  LINE_FLAG_OCR,
  LINE_FLAG_SEARCH_FIELD,
  LINE_FLAG_TEXT_FIELD,
  listEpisodes,
  listQuarterShards,
  machineTag,
  MAX_EPISODE_CHARS,
  MAX_EPISODE_SPAN_MS,
  quarterOfDay,
  quarterTableOf,
  readEpisodeLines,
  readScreenV2,
  SCREEN_INDEX_V2,
  SCREEN_V2_VECTOR_CONFIG,
  SCREEN_V2_VECTOR_DIM,
  ScreenV2Index,
  screenV2MeaningCounts,
  screenV2Queue,
  screenV2VectorsDirOf,
  screenV2VectorsRootOf,
  searchEpisodes,
  SHARDS_WALK_ASC_SQL,
  SHARDS_WALK_DESC_SQL,
  siteTag,
  WATERMARK_POINT_SQL,
  watermarkOf,
  watermarks,
  WATERMARKS_WALK_SQL,
} from "./screen-db.js";
import { openSkeletons, SKELETON_FREQ_SQL, SKELETON_LOOKUP_SQL } from "./tokens.js";

const DAYS: DaySettings = { zone: "UTC", day_start_hour: 4 };
const MIN = 60_000;
const SEG = 5 * MIN;
const MODEL = "embeddinggemma-2-q8-512";

const scratch = mkdtempSync(join(tmpdir(), "lifestream-screen-v2-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let fileSeq = 0;
function nextFile(): string {
  return join(scratch, `case-${++fileSeq}`, "screen-v2.db");
}

function sourceOf(segments: readonly ScreenSegment[]): ScreenSource {
  return {
    segments: (machine, day) => segments.filter((segment) => segment.machine === machine && civilDay(segment.start_ms, DAYS) === day),
  };
}

function openFresh(file: string, meaning: false | string = false): ScreenV2Index {
  const folder = openHomeFolder(dirname(file));
  const options = { days: DAYS, meaning };
  ScreenV2Index.write(folder, file, options, () => true).finish();
  return ScreenV2Index.write(folder, file, options, () => true);
}

function seededVector(seed: number, dim: number): Float32Array {
  let state = (seed >>> 0) || 1;
  const values = new Float32Array(dim);
  let sum = 0;
  for (let i = 0; i < dim; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const v = state / 2 ** 32 - 0.5;
    values[i] = v;
    sum += v * v;
  }
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < dim; i++) values[i] = values[i]! * inv;
  return values;
}

function vectorForText(text: string, dim = 768): Float32Array {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return seededVector(hash, dim);
}

function fakeEmbedder(dim = 768): Embedder & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async admits() {
      return { go: true };
    },
    async embed(texts) {
      calls.push([...texts]);
      return { model: MODEL, vectors: texts.map((text) => vectorForText(text, dim)) };
    },
  };
}

function collectFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

describe("window-episode compaction, hard caps, and closed-episode queueing", () => {
  it("merges <= 5m gaps on the same normalized window, splits > 5m gaps, and splits a 90m IDE session into 3 <= 30m episodes", () => {
    const file = nextFile();
    const index = openFresh(file, MODEL);
    const t0 = Date.parse("2026-11-18T06:00:00Z");

    const ideSegments: ScreenSegment[] = [];
    for (let s = 0; s < 18; s++) {
      const segStart = t0 + s * SEG;
      const frames: ScreenFrame[] = [];
      for (let f = 0; f < 30; f++) {
        const t = segStart + f * 10_000;
        frames.push({
          t,
          app: "Cursor",
          site: null,
          title: `(${s % 3}) lifestream — screen-db.ts`,
          lines: [
            `function compileSegment_${s}(input: Segment) { return input.frames.length; }`,
            "export const SCREEN_V2_FORMAT = 'screen-v2-1';",
            "const bucket = Math.floor(frame.t / SEGMENT_MS);",
          ],
        });
      }
      ideSegments.push({ machine: "macbook-pro-0001", version: `ide-${s}`, start_ms: segStart, frames });
    }

    const afterGapStart = t0 + 18 * SEG + 7 * MIN;
    const afterGap: ScreenSegment = {
      machine: "macbook-pro-0001",
      version: "ide-after-gap",
      start_ms: afterGapStart,
      frames: [
        {
          t: afterGapStart,
          app: "Cursor",
          site: null,
          title: "lifestream — screen-db.ts",
          lines: ["Post-break debugging line for retrieval v2 episodes."],
        },
      ],
    };

    const all = [...ideSegments, afterGap];
    index.apply(all, sourceOf(all));

    const queuedBeforeClose = index.queueLength();
    index.close();

    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    try {
      const { episodes } = listEpisodes(db, { machine: "macbook-pro-0001", day: "2026-11-18" });
      expect(episodes.length).toBe(4);

      for (let i = 0; i < episodes.length; i++) {
        const ep = episodes[i]!;
        expect(ep.episode_id).toBeLessThan(Number.MAX_SAFE_INTEGER);
        expect(ep.end_ms - ep.start_ms).toBeLessThanOrEqual(MAX_EPISODE_SPAN_MS);
        expect(ep.char_len).toBeLessThanOrEqual(MAX_EPISODE_CHARS);
        if (i > 0) expect(ep.episode_id).toBeGreaterThan(episodes[i - 1]!.episode_id);
      }

      expect(episodes[0]!.closed).toBe(true);
      expect(episodes[1]!.closed).toBe(true);
      expect(episodes[2]!.closed).toBe(true);
      expect(episodes[3]!.closed).toBe(false);
      expect(queuedBeforeClose).toBe(3);

      const openDetail = getEpisode(db, episodes[3]!.episode_id)!;
      const inQueue = db.prepare("SELECT text_hash FROM screen_v2_embed_queue").pluck().all() as string[];
      expect(inQueue).not.toContain(openDetail.text_hash);
      expect(inQueue.length).toBe(3);
    } finally {
      db.close();
    }

    const index2 = ScreenV2Index.write(openHomeFolder(dirname(file)), file, { days: DAYS, meaning: MODEL }, () => true);
    const closedNow = index2.closeStaleEpisodes("macbook-pro-0001", afterGapStart + SEG + 6 * MIN);
    expect(closedNow).toBe(1);
    expect(index2.queueLength()).toBe(4);
    index2.close();
  });

  it("splits episodes cleanly when deduplicated body length would exceed 4,000 chars and produces identical state on late rebuild", () => {
    const fileA = nextFile();
    const fileB = nextFile();
    const t0 = Date.parse("2026-11-18T08:00:00Z");

    const segments: ScreenSegment[] = [0, 1, 2].map((s) => ({
      machine: "macbook-pro-0001",
      version: `char-${s}`,
      start_ms: t0 + s * SEG,
      frames: Array.from({ length: 12 }, (_, f) => ({
        t: t0 + s * SEG + f * 5_000,
        app: "Arc",
        site: "docs.example.com",
        title: "Long Architecture Spec",
        lines: Array.from({ length: 4 }, (_, l) => `Section ${s}.${f}.${l}: ${"x".repeat(120)} unique_token_${s}_${f}_${l}`),
      })),
    }));

    const inOrder = openFresh(fileA, false);
    inOrder.apply(segments, sourceOf(segments));
    inOrder.close();

    const lateOrder = openFresh(fileB, false);
    const arrived: ScreenSegment[] = [];
    let rebuiltCount = 0;
    for (const seg of [segments[0]!, segments[2]!, segments[1]!]) {
      arrived.push(seg);
      rebuiltCount += lateOrder.apply([seg], sourceOf(arrived)).rebuilt.length;
    }
    lateOrder.close();
    expect(rebuiltCount).toBe(1);

    const dbA = readScreenV2(openHomeFolder(dirname(fileA)), fileA)!;
    const dbB = readScreenV2(openHomeFolder(dirname(fileB)), fileB)!;
    try {
      const epsA = listEpisodes(dbA, { machine: "macbook-pro-0001", day: "2026-11-18" }).episodes;
      const epsB = listEpisodes(dbB, { machine: "macbook-pro-0001", day: "2026-11-18" }).episodes;
      expect(epsA.length).toBeGreaterThanOrEqual(4);
      for (const ep of epsA) {
        expect(ep.char_len).toBeLessThanOrEqual(MAX_EPISODE_CHARS);
      }
      expect(epsA.filter((ep) => ep.closed).length).toBe(epsA.length - 1);
      expect(epsB).toEqual(epsA);
    } finally {
      dbA.close();
      dbB.close();
    }
  });
});

describe("one set of stored lines per run across 4,000-char pieces", () => {
  const MACHINE = "macbook-pro-0001";
  const DAY = "2026-11-19";
  const page = Array.from({ length: 60 }, (_, l) => `Paragraph ${l} of the long design page: ${"lorem ipsum ".repeat(8)}QUILL-${100 + l}`);
  const distinctChars = page.reduce((sum, line) => sum + line.length, page.length - 1);
  const piecesPerRun = Math.ceil(distinctChars / MAX_EPISODE_CHARS);

  function pageSegment(start: number, version: string, extra: (t: number) => readonly string[] = () => []): ScreenSegment {
    return {
      machine: MACHINE,
      version,
      start_ms: start,
      frames: Array.from({ length: 30 }, (_, f) => {
        const t = start + f * 10_000;
        return { t, app: "Arc", site: "docs.example.com", title: "Long Design Page", lines: [...page, ...extra(t)] };
      }),
    };
  }

  function storedLines(db: Database.Database): { episode_id: number; text: string; first_seen_ms: number; last_seen_ms: number }[] {
    return listEpisodes(db, { machine: MACHINE, day: DAY }).episodes.flatMap((ep) =>
      getEpisode(db, ep.episode_id)!.lines.map((line) => ({ episode_id: ep.episode_id, text: line.text, first_seen_ms: line.first_seen_ms, last_seen_ms: line.last_seen_ms })),
    );
  }

  it("stores each line of a window over 4 KB once however many frames repeat it", () => {
    expect(distinctChars).toBeGreaterThan(MAX_EPISODE_CHARS);
    const file = nextFile();
    const index = openFresh(file, false);
    const t0 = Date.parse("2026-11-19T06:00:00Z");
    const segments = [pageSegment(t0, "page-0")];
    index.apply(segments, sourceOf(segments));
    index.close();

    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    try {
      const { episodes } = listEpisodes(db, { machine: MACHINE, day: DAY });
      expect(episodes.length).toBeLessThanOrEqual(piecesPerRun);
      for (const ep of episodes) expect(ep.char_len).toBeLessThanOrEqual(MAX_EPISODE_CHARS);
      const lines = storedLines(db);
      expect(lines.map((line) => line.text).sort()).toEqual([...page].sort());
      for (const line of lines) {
        expect(line.first_seen_ms).toBe(t0);
        expect(line.last_seen_ms).toBe(t0 + 29 * 10_000);
      }
    } finally {
      db.close();
    }
  });

  it("carries a run across segments: no line stored again, earlier pieces keep their vectors and their last sight, a new run after 30 minutes", async () => {
    const file = nextFile();
    const index = openFresh(file, MODEL);
    const t0 = Date.parse("2026-11-19T07:00:00Z");
    const noteAt = t0 + 3 * SEG + 20_000;
    const note = (t: number): readonly string[] => (t >= noteAt ? ["Late note added mid-run ZEBRA-17"] : []);
    const segments = Array.from({ length: 6 }, (_, s) => pageSegment(t0 + s * SEG, `run-${s}`, note));

    index.apply([segments[0]!], sourceOf(segments.slice(0, 1)));
    expect(index.queueLength()).toBe(piecesPerRun - 1);
    const embedded = await embedPassV2(index, fakeEmbedder(768), () => true);
    expect(embedded.embedded).toBe(piecesPerRun - 1);
    for (let s = 1; s < segments.length; s++) index.apply([segments[s]!], sourceOf(segments.slice(0, s + 1)));
    index.close();

    const lastFrame = t0 + 5 * SEG + 29 * 10_000;
    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    let inOrder: readonly unknown[];
    try {
      const { episodes } = listEpisodes(db, { machine: MACHINE, day: DAY });
      expect(episodes.length).toBeLessThanOrEqual(Math.ceil((distinctChars + 1 + "Late note added mid-run ZEBRA-17".length) / MAX_EPISODE_CHARS));
      const lines = storedLines(db);
      expect(lines.map((line) => line.text).sort()).toEqual([...page, "Late note added mid-run ZEBRA-17"].sort());
      for (const line of lines) expect(line.last_seen_ms).toBe(lastFrame);
      const first = getEpisode(db, episodes[0]!.episode_id)!;
      expect(first.closed).toBe(true);
      expect(first.vshard).not.toBeNull();
      expect(first.end_ms).toBeGreaterThanOrEqual(lastFrame);
      expect(first.end_ms - first.start_ms).toBeLessThanOrEqual(MAX_EPISODE_SPAN_MS);
      const late = readEpisodeLines(db, first.episode_id, { anchor_ms: lastFrame, before_ms: MIN, after_ms: MIN })!;
      expect(late.lines.length).toBe(first.lines.length);
      inOrder = episodes.map(({ closed: _closed, ...rest }) => rest);
    } finally {
      db.close();
    }

    const lateFile = nextFile();
    const lateIndex = openFresh(lateFile, false);
    const arrived: ScreenSegment[] = [];
    let rebuilt = 0;
    for (const seg of [segments[0]!, segments[2]!, segments[1]!, ...segments.slice(3)]) {
      arrived.push(seg);
      rebuilt += lateIndex.apply([seg], sourceOf(arrived)).rebuilt.length;
    }
    expect(rebuilt).toBe(1);
    const nextRun = pageSegment(t0 + 6 * SEG, "run-6");
    arrived.push(nextRun);
    lateIndex.apply([nextRun], sourceOf(arrived));
    lateIndex.close();

    const lateDb = readScreenV2(openHomeFolder(dirname(lateFile)), lateFile)!;
    try {
      const { episodes } = listEpisodes(lateDb, { machine: MACHINE, day: DAY });
      const runOne = episodes.filter((ep) => ep.start_ms < t0 + 6 * SEG);
      expect(runOne.map(({ closed: _closed, ...rest }) => rest)).toEqual(inOrder);
      const runTwo = episodes.filter((ep) => ep.start_ms >= t0 + 6 * SEG);
      expect(runTwo.length).toBeLessThanOrEqual(piecesPerRun);
      expect(runOne.every((ep) => ep.closed)).toBe(true);
      const again = storedLines(lateDb).filter((line) => runTwo.some((ep) => ep.episode_id === line.episode_id));
      expect(again.map((line) => line.text).sort()).toEqual([...page].sort());
    } finally {
      lateDb.close();
    }
  });

  it("finds a line of a later piece by the time it was first seen", () => {
    const file = nextFile();
    const index = openFresh(file, false);
    const t0 = Date.parse("2026-11-19T09:00:00Z");
    const segments = [0, 1, 2].map((s) => pageSegment(t0 + s * SEG, `find-${s}`));
    for (let s = 0; s < segments.length; s++) index.apply([segments[s]!], sourceOf(segments.slice(0, s + 1)));
    index.close();

    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    try {
      const { episodes } = listEpisodes(db, { machine: MACHINE, day: DAY });
      const res = searchEpisodes(db, { query: "QUILL-159", machine: MACHINE });
      expect(res.hits.length).toBe(1);
      const hit = res.hits[0]!;
      expect(hit.episode_id).toBe(episodes.at(-1)!.episode_id);
      expect(hit.matched_at_ms).toBe(t0);
      expect(hit.snippet_lines.map((line) => line.text)).toContain(page[59]);
      const around = readEpisodeLines(db, hit.episode_id, { anchor_ms: hit.matched_at_ms, before_ms: MIN, after_ms: MIN })!;
      expect(around.lines.map((line) => line.text)).toContain(page[59]);
    } finally {
      db.close();
    }
  });
});

describe("all four v1 screen data-loss fixes", () => {
  it("Fix 1: unions AX + OCR when AX yields < 3 prose lines and skips redundant OCR when AX has >= 3 prose lines", () => {
    const canvasLines = extractFrameLines({
      lines: ["[Button] Present", "[Button] Share", "[Heading] Slide Architecture"],
      ocr: [
        "Slide Architecture",
        "Distributed log compaction cuts storage by 12x across 20 years.",
        "Canvas diagram: Door -> Reader Pool -> screen-v2.db",
      ],
    });
    const canvasTexts = canvasLines.map((line) => line.text);
    expect(canvasTexts).toContain("Slide Architecture");
    expect(canvasTexts).toContain("Distributed log compaction cuts storage by 12x across 20 years.");
    expect(canvasTexts).toContain("Canvas diagram: Door -> Reader Pool -> screen-v2.db");
    expect(canvasTexts.filter((t) => t === "Slide Architecture").length).toBe(1);
    const mergedHeading = canvasLines.find((line) => line.text === "Slide Architecture")!;
    expect(mergedHeading.flags & LINE_FLAG_AX).not.toBe(0);
    expect(mergedHeading.flags & LINE_FLAG_OCR).not.toBe(0);
    expect(mergedHeading.flags & LINE_FLAG_HEADING).not.toBe(0);

    const richNativeLines = extractFrameLines({
      lines: [
        "First complete native paragraph with plenty of real prose content.",
        "Second complete native paragraph describing quarterly sharded tables.",
        "Third complete native paragraph covering secure deletion and watermarks.",
      ],
      ocr: ["Noisy OCR duplicate artifact that should not be unioned"],
    });
    expect(richNativeLines.map((line) => line.text)).not.toContain("Noisy OCR duplicate artifact that should not be unioned");

    const file = nextFile();
    const index = openFresh(file, false);
    const t0 = Date.parse("2026-11-18T10:00:00Z");
    const seg: ScreenSegment = {
      machine: "macbook-pro-0001",
      version: "fix1",
      start_ms: t0,
      frames: [
        {
          t: t0 + 1_000,
          app: "Preview",
          site: null,
          title: "BoardingPass.pdf",
          lines: ["[Button] Zoom In", "[Button] Rotate"],
          ocr: ["IndiGo Boarding Pass 6E-402", "Seat 4A Gate 19 Bengaluru to Delhi"],
        },
      ],
    };
    index.apply([seg], sourceOf([seg]));
    index.close();

    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    try {
      const found = searchEpisodes(db, { query: "6E402 Gate 19" });
      expect(found.hits.length).toBe(1);
      const detail = getEpisode(db, found.hits[0]!.episode_id)!;
      expect(detail.lines.map((l) => l.text)).toContain("IndiGo Boarding Pass 6E-402");
      expect(detail.lines.map((l) => l.text)).toContain("Seat 4A Gate 19 Bengaluru to Delhi");
    } finally {
      db.close();
    }
  });

  it("Fix 2: preserves [Heading], [Cell], [Link], [TextField], and [SearchField] across both FTS search and episode read", () => {
    const file = nextFile();
    const index = openFresh(file, false);
    const t0 = Date.parse("2026-11-18T13:50:00Z");
    const seg: ScreenSegment = {
      machine: "macbook-pro-0001",
      version: "fix2",
      start_ms: t0,
      frames: [
        {
          t: t0 + 10_000,
          app: "Arc",
          site: "www.makemytrip.example",
          title: "MakeMyTrip — Flights BLR to DEL",
          lines: [
            "[Heading] Fare Summary BLR to DEL",
            "[Cell] 6E-402 Non-stop 6,420 INR",
            "[Link] View Baggage Allowance Policy",
            "▶ cursor here: [TextField] traveler-a@example.com",
            "[SearchField] bengaluru delhi morning flight",
          ],
        },
      ],
    };
    index.apply([seg], sourceOf([seg]));
    index.close();

    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    try {
      for (const query of [
        "Fare Summary",
        "6E402",
        "6,420 INR",
        "Baggage Allowance",
        "traveler-a@example.com",
        "bengaluru delhi morning",
      ]) {
        const res = searchEpisodes(db, { query });
        expect(res.hits.length).toBe(1);
      }

      const episode = getEpisode(db, searchEpisodes(db, { query: "6E402" }).hits[0]!.episode_id)!;
      const byText = new Map(episode.lines.map((l) => [l.text, l]));
      expect(byText.get("Fare Summary BLR to DEL")!.flags & LINE_FLAG_HEADING).not.toBe(0);
      expect(byText.get("6E-402 Non-stop 6,420 INR")!.flags & LINE_FLAG_CELL).not.toBe(0);
      expect(byText.get("View Baggage Allowance Policy")!.flags & LINE_FLAG_LINK).not.toBe(0);
      expect(byText.get("traveler-a@example.com")!.flags & LINE_FLAG_TEXT_FIELD).not.toBe(0);
      expect(byText.get("bengaluru delhi morning flight")!.flags & LINE_FLAG_SEARCH_FIELD).not.toBe(0);
    } finally {
      db.close();
    }
  });

  it("Fix 3: deduplicates identical lines and <=15s typing prefix-runs while preserving [first_seen_ms, last_seen_ms] and short codes", () => {
    const file = nextFile();
    const index = openFresh(file, false);
    const t0 = Date.parse("2026-11-18T14:00:00Z");
    const seg: ScreenSegment = {
      machine: "macbook-pro-0001",
      version: "fix3",
      start_ms: t0,
      frames: [
        {
          t: t0 + 1_000,
          app: "Arc",
          site: "flights.example.com",
          title: "Flight Search",
          lines: [
            "[SearchField] fli",
            "[Cell] 6E-402",
            "[Cell] 6,420 INR",
            "ERR_502",
          ],
        },
        {
          t: t0 + 4_000,
          app: "Arc",
          site: "flights.example.com",
          title: "Flight Search",
          lines: [
            "[SearchField] flight 6E",
            "[Cell] 6E-402",
            "[Cell] 6,420 INR",
          ],
        },
        {
          t: t0 + 9_000,
          app: "Arc",
          site: "flights.example.com",
          title: "Flight Search",
          lines: [
            "[SearchField] flight 6E-402 nonstop",
            "[Cell] 6E-402",
            "[Cell] 6,420 INR",
          ],
        },
        {
          t: t0 + 40_000,
          app: "Arc",
          site: "flights.example.com",
          title: "Flight Search",
          lines: [
            "[SearchField] flight 6E-402 nonstop return",
            "K8M2PQ",
          ],
        },
      ],
    };
    index.apply([seg], sourceOf([seg]));
    index.close();

    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    try {
      const { episodes } = listEpisodes(db, { machine: "macbook-pro-0001", day: "2026-11-18" });
      expect(episodes.length).toBe(1);
      const detail = getEpisode(db, episodes[0]!.episode_id)!;
      const texts = detail.lines.map((l) => l.text);

      expect(texts).not.toContain("fli");
      expect(texts).not.toContain("flight 6E");
      expect(texts).toContain("flight 6E-402 nonstop");
      expect(texts).toContain("flight 6E-402 nonstop return");
      expect(texts).toContain("6E-402");
      expect(texts).toContain("6,420 INR");
      expect(texts).toContain("ERR_502");
      expect(texts).toContain("K8M2PQ");

      const typedRun = detail.lines.find((l) => l.text === "flight 6E-402 nonstop")!;
      expect(typedRun.first_seen_ms).toBe(t0 + 1_000);
      expect(typedRun.last_seen_ms).toBe(t0 + 9_000);

      const codeLine = detail.lines.find((l) => l.text === "6E-402")!;
      expect(codeLine.first_seen_ms).toBe(t0 + 1_000);
      expect(codeLine.last_seen_ms).toBe(t0 + 9_000);
    } finally {
      db.close();
    }
  });

  it("Fix 4: tracks per-machine indexed_through_ms watermarks independently and binds exact (episode_id, matched_at_ms) hits", () => {
    const file = nextFile();
    const index = openFresh(file, false);
    const t0 = Date.parse("2026-11-18T11:00:00Z");

    const macASeg1: ScreenSegment = {
      machine: "macbook-pro-0001",
      version: "a1",
      start_ms: t0,
      frames: [
        {
          t: t0 + 10_000,
          app: "Notes",
          site: null,
          title: "Release Checklist",
          lines: ["Early draft opening line at minute zero."],
        },
        {
          t: t0 + 200_000,
          app: "Notes",
          site: null,
          title: "Release Checklist",
          lines: ["Early draft opening line at minute zero."],
        },
      ],
    };
    const macASeg2: ScreenSegment = {
      machine: "macbook-pro-0001",
      version: "a2",
      start_ms: t0 + SEG,
      frames: [
        {
          t: t0 + SEG + 60_000,
          app: "Notes",
          site: null,
          title: "Release Checklist",
          lines: ["Early draft opening line at minute zero.", "Final deployment signoff code ZULU-99."],
        },
      ],
    };
    const macBSeg1: ScreenSegment = {
      machine: "mac-studio-0002",
      version: "b1",
      start_ms: t0,
      frames: [
        {
          t: t0 + 30_000,
          app: "Terminal",
          site: null,
          title: "zsh — bench",
          lines: ["Running synthetic benchmark on mac-studio-0002"],
        },
      ],
    };
    const macASeg3: ScreenSegment = {
      machine: "macbook-pro-0001",
      version: "a3",
      start_ms: t0 + 4 * SEG,
      frames: [
        {
          t: t0 + 4 * SEG + 5_000,
          app: "Safari",
          site: "example.org",
          title: "Status Dashboard",
          lines: ["All checks green"],
        },
      ],
    };

    const all = [macASeg1, macASeg2, macBSeg1, macASeg3];
    index.apply(all, sourceOf(all));
    index.close();

    const db = readScreenV2(openHomeFolder(dirname(file)), file)!;
    try {
      expect(watermarkOf(db, "macbook-pro-0001")).toBe(t0 + 5 * SEG);
      expect(watermarkOf(db, "mac-studio-0002")).toBe(t0 + SEG);
      expect(watermarks(db)).toEqual([
        { machine: "mac-studio-0002", indexed_through_ms: t0 + SEG },
        { machine: "macbook-pro-0001", indexed_through_ms: t0 + 5 * SEG },
      ]);

      const macAEps = listEpisodes(db, { machine: "macbook-pro-0001", day: "2026-11-18" }).episodes;
      const macBEps = listEpisodes(db, { machine: "mac-studio-0002", day: "2026-11-18" }).episodes;
      expect(macAEps[0]!.closed).toBe(true);
      expect(macBEps[0]!.closed).toBe(false);

      const res = searchEpisodes(db, { query: "ZULU-99", machine: "macbook-pro-0001" });
      expect(res.hits.length).toBe(1);
      const hit = res.hits[0]!;
      expect(hit.episode_id).toBe(macAEps[0]!.episode_id);
      expect(hit.matched_at_ms).toBe(t0 + SEG + 60_000);
      expect(hit.snippet_lines.map((l) => l.text)).toEqual(["Final deployment signoff code ZULU-99."]);

      const onlyMacB = searchEpisodes(db, { query: "ZULU-99", machines: new Set(["mac-studio-0002"]) });
      expect(onlyMacB.hits).toEqual([]);
      const bothMachines = searchEpisodes(db, { query: "ZULU-99 OR benchmark", machines: new Set(["macbook-pro-0001", "mac-studio-0002"]) });
      expect(bothMachines.hits.map((h) => h.machine).sort()).toEqual(["mac-studio-0002", "macbook-pro-0001"]);
      const emptyMachines = searchEpisodes(db, { query: "ZULU-99", machines: new Set() });
      expect(emptyMachines.hits).toEqual([]);

      const around = readEpisodeLines(db, hit.episode_id, {
        anchor_ms: hit.matched_at_ms,
        before_ms: 2 * MIN,
        after_ms: 2 * MIN,
      })!;
      expect(around.lines.map((l) => l.text)).toContain("Final deployment signoff code ZULU-99.");
      expect(around.total_lines).toBe(2);
    } finally {
      db.close();
    }
  });
});

describe("multi-quarter FTS5 sharding, skeletons, QueueFile, and assertWalk/assertPoint", () => {
  it("creates quarterly screen_fts_YYYYqQ shards, walks only matching quarters, maintains skeletons, and passes assertWalk/assertPoint on every reader query", () => {
    const file = nextFile();
    const index = openFresh(file, false);
    const q42025 = Date.parse("2025-11-10T09:00:00Z");
    const q12026 = Date.parse("2026-02-15T09:00:00Z");
    const q42026 = Date.parse("2026-11-20T09:00:00Z");

    const segments: ScreenSegment[] = [
      {
        machine: "macbook-pro-0001",
        version: "q1",
        start_ms: q42025,
        frames: [{ t: q42025 + 1_000, app: "Arc", site: "alpha.example", title: "Winter Notes", lines: ["Quarterly telemetry milestone observatory alpha"] }],
      },
      {
        machine: "macbook-pro-0001",
        version: "q2",
        start_ms: q12026,
        frames: [{ t: q12026 + 1_000, app: "Arc", site: "beta.example", title: "Spring Notes", lines: ["Quarterly telemetry milestone archipelago beta"] }],
      },
      {
        machine: "macbook-pro-0001",
        version: "q3",
        start_ms: q42026,
        frames: [{ t: q42026 + 1_000, app: "Cursor", site: null, title: "Autumn Code", lines: ["Quarterly telemetry milestone chrysanthemum gamma"] }],
      },
    ];
    index.apply(segments, sourceOf(segments));
    index.close();

    const folder = openHomeFolder(dirname(file));
    const db = readScreenV2(folder, file)!;
    try {
      const shards = listQuarterShards(db);
      expect(shards.map((s) => s.quarter)).toEqual(["2026-q4", "2026-q1", "2025-q4"]);
      expect(shards.map((s) => s.table_name)).toEqual(["screen_fts_2026q4", "screen_fts_2026q1", "screen_fts_2025q4"]);
      expect(quarterOfDay("2026-11-20")).toBe("2026-q4");
      expect(quarterTableOf("2026-q4")).toBe("screen_fts_2026q4");

      const work = new Work(10_000);
      const bounded = searchEpisodes(db, { query: "telemetry", from_day: "2026-10-01", to_day: "2026-12-31" }, work);
      expect(bounded.shards_walked).toEqual(["2026-q4"]);
      expect(bounded.hits.length).toBe(1);
      expect(bounded.hits[0]!.quarter).toBe("2026-q4");

      const appFiltered = searchEpisodes(db, { query: "telemetry", app: "Arc", site: "beta.example" }, work);
      expect(appFiltered.hits.length).toBe(1);
      expect(appFiltered.hits[0]!.quarter).toBe("2026-q1");
      expect(machineTag("macbook-pro-0001")).toMatch(/^zss[a-f0-9]{12}$/u);
      expect(appTag("Arc")).toMatch(/^zaa[a-f0-9]{12}$/u);
      expect(siteTag("beta.example")).toMatch(/^zsite[a-f0-9]{12}$/u);

      const skeletons = openSkeletons(db);
      expect(skeletons.docFreq("telemetry", work)).toBe(3);
      expect(skeletons.docFreq("chrysanthemum", work)).toBe(1);
      expect(skeletons.lookup("telmetry", { work }).map((c) => c.word)).toContain("telemetry");

      for (const sql of [
        SHARDS_WALK_DESC_SQL,
        SHARDS_WALK_ASC_SQL,
        ftsWalkSql("screen_fts_2026q4", "newest"),
        ftsWalkSql("screen_fts_2026q4", "oldest"),
        EPISODES_BY_RANGE_DESC_SQL,
        EPISODES_BY_RANGE_ASC_SQL,
        EPISODES_BY_MACHINE_DAY_SQL,
        EPISODES_BY_HASH_SQL,
        EPISODE_RUNS_BY_DAY_SQL,
        EPISODES_NEAR_RUN_SQL,
        WATERMARKS_WALK_SQL,
        SKELETON_LOOKUP_SQL,
      ]) {
        expect(() => assertWalk(db, sql)).not.toThrow();
      }
      for (const sql of [EPISODE_POINT_SQL, EPISODE_BODY_POINT_SQL, EPISODE_RUN_OF_SQL, WATERMARK_POINT_SQL, SKELETON_FREQ_SQL]) {
        expect(() => assertPoint(db, sql)).not.toThrow();
      }

      work.end();
    } finally {
      db.close();
    }

    const queue = screenV2Queue(folder, file);
    expect(queue.yields).toBe(true);
    expect(queue.rests).toBe(true);
    const qf = queue.open("mark")!;
    try {
      const against = { store: "marks-1", model: "det-1" };
      expect(qf.markCounts(against)).toEqual({ entries: 3, unmarked: 3 });
      const batch = qf.unmarked(against, 10);
      expect(batch.length).toBe(3);
      qf.marked(batch);
      expect(qf.markCounts(against)).toEqual({ entries: 3, unmarked: 0 });
    } finally {
      qf.close();
    }

    expect(SCREEN_INDEX_V2.name).toBe("screen-v2");
    expect(SCREEN_INDEX_V2.settled({
      walked: 0, statements: 1, appended: 1, rebuilt: 0, held: 0, open: 0, closes_ms: null, queued: 0, compacted: 0,
      embedded: 0, dropped: 0, skipped: 0, waits: null, more: false,
    }).counts).not.toBeNull();
  });
});

describe("384d .b1 + .q8 quarterly vector landing, purge_pending recovery, and Rule 11 erasure", () => {
  it("lands 384d .b1+.q8 quarterly shards, rescores via VectorScan, recovers purge_pending, and scrubs all erased bytes without touching other quarters", async () => {
    const file = nextFile();
    const folder = openHomeFolder(dirname(file));
    const index = openFresh(file, MODEL);

    const q2Day = Date.parse("2026-05-10T09:00:00Z");
    const q4Day = Date.parse("2026-11-18T09:00:00Z");
    const sentinel = "XylophoneQuasar77819RedactedSecret";
    const keeper = "UntouchedSpringQuarterChronicle992";

    const segments: ScreenSegment[] = [
      {
        machine: "macbook-pro-0001",
        version: "v-q2",
        start_ms: q2Day,
        frames: [{ t: q2Day + 1_000, app: "Notes", site: null, title: "Spring Keep", lines: [keeper, "Persistent spring journal paragraph for testing."] }],
      },
      {
        machine: "macbook-pro-0001",
        version: "v-q4-1",
        start_ms: q4Day,
        frames: [{ t: q4Day + 1_000, app: "Notes", site: null, title: "Autumn Secret", lines: [sentinel, "Confidential draft line slated for erasure."] }],
      },
      {
        machine: "macbook-pro-0001",
        version: "v-q4-2",
        start_ms: q4Day + SEG,
        frames: [{ t: q4Day + SEG + 1_000, app: "Notes", site: null, title: "Autumn Survivor", lines: ["Surviving autumn entry kept after partial erasure."] }],
      },
      {
        machine: "macbook-pro-0001",
        version: "v-q4-3",
        start_ms: q4Day + 4 * SEG,
        frames: [],
      },
    ];
    index.apply(segments, sourceOf(segments));
    expect(index.queueLength()).toBe(3);

    const embedder = fakeEmbedder(768);
    const embedded = await embedPassV2(index, embedder, () => true);
    expect(embedded.embedded).toBe(3);
    expect(index.queueLength()).toBe(0);

    const generation = index.generation();
    const vecDir = screenV2VectorsDirOf(file, generation);
    const q2Q8Path = vectorFileOf(vecDir, MODEL, "2026-q2", 0, "q8");
    const q2B1Path = vectorFileOf(vecDir, MODEL, "2026-q2", 0, "b1");
    const q4Q8Path = vectorFileOf(vecDir, MODEL, "2026-q4", 0, "q8");
    const q4B1Path = vectorFileOf(vecDir, MODEL, "2026-q4", 0, "b1");

    expect(statSync(q2Q8Path).size).toBe(rowBytesOf(SCREEN_V2_VECTOR_DIM));
    expect(statSync(q2B1Path).size).toBe(sketchRowBytesOf(SCREEN_V2_VECTOR_DIM));
    expect(statSync(q4Q8Path).size).toBe(2 * rowBytesOf(SCREEN_V2_VECTOR_DIM));
    expect(statSync(q4B1Path).size).toBe(2 * sketchRowBytesOf(SCREEN_V2_VECTOR_DIM));

    const q2Q8InodeBefore = statSync(q2Q8Path).ino;
    const q2B1InodeBefore = statSync(q2B1Path).ino;
    index.close();

    const scan = new VectorScan(folder);
    const readDb = readScreenV2(folder, file)!;
    try {
      expect(screenV2MeaningCounts(readDb)).toEqual({ embedded: 3, queued: 0, named: 3, skipped: 0 });
      const sentinelText = `Notes · Autumn Secret\n${sentinel}\nConfidential draft line slated for erasure.`;
      const vecScope = scopeOf(readDb, vecDir, MODEL, undefined, SCREEN_V2_VECTOR_CONFIG);
      const vecHits = await nearest(
        readDb,
        scan,
        MODEL,
        vecScope,
        sliceAndNormalize(vectorForText(sentinelText, 768), SCREEN_V2_VECTOR_DIM),
        3,
        SCREEN_V2_VECTOR_CONFIG,
        { sketch: true },
      );
      expect(vecHits.length).toBeGreaterThanOrEqual(1);
      expect(vecHits[0]!.score).toBeGreaterThan(0.99);
    } finally {
      readDb.close();
      await scan.close();
    }

    const survivingSource = sourceOf([segments[0]!, segments[2]!, segments[3]!]);
    const kept = ScreenV2Index.erase(
      folder,
      file,
      [{ machine: "macbook-pro-0001", from_ms: q4Day, to_ms: q4Day + SEG }],
      survivingSource,
    );
    expect(kept).toEqual([]);

    expect(statSync(q2Q8Path).ino).toBe(q2Q8InodeBefore);
    expect(statSync(q2B1Path).ino).toBe(q2B1InodeBefore);

    const dbBytes = readFileSync(file);
    expect(dbBytes.includes(Buffer.from(sentinel, "utf8"))).toBe(false);
    expect(dbBytes.includes(Buffer.from(sentinel.toLowerCase(), "utf8"))).toBe(false);
    const walPath = `${file}-wal`;
    if (existsSync(walPath)) {
      expect(statSync(walPath).size).toBe(0);
    }
    for (const vecFile of collectFiles(screenV2VectorsRootOf(file))) {
      const bytes = readFileSync(vecFile);
      expect(bytes.includes(Buffer.from(sentinel, "utf8"))).toBe(false);
    }

    const afterEraseDb = readScreenV2(folder, file)!;
    try {
      expect(searchEpisodes(afterEraseDb, { query: sentinel }).hits).toEqual([]);
      expect(searchEpisodes(afterEraseDb, { query: keeper }).hits.length).toBe(1);
      expect(searchEpisodes(afterEraseDb, { query: "Surviving autumn" }).hits.length).toBe(1);
      expect(openSkeletons(afterEraseDb).docFreq(sentinel.toLowerCase())).toBe(0);
      expect(screenV2MeaningCounts(afterEraseDb)).toEqual({ embedded: 2, queued: 0, named: 2, skipped: 0 });
      const q2FileRow = afterEraseDb.prepare("SELECT file, rows, named FROM screen_v2_vector_file WHERE quarter = '2026-q2'").get() as { file: number; rows: number; named: number };
      const q4FileRow = afterEraseDb.prepare("SELECT file, rows, named FROM screen_v2_vector_file WHERE quarter = '2026-q4'").get() as { file: number; rows: number; named: number };
      expect(q2FileRow).toEqual({ file: 0, rows: 1, named: 1 });
      expect(q4FileRow).toEqual({ file: 1, rows: 1, named: 1 });
    } finally {
      afterEraseDb.close();
    }

    const crashDb = new Database(file);
    try {
      crashDb.prepare("DELETE FROM screen_v2_vector WHERE quarter = '2026-q4'").run();
      crashDb.prepare("UPDATE screen_v2_vector_file SET named = 0 WHERE quarter = '2026-q4'").run();
      crashDb.prepare("INSERT OR REPLACE INTO meta(name, value) VALUES ('purge_pending', 'true')").run();
    } finally {
      crashDb.close();
    }

    const recovered = ScreenV2Index.write(folder, file, { days: DAYS, meaning: MODEL }, () => true);
    recovered.close();

    const verifyDb = readScreenV2(folder, file)!;
    try {
      expect(verifyDb.prepare("SELECT value FROM meta WHERE name = 'purge_pending'").get()).toBeUndefined();
      const q4AfterCrash = verifyDb.prepare("SELECT rows, named FROM screen_v2_vector_file WHERE quarter = '2026-q4'").get() as { rows: number; named: number };
      expect(q4AfterCrash).toEqual({ rows: 0, named: 0 });
      expect(existsSync(vectorFileOf(vecDir, MODEL, "2026-q4", 1, "q8"))).toBe(false);
      expect(existsSync(vectorFileOf(vecDir, MODEL, "2026-q4", 1, "b1"))).toBe(false);
      expect(statSync(q2Q8Path).ino).toBe(q2Q8InodeBefore);

      expect(searchEpisodes(verifyDb, { query: "Surviving", from_day: "2026-11-18", to_day: "2026-11-18", per_shard_limit: 1 }).hits.length).toBe(1);
      const paged = listEpisodes(verifyDb, { machine: "macbook-pro-0001", limit: 1, work: new Work(100) });
      expect(paged.episodes.length).toBe(1);
    } finally {
      verifyDb.close();
    }
  });
});
