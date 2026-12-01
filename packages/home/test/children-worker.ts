import { spawn } from "node:child_process";
import { parentPort, workerData } from "node:worker_threads";
import { holdChildren } from "../children.js";

export type ChildSaid = { pid: number } | { exit: NodeJS.Signals | null };

const { table, socket, block } = workerData as { table: SharedArrayBuffer; socket: string; block: boolean };
const say = (said: ChildSaid) => parentPort!.postMessage(said);
const program = `const line = require("node:net").connect(${JSON.stringify(socket)}); line.on("close", () => process.exit(0)); line.on("error", () => process.exit(0));`;

holdChildren(table);
const child = spawn(process.execPath, ["-e", program], { stdio: "ignore" });
child.once("spawn", () => {
  child.once("exit", (_code, signal) => say({ exit: signal }));
  say({ pid: child.pid! });
  if (block) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
