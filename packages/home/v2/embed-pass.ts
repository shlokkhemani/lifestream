import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EMBED_TEXTS } from "@lifestreamprotocol/model";
import { EmbedderError, routes, waitsOfAdmission, waitsOfError, type Embedder } from "../embedder.js";
import type { EmbedWaits } from "../screen-index.js";
import type { VectorAsked, VectorReply } from "../screen-vectors.js";
import { MAX_MS, MIN_MS } from "../search-scan.js";

export interface EmbedTarget {
  vectorModel(): string | null;
  generation(): string;
  queued(limit: number): { textHash: string; text: string }[];
  land(asked: VectorAsked, replies: readonly VectorReply[]): { landed: number; dropped: number };
  skip(textHashes: readonly string[]): void;
  setWaits(waits: EmbedWaits | null): void;
}

export interface EmbedReport {
  embedded: number;
  dropped: number;
  skipped: number;
  waits: EmbedWaits["waits"] | null;
  more: boolean;
}

export function removeDbFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
}

export function sweepGenerations(vectorsRoot: string, kept: readonly string[]): void {
  const keep = new Set(kept);
  let entries;
  try {
    entries = readdirSync(vectorsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!keep.has(entry.name)) rmSync(join(vectorsRoot, entry.name), { recursive: true, force: true });
  }
}

export function allocateMillisecondSlot(
  timeMs: number,
  queryMax: (lo: number, hi: number) => number | bigint | null,
  queryOccupied: (lo: number, hi: number) => Iterable<number | bigint>,
): number {
  const clampedMs = Math.min(MAX_MS, Math.max(MIN_MS, Math.floor(timeMs)));
  const tryMs = (ms: number): number | undefined => {
    const lo = ms * 1_000;
    const hi = lo + 999;
    const rawMax = queryMax(lo, hi);
    if (rawMax === null || rawMax === undefined) return lo;
    const maxNum = Number(rawMax);
    if (maxNum < hi) return maxNum + 1;
    const taken = new Set<number>();
    for (const value of queryOccupied(lo, hi)) taken.add(Number(value));
    for (let candidate = lo; candidate <= hi; candidate++) {
      if (!taken.has(candidate)) return candidate;
    }
    return undefined;
  };
  for (let ms = clampedMs; ms <= MAX_MS; ms++) {
    const slot = tryMs(ms);
    if (slot !== undefined) return slot;
  }
  for (let ms = clampedMs - 1; ; ms--) {
    const slot = tryMs(ms);
    if (slot !== undefined) return slot;
  }
}

export async function embedPass(
  index: EmbedTarget,
  embedder: Embedder,
  may: () => boolean,
  signal?: AbortSignal,
): Promise<EmbedReport> {
  const out: EmbedReport = { embedded: 0, dropped: 0, skipped: 0, waits: null, more: false };
  const model = index.vectorModel();
  if (model === null) return out;

  const embedBatch = async (batch: readonly { textHash: string; text: string }[]): Promise<{ landed: boolean } | { error: EmbedderError } | { stopped: true }> => {
    const asked = { model, generation: index.generation() };
    let vectors: Float32Array[];
    try {
      ({ vectors } = await embedder.embed(batch.map((each) => each.text), "document", signal));
    } catch (error) {
      if (signal?.aborted === true) return { stopped: true };
      if (!(error instanceof EmbedderError)) throw error;
      return { error };
    }
    if (signal?.aborted === true) return { stopped: true };
    const landed = index.land(asked, batch.map((each, at) => ({ textHash: each.textHash, vector: vectors[at]! })));
    out.embedded += landed.landed;
    out.dropped += landed.dropped;
    return { landed: landed.landed > 0 };
  };

  const waits = await (async (): Promise<EmbedWaits | null> => {
    for (;;) {
      const batch = index.queued(EMBED_TEXTS);
      if (batch.length === 0 || signal?.aborted === true) return null;
      if (!may()) {
        out.more = true;
        return null;
      }
      const admitted = await embedder.admits("document");
      if (!admitted.go) return waitsOfAdmission(admitted);
      const whole = await embedBatch(batch);
      if ("stopped" in whole) return null;
      if ("landed" in whole) {
        if (!whole.landed) return null;
        continue;
      }
      if (routes(whole.error.code)) return waitsOfError(whole.error);
      const failed: string[] = [];
      let any = false;
      let last = whole.error;
      for (const each of batch) {
        if (!may()) {
          out.more = true;
          return null;
        }
        const alone = await embedBatch([each]);
        if ("stopped" in alone) return null;
        if ("landed" in alone) {
          any = true;
          continue;
        }
        if (routes(alone.error.code)) return waitsOfError(alone.error);
        failed.push(each.textHash);
        last = alone.error;
      }
      if (!any) return waitsOfError(last);
      index.skip(failed);
      out.skipped += failed.length;
    }
  })();

  out.waits = waits?.waits ?? null;
  if (signal?.aborted !== true) index.setWaits(waits);
  return out;
}
