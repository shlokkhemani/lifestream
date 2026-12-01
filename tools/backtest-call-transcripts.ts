import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { mmssSeconds, piecesText, type Ask, type BlobReader, type ExtractRow, type Json, type Reply } from "../packages/core/index.js";
import { callAudioView, type CallAudioTurn } from "../packages/families/callaudio/view.js";
import { CALL_PROMPTS, CALL_TRANSCRIPT, callaudioFamily, callContent, type CallContent, type CallPart } from "../packages/families/callaudio/family.js";
import { holderName } from "../packages/families/callaudio/lines.js";
import { joins } from "../packages/families/calls/join.js";
import { callRule, holderOf, stretchesOf, THRESHOLDS, unitOf, type Stretch } from "../packages/families/callaudio/rule.js";
import { readTranscript, turnsOf, type EchoRule, type Heard, type KeptSegment } from "../packages/families/callaudio/turns.js";
import type { Labels } from "../packages/families/family.js";
import { readLive, type Live } from "../packages/families/callaudio/test/live.js";
import { readAnswer, TIMED_TRANSCRIPT } from "../packages/model/index.js";
import { openRouterTransport } from "../packages/model/transports/openrouter.js";
import { decodeAudio } from "../packages/runner/audio.js";
import { ROWS, type SpeechRow } from "../packages/runner/files.js";
import { SEGMENT_RULE, segmentsOf, speechLibrary, type HeardWord, type Load } from "../packages/runner/speech.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const GEMINI = "google/gemini-3.8-flash";
const GEMINI_TIMEOUT_MS = 120_000;
const GEMINI_CONCURRENCY = 4;
const FIRST_GUESS_USD = 0.08;
const HINDI_SHARE = 0.05;
const MATCH_REACH_S = 30;
const ECHO_SWEEP_S = [0, 1, 2, 3, 5, 10, 20];
const WINDOW_SWEEP_S = [1, 2, 3, 5, 10, 20];
const REACH_SWEEP_S = [30, 60, 120];
const NEAR_SWEEP_S = [15, 30, 60, Number.POSITIVE_INFINITY];
const LEAST_SWEEP = [3, 8];
const READ_BACK_S = 20;
const EXCERPT_MS = 2 * MINUTE;
const RATE = 16_000;
const MODELS_DIR = join(homedir(), "Library/Application Support/Lifestream/models/speech");

export type ModelName = "gemini" | "nemotron" | "parakeet";
type Engine = "nemotron" | "parakeet";
const LOCAL: Readonly<Record<Engine, string>> = { nemotron: "nemotron-3.5-asr-0.6b", parakeet: "parakeet-unified-en-0.6b" };
const engineOf = (model: ModelName): Engine | null => (model === "gemini" ? null : model);
const englishOnly = (model: ModelName): boolean => model === "parakeet";
const answersOf = (out: string, model: ModelName): string => join(out, "answers", model === "gemini" ? `gemini-v${prompt.version}` : model);

export interface TranscriptOptions {
  out: string;
  keyFile: string | null;
  days: number;
  live: string | null;
  calls: readonly string[] | null;
  models: readonly ModelName[];
  probe: boolean;
  excerpts: number;
  budget: number;
}

interface Found {
  id: string;
  index: number;
  source: string;
  stretch: Stretch;
  content: CallContent;
  app: string;
  start: string;
  minutes: number;
  speakers_share: number;
  outputs: string[];
  inputs: string[];
}

interface Answered {
  text: string | null;
  error: string | null;
  cost: number | null;
  ms: number;
}

type Why = "null" | "unreadable time" | "backwards" | "past end" | "empty" | "repeat";
const WHYS: readonly Why[] = ["null", "unreadable time", "backwards", "past end", "empty", "repeat"];

function whyDropped(value: Json, length_s: number, kept: readonly KeptSegment[]): Partial<Record<Why, number>> {
  const stated = (value as { segments?: unknown }).segments;
  const counts: Partial<Record<Why, number>> = {};
  const add = (why: Why) => (counts[why] = (counts[why] ?? 0) + 1);
  let valid = 0;
  for (const segment of Array.isArray(stated) ? stated as { start?: unknown; end?: unknown; text?: unknown }[] : []) {
    const { start, end, text } = segment ?? {};
    const start_s = typeof start === "string" ? mmssSeconds(start) : null;
    const end_s = typeof end === "string" ? mmssSeconds(end) : null;
    if (typeof start !== "string" || typeof end !== "string" || typeof text !== "string") add("null");
    else if (start_s === null || end_s === null) add("unreadable time");
    else if (end_s < start_s) add("backwards");
    else if (end_s > length_s + THRESHOLDS.PAST_END_S) add("past end");
    else if (text.trim() === "") add("empty");
    else valid++;
  }
  if (valid > kept.length) counts.repeat = valid - kept.length;
  return counts;
}

interface Read {
  why: Partial<Record<Why, number>>;
  part: CallPart;
  answered: Answered | null;
  parsed: boolean;
  stated: number;
  dropped: number;
  refused: string | null;
  segments: readonly KeptSegment[];
  said: readonly string[];
}

const run = promisify(execFile);
const MISSED_WORDS = 100;
const BAD_SWEEP = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
const PAUSE_SWEEP_MS = [300, 500, 700, 1_000, 1_500];
const SEGMENT_SWEEP_MS = [10_000, 20_000, 30_000, 60_000];
const GAP_SWEEP_MS = [200, 300, 500, 700, 1_000, 1_500, 2_000];
const families = callaudioFamily({ zone: "UTC", calls: [], books: [] })([]);
const prompt = CALL_PROMPTS[CALL_TRANSCRIPT]!;
const noLabels = {} as Labels;
const HELD = { has: () => true } as unknown as BlobReader;
const plan = families.plan!.bind(families);

function clock(zone: string): (ms: number) => string {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return (ms) => format.format(ms).replace(",", "");
}

function token(): string {
  const machine = process.env.LIFESTREAM_MACHINE_DIR ?? join(homedir(), "Library/Application Support/Lifestream");
  return process.env.LIFESTREAM_DOOR_TOKEN ?? readFileSync(join(machine, "reader-token"), "utf8").trim();
}

async function blob(sha256: string, path: string): Promise<boolean> {
  if (existsSync(path)) return true;
  const response = await fetch(`${process.env.LIFESTREAM_DOOR ?? "http://127.0.0.1:4680"}/v1/blobs/sha256:${sha256}`, { headers: { authorization: `Bearer ${token()}` } });
  if (!response.ok) return false;
  writeFileSync(path, Buffer.from(await response.arrayBuffer()));
  return true;
}

function found(live: Live, at: (ms: number) => string): Found[] {
  const calls: Found[] = [];
  for (const recorder of live.recorders) {
    for (const stretch of stretchesOf(recorder.parts)) {
      const verdict = callRule(stretch, live.calls.some((call) => joins(stretch, call)));
      if (!verdict.call) continue;
      const content = callContent(recorder.source.id, stretch, verdict.span, null, HELD, Number.MAX_SAFE_INTEGER);
      const length = verdict.span.end_ms - verdict.span.start_ms;
      const speakers = content.speakers.reduce((sum, span) => sum + Math.max(0, Math.min(span.end_ms, verdict.span.end_ms) - Math.max(span.start_ms, verdict.span.start_ms)), 0);
      const devices = (track: "mic" | "sound") => [...new Set(stretch.parts.filter((part) => part.track === track).flatMap((part) => {
        const device = (part as { record?: { content?: { device?: { transport?: unknown } } } }).record?.content?.device?.transport;
        return typeof device === "string" ? [device] : [];
      }))].sort();
      calls.push({
        id: unitOf(recorder.source.id, stretch), index: 0, source: recorder.source.id, stretch, content,
        app: holderName(holderOf(stretch) ?? "unknown"), start: at(verdict.span.start_ms), minutes: Math.round(length / MINUTE),
        speakers_share: length === 0 ? 0 : Math.round((speakers / length) * 100) / 100,
        outputs: [...new Set(stretch.parts.flatMap((part) => part.outputs.flatMap((output) => output.transport ?? [])))].sort(), inputs: devices("mic"),
      });
    }
  }
  return calls.sort((a, b) => a.content.span.start_ms - b.content.span.start_ms).map((call, index) => ({ ...call, index: index + 1 }));
}

function extractOf(call: Found): ExtractRow {
  return { family: "callaudio", unit: call.id, reading: "", code: "2", content: call.content as unknown as Json, start_ms: call.stretch.start_ms, end_ms: call.stretch.end_ms, days: [], seq: 0 };
}

function asksOf(call: Found): Ask[] {
  return plan(extractOf(call), new Map()).asks.filter((ask) => ask.prompt === CALL_TRANSCRIPT);
}

const askedOf = (call: Found): { ask: Ask; part: CallPart }[] => asksOf(call).map((ask) => ({ ask, part: partOfAsk(call, ask) }));

const partOfAsk = (call: Found, ask: Ask): CallPart => [...call.content.mic, ...call.content.sound].find((part) => `recording:${part.sha256}` === ask.item)!;

class Spend {
  readonly #file: string;
  #spent = 0;
  #largest = FIRST_GUESS_USD;
  #held = 0;

  constructor(file: string, readonly budget: number) {
    this.#file = file;
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n").filter((each) => each !== "")) {
        const cost = (JSON.parse(line) as { cost: number | null }).cost ?? 0;
        this.#spent += cost;
        this.#largest = Math.max(this.#largest, cost);
      }
    }
  }

  get spent(): number {
    return this.#spent;
  }

  take(): boolean {
    if (this.#spent + this.#held + this.#largest > this.budget) return false;
    this.#held += this.#largest;
    return true;
  }

  paid(entry: { sha256: string; cost: number | null; ms: number; error: string | null }, held = true): void {
    if (held) this.#held -= this.#largest;
    this.#spent += entry.cost ?? 0;
    this.#largest = Math.max(this.#largest, entry.cost ?? 0);
    appendFileSync(this.#file, `${JSON.stringify({ model: GEMINI, ...entry })}\n`);
  }
}

async function pool<T>(items: readonly T[], width: number, each: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => {
    while (next < items.length) await each(items[next++]!);
  }));
}

function cached(dir: string, sha256: string): Answered | null {
  const file = join(dir, `${sha256}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Answered : null;
}

async function gemini(out: string, keyFile: string, spend: Spend, asks: readonly { ask: Ask; part: CallPart }[]): Promise<void> {
  const dir = answersOf(out, "gemini");
  mkdirSync(dir, { recursive: true });
  const transport = openRouterTransport({ held: () => true, key: () => readFileSync(keyFile, "utf8").trim() });
  const owed = asks.filter(({ part }) => cached(dir, part.sha256) === null);
  let stopped = false;
  await pool(owed, GEMINI_CONCURRENCY, async ({ ask, part }) => {
    if (stopped || !spend.take()) {
      stopped = true;
      return;
    }
    const begun = Date.now();
    let answered: Answered;
    try {
      const sent = await transport.send({
        model: GEMINI, effort: "low", sampling: { temperature: 0 }, input: piecesText([{ text: prompt.text }, ...ask.input]), signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      }, [{ path: join(out, "audio", `${part.sha256}.m4a`), media_type: part.media_type }]);
      answered = { text: sent.text, error: null, cost: sent.cost ?? null, ms: Date.now() - begun };
    } catch (error) {
      answered = { text: null, error: String((error as Error).message ?? error).slice(0, 300), cost: null, ms: Date.now() - begun };
    }
    spend.paid({ sha256: part.sha256, cost: answered.cost, ms: answered.ms, error: answered.error });
    writeFileSync(join(dir, `${part.sha256}.json`), `${JSON.stringify(answered)}\n`);
    process.stdout.write(`gemini ${part.sha256.slice(0, 8)} ${answered.error ?? "ok"} ${answered.ms} ms $${answered.cost ?? "?"} (spent $${spend.spent.toFixed(3)})\n`);
  });
  if (stopped) process.stdout.write(`gemini stopped at the spend cap: $${spend.spent.toFixed(3)} of $${spend.budget}\n`);
}

function rowOf(engine: Engine): { row: SpeechRow; file: string } {
  const row = ROWS.find((each): each is SpeechRow => each.id === LOCAL[engine])!;
  return { row, file: new URL(row.source.url).pathname.split("/").at(-1)! };
}

const heardOf = (out: string, engine: Engine): string => join(out, "heard", engine);

function keepingWords(file: () => string): Load {
  return async (path) => {
    const model = (await import("transcribe-cpp")).TranscribeModel.load(path);
    const loaded = await model;
    return {
      async transcribe(samples, options) {
        const heard = await loaded.transcribe(samples, options);
        writeFileSync(file(), `${JSON.stringify(heard.words.map((word) => ({ text: word.text, t0Ms: word.t0Ms, t1Ms: word.t1Ms })))}\n`);
        return heard;
      },
      dispose: () => loaded.dispose(),
    };
  };
}

async function local(out: string, name: Engine, asks: readonly { part: CallPart }[]): Promise<void> {
  const dir = answersOf(out, name);
  mkdirSync(dir, { recursive: true });
  mkdirSync(heardOf(out, name), { recursive: true });
  const owed = asks.filter(({ part }) => cached(dir, part.sha256) === null);
  if (owed.length === 0) return;
  const { row, file } = rowOf(name);
  const folder = join(out, "models");
  mkdirSync(folder, { recursive: true });
  if (!existsSync(join(folder, file))) symlinkSync(join(MODELS_DIR, file), join(folder, file));
  let current = "";
  const library = speechLibrary(folder, keepingWords(() => join(heardOf(out, name), `${current}.json`)));
  const signal = new AbortController().signal;
  try {
    for (const { part } of owed) {
      current = part.sha256;
      const begun = Date.now();
      let answered: Answered;
      try {
        const base64 = readFileSync(join(out, "audio", `${part.sha256}.m4a`)).toString("base64");
        const answer = await library.run(row, { id: part.sha256, model: row.id, input: "", schema: TIMED_TRANSCRIPT, attachments: [{ media_type: part.media_type, base64 }] }, signal);
        answered = { text: answer.text, error: null, cost: 0, ms: Date.now() - begun };
      } catch (error) {
        answered = { text: null, error: String((error as Error).message ?? error).slice(0, 300), cost: 0, ms: Date.now() - begun };
      }
      writeFileSync(join(dir, `${part.sha256}.json`), `${JSON.stringify(answered)}\n`);
      process.stdout.write(`${name} ${part.sha256.slice(0, 8)} ${answered.error ?? "ok"} ${answered.ms} ms\n`);
    }
  } finally {
    await library.close();
  }
}

function readAll(out: string, name: ModelName, call: Found, asks: readonly Ask[]): { reads: Read[]; turns: CallAudioTurn[] } {
  const dir = answersOf(out, name);
  const answered = new Map<string, Reply>();
  const reads = asks.map((ask): Read => {
    const part = partOfAsk(call, ask);
    const got = cached(dir, part.sha256);
    if (got?.text === null || got === null) return { why: {}, part, answered: got, parsed: false, stated: 0, dropped: 0, refused: null, segments: [], said: [] };
    const value = readAnswer(prompt, prompt.version, got.text);
    if (!("value" in value)) return { why: {}, part, answered: got, parsed: false, stated: 0, dropped: 0, refused: value.violations.join("; "), segments: [], said: [] };
    answered.set(ask.item, { key: part.sha256, model: name, text: got.text, value: value.value, version: prompt.version, at_ms: 0 });
    const read = readTranscript(value.value, part.ms / SECOND);
    const stated = (value.value as { segments: unknown[] }).segments.length;
    const said = (value.value as { segments: { text?: unknown }[] }).segments.flatMap((segment) => (typeof segment?.text === "string" ? words(segment.text) : []));
    return { why: whyDropped(value.value, part.ms / SECOND, read.segments), part, answered: got, parsed: true, stated, dropped: read.dropped, refused: read.refused, segments: read.segments, said };
  });
  const planned = plan(extractOf(call), answered);
  const contents = new Map((planned.answers ?? []).map((each) => [each.item, each.content]));
  const view = callAudioView(extractOf(call), (item) => {
    const content = contents.get(item);
    return content === undefined ? undefined : { family: "callaudio", item, prompt: CALL_TRANSCRIPT, input_hash: "", reply_key: null, reused_from: null, content, state: "done" };
  }, noLabels);
  return { reads, turns: view?.turns ?? [] };
}

const HINDI = new Set([
  "hai", "hain", "nahi", "nahin", "kya", "kyaa", "toh", "ki", "ka", "ke", "ko", "mein", "bhi", "aur", "haan", "accha", "acha", "achha", "yaar", "matlab",
  "theek", "thik", "kar", "karo", "karna", "karke", "raha", "rahi", "rahe", "tha", "thi", "hoga", "hogi", "kyun", "kyunki", "lekin", "abhi", "sab", "kuch",
  "woh", "voh", "yeh", "mujhe", "tum", "aap", "hum", "apna", "apne", "wala", "wali", "wale", "bolo", "chalo", "dekho", "pata",
  "kaise", "kab", "kahan", "kitna", "kitne", "hua", "hui", "gaya", "gayi", "diya", "liya", "sakta", "sakte", "chahiye", "bahut",
]);

const devanagari = (text: string): number => [...text].filter((char) => /\p{Script=Devanagari}/u.test(char)).length;

function words(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().replace(/\[inaudible\]/gu, " ").replace(/[^\p{L}\p{N}\p{M}\s]/gu, "").split(/\s+/u).filter((each) => each !== "");
}

const VOWELS: Readonly<Record<string, string>> = { "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo", "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ॲ": "e" };
const SIGNS: Readonly<Record<string, string>> = { "ा": "aa", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo", "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॅ": "e", "ॉ": "o" };
const CONSONANTS: Readonly<Record<string, string>> = {
  "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "n", "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "n", "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
  "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n", "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m", "य": "y", "र": "r", "ल": "l", "व": "v", "श": "sh", "ष": "sh", "स": "s", "ह": "h",
};
const NUKTA: Readonly<Record<string, string>> = { "क": "q", "ख": "kh", "ग": "g", "ज": "z", "ड": "r", "ढ": "rh", "फ": "f" };

function romanised(word: string): string {
  const chars = [...word.normalize("NFD")];
  let out = "";
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index]!;
    const consonant = CONSONANTS[char];
    if (consonant === undefined) {
      out += VOWELS[char] ?? SIGNS[char] ?? (char === "ं" || char === "ँ" ? "n" : char === "ः" ? "h" : /\p{Script=Devanagari}/u.test(char) ? "" : char);
      continue;
    }
    const nukta = chars[index + 1] === "़";
    if (nukta) index++;
    out += nukta ? NUKTA[char] ?? consonant : consonant;
    const next = chars[index + 1];
    const last = next === undefined || !/\p{Script=Devanagari}/u.test(next);
    if (next !== "्" && (next === undefined || SIGNS[next] === undefined) && !last) out += "a";
    if (next === "्") index++;
  }
  return out;
}

const folded = (word: string): string => romanised(word).replace(/ee/gu, "i").replace(/oo/gu, "u").replace(/w/gu, "v").replace(/(.)\1+/gu, "$1").replace(/n$/u, "");

function hindiShare(text: string): number {
  const all = words(text);
  if (all.length === 0) return 0;
  const latin = all.filter((each) => HINDI.has(each)).length;
  const script = all.filter((each) => devanagari(each) > 0).length;
  return (latin + script) / all.length;
}

function distance(reference: readonly string[], hypothesis: readonly string[]): number {
  let previous = Int32Array.from({ length: hypothesis.length + 1 }, (_, index) => index);
  for (let i = 1; i <= reference.length; i++) {
    const current = new Int32Array(hypothesis.length + 1);
    current[0] = i;
    for (let j = 1; j <= hypothesis.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (reference[i - 1] === hypothesis[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[hypothesis.length]!;
}

interface Timed {
  key: string;
  start_ms: number;
  end_ms: number;
  words: string[];
}

function timed(reads: readonly Read[], track: "mic" | "sound"): Timed[] {
  return reads.filter((read) => read.part.track === track).flatMap((read) => read.segments.map((segment) => ({
    key: read.part.sha256, start_ms: read.part.start_ms + segment.start_s * SECOND, end_ms: read.part.start_ms + segment.end_s * SECOND, words: words(segment.text),
  }))).sort((a, b) => a.start_ms - b.start_ms);
}

const trackWords = (reads: readonly Read[], track: "mic" | "sound", loose: boolean): string[] =>
  timed(reads, track).flatMap((segment) => (loose ? segment.words.map(folded) : segment.words));

interface Match {
  gap_s: number;
  skew_s: number;
  words: number;
}

function runs(a: readonly string[], b: readonly string[], least: number): { a: number; b: number; length: number }[] {
  const found: { a: number; b: number; length: number }[] = [];
  let previous = new Int32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    const current = new Int32Array(b.length + 1);
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] !== b[j - 1]) continue;
      current[j] = previous[j - 1]! + 1;
    }
    for (let j = 1; j <= b.length; j++) {
      const length = current[j]!;
      const ends = i === a.length || j === b.length || a[i] !== b[j];
      if (length >= least && ends) found.push({ a: i - length, b: j - length, length });
    }
    previous = current;
  }
  return found;
}

const at = (segment: Timed, index: number): number => segment.start_ms + ((segment.end_ms - segment.start_ms) * (index + 0.5)) / Math.max(1, segment.words.length);

function matches(left: readonly Timed[], right: readonly Timed[], reach_s: number): Match[] {
  const found: Match[] = [];
  for (const one of left) {
    for (const other of right) {
      if (other.start_ms > one.end_ms + reach_s * SECOND || other.end_ms < one.start_ms - reach_s * SECOND) continue;
      for (const run of runs(one.words, other.words, THRESHOLDS.ECHO_WORDS)) {
        const gap = Math.max(0, other.start_ms - one.end_ms, one.start_ms - other.end_ms) / SECOND;
        const skew = (at(one, run.a + run.length / 2) - at(other, run.b + run.length / 2)) / SECOND;
        found.push({ gap_s: Math.round(gap * 10) / 10, skew_s: Math.round(skew * 10) / 10, words: run.length });
      }
    }
  }
  return found;
}

const inSpans = (segment: Timed, spans: readonly { start_ms: number; end_ms: number }[]): boolean => spans.some((span) => segment.start_ms < span.end_ms && span.start_ms < segment.end_ms);

const refuses = (read: Read, share: number, dropped = read.dropped): boolean => (dropped > share * read.stated && dropped > 1) || (dropped > 0 && read.segments.length === 0);

const heardParts = (reads: readonly Read[]): Heard[] => reads.map((read) => ({ key: read.part.sha256, track: read.part.track, start_ms: read.part.start_ms, segments: read.segments }));

type Spans = readonly { start_ms: number; end_ms: number }[];

const micWordsIn = (heard: readonly Heard[], within: Spans): number => heard.filter((part) => part.track === "mic").flatMap((part) => part.segments.filter((segment) =>
  within.some((span) => part.start_ms + segment.start_s * SECOND < span.end_ms && span.start_ms < part.start_ms + segment.end_s * SECOND))).reduce((sum, segment) => sum + words(segment.text).length, 0);

const micKeptIn = (made: ReturnType<typeof turnsOf>, within: Spans): number => made.filter((turn) => turn.track === "mic" && within.some((span) => turn.start_ms < span.end_ms && span.start_ms < turn.end_ms))
  .reduce((sum, turn) => sum + words(turn.text).length, 0);

const centre = (segment: Timed, from: number, length: number): number => segment.start_ms + ((segment.end_ms - segment.start_ms) * (from + length / 2)) / Math.max(1, segment.words.length);

interface Offset {
  pair: string;
  at_ms: number;
  mic: Timed;
  from: number;
  length: number;
  offset_ms: number;
}

function offsets(mic: readonly Timed[], sound: readonly Timed[], reach_s: number): Offset[] {
  return mic.flatMap((one) => sound.filter((other) => other.start_ms <= one.end_ms + reach_s * SECOND && other.end_ms >= one.start_ms - reach_s * SECOND)
    .flatMap((other) => runs(one.words, other.words, THRESHOLDS.ECHO_WORDS).map((run) => ({
      pair: `${one.key} ${other.key}`, at_ms: centre(one, run.a, run.length), mic: one, from: run.a, length: run.length, offset_ms: centre(one, run.a, run.length) - centre(other, run.b, run.length),
    }))));
}

function contains(stream: readonly string[], phrase: readonly string[]): boolean {
  for (let index = 0; index + phrase.length <= stream.length; index++) if (phrase.every((each, at) => stream[index + at] === each)) return true;
  return false;
}

function quantile(values: readonly number[], q: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const pct = (value: number | null): string => (value === null ? "" : `${Math.round(value * 1000) / 10}%`);
const num = (value: number | null, digits = 1): string => (value === null ? "" : String(Math.round(value * 10 ** digits) / 10 ** digits));

function table(head: readonly string[], rows: readonly (readonly (string | number | null)[])[]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.map((cell) => (cell === null ? "" : String(cell))).join(" | ")} |`)].join("\n");
}

async function decodeTrack(out: string, parts: readonly CallPart[], from_ms: number, to_ms: number): Promise<Float32Array> {
  const samples = new Float32Array(Math.round(((to_ms - from_ms) / SECOND) * RATE));
  const scratch = join(out, "scratch");
  mkdirSync(scratch, { recursive: true });
  for (const part of parts) {
    if (part.start_ms >= to_ms || part.start_ms + part.ms <= from_ms) continue;
    const audio = await decodeAudio(part.media_type, readFileSync(join(out, "audio", `${part.sha256}.m4a`)), scratch, new AbortController().signal);
    const offset = Math.round(((part.start_ms - from_ms) / SECOND) * RATE);
    for (let index = Math.max(0, -offset); index < audio.length && index + offset < samples.length; index++) samples[index + offset]! += audio[index]!;
  }
  return samples;
}

function wav(samples: Float32Array): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sample * 32767))), index * 2));
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(RATE, 24);
  head.writeUInt32LE(RATE * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

const LABELS: Readonly<Record<ModelName, string>> = { gemini: "Gemini 3.8 Flash", nemotron: "Nemotron", parakeet: "Parakeet" };

const escape = (text: string): string => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

interface Judged {
  call: Found;
  asks: Ask[];
  hindi: number;
  english: boolean;
  byModel: Map<ModelName, { reads: Read[]; turns: CallAudioTurn[] }>;
}

function excerptWindow(judged: Judged): number {
  const gemini = judged.byModel.get("gemini")!.turns;
  const { start_ms, end_ms } = judged.call.content.span;
  let best = start_ms;
  let score = -1;
  for (let from = start_ms; from + EXCERPT_MS <= end_ms; from += 30 * SECOND) {
    const inside = gemini.filter((turn) => turn.at_ms >= from && turn.at_ms < from + EXCERPT_MS);
    const mine = inside.filter((turn) => turn.mine).reduce((sum, turn) => sum + words(turn.words).length, 0);
    const theirs = inside.filter((turn) => !turn.mine).reduce((sum, turn) => sum + words(turn.words).length, 0);
    if (Math.min(mine, theirs) > score) {
      score = Math.min(mine, theirs);
      best = from;
    }
  }
  return best;
}

function pickExcerpts(judged: readonly Judged[], count: number): Judged[] {
  const hindi = judged.filter((each) => !each.english).slice(0, 3);
  const speakers = judged.filter((each) => each.call.speakers_share >= 0.5 && !hindi.includes(each)).slice(0, 1);
  const rest = judged.filter((each) => !hindi.includes(each) && !speakers.includes(each));
  return [...hindi, ...speakers, ...rest].slice(0, count);
}

async function excerpts(out: string, chosen: readonly Judged[], models: readonly ModelName[], zone: string): Promise<void> {
  const dir = join(out, "excerpts");
  mkdirSync(dir, { recursive: true });
  const at = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(ms);
  const blocks: string[] = [];
  for (const [index, judged] of chosen.entries()) {
    const from = excerptWindow(judged);
    const to = from + EXCERPT_MS;
    const name = `call-${judged.call.index}-${from}`;
    if (!existsSync(join(dir, `${name}.m4a`))) {
      const mic = await decodeTrack(out, judged.call.content.mic, from, to);
      const sound = await decodeTrack(out, judged.call.content.sound, from, to);
      const mixed = Float32Array.from(mic, (sample, at_) => (sample + sound[at_]!) * 0.7);
      writeFileSync(join(dir, `${name}.wav`), wav(mixed));
      await run("/usr/bin/afconvert", ["-f", "m4af", "-d", "aac", join(dir, `${name}.wav`), join(dir, `${name}.m4a`)]);
    }
    const columns = models.map((model) => {
      const turns = judged.byModel.get(model)?.turns.filter((turn) => turn.end_ms > from && turn.at_ms < to) ?? [];
      const body = !judged.english && englishOnly(model) ? "<p><i>Not run: Parakeet is English only.</i></p>"
        : turns.map((turn) => `<p class="${turn.mine ? "you" : "them"}"><b>${at(turn.at_ms)} ${turn.who}:</b> ${escape(turn.words)}</p>`).join("\n");
      return `<div class="col"><h3>${LABELS[model]}</h3>${body || "<p><i>No turns.</i></p>"}</div>`;
    });
    blocks.push(`<section><h2>Excerpt ${index + 1}: call ${judged.call.index}, ${escape(judged.call.app)}, ${judged.english ? "English" : "Hindi or Hinglish"}, ${judged.call.speakers_share >= 0.5 ? "speakers" : "headphones"}, ${at(from)} to ${at(to)}</h2>
<audio controls preload="none" src="excerpts/${name}.m4a"></audio>
<p class="ask">Which column is right? Note words each model got wrong, and any line of yours shown as theirs or the other way round.</p>
<div class="cols">${columns.join("\n")}</div></section>`);
  }
  writeFileSync(join(out, "excerpts.html"), `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Call excerpts</title>
<style>body{font:15px/1.45 -apple-system,system-ui,sans-serif;margin:16px;max-width:1400px;background:#fff;color:#111}h2{font-size:17px;margin-top:32px}audio{width:100%;max-width:600px}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px}.col{border:1px solid #ddd;border-radius:6px;padding:8px 12px}.col h3{margin:4px 0;font-size:14px;text-transform:capitalize}
.you{color:#0b4f9c}.them{color:#333}.ask{color:#666;font-size:13px}@media (prefers-color-scheme:dark){body{background:#111;color:#eee}.col{border-color:#444}.you{color:#7fb3ff}.them{color:#ddd}}</style></head>
<body><h1>Call excerpts</h1><p>Two-minute stretches of real calls, both sides mixed. Each column is one model's transcript as the day page would show it: You is the microphone, Them is what the Mac played. Nemotron and Parakeet answer as the runner does, segments cut from the engine's word times.</p>
${blocks.join("\n")}</body></html>\n`);
}

function heardWords(out: string, engine: Engine, sha256: string): HeardWord[] | null {
  const file = join(heardOf(out, engine), `${sha256}.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as HeardWord[] : null;
}

function segmentSweep(out: string, judged: readonly Judged[], models: readonly ModelName[]): string[] {
  const lines: string[] = ["", "## The runner's segment rule", ""];
  lines.push(`The runner cuts a timed answer from the engine's word times (\`segmentsOf\`, \`runner/speech.ts\`): a new segment after a sentence's end, at a pause of \`PAUSE_MS\` or more, or before the word that would make it longer than \`SEGMENT_MS\`; in code ${SEGMENT_RULE.PAUSE_MS} ms and ${SEGMENT_RULE.SEGMENT_MS / SECOND} s. Swept here over the words each engine stated, kept as heard. Pauses: the time from one word's end to the next word's start, the share at or over each length. Echo removed: on speakers, of the mic's words, those the turns leave out (\`turnsOf\` at \`ECHO_WINDOW_S\` ${THRESHOLDS.ECHO_WINDOW_S} s); wrongly removed: on headphones, the turns run as if on speakers, the mic words they would leave out, where nothing can leak.`);
  const engines = models.filter((model): model is Engine => engineOf(model) !== null);
  for (const engine of engines) {
    const calls = judged.filter((each) => !englishOnly(engine) || each.english);
    const gaps: number[] = [];
    for (const each of calls) {
      for (const ask of each.asks) {
        const heard = (heardWords(out, engine, partOfAsk(each.call, ask).sha256) ?? []).filter((word) => word.text.trim() !== "");
        for (let index = 1; index < heard.length; index++) gaps.push(heard[index]!.t0Ms - heard[index - 1]!.t1Ms);
      }
    }
    lines.push("", `${engine}: ${gaps.length + 1} words, pauses between them p50 ${num(quantile(gaps, 0.5), 0)} ms, p90 ${num(quantile(gaps, 0.9), 0)} ms; ${GAP_SWEEP_MS.map((gap) => `≥ ${gap} ms ${pct(gaps.length === 0 ? null : gaps.filter((each) => each >= gap).length / gaps.length)}`).join(", ")}.`, "");
    const rows: (string | number | null)[][] = [];
    for (const pause of PAUSE_SWEEP_MS) {
      for (const longest of SEGMENT_SWEEP_MS) {
        let segments = 0;
        let turns = 0;
        let speakerWords = 0;
        let speakerKept = 0;
        let phoneWords = 0;
        let phoneKept = 0;
        const perSegment: number[] = [];
        const seconds: number[] = [];
        for (const each of calls) {
          const heard: Heard[] = each.asks.flatMap((ask) => {
            const part = partOfAsk(each.call, ask);
            const said = heardWords(out, engine, part.sha256);
            if (said === null) return [];
            const cut = readTranscript(segmentsOf(said, { PAUSE_MS: pause, SEGMENT_MS: longest }) as unknown as Json, part.ms / SECOND).segments;
            segments += cut.length;
            for (const segment of cut) {
              perSegment.push(words(segment.text).length);
              seconds.push(segment.end_s - segment.start_s);
            }
            return [{ key: part.sha256, track: part.track, start_ms: part.start_ms, segments: cut }];
          });
          const spans = each.call.content.speakers;
          const whole = [each.call.content.span];
          const made = turnsOf(heard, spans);
          turns += made.length;
          if (spans.length > 0) {
            speakerWords += micWordsIn(heard, spans);
            speakerKept += micKeptIn(made, spans);
          } else {
            phoneWords += micWordsIn(heard, whole);
            phoneKept += micKeptIn(turnsOf(heard, whole), whole);
          }
        }
        rows.push([`${pause} ms`, `${longest / SECOND} s`, segments, num(quantile(perSegment, 0.5), 0), num(quantile(perSegment, 0.9), 0), num(quantile(seconds, 0.5)), num(quantile(seconds, 0.9)), turns,
          pct(speakerWords === 0 ? null : Math.max(0, speakerWords - speakerKept) / speakerWords), pct(phoneWords === 0 ? null : Math.max(0, phoneWords - phoneKept) / phoneWords)]);
      }
    }
    lines.push(table(["PAUSE_MS", "SEGMENT_MS", "segments", "words p50", "words p90", "seconds p50", "seconds p90", "turns", "echo removed, speakers", "wrongly removed, headphones"], rows));
  }
  return lines;
}

function echoSweep(judged: readonly Judged[], models: readonly ModelName[]): string[] {
  const lines: string[] = ["", "## The echo rule", ""];
  const rule = (change: Partial<EchoRule>): EchoRule => ({
    ECHO_WORDS: THRESHOLDS.ECHO_WORDS, ECHO_REACH_S: THRESHOLDS.ECHO_REACH_S, ECHO_NEAR_S: THRESHOLDS.ECHO_NEAR_S, ECHO_LEAST: THRESHOLDS.ECHO_LEAST, ECHO_WINDOW_S: THRESHOLDS.ECHO_WINDOW_S, ...change,
  });
  lines.push(`On speakers a mic run of \`ECHO_WORDS\` (${THRESHOLDS.ECHO_WORDS}) or more words found in order in a sound segment within \`ECHO_REACH_S\` (${THRESHOLDS.ECHO_REACH_S} s) is a candidate. Its offset: the mic run's middle minus the sound run's, each placed by its words' positions in its segment. A candidate's shift: the median offset of the candidates of the same pair of parts (a mic answer and a sound answer, each with its own clock) whose mic runs lie within \`ECHO_NEAR_S\` (${THRESHOLDS.ECHO_NEAR_S} s) of its own, when there are \`ECHO_LEAST\` (${THRESHOLDS.ECHO_LEAST}) or more of them, itself included, else 0. A candidate is echo, and leaves the mic, when its offset is within \`ECHO_WINDOW_S\` (${THRESHOLDS.ECHO_WINDOW_S} s) of its shift.`);
  const per = (model: ModelName, each: Judged) => each.byModel.get(model);
  const offsetRows = models.map((model) => {
    const found = judged.filter((each) => !englishOnly(model) || each.english).flatMap((each) => {
      const got = per(model, each);
      if (got === undefined) return [];
      return offsets(timed(got.reads, "mic").filter((segment) => inSpans(segment, each.call.content.speakers)), timed(got.reads, "sound"), THRESHOLDS.ECHO_REACH_S);
    });
    const shiftOf = (one: Offset, near_s: number): number | null => {
      const near = found.filter((other) => other.pair === one.pair && Math.abs(other.at_ms - one.at_ms) <= near_s * SECOND);
      return near.length >= THRESHOLDS.ECHO_LEAST ? quantile(near.map((other) => other.offset_ms), 0.5)! : null;
    };
    const local = found.map((one) => shiftOf(one, THRESHOLDS.ECHO_NEAR_S));
    const whole = found.map((one) => shiftOf(one, Number.POSITIVE_INFINITY));
    const shifts = local.filter((shift): shift is number => shift !== null).map((shift) => Math.abs(shift) / SECOND);
    const within = (window_s: number, by: readonly (number | null)[]) => pct(found.length === 0 ? null : found.filter((one, index) => Math.abs(one.offset_ms - (by[index] ?? 0)) <= window_s * SECOND).length / found.length);
    return [model, found.length, new Set(found.map((one) => one.pair)).size, shifts.length, num(quantile(shifts, 0.5)), num(quantile(shifts, 0.9)), num(quantile(shifts, 1)),
      ...WINDOW_SWEEP_S.map((window) => `${within(window, [])} / ${within(window, whole)} / ${within(window, local)}`)];
  });
  lines.push("", `Candidates on speakers. Shifted: candidates with a shift (enough near candidates in their pair). Each window cell: candidates within it of 0 / of their pair's median over the whole part / of their shift as the rule takes it (median over ${THRESHOLDS.ECHO_NEAR_S} s).`);
  lines.push("", table(["model", "candidates", "pairs", "shifted", "|shift| p50 s", "p90 s", "max s", ...WINDOW_SWEEP_S.map((window) => `≤ ${window} s`)], offsetRows));

  const variants: { label: string; rule: EchoRule }[] = [
    ...WINDOW_SWEEP_S.map((window) => ({ label: `around 0, ${window} s`, rule: rule({ ECHO_LEAST: Number.POSITIVE_INFINITY, ECHO_WINDOW_S: window }) })),
    ...WINDOW_SWEEP_S.map((window) => ({ label: `shifted, ${window} s`, rule: rule({ ECHO_WINDOW_S: window }) })),
    ...NEAR_SWEEP_S.map((near) => ({ label: `shifted, near ${near} s`, rule: rule({ ECHO_NEAR_S: near }) })),
    ...LEAST_SWEEP.map((least) => ({ label: `shifted, least ${least}`, rule: rule({ ECHO_LEAST: least }) })),
    ...REACH_SWEEP_S.map((reach) => ({ label: `shifted, reach ${reach} s`, rule: rule({ ECHO_REACH_S: reach }) })),
  ];
  const rows = models.flatMap((model) => variants.map(({ label, rule: each }) => {
    let speakerWords = 0;
    let speakerKept = 0;
    let phoneWords = 0;
    let phoneKept = 0;
    let readBacks = 0;
    let readBacksRemoved = 0;
    for (const call of judged) {
      if (englishOnly(model) && !call.english) continue;
      const got = per(model, call);
      if (got === undefined) continue;
      const heard = heardParts(got.reads.filter((read) => read.parsed));
      const spans = call.call.content.speakers;
      if (spans.length > 0) {
        speakerWords += micWordsIn(heard, spans);
        speakerKept += micKeptIn(turnsOf(heard, spans, each), spans);
        continue;
      }
      const whole = [call.call.content.span];
      const made = turnsOf(heard, whole, each);
      phoneWords += micWordsIn(heard, whole);
      phoneKept += micKeptIn(made, whole);
      const stream = made.filter((turn) => turn.track === "mic").flatMap((turn) => words(turn.text));
      for (const found of offsets(timed(got.reads, "mic"), timed(got.reads, "sound"), READ_BACK_S)) {
        if (found.offset_ms <= 0 || found.offset_ms > READ_BACK_S * SECOND) continue;
        readBacks++;
        if (!contains(stream, found.mic.words.slice(found.from, found.from + found.length))) readBacksRemoved++;
      }
    }
    const removed = (all: number, kept: number) => Math.max(0, all - kept);
    return [model, label, removed(speakerWords, speakerKept), pct(speakerWords === 0 ? null : removed(speakerWords, speakerKept) / speakerWords),
      removed(phoneWords, phoneKept), pct(phoneWords === 0 ? null : removed(phoneWords, phoneKept) / phoneWords), `${readBacksRemoved} / ${readBacks}`];
  }));
  lines.push("", `Each rule run through \`turnsOf\` on every call; "shifted" rows change one constant from the code's. Echo removed: on speakers, mic words the turns leave out. Wrongly removed: on headphones, where nothing leaks, the turns run as if the whole call were on speakers, the mic words they leave out. Read-backs: on headphones, runs of ${THRESHOLDS.ECHO_WORDS} or more words You said up to ${READ_BACK_S} s after Them (by the same placement), and how many of them the rule would remove.`);
  lines.push("", table(["model", "rule", "echo removed, speakers", "of speaker mic words", "wrongly removed, headphones", "of headphone mic words", "read-backs removed"], rows));
  return lines;
}

function report(out: string, judged: readonly Judged[], models: readonly ModelName[], spend: Spend, cap: string | null): void {
  const lines: string[] = ["# Calls transcript backtest", ""];
  lines.push(`Each call's parts asked as the home asks them (\`call-transcript\` v${prompt.version}, the family's own \`plan\`), each answer read by the home's reader (\`readAnswer\`, then \`readTranscript\` at \`BAD_SHARE\` ${THRESHOLDS.BAD_SHARE}), the turns made by \`callAudioView\` (echo by \`ECHO_WORDS\` ${THRESHOLDS.ECHO_WORDS} on speakers, within \`ECHO_WINDOW_S\` ${THRESHOLDS.ECHO_WINDOW_S} s of the far side's words shifted by the part pair's offset). Gemini is \`openrouter:${GEMINI}\` at effort low, temperature 0 and the transport's ${GEMINI_TIMEOUT_MS / SECOND} s timeout; Nemotron and Parakeet run through \`runner/speech.ts\` with \`TIMED_TRANSCRIPT\` as the schema. Word difference: word error rate of each model's kept segments against Gemini's on the same track, lower case, punctuation and \`[inaudible]\` removed. Loose word difference: both sides also romanised (Devanagari to Latin letters, a rough letter map), doubled letters folded, ee to i, oo to u, w to v and a final n dropped, so script and Hinglish spelling count less; it is a rough guide, not a score. Hindi share: the share of Gemini's words that are common Hindi words in Latin letters or written in Devanagari; a call at ${HINDI_SHARE * 100}% or more is Hindi or Hinglish, and Parakeet is run on the rest only.`);
  if (cap !== null) lines.push("", `**Stopped at the spend cap:** ${cap}`);
  lines.push("", "## Calls", "");
  lines.push(table(["call", "start", "app", "minutes", "parts asked", "Hindi share", "language", "speakers share", "outputs", "mic inputs"],
    judged.map((each) => [each.call.index, each.call.start, each.call.app, each.call.minutes, each.asks.length, pct(each.hindi), each.english ? "English" : "Hindi/Hinglish", pct(each.call.speakers_share), each.call.outputs.join(", "), each.call.inputs.join(", ")])));

  const per = (model: ModelName, each: Judged) => each.byModel.get(model);
  const onSpeakers = (each: Judged, part: CallPart): boolean => each.call.content.speakers.reduce((sum, span) =>
    sum + Math.max(0, Math.min(span.end_ms, part.start_ms + part.ms) - Math.max(span.start_ms, part.start_ms)), 0) * 2 > part.ms;
  const paired = (model: ModelName, set: readonly Judged[], keep: (each: Judged, part: CallPart) => boolean, loose: boolean): { wer: number | null; parts: number } => {
    let errors = 0;
    let total = 0;
    let parts = 0;
    for (const each of set) {
      for (const read of per(model, each)?.reads ?? []) {
        const reference = per("gemini", each)!.reads.find((other) => other.part.sha256 === read.part.sha256);
        if (reference === undefined || !reference.parsed || !read.parsed || !keep(each, read.part)) continue;
        const fold = (said: readonly string[]) => (loose ? said.map(folded) : [...said]);
        errors += distance(fold(reference.said), fold(read.said));
        total += reference.said.length;
        parts++;
      }
    }
    return { wer: total === 0 ? null : errors / total, parts };
  };
  lines.push("", "## Per call and model", "");
  const rows: (string | number | null)[][] = [];
  for (const each of judged) {
    for (const model of models) {
      const got = per(model, each);
      if (got === undefined || (englishOnly(model) && !each.english)) continue;
      const answered = got.reads.filter((read) => read.answered !== null);
      const failed = got.reads.filter((read) => read.answered?.error !== null && read.answered !== null).length;
      const unparsed = got.reads.filter((read) => read.answered?.text != null && !read.parsed).length;
      const refused = got.reads.filter((read) => read.parsed && read.refused !== null).length;
      const stated = got.reads.reduce((sum, read) => sum + read.stated, 0);
      const dropped = got.reads.reduce((sum, read) => sum + read.dropped, 0);
      const wer = (loose: boolean) => (["mic", "sound"] as const).map((track) => paired(model, [each], (_, part) => part.track === track, loose).wer);
      const all = ["mic", "sound"].flatMap((track) => timed(got.reads, track as "mic" | "sound").flatMap((segment) => segment.words));
      const script = all.length === 0 ? 0 : all.filter((word) => devanagari(word) > 0).length / all.length;
      rows.push([each.call.index, model, `${answered.length}/${got.reads.length}`, failed, unparsed, refused, stated, pct(stated === 0 ? null : dropped / stated),
        ...(model === "gemini" ? ["", "", "", ""] : [...wer(false), ...wer(true)].map((value) => pct(value ?? null))), all.length, pct(script), got.turns.length]);
    }
  }
  lines.push(table(["call", "model", "answered", "failed calls", "unparsed", "refused (BAD_SHARE)", "segments", "dropped", "WER mic", "WER sound", "loose WER mic", "loose WER sound", "words", "Devanagari", "turns"], rows));

  lines.push("", "## Per model", "");
  const summary = models.map((model) => {
    const english = judged.filter((each) => each.english);
    const hindi = judged.filter((each) => !each.english);
    const wer = (set: readonly Judged[], loose: boolean) => paired(model, set, () => true, loose).wer;
    const sets = englishOnly(model) ? judged.filter((each) => each.english) : judged;
    const reads = sets.flatMap((each) => per(model, each)?.reads ?? []);
    const stated = reads.reduce((sum, read) => sum + read.stated, 0);
    const dropped = reads.reduce((sum, read) => sum + read.dropped, 0);
    const shares = reads.filter((read) => read.parsed && read.stated > 0).map((read) => read.dropped / read.stated);
    const audio_h = reads.filter((read) => read.answered !== null).reduce((sum, read) => sum + read.part.ms, 0) / (60 * MINUTE);
    const wall_h = reads.reduce((sum, read) => sum + (read.answered?.ms ?? 0), 0) / (60 * MINUTE);
    const cost = reads.reduce((sum, read) => sum + (read.answered?.cost ?? 0), 0);
    const call_h = sets.reduce((sum, each) => sum + (each.call.content.span.end_ms - each.call.content.span.start_ms), 0) / (60 * MINUTE);
    const hindiCell = (loose: boolean) => (model === "gemini" ? "reference" : englishOnly(model) ? "not run" : pct(wer(hindi, loose)));
    return [model, model === "gemini" ? "reference" : pct(wer(english, false)), model === "gemini" ? "reference" : pct(wer(english, true)), hindiCell(false), hindiCell(true),
      pct(stated === 0 ? null : dropped / stated), pct(quantile(shares, 0.9)), pct(shares.length === 0 ? null : Math.max(...shares)),
      reads.filter((read) => read.answered?.error != null).length, reads.filter((read) => read.answered?.text != null && !read.parsed).length,
      num(audio_h, 2), num(call_h, 2), model === "gemini" ? `$${num(cost, 3)}` : "$0", call_h === 0 ? "" : `$${num(cost / call_h, 3)}`, audio_h === 0 ? "" : `${num((wall_h / audio_h) * 60, 1)} min`];
  });
  lines.push(table(["model", "parts read", ...WHYS.map((why) => `dropped: ${why}`)], models.map((model) => {
    const reads = judged.flatMap((each) => per(model, each)?.reads ?? []).filter((read) => read.parsed);
    const stated = reads.reduce((sum, read) => sum + read.stated, 0);
    return [model, reads.length, ...WHYS.map((why) => {
      const count = reads.reduce((sum, read) => sum + (read.why[why] ?? 0), 0);
      return `${count} (${pct(stated === 0 ? null : count / stated)})`;
    })];
  })));
  lines.push("", "Past end: a segment ending more than 2 s after the part's length. Per part, the stated end of the last segment against the part's length:", "");
  lines.push(table(["model", "parts", "last end / length p10", "p50", "p90", "max"], models.map((model) => {
    const ratios = judged.flatMap((each) => per(model, each)?.reads ?? []).filter((read) => read.parsed && read.stated > 0).map((read) => {
      const value = readAnswer(prompt, prompt.version, read.answered!.text!);
      const segments = "value" in value ? ((value.value as { segments: { end: string | null }[] }).segments) : [];
      return Math.max(0, ...segments.map((segment) => (segment.end === null ? 0 : mmssSeconds(segment.end) ?? 0))) / (read.part.ms / SECOND);
    });
    return [model, ratios.length, num(quantile(ratios, 0.1), 2), num(quantile(ratios, 0.5), 2), num(quantile(ratios, 0.9), 2), num(quantile(ratios, 1), 2)];
  })));
  lines.push("");
  lines.push(table(["model", "WER English", "loose WER English", "WER Hindi/Hinglish", "loose WER Hindi/Hinglish", "dropped segments", "dropped p90 per part", "dropped max per part", "failed calls", "unparsed", "audio h", "call h", "cost", "cost per call hour", "wall time per audio hour"], summary));

  lines.push("", "## Word difference against Gemini, by track", "");
  lines.push("Each cell: strict / loose word difference, over the parts both answered readably (parts compared). Every word each model stated, kept or dropped by the reader, so this is about the words, not their times. The sound track is the far side as the Mac played it, clean; the mic on speakers also holds the far side's echo, which each model hears differently.");
  const kinds: { name: string; keep: (each: Judged, part: CallPart) => boolean }[] = [
    { name: "sound", keep: (_, part) => part.track === "sound" },
    { name: "mic, headphones", keep: (each, part) => part.track === "mic" && !onSpeakers(each, part) },
    { name: "mic, speakers", keep: (each, part) => part.track === "mic" && onSpeakers(each, part) },
  ];
  const wordRows = models.filter((model) => model !== "gemini").map((model) => [model, ...[true, false].flatMap((english) => kinds.map((kind) => {
    if (!english && englishOnly(model)) return "not run";
    const set = judged.filter((each) => each.english === english);
    const strict = paired(model, set, kind.keep, false);
    const loose = paired(model, set, kind.keep, true);
    return strict.parts === 0 ? "" : `${pct(strict.wer)} / ${pct(loose.wer)} (${strict.parts})`;
  }))]);
  lines.push("", table(["model", ...["English", "Hindi/Hinglish"].flatMap((language) => kinds.map((kind) => `${language} ${kind.name}`))], wordRows));

  lines.push("", "## Parts a model largely missed", "");
  lines.push(`A part is missed by a model when it states under half the words of the model that states the most on that part, and that one states ${MISSED_WORDS} or more; mic parts on speakers are left out, where leaving out the far side's echo is right. Where Gemini misses and an engine does not, the day page loses those minutes with no sign.`);
  const engines = models;
  const missedRows = engines.map((model) => {
    let missed = 0;
    let compared = 0;
    const where: string[] = [];
    for (const each of judged) {
      for (const read of per(model, each)?.reads ?? []) {
        if (!read.parsed || (read.part.track === "mic" && onSpeakers(each, read.part))) continue;
        const most = Math.max(...engines.flatMap((other) => per(other, each)?.reads.find((candidate) => candidate.part.sha256 === read.part.sha256 && candidate.parsed)?.said.length ?? []));
        if (most < MISSED_WORDS) continue;
        compared++;
        if (read.said.length * 2 < most) {
          missed++;
          where.push(`call ${each.call.index} ${read.part.track} ${Math.round((read.part.start_ms - each.call.content.span.start_ms) / MINUTE)} min: ${read.said.length} of ${most}`);
        }
      }
    }
    return [model, `${missed} / ${compared}`, where.join("; ")];
  });
  lines.push("", table(["model", "parts missed", "where (part start into the call: its words of the most)"], missedRows));

  lines.push("", "## BAD_SHARE", "");
  lines.push("Parts each model's answer would be refused at each `BAD_SHARE` (more than that share of its segments dropped and more than one, or none left), of the parts it answered readably; then the same with no segment dropped for ending past the part, the reader's one rule that Gemini's clock trips.");
  const refusedAt = (model: ModelName, share: number, pastEnd: boolean) => {
    const reads = judged.flatMap((each) => per(model, each)?.reads ?? []).filter((read) => read.parsed);
    return `${reads.filter((read) => refuses(read, share, read.dropped - (pastEnd ? 0 : read.why["past end"] ?? 0))).length} / ${reads.length}`;
  };
  lines.push("", table(["model", "rule", ...BAD_SWEEP.map((share) => `> ${share}`)], models.flatMap((model) => [
    [model, "as the reader is", ...BAD_SWEEP.map((share) => refusedAt(model, share, true))],
    [model, "past end kept", ...BAD_SWEEP.map((share) => refusedAt(model, share, false))],
  ])));

  const suggested = models.map((model) => {
    const reads = judged.flatMap((each) => per(model, each)?.reads ?? []).filter((read) => read.parsed);
    const share = BAD_SWEEP.find((each) => reads.every((read) => !refuses(read, each)));
    return [model, THRESHOLDS.BAD_SHARE, share === undefined ? `over ${BAD_SWEEP.at(-1)}` : share];
  });
  lines.push("", "Per model: `BAD_SHARE` in code, and the smallest swept share that refuses none of its readable answers.");
  lines.push("", table(["model", "BAD_SHARE now", "BAD_SHARE refusing none"], suggested));
  lines.push("", "## Echo and skew between the tracks", "");
  lines.push(`A match is a run of ${THRESHOLDS.ECHO_WORDS} or more words of a mic segment found in order in a sound segment whose span lies within ${MATCH_REACH_S} s of it. Gap: the time between the two segments' spans (0 when they overlap), which the rule before \`ECHO_WINDOW_S\` bounded. Skew: the mic words' time minus the sound words' time, each placed by its position in its segment. On speakers the far side's words reach the mic, so matches are echo; on headphones none can leak, so a match there is a phrase both sides said, and would be removed wrongly if the rule ran there.`);
  const echoRows: (string | number | null)[][] = [];
  for (const model of models) {
    for (const setting of ["speakers", "headphones"] as const) {
      const found: Match[] = [];
      let micWords = 0;
      let echoed = 0;
      for (const each of judged) {
        if (englishOnly(model) && !each.english) continue;
        const got = per(model, each);
        if (got === undefined) continue;
        const spans = each.call.content.speakers;
        const mic = timed(got.reads, "mic").filter((segment) => (setting === "speakers") === inSpans(segment, spans));
        const sound = timed(got.reads, "sound");
        found.push(...matches(mic, sound, MATCH_REACH_S));
        micWords += mic.reduce((sum, segment) => sum + segment.words.length, 0);
        if (setting === "speakers") {
          const kept = got.turns.filter((turn) => turn.mine && spans.some((span) => turn.at_ms < span.end_ms && span.start_ms < turn.end_ms)).reduce((sum, turn) => sum + words(turn.words).length, 0);
          echoed += Math.max(0, mic.reduce((sum, segment) => sum + segment.words.length, 0) - kept);
        }
      }
      const gaps = found.map((match) => match.gap_s);
      const skews = found.map((match) => Math.abs(match.skew_s));
      const words_ = found.reduce((sum, match) => sum + match.words, 0);
      echoRows.push([model, setting, micWords, found.length, words_, pct(micWords === 0 ? null : words_ / micWords), num(quantile(skews, 0.5)), num(quantile(skews, 0.9)), num(quantile(skews, 1)),
        ...ECHO_SWEEP_S.map((reach) => (found.length === 0 ? "" : pct(found.filter((match) => match.gap_s <= reach).length / found.length))), setting === "speakers" ? echoed : ""]);
    }
  }
  lines.push("", table(["model", "output", "mic words", "matches", "matched words", "matched share of mic words", "skew p50 s", "skew p90 s", "skew max s", ...ECHO_SWEEP_S.map((reach) => `gap ≤ ${reach} s`), "mic words removed by the turns"], echoRows));

  lines.push(...echoSweep(judged, models));

  const reference = "nemotron";
  lines.push("", `## Gemini's times against ${reference}'s on the same track`, "");
  lines.push(`The same words on the same track, matched as above within ${MATCH_REACH_S} s: Gemini's time minus ${reference}'s, by minute into the part. The engine's times come from its audio frames, so a drift here is Gemini's clock.`);
  if (models.includes(reference)) {
    const byMinute = new Map<number, number[]>();
    for (const each of judged) {
      for (const read of per("gemini", each)!.reads) {
        const other = per(reference, each)?.reads.find((candidate) => candidate.part.sha256 === read.part.sha256);
        if (other === undefined) continue;
        const own = (reads: readonly Read[]) => timed(reads, read.part.track);
        for (const segment of own([read])) {
          for (const match of matches([segment], own([other]), MATCH_REACH_S)) {
            const minute = Math.floor((segment.start_ms - read.part.start_ms) / MINUTE);
            byMinute.set(minute, [...(byMinute.get(minute) ?? []), match.skew_s]);
          }
        }
      }
    }
    lines.push("", table(["minute into part", "matches", "median s", "p10 s", "p90 s"], [...byMinute].sort((a, b) => a[0] - b[0]).map(([minute, values]) => [minute, values.length, num(quantile(values, 0.5)), num(quantile(values, 0.1)), num(quantile(values, 0.9))])));
  }
  lines.push(...segmentSweep(out, judged, models));
  lines.push("", "## Spend", "", `$${spend.spent.toFixed(4)} of the $${spend.budget} cap, every OpenRouter call's \`usage.cost\` (${join(out, "spend.jsonl")}).`, "");
  writeFileSync(join(out, "report.md"), lines.join("\n"));
}

export async function transcripts(options: TranscriptOptions): Promise<void> {
  const out = resolve(options.out);
  if (!out.startsWith("/tmp/") && !out.startsWith("/private/tmp/")) throw new Error(`--out is under /tmp, not ${out}`);
  mkdirSync(join(out, "audio"), { recursive: true });
  const liveFile = options.live ?? join(out, "live.json");
  const live: Live = options.live !== null || existsSync(liveFile) ? JSON.parse(readFileSync(liveFile, "utf8")) as Live : await readLive(Date.now() - options.days * DAY, Date.now());
  if (!existsSync(liveFile)) writeFileSync(liveFile, JSON.stringify(live));
  const at = clock(live.zone);
  const calls = found(live, at);
  writeFileSync(join(out, "calls.json"), `${JSON.stringify(calls.map((call) => ({
    id: call.id, index: call.index, app: call.app, start: call.start, minutes: call.minutes, speakers_share: call.speakers_share, outputs: call.outputs, inputs: call.inputs,
    parts: askedOf(call).map(({ part }) => ({ track: part.track, sha256: part.sha256, start_ms: part.start_ms, ms: part.ms })),
  })), null, 1)}\n`);
  const spend = new Spend(join(out, "spend.jsonl"), options.budget);
  const chosen = options.calls === null ? calls : calls.filter((call) => options.calls!.includes(String(call.index)) || options.calls!.includes(call.id));
  if (options.probe || options.calls !== null) {
    if (options.keyFile === null) throw new Error("--key-file names the OpenRouter key file");
    const first = chosen.flatMap((call) => {
      const asks = asksOf(call);
      const mic = asks.find((ask) => partOfAsk(call, ask).track === "mic") ?? asks[0];
      return mic === undefined ? [] : [{ ask: mic, part: partOfAsk(call, mic) }];
    });
    const wanted = options.calls === null ? first : chosen.flatMap((call) => asksOf(call).map((ask) => ({ ask, part: partOfAsk(call, ask) })));
    for (const { part } of wanted) if (!(await blob(part.sha256, join(out, "audio", `${part.sha256}.m4a`)))) throw new Error(`the door holds no blob sha256:${part.sha256}`);
    await gemini(out, options.keyFile, spend, wanted);
  }
  const shareOf = (call: Found): number => {
    const texts = asksOf(call).flatMap((ask) => {
      const got = cached(join(out, "answers/gemini-v1"), partOfAsk(call, ask).sha256) ?? cached(answersOf(out, "gemini"), partOfAsk(call, ask).sha256);
      return got?.text == null ? [] : [got.text];
    });
    return hindiShare(texts.map((text) => {
      try {
        const stated = (JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as { segments?: { text?: unknown }[] }).segments ?? [];
        return stated.map((segment) => (typeof segment?.text === "string" ? segment.text : "")).join(" ");
      } catch {
        return "";
      }
    }).join(" "));
  };
  process.stdout.write(`${table(["call", "start", "app", "minutes", "parts asked", "speakers", "outputs", "Hindi share"], calls.map((call) => [call.index, call.start, call.app, call.minutes, asksOf(call).length, pct(call.speakers_share), call.outputs.join(", "), pct(shareOf(call))]))}\n`);
  if (options.calls === null) return;
  const judged: Judged[] = chosen.map((call) => {
    const hindi = shareOf(call);
    return { call, asks: asksOf(call), hindi, english: hindi < HINDI_SHARE, byModel: new Map() };
  });
  for (const model of options.models) {
    const engine = engineOf(model);
    if (engine === null) continue;
    const parts = judged.filter((each) => !englishOnly(model) || each.english).flatMap((each) => each.asks.map((ask) => ({ part: partOfAsk(each.call, ask) })));
    await local(out, engine, parts);
  }
  for (const each of judged) for (const model of options.models) each.byModel.set(model, readAll(out, model, each.call, each.asks));
  const unanswered = judged.flatMap((each) => each.byModel.get("gemini")!.reads).filter((read) => read.answered === null).length;
  report(out, judged, options.models, spend, unanswered === 0 ? null : `${unanswered} parts have no Gemini answer`);
  if (options.excerpts > 0) await excerpts(out, pickExcerpts(judged, options.excerpts), options.models, live.zone);
  process.stdout.write(`${join(out, "report.md")}\n${options.excerpts > 0 ? `${join(out, "excerpts.html")}\n` : ""}spent $${spend.spent.toFixed(4)}\n`);
}
