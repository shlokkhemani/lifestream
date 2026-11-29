// @ts-check
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

/**
 * @typedef {{ delta: string } | { message: true } | { call: { name: string, args?: unknown } } | { usage: { input: number, output: number, cache_read: number } }
 *   | { hold: true } | { fail: { error: 'login' | 'model', reason: string, detail: string, subscription?: string, until_ms?: number } } | { exit: number }} Step
 * @typedef {{ key: string, way: string, turn: { turn_id: string, stop: () => void, over: Promise<void> } | null }} Live
 * @typedef {{ turns?: Step[][], title?: string | null, login?: unknown, links?: Record<string, { type: string, title: string | null, text: string } | { error: string }> }} Script
 */

const [scriptPath, heardPath] = process.argv.slice(2);
if (scriptPath === undefined) {
  process.stderr.write('the fake runner reads its script: node fake.mjs <script.json> [<heard.jsonl>]\n');
  process.exit(2);
}

/** @returns {Script} */
const script = () => JSON.parse(readFileSync(scriptPath, 'utf8'));

/** @param {Record<string, unknown>} message */
const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);

const SUBSCRIPTION_OF = /** @type {Record<string, string | null>} */ ({ door: null, codex: 'chatgpt', claude: 'claude' });
/** @type {Map<string, Live>} */
const sessions = new Map();
/** @type {Map<string, { stop: () => void, results: Map<string, (result: unknown) => void> }>} */
const running = new Map();
let turnsRun = 0;
let calls = 0;

/**
 * @param {string} turn_id
 * @param {Record<string, unknown>} event
 */
const told = (turn_id, event) => send({ type: 'turn_event', turn_id, ...event });

/**
 * @param {string} chat
 * @param {Live} live
 * @param {string} why
 * @param {unknown} [req_id]
 */
async function drop(chat, live, why, req_id) {
  if (sessions.get(chat) !== live) return;
  sessions.delete(chat);
  send({ type: 'evicted', chat, why, ...(req_id === undefined ? {} : { req_id }) });
  if (live.turn !== null) {
    live.turn.stop();
    await live.turn.over;
  }
}

/**
 * @param {string} turn_id
 * @param {Step[]} steps
 * @param {Promise<unknown>} stopped
 * @param {Map<string, (result: unknown) => void>} results
 * @param {unknown} model
 * @returns {Promise<Record<string, unknown>>}
 */
async function played(turn_id, steps, stopped, results, model) {
  let tokens = { input: 0, output: 0, cache_read: 0 };
  for (const step of steps) {
    if ('exit' in step) process.exit(step.exit);
    if ('message' in step) told(turn_id, { kind: 'message' });
    if ('delta' in step) told(turn_id, { kind: 'delta', text: step.delta });
    if ('usage' in step) {
      tokens = step.usage;
      told(turn_id, { kind: 'usage', tokens });
    }
    if ('fail' in step) return { kind: 'failed', tokens, ...step.fail };
    if ('hold' in step && await stopped === 'stopped') return { kind: 'done', end: 'stopped', tokens };
    if ('call' in step) {
      const call_id = String(++calls);
      const answered = new Promise(done => results.set(call_id, done));
      send({ type: 'tool_call', turn_id, call_id, name: step.call.name, args: step.call.args ?? {} });
      if (await Promise.race([answered.then(() => 'answered'), stopped]) === 'stopped') return { kind: 'done', end: 'stopped', tokens };
    }
  }
  return { kind: 'done', end: 'done', model: model ?? null, tokens };
}

/** @param {Record<string, any>} message */
async function runTurn(message) {
  const { turn_id, chat } = message;
  const key = JSON.stringify([message.way, message.session_key]);
  const live = sessions.get(chat);
  if (live?.turn != null) return told(turn_id, { kind: 'failed', error: 'model', reason: 'answering', detail: `turn ${live.turn.turn_id} is still running in this chat`, tokens: { input: 0, output: 0, cache_read: 0 } });
  const warm = live?.key === key;
  if (!warm) {
    if (live !== undefined) void drop(chat, live, 'replaced');
    if (!Array.isArray(message.history)) return send({ type: 'need_history', turn_id });
  }
  /** @type {Live} */
  const held = warm ? /** @type {Live} */ (live) : { key, way: message.way, turn: null };
  sessions.set(chat, held);
  const steps = script().turns?.[turnsRun++] ?? [{ delta: 'Nothing scripted.' }];
  /** @type {() => void} */
  let stop = () => undefined;
  const stopped = new Promise(done => { stop = () => done('stopped'); });
  /** @type {() => void} */
  let finished = () => undefined;
  held.turn = { turn_id, stop, over: new Promise(done => { finished = done; }) };
  /** @type {Map<string, (result: unknown) => void>} */
  const results = new Map();
  running.set(turn_id, { stop, results });
  told(turn_id, { kind: 'started', reused: warm });
  const end = await played(turn_id, steps, stopped, results, message.model_spec?.model);
  running.delete(turn_id);
  held.turn = null;
  finished();
  told(turn_id, end);
  if (end.kind !== 'done' || end.end !== 'done') void drop(chat, held, 'ended');
}

/** @param {Record<string, any>} message */
function heard(message) {
  if (heardPath !== undefined) appendFileSync(heardPath, `${JSON.stringify(message)}\n`);
  switch (message.type) {
    case 'run_turn': return void runTurn(message);
    case 'tool_result': return void running.get(message.turn_id)?.results.get(String(message.call_id))?.(message);
    case 'stop_turn': return void running.get(message.turn_id)?.stop();
    case 'evict': return void evict(message);
    case 'title': return send({ type: 'title_result', req_id: message.req_id, title: script().title ?? null });
    case 'login': return send({ type: 'login_result', req_id: message.req_id, state: script().login ?? null });
    case 'fetch_link': {
      const found = script().links?.[message.url];
      if (found === undefined) return send({ type: 'link_result', req_id: message.req_id, error: `fetch never opens ${message.url} here.` });
      return send({ type: 'link_result', req_id: message.req_id, ...('error' in found ? found : { opened: { url: message.url, ...found } }) });
    }
    default: return send({ type: 'refused', of: message.type ?? null, error: `no message ${message.type}` });
  }
}

/** @param {Record<string, any>} message */
async function evict(message) {
  const all = message.chat === undefined && message.subscription === undefined;
  const gone = [...sessions].filter(([chat, live]) => all || chat === message.chat || (message.subscription !== undefined && SUBSCRIPTION_OF[live.way] === message.subscription));
  await Promise.all(gone.map(([chat, live]) => drop(chat, live, 'asked', message.req_id)));
  send({ type: 'evict_result', ...(message.req_id === undefined ? {} : { req_id: message.req_id }), chats: gone.map(([chat]) => chat) });
}

createInterface({ input: process.stdin }).on('line', line => {
  if (line.trim() !== '') heard(JSON.parse(line));
}).on('close', () => process.exit(0));
send({ type: 'ready', pid: process.pid });
