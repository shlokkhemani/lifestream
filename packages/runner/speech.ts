import { mkdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { mmss } from "@lifestreamprotocol/core";
import { ensureArtifact, isTimedSchema, removeArtifact, type TimedSegment, type TimedTranscript } from "@lifestreamprotocol/model";
import { decodeAudio } from "./audio.js";
import type { SpeechRow } from "./files.js";
import { Failed, type Library } from "./library.js";
import { checkedLoad, oneModel } from "./one-model.js";


export interface HeardWord {
  readonly text: string;
  readonly t0Ms: number;
  readonly t1Ms: number;
}

export interface Transcriber {
  transcribe(samples: Float32Array, options: { signal: AbortSignal; timestamps?: "word" }): Promise<{ text: string; aborted?: boolean; words: readonly HeardWord[] }>;
  dispose(): void;
}

export const SEGMENT_RULE = { PAUSE_MS: 700, SEGMENT_MS: 20_000 } as const;

const SENTENCE_END = /[.?!।…]["'”’)\]]*$/u;

export type Load = (path: string) => Promise<Transcriber>;

const loadTranscribeCpp: Load = async (path) => (await import("transcribe-cpp")).TranscribeModel.load(path);

export function speechLibrary(folder: string, load: Load = loadTranscribeCpp): Library {
  const fileOf = (row: SpeechRow): string => join(folder, basename(new URL(row.source.url).pathname));
  const scratch = join(folder, "scratch");
  rmSync(scratch, { recursive: true, force: true });
  const models = oneModel<SpeechRow, Transcriber>((row) => checkedLoad(row.id, [{ path: fileOf(row), artifact: row.source }], () => load(fileOf(row))));

  return {
    async fetch(row, progress, signal) {
      mkdirSync(folder, { recursive: true });
      await ensureArtifact((row as SpeechRow).source, fileOf(row as SpeechRow), { signal, progress });
    },
    async remove(row, signal) {
      await models.letGo(row as SpeechRow, signal);
      await removeArtifact(fileOf(row as SpeechRow), signal);
    },
    async run(row, call, signal) {
      if (call.warm === true) {
        return models.use(row as SpeechRow, signal, async (model) => {
          await model();
          return { text: "", model: row.id };
        });
      }
      const note = call.attachments.find((attachment) => attachment.media_type.startsWith("audio/"));
      if (note === undefined) throw new Failed("unreadable", `${row.id} transcribes a voice note, and the call carries none`);
      const timed = call.schema !== undefined && isTimedSchema(call.schema);
      return models.use(row as SpeechRow, signal, async (model) => {
        mkdirSync(scratch, { recursive: true });
        const samples = await decodeAudio(note.media_type, Buffer.from(note.base64, "base64"), scratch, signal);
        const heard = await (await model()).transcribe(samples, timed ? { signal, timestamps: "word" } : { signal });
        if (heard.aborted === true || signal.aborted) throw signal.reason ?? new Error("the transcript was stopped");
        if (timed && heard.words.length === 0 && heard.text.trim() !== "") throw new Failed("unreadable", `${row.id} heard words and gave no times`);
        return { text: timed ? JSON.stringify(segmentsOf(heard.words)) : heard.text.trim(), model: row.id };
      });
    },
    close: () => models.close(),
  };
}

export function segmentsOf(words: readonly HeardWord[], rule: { readonly PAUSE_MS: number; readonly SEGMENT_MS: number } = SEGMENT_RULE): TimedTranscript {
  const segments: TimedSegment[] = [];
  let open: { t0: number; t1: number; words: string[] } | null = null;
  const close = (): void => {
    if (open !== null) segments.push({ start: mmss(open.t0 / 1_000), end: mmss(open.t1 / 1_000), text: open.words.join(" ") });
    open = null;
  };
  for (const word of words) {
    const text = word.text.trim();
    if (text === "") continue;
    if (open !== null && (word.t0Ms - open.t1 >= rule.PAUSE_MS || SENTENCE_END.test(open.words.at(-1)!) || word.t1Ms - open.t0 > rule.SEGMENT_MS)) close();
    if (open === null) open = { t0: word.t0Ms, t1: word.t1Ms, words: [text] };
    else {
      open.t1 = Math.max(open.t1, word.t1Ms);
      open.words.push(text);
    }
  }
  close();
  return { segments };
}
