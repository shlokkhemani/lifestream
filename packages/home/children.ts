import type { ChildProcess } from "node:child_process";
import { subscribe } from "node:diagnostics_channel";

export const CHILD_SLOTS = 64;

let held: Int32Array | undefined;
let watching = false;

export function childTable(): SharedArrayBuffer {
  return new SharedArrayBuffer(CHILD_SLOTS * Int32Array.BYTES_PER_ELEMENT);
}

export function holdChildren(table: SharedArrayBuffer): void {
  held = new Int32Array(table);
  if (watching) return;
  watching = true;
  subscribe("child_process", (message) => watch((message as { process: ChildProcess }).process));
}

export function heldChildren(table: SharedArrayBuffer): number[] {
  return Array.from(new Int32Array(table)).filter((pid) => pid !== 0);
}

export function endChildren(table: SharedArrayBuffer): number {
  const pids = new Int32Array(table);
  let ended = 0;
  for (let at = 0; at < pids.length; at++) {
    const pid = Atomics.exchange(pids, at, 0);
    if (pid === 0) continue;
    kill(pid);
    ended++;
  }
  return ended;
}

function watch(child: ChildProcess): void {
  child.once("spawn", () => {
    const table = held;
    const pid = child.pid!;
    if (table === undefined || !take(table, pid)) return void child.kill("SIGKILL");
    child.once("exit", () => give(table, pid));
  });
}

function take(table: Int32Array, pid: number): boolean {
  for (let at = 0; at < table.length; at++) if (Atomics.compareExchange(table, at, 0, pid) === 0) return true;
  return false;
}

function give(table: Int32Array, pid: number): void {
  for (let at = 0; at < table.length; at++) if (Atomics.compareExchange(table, at, pid, 0) === pid) return;
}

function kill(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
    }
  }
}
