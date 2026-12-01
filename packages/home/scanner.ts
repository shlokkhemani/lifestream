import { parentPort, workerData } from "node:worker_threads";
import { openHandedFolder, type OpenedFile } from "@lifestreamprotocol/core";
import {
  rowBytesOf, scanLayout, scanModuleBytes, sketchBytesOf, sketchRowBytesOf, sketchScanLayout, sketchScanModuleBytes,
  type ScanLayout,
} from "./screen-scan-wasm.js";
import { openedVectors, readRows, type RescoreTarget, type ScanAsk, type Scanning, type Span } from "./screen-vectors.js";

const { chunk, folder: handed } = workerData as Scanning;
const folder = openHandedFolder(handed);

interface WasmExports {
  memory: { buffer: ArrayBuffer };
  scan(rows: number, count: number, ask: number, out: number): void;
}

interface Compiled {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object) => { exports: WasmExports };
}

interface Q8Engine {
  readonly layout: ScanLayout;
  readonly wasm: WasmExports;
  readonly ask: Float32Array;
  readonly out: Float32Array;
  readonly rows: Buffer;
  readonly rowBytes: number;
}

interface B1Engine {
  readonly layout: ScanLayout;
  readonly wasm: WasmExports;
  readonly ask: Uint8Array;
  readonly out: Float32Array;
  readonly rows: Buffer;
  readonly rowBytes: number;
}

const { Module, Instance } = (globalThis as unknown as { WebAssembly: Compiled }).WebAssembly;
const q8Cache = new Map<string, Q8Engine>();
const b1Cache = new Map<string, B1Engine>();

function q8Engine(dim: number): Q8Engine {
  const layout = scanLayout(chunk, dim);
  const key = `q8:${dim}:${layout.pages}`;
  let engine = q8Cache.get(key);
  if (engine !== undefined) return engine;
  const wasm = new Instance(new Module(scanModuleBytes(layout.pages, dim))).exports;
  const memory = wasm.memory.buffer;
  const rowBytes = rowBytesOf(dim);
  engine = {
    layout,
    wasm,
    ask: new Float32Array(memory, layout.ask, dim),
    out: new Float32Array(memory, layout.out, chunk),
    rows: Buffer.from(memory, layout.rows, chunk * rowBytes),
    rowBytes,
  };
  q8Cache.set(key, engine);
  return engine;
}

function b1Engine(dim: number): B1Engine {
  const layout = sketchScanLayout(chunk, dim);
  const key = `b1:${dim}:${layout.pages}`;
  let engine = b1Cache.get(key);
  if (engine !== undefined) return engine;
  const wasm = new Instance(new Module(sketchScanModuleBytes(layout.pages, dim))).exports;
  const memory = wasm.memory.buffer;
  const rowBytes = sketchRowBytesOf(dim);
  engine = {
    layout,
    wasm,
    ask: new Uint8Array(memory, layout.ask, sketchBytesOf(dim)),
    out: new Float32Array(memory, layout.out, chunk),
    rows: Buffer.from(memory, layout.rows, chunk * rowBytes),
    rowBytes,
  };
  b1Cache.set(key, engine);
  return engine;
}

function anyIn(only: Uint8Array, from: number, to: number): boolean {
  for (let row = from; row < to;) {
    if ((row & 7) === 0 && to - row >= 8) {
      if (only[row >> 3] !== 0) return true;
      row += 8;
    } else {
      if ((only[row >> 3]! & (1 << (row & 7))) !== 0) return true;
      row++;
    }
  }
  return false;
}

function topK(k: number, minScore?: number) {
  const scores: number[] = [];
  const files: number[] = [];
  const at: number[] = [];

  const worse = (a: number, b: number): boolean => {
    const sa = scores[a]!;
    const sb = scores[b]!;
    if (sa !== sb) return sa < sb;
    const fa = files[a]!;
    const fb = files[b]!;
    return fa !== fb ? fa > fb : at[a]! > at[b]!;
  };

  const swap = (a: number, b: number): void => {
    const s = scores[a]!;
    scores[a] = scores[b]!;
    scores[b] = s;
    const f = files[a]!;
    files[a] = files[b]!;
    files[b] = f;
    const r = at[a]!;
    at[a] = at[b]!;
    at[b] = r;
  };

  const siftUp = (index: number): void => {
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (!worse(index, parent)) break;
      swap(index, parent);
      index = parent;
    }
  };

  const siftDown = (index: number): void => {
    const length = scores.length;
    for (;;) {
      const left = (index << 1) + 1;
      if (left >= length) break;
      const right = left + 1;
      const smallest = right < length && worse(right, left) ? right : left;
      if (!worse(smallest, index)) break;
      swap(index, smallest);
      index = smallest;
    }
  };

  return {
    push(score: number, file: number, row: number): void {
      if (minScore !== undefined && score < minScore) return;
      if (scores.length < k) {
        scores.push(score);
        files.push(file);
        at.push(row);
        siftUp(scores.length - 1);
        return;
      }
      const root = scores[0]!;
      if (score < root) return;
      if (score === root && (file > files[0]! || (file === files[0]! && row >= at[0]!))) return;
      scores[0] = score;
      files[0] = file;
      at[0] = row;
      siftDown(0);
    },
    hits(): [number, number, number][] {
      return scores.map((score, i) => [score, files[i]!, at[i]!]);
    },
  };
}

function scanQ8(dim: number, spans: readonly Span[], query: Float32Array, k: number, minScore?: number): [number, number, number][] {
  const engine = q8Engine(dim);
  engine.ask.set(query);
  const keep = topK(k, minScore);
  const { rowBytes, layout, wasm, rows, out } = engine;
  for (const span of spans) {
    const opened: OpenedFile = openedVectors(folder, span.path);
    try {
      for (let from = span.from; from < span.to; from += chunk) {
        const n = Math.min(chunk, span.to - from);
        const only = span.only;
        if (only !== undefined && !anyIn(only, from, from + n)) continue;
        readRows(opened, rows.subarray(0, n * rowBytes), from * rowBytes, span.path, span.to);
        wasm.scan(layout.rows, n, layout.ask, layout.out);
        if (only === undefined) {
          for (let i = 0; i < n; i++) keep.push(out[i]!, span.file, from + i);
        } else {
          for (let i = 0; i < n; i++) {
            const row = from + i;
            if ((only[row >> 3]! & (1 << (row & 7))) !== 0) keep.push(out[i]!, span.file, row);
          }
        }
      }
    } finally {
      opened.close();
    }
  }
  return keep.hits();
}

function scanB1(dim: number, spans: readonly Span[], sketchQuery: Uint8Array, k: number): [number, number, number][] {
  const engine = b1Engine(dim);
  engine.ask.set(sketchQuery);
  const keep = topK(k);
  const { rowBytes, layout, wasm, rows, out } = engine;
  for (const span of spans) {
    const path = span.sketchPath;
    if (path === undefined) throw new Error(`missing sketch path for ${span.path}`);
    const opened: OpenedFile = openedVectors(folder, path);
    try {
      for (let from = span.from; from < span.to; from += chunk) {
        const n = Math.min(chunk, span.to - from);
        const only = span.only;
        if (only !== undefined && !anyIn(only, from, from + n)) continue;
        readRows(opened, rows.subarray(0, n * rowBytes), from * rowBytes, path, span.to);
        wasm.scan(layout.rows, n, layout.ask, layout.out);
        if (only === undefined) {
          for (let i = 0; i < n; i++) keep.push(out[i]!, span.file, from + i);
        } else {
          for (let i = 0; i < n; i++) {
            const row = from + i;
            if ((only[row >> 3]! & (1 << (row & 7))) !== 0) keep.push(out[i]!, span.file, row);
          }
        }
      }
    } finally {
      opened.close();
    }
  }
  return keep.hits();
}

function rescoreQ8(dim: number, targets: readonly RescoreTarget[], query: Float32Array, k: number, minScore?: number): [number, number, number][] {
  const engine = q8Engine(dim);
  engine.ask.set(query);
  const keep = topK(k, minScore);
  const { rowBytes, layout, wasm, rows, out } = engine;
  for (const target of targets) {
    if (target.rows.length === 0) continue;
    const opened: OpenedFile = openedVectors(folder, target.path);
    try {
      for (let offset = 0; offset < target.rows.length; offset += chunk) {
        const n = Math.min(chunk, target.rows.length - offset);
        for (let i = 0; i < n; i++) {
          const row = target.rows[offset + i]!;
          readRows(opened, rows.subarray(i * rowBytes, (i + 1) * rowBytes), row * rowBytes, target.path, row + 1);
        }
        wasm.scan(layout.rows, n, layout.ask, layout.out);
        for (let i = 0; i < n; i++) keep.push(out[i]!, target.file, target.rows[offset + i]!);
      }
    } finally {
      opened.close();
    }
  }
  return keep.hits();
}

parentPort!.on("message", (ask: ScanAsk) => {
  try {
    const hits = ask.mode === "q8"
      ? scanQ8(ask.dim, ask.spans, ask.query, ask.k, ask.minScore)
      : ask.mode === "b1"
        ? scanB1(ask.dim, ask.spans, ask.sketchQuery, ask.k)
        : rescoreQ8(ask.dim, ask.targets, ask.query, ask.k, ask.minScore);
    parentPort!.postMessage({ id: ask.id, hits });
  } catch (error) {
    parentPort!.postMessage({ id: ask.id, error: (error as Error).message, code: (error as NodeJS.ErrnoException).code });
  }
});
