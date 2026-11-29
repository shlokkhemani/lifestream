// @ts-check
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { until } from './until.mjs';

const FAKES = { codex: fileURLToPath(new URL('./fake/codex.mjs', import.meta.url)), claude: fileURLToPath(new URL('./fake/claude.mjs', import.meta.url)) };
const VERSIONS = { codex: '0.166.0', claude: '2.1.321' };
export const MAIN = fileURLToPath(new URL('../main.mjs', import.meta.url));
export const FAKE_RUNNER = fileURLToPath(new URL('../fake.mjs', import.meta.url));

export const KEY = { model: 'm', thinking: 'medium', level: 'all', receiver: 'receiver-1', epoch: 1, clock_id: 'clock-1', day: '2026-11-29' };

export const SPECS = {
  codex: { id: 'chatgpt:gpt-6-sol', model: 'gpt-6-sol', name: 'GPT-6 Sol', input: ['text'], thinking: ['low', 'medium'], context_tokens: null },
  claude: { id: 'claude:claude-opus-5-5', model: 'opus', name: 'Claude Opus 5.5', input: ['text', 'image'], thinking: ['low', 'medium', 'high'], context_tokens: null },
  door: { id: 'openrouter:fake-model-1', model: 'fake-model-1', name: 'Fake Model 1', input: ['text'], thinking: ['medium'], context_tokens: 64_000 },
};

export const TOOLS = [
  { name: 'search', description: 'Search the record.', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } },
  { name: 'count', description: 'Count what the record holds.', input_schema: { type: 'object', properties: { of: { type: 'string' } }, required: ['of'], additionalProperties: false } },
];

/** @param {'codex' | 'claude'} name */
const launcher = name => `#!/bin/sh\n[ "$1" = --version ] && { echo "${VERSIONS[name]}"; exit 0; }\nexec "${process.execPath}" "${FAKES[name]}" "$@"\n`;

export const machineFor = () => mkdtemp(join(tmpdir(), 'lifestream-chat-runner-'));

/**
 * @param {string} machine
 * @param {'codex' | 'claude'} name
 */
export async function ready(machine, name) {
  const bin = join(machine, 'subscriptions', name, VERSIONS[name], 'bin');
  await mkdir(bin, { recursive: true });
  const binary = join(bin, name);
  await writeFile(binary, launcher(name));
  await chmod(binary, 0o755);
  await writeFile(join(machine, 'subscriptions', name, 'current'), `${VERSIONS[name]}/bin/${name}\n`);
}

/**
 * @param {string} dir
 * @param {string} name
 * @returns {Promise<any[]>}
 */
const linesOf = async (dir, name) => (await readFile(join(dir, name), 'utf8').catch(() => '')).split('\n').filter(line => line !== '').map(line => JSON.parse(line));

/**
 * @param {string} machine
 * @param {'codex' | 'claude'} name
 */
export async function fakeOf(machine, name) {
  const dir = join(machine, name, 'fake');
  await mkdir(dir, { recursive: true });
  return {
    dir,
    seen: () => linesOf(dir, 'seen.jsonl'),
    starts: () => linesOf(dir, 'started.jsonl'),
    /** @param {unknown[][]} turns */
    script: async turns => {
      await writeFile(join(dir, 'turns.json'), JSON.stringify(turns));
      await rm(join(dir, 'turn-n'), { force: true });
    },
    signIn: () => writeFile(join(dir, 'auth.json'), JSON.stringify({ email: 'person-a@example.com', plan: name === 'codex' ? 'plus' : 'max' })),
  };
}

/**
 * @typedef {Record<string, any>} Heard
 * @typedef {(name: string, args: any) => { text: string, error?: boolean }} Answering
 */

/**
 * @param {{ machine: string, program?: string, args?: string[], answer?: Answering }} options
 */
export async function openRunner({ machine, program = MAIN, args = [], answer }) {
  const child = spawn(process.execPath, [program, ...args], { env: { ...process.env, LIFESTREAM_MACHINE_DIR: machine }, stdio: ['pipe', 'pipe', 'pipe'] });
  /** @type {Heard[]} */
  const heard = [];
  let said = '';
  child.stderr.on('data', part => { said = `${said}${part}`.slice(-20_000); });
  /** @type {(message: Record<string, unknown>) => void} */
  const send = message => void child.stdin.write(`${JSON.stringify(message)}\n`);
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    heard.push(message);
    if (message.type === 'tool_call' && answer !== undefined) {
      const { text, error = false } = answer(message.name, message.args);
      send({ type: 'tool_result', turn_id: message.turn_id, call_id: message.call_id, text, images: [], error });
    }
  });
  const exited = new Promise(done => child.once('exit', code => done(code)));
  /**
   * @param {string} what
   * @param {(message: Heard) => boolean} wanted
   * @returns {Promise<Heard>}
   */
  const next = async (what, wanted) => {
    /** @type {Heard | undefined} */
    let found;
    await until(() => `${what}; heard ${JSON.stringify(heard.slice(-6))}; said ${said.slice(-1_500)}`, () => (found = heard.find(wanted)) !== undefined);
    return /** @type {Heard} */ (found);
  };
  await next('the runner is ready', message => message.type === 'ready');
  return {
    heard,
    send,
    next,
    pid: /** @type {number} */ (child.pid),
    said: () => said,
    /** @param {string} turn_id */
    events: turn_id => heard.filter(message => message.type === 'turn_event' && message.turn_id === turn_id),
    /** @param {string} turn_id */
    ended: turn_id => next(`turn ${turn_id} ends`, message => message.type === 'turn_event' && message.turn_id === turn_id && (message.kind === 'done' || message.kind === 'failed')),
    /** @param {string} turn_id */
    text: turn_id => heard.filter(message => message.type === 'turn_event' && message.turn_id === turn_id && message.kind === 'delta').map(message => message.text).join(''),
    async close() {
      child.stdin.end();
      return exited;
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      return exited;
    },
    exited,
  };
}

/**
 * @param {{ turn_id: string, chat: string, way: 'codex' | 'claude' | 'door', question: string, history?: unknown[], key?: Record<string, unknown>, tool_endpoint?: unknown, completions?: unknown }} turn
 */
export function runTurn({ turn_id, chat, way, question, history, key = {}, tool_endpoint, completions }) {
  return {
    type: 'run_turn', turn_id, chat, way, session_key: { ...KEY, model: SPECS[way].id, ...key }, model_spec: SPECS[way],
    system_prompt: 'You answer from the person\'s record.', question: { text: question, images: [] }, tools: TOOLS,
    ...(history === undefined ? {} : { history }), ...(tool_endpoint === undefined ? {} : { tool_endpoint }), ...(completions === undefined ? {} : { completions }),
  };
}

/**
 * @param {{ bearer: string, answer: Answering }} options
 */
export async function toolEndpoint({ bearer, answer }) {
  /** @type {{ name: string, args: unknown, bearer: string | undefined }[]} */
  const called = [];
  const server = createServer((request, response) => {
    /** @type {Buffer[]} */
    const parts = [];
    request.on('data', part => parts.push(part));
    request.on('end', () => {
      if (request.headers.authorization !== `Bearer ${bearer}`) {
        response.writeHead(401);
        return void response.end();
      }
      const message = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (message.id === undefined) {
        response.writeHead(202);
        return void response.end();
      }
      /** @param {unknown} result */
      const reply = result => {
        response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fake-tools-session' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
      };
      if (message.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'lifestream', version: '1' } });
      if (message.method === 'tools/list') return reply({ tools: TOOLS.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.input_schema })) });
      if (message.method === 'tools/call') {
        called.push({ name: message.params.name, args: message.params.arguments, bearer: request.headers.authorization });
        const { text, error = false } = answer(message.params.name, message.params.arguments);
        return reply({ content: [{ type: 'text', text }], isError: error });
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `no ${message.method}` } }));
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  return {
    called,
    reach: { url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/mcp`, bearer },
    close: () => new Promise(done => {
      server.closeAllConnections();
      server.close(() => done(undefined));
    }),
  };
}

/** @type {Answering} */
export const answers = (name, args) => name === 'search' ? { text: `Found 2 for ${args?.query}.` } : name === 'count' ? { text: `Counted 7 ${args?.of}.` } : { text: `No tool ${name}.`, error: true };

/** @param {number} pid */
export function running(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
