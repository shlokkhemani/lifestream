import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, it, onTestFinished } from "vitest";
import { CHILD_SLOTS, childTable, endChildren, heldChildren } from "./children.js";
import type { ChildSaid } from "./test/children-worker.js";
import { until } from "./test/harness-root.js";

interface Watched {
  worker: Worker;
  lines: Socket[];
  closed: number;
  said: ChildSaid[];
}

const pidOf = (watched: Watched): number | undefined => watched.said.flatMap((said) => ("pid" in said ? [said.pid] : []))[0];
const exitOf = (watched: Watched): ChildSaid | undefined => watched.said.find((said) => "exit" in said);

async function helperWithChild(table: SharedArrayBuffer, block: boolean): Promise<Watched> {
  const folder = mkdtempSync(join(tmpdir(), "ch-"));
  const socket = join(folder, "s");
  const lines: Socket[] = [];
  const server = createServer((line) => {
    lines.push(line);
    line.on("error", () => undefined).on("close", () => void (watched.closed += 1));
  });
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  const worker = new Worker(new URL("./test/children-worker.ts", import.meta.url), { execArgv: ["--import", "tsx"], workerData: { table, socket, block } });
  const watched: Watched = { worker, lines, closed: 0, said: [] };
  worker.on("message", (said: ChildSaid) => watched.said.push(said));
  onTestFinished(async () => {
    await worker.terminate();
    endChildren(table);
    for (const line of lines) line.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  });
  return watched;
}

describe("a helper's children", () => {
  it("a child outlives a helper ended before it could take its stop", async () => {
    const table = childTable();
    const watched = await helperWithChild(table, true);
    await until("the child is up and its helper blocked past any stop", () => watched.lines.length === 1 && pidOf(watched) !== undefined);
    await watched.worker.terminate();
    expect(heldChildren(table)).toEqual([pidOf(watched)]);
    expect(endChildren(table)).toBe(1);
    await until("the ended helper's child is gone", () => watched.closed === 1);
    expect(heldChildren(table)).toEqual([]);
  });

  it("a child that ended is still held, or a child past the table's slots runs unheld", async () => {
    const table = childTable();
    const watched = await helperWithChild(table, false);
    await until("the child is up", () => watched.lines.length === 1 && pidOf(watched) !== undefined);
    expect(heldChildren(table)).toEqual([pidOf(watched)]);
    watched.lines[0]!.destroy();
    await until("the child ended by itself", () => exitOf(watched) !== undefined);
    expect([exitOf(watched), heldChildren(table)]).toEqual([{ exit: null }, []]);

    const full = childTable();
    const unheld = Array.from({ length: CHILD_SLOTS }, (_, at) => 0x7fff0000 + at);
    new Int32Array(full).set(unheld);
    const over = await helperWithChild(full, false);
    await until("the child past the slots ended", () => exitOf(over) !== undefined);
    expect([exitOf(over), heldChildren(full)]).toEqual([{ exit: "SIGKILL" }, unheld]);
    new Int32Array(full).fill(0);
  });
});
