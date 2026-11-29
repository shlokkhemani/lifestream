// @ts-check
import { createInterface } from 'node:readline';
import { openWorker } from './lib/worker.mjs';
import { machineDir } from './lib/programs.mjs';

/** @param {Record<string, unknown>} line */
const log = line => process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);

/** @param {Record<string, unknown>} message */
const send = message => {
  if (process.stdout.writable) process.stdout.write(`${JSON.stringify(message)}\n`);
};

const worker = openWorker({ machine: machineDir(), send, log });

let leaving = false;
const leave = async () => {
  if (leaving) return;
  leaving = true;
  await worker.close().catch(error => log({ runner: 'close failed', why: error instanceof Error ? error.message : String(error) }));
  process.exit(0);
};

createInterface({ input: process.stdin }).on('line', line => {
  if (line.trim() === '') return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log({ runner: 'unread line', bytes: line.length });
    return;
  }
  worker.heard(message);
}).on('close', () => void leave());
process.once('SIGTERM', () => void leave());
process.stdout.on('error', () => void leave());
send({ type: 'ready', pid: process.pid });
