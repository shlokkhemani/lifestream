import { isObject, mmssSeconds, type CallAudioPart, type CallTrack, type Json } from "@lifestreamprotocol/core";
import type { Span } from "../calls/join.js";
import { THRESHOLDS } from "./rule.js";

export interface KeptSegment {
  readonly start_s: number;
  readonly end_s: number;
  readonly text: string;
}

export interface ReadTranscript {
  readonly segments: readonly KeptSegment[];
  readonly dropped: number;
  readonly refused: string | null;
}

export interface Heard {
  readonly key: string;
  readonly track: CallTrack;
  readonly start_ms: number;
  readonly segments: readonly KeptSegment[];
}

export interface Turn {
  readonly track: CallTrack;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly text: string;
  readonly key: string;
  readonly from_s: number;
}

const spoken = (text: string): string => text.trim().replace(/\s+/gu, " ");

function whole(segment: Json, length_s: number): KeptSegment | null {
  if (!isObject(segment)) return null;
  const { start, end, text } = segment;
  if (typeof start !== "string" || typeof end !== "string" || typeof text !== "string") return null;
  const start_s = mmssSeconds(start);
  const end_s = mmssSeconds(end);
  if (start_s === null || end_s === null || end_s < start_s || end_s > length_s + THRESHOLDS.PAST_END_S) return null;
  return spoken(text) === "" ? null : { start_s, end_s, text: spoken(text) };
}

const overlaps = (later: KeptSegment, earlier: KeptSegment): boolean => later.start_s === earlier.start_s || later.start_s < earlier.end_s;

export function readTranscript(answer: Json, length_s: number): ReadTranscript {
  const stated = isObject(answer) && Array.isArray(answer.segments) ? answer.segments : null;
  if (stated === null) return { segments: [], dropped: 0, refused: "the answer states no segments" };
  const valid = stated.map((segment) => whole(segment, length_s)).filter((segment): segment is KeptSegment => segment !== null)
    .sort((left, right) => left.start_s - right.start_s || left.end_s - right.end_s);
  const segments: KeptSegment[] = [];
  for (const segment of valid) {
    if (segments.some((earlier) => overlaps(segment, earlier) && earlier.text === segment.text)) continue;
    segments.push(segment);
  }
  const dropped = stated.length - segments.length;
  const untrusted = (dropped > THRESHOLDS.BAD_SHARE * stated.length && dropped > 1) || (dropped > 0 && segments.length === 0);
  const refused = untrusted ? `${dropped} of ${stated.length} segments are unreadable` : null;
  return { segments, dropped, refused };
}

export function speakerSpans(parts: readonly CallAudioPart[]): Span[] {
  const spans = parts.flatMap((part) => {
    const outputs = [...part.outputs].sort((a, b) => a.at_ms - b.at_ms);
    return outputs.flatMap((output, index): Span[] => {
      if (output.transport !== "built_in") return [];
      const start_ms = Math.max(part.start_ms, output.at_ms);
      const end_ms = Math.min(part.end_ms, outputs[index + 1]?.at_ms ?? part.end_ms);
      return end_ms > start_ms ? [{ start_ms, end_ms }] : [];
    });
  }).sort((a, b) => a.start_ms - b.start_ms);
  const merged: Span[] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last !== undefined && span.start_ms <= last.end_ms) merged[merged.length - 1] = { start_ms: last.start_ms, end_ms: Math.max(last.end_ms, span.end_ms) };
    else merged.push(span);
  }
  return merged;
}

interface Said extends Span {
  readonly track: CallTrack;
  readonly text: string;
  readonly key: string;
  readonly from_s: number;
}

const word = (token: string): string => token.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");

const touches = (a: Span, b: Span, slack_ms = 0): boolean => a.start_ms < b.end_ms + slack_ms && b.start_ms < a.end_ms + slack_ms;

export interface EchoRule {
  readonly ECHO_WORDS: number;
  readonly ECHO_REACH_S: number;
  readonly ECHO_NEAR_S: number;
  readonly ECHO_LEAST: number;
  readonly ECHO_WINDOW_S: number;
}

interface Run {
  readonly mic: Said;
  readonly indices: readonly number[];
  readonly pair: string;
  readonly at_ms: number;
  readonly offset_ms: number;
}

function wordsOf(said: Said): { indices: number[]; words: string[] } {
  const tokens = said.text.split(" ");
  const indices = tokens.flatMap((token, index) => (word(token) === "" ? [] : [index]));
  return { indices, words: indices.map((index) => word(tokens[index]!)) };
}

const placed = (said: Said, from: number, length: number, count: number): number => said.start_ms + ((said.end_ms - said.start_ms) * (from + length / 2)) / count;

function runsOf(mic: Said, other: Said, least: number): Run[] {
  const heard = wordsOf(mic);
  const played = wordsOf(other).words;
  const runs: Run[] = [];
  let previous = new Array<number>(played.length + 1).fill(0);
  for (let i = 1; i <= heard.words.length; i++) {
    const current = new Array<number>(played.length + 1).fill(0);
    for (let j = 1; j <= played.length; j++) if (heard.words[i - 1] === played[j - 1]) current[j] = previous[j - 1]! + 1;
    for (let j = 1; j <= played.length; j++) {
      const length = current[j]!;
      if (length < least || (i < heard.words.length && j < played.length && heard.words[i] === played[j])) continue;
      const at_ms = placed(mic, i - length, length, heard.words.length);
      runs.push({ mic, indices: heard.indices.slice(i - length, i), pair: `${mic.key}\0${other.key}`, at_ms, offset_ms: at_ms - placed(other, j - length, length, played.length) });
    }
    previous = current;
  }
  return runs;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function echoRuns(mic: readonly Said[], sound: readonly Said[], rule: EchoRule): Run[] {
  const runs = mic.flatMap((heard) => sound.filter((other) => touches(heard, other, rule.ECHO_REACH_S * 1_000)).flatMap((other) => runsOf(heard, other, rule.ECHO_WORDS)));
  const byPair = new Map<string, Run[]>();
  for (const run of runs) {
    const pair = byPair.get(run.pair) ?? [];
    pair.push(run);
    byPair.set(run.pair, pair);
  }
  const shiftOf = (run: Run): number => {
    const near = byPair.get(run.pair)!.filter((other) => Math.abs(other.at_ms - run.at_ms) <= rule.ECHO_NEAR_S * 1_000);
    return near.length >= rule.ECHO_LEAST ? median(near.map((other) => other.offset_ms)) : 0;
  };
  return runs.filter((run) => Math.abs(run.offset_ms - shiftOf(run)) <= rule.ECHO_WINDOW_S * 1_000);
}

function withoutEcho(mic: readonly Said[], sound: readonly Said[], speakers: readonly Span[], rule: EchoRule): Said[] {
  const removed = new Map<Said, Set<number>>();
  const onSpeakers = mic.filter((each) => speakers.some((span) => touches(each, span)));
  for (const run of echoRuns(onSpeakers, sound, rule)) {
    const marks = removed.get(run.mic) ?? new Set<number>();
    for (const index of run.indices) marks.add(index);
    removed.set(run.mic, marks);
  }
  return mic.flatMap((each) => {
    const marks = removed.get(each);
    if (marks === undefined) return [each];
    const kept = each.text.split(" ").filter((_, index) => !marks.has(index));
    return kept.some((token) => word(token) !== "") ? [{ ...each, text: kept.join(" ") }] : [];
  });
}

function joined(said: readonly Said[]): Turn[] {
  const turns: Turn[] = [];
  for (const each of said) {
    const last = turns.at(-1);
    if (last !== undefined && each.start_ms - last.end_ms < THRESHOLDS.TURN_GAP_MS && each.end_ms - last.start_ms <= THRESHOLDS.TURN_MS) {
      turns[turns.length - 1] = { ...last, end_ms: Math.max(last.end_ms, each.end_ms), text: `${last.text} ${each.text}` };
    } else turns.push({ track: each.track, start_ms: each.start_ms, end_ms: each.end_ms, text: each.text, key: each.key, from_s: each.from_s });
  }
  return turns;
}

export function turnsOf(heard: readonly Heard[], speakers: readonly Span[], rule: EchoRule = THRESHOLDS): Turn[] {
  const said = heard.flatMap((part) => part.segments.map((segment): Said => ({
    track: part.track,
    start_ms: part.start_ms + Math.round(segment.start_s * 1_000),
    end_ms: part.start_ms + Math.round(segment.end_s * 1_000),
    text: segment.text,
    key: part.key,
    from_s: segment.start_s,
  }))).sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  const sound = said.filter((each) => each.track === "sound");
  const mic = withoutEcho(said.filter((each) => each.track === "mic"), sound, speakers, rule);
  return [...joined(mic), ...joined(sound)]
    .sort((a, b) => a.start_ms - b.start_ms || (a.track === b.track ? 0 : a.track === "mic" ? -1 : 1));
}

export interface Other {
  readonly name: string;
  readonly span: Span;
}

export function namesOther(turn: Pick<Turn, "track" | "start_ms" | "end_ms">, other: Other | null): other is Other {
  const middle = (turn.start_ms + turn.end_ms) / 2;
  return turn.track === "sound" && other !== null && middle >= other.span.start_ms && middle <= other.span.end_ms;
}

export function whoOf(turn: Pick<Turn, "track" | "start_ms" | "end_ms">, other: Other | null): string {
  if (turn.track === "mic") return "You";
  return namesOther(turn, other) ? other.name : "Them";
}
