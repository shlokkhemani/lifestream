// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { callLine } from '../lib/ask/ask.mjs';
import { openReadCache, peopleGave, readKey } from '../lib/ask/context.mjs';
import { IMAGE_LEFT_OUT, IMAGE_TOKENS, LEFT_OUT, TOO_LITTLE, fitted } from '../lib/ask/reach.mjs';
import { CANCELLED, STOPPED_BY_PERSON } from '../lib/errors.mjs';
import { openWrapper, shownBy } from '../lib/hiding.mjs';
import { read } from '../lib/tools/read.mjs';
import { askOn, createHandler } from '../server.mjs';
import { clockIn } from './fake/clock.mjs';
import { openMemoryConversations } from './fake/conversations.mjs';
import { fakeClaude, fakeCodex, ready } from './programs.mjs';
import { until } from './until.mjs';

/**
 * @param {string} name
 * @returns {any}
 */
const fixture = name => JSON.parse(readFileSync(new URL(`../../packages/home/test/contract/${name}.json`, import.meta.url), 'utf8'));

const minted = () => randomBytes(16).toString('hex');

test('shownBy skips image and non-image base64 data URLs case-insensitively while keeping captions, refusals and echo filtering without mutating', () => {
  const bigBase64 = 'AbCdEfGh12345678+/'.repeat(120_000);
  const photo = {
    what: 'photo',
    ref: 'r6',
    at: '2026-10-04T15:00+01:00',
    title: 'Harbour lantern at dusk',
    image: `DATA:IMAGE/JPEG;base64,${bigBase64}`,
  };
  const refused = {
    what: 'photo',
    ref: 'r7',
    title: 'Missing frame',
    image: 'its picture could not be made',
  };
  const embedded = {
    what: 'record',
    ref: 'r8',
    text: `Before inline DATA:application/pdf;charset=utf-8;base64,${'ZxYwVuTs98765432'.repeat(10_000)} after inline`,
  };
  const words = new Set(shownBy('/v1/read', { what: 'refs', opened: [photo, refused, embedded] }));
  assert.ok(words.has('harbour') && words.has('lantern') && words.has('dusk'));
  assert.ok(words.has('picture') && words.has('made'));
  assert.ok(words.has('before') && words.has('after') && words.has('inline'));
  assert.ok(!words.has('abcdefgh12345678') && !words.has('zxywvuts98765432') && !words.has('base64'));
  assert.ok(words.size < 40, `expected small shown word set, got ${words.size}`);

  const searched = {
    not_searched: ['Rosalind'],
    read_as: { without: ['the'], as: { rosalind: ['rosalynd'] } },
    variants: { rosalind: ['rosalinde'] },
    person: [{ asked: 'Rosalind', name: '[[Person 1]]' }],
    record: { hits: [{ snippet: 'lantern delivered' }] },
  };
  const before = JSON.stringify(searched);
  const searchWords = new Set(shownBy('/v1/search', searched));
  assert.equal(JSON.stringify(searched), before, 'shownBy does not mutate its input');
  assert.ok(searchWords.has('lantern') && searchWords.has('delivered'));
  assert.ok(!searchWords.has('rosalind') && !searchWords.has('rosalynd') && !searchWords.has('rosalinde'));
});

test('openWrapper accumulates 150k unique shown words without overflowing the call stack', async () => {
  const manyWords = Array.from({ length: 150_000 }, (_, at) => `token${at}`).join(' ');
  /** @type {string[]} */
  const collected = [];
  const door = {
    forModel() { return door; },
    async post(/** @type {string} */ path) {
      if (path === '/v1/read') return { what: 'record', ref: 'r1', text: manyWords };
      throw new Error(`unexpected ${path}`);
    },
  };
  const wrapper = openWrapper({ table: 'chat:c1', to: 'anthropic', agent: false, shown: () => [], showed: text => void collected.push(text) });
  await wrapper.run(/** @type {any} */ (read), { ref: 'r1' }, { door: /** @type {any} */ (door) });
  assert.equal(collected.length, 1);
  assert.ok(collected[0]?.includes('token149999'));
});

test('readKey canonicalizes closed past reads and refuses open-ended or timezone-shifted today bounds', () => {
  const today = '2026-11-29';
  const ist = clockIn('Asia/Kolkata', 4);
  assert.equal(readKey({ ref: 'r1' }, today, ist), readKey({ ref: ['r1'] }, today, ist));
  assert.equal(readKey({ ref: ['r2', 'r1'] }, today, ist), readKey({ ref: ['r1', 'r2'] }, today, ist));
  assert.notEqual(readKey({ ref: 'r1' }, today, ist), readKey({ ref: ['r1', 'r2'] }, today, ist));
  assert.notEqual(readKey({ ref: 'r1' }, today, ist), readKey({ ref: 'r1', history: 1 }, today, ist));
  assert.notEqual(readKey({ ref: 'r1' }, today, ist), readKey({ ref: 'r1', detail: 'raw' }, today, ist));

  assert.equal(readKey({ from: '2026-11-20' }, today, ist), readKey({ from: '2026-11-20', to: '2026-11-20' }, today, ist));
  assert.equal(readKey({ chat: 'r7', from: '2026-11-01', to: '2026-11-28', families: ['mail', 'messages'] }, today, ist),
    readKey({ chat: 'r7', from: '2026-11-01', to: '2026-11-28', families: ['messages', 'mail'] }, today, ist));

  assert.equal(readKey({ from: '2026-11-28', to: '2026-11-28T23:00Z' }, today, ist), null, 'UTC timestamp lands on 2026-11-29 04:30 in Asia/Kolkata');
  assert.ok(readKey({ from: '2026-11-28', to: '2026-11-28T18:00Z' }, today, ist) !== null, 'UTC timestamp lands on 2026-11-28 23:30 in Asia/Kolkata');

  assert.equal(readKey({ last: '3h' }, today, ist), null);
  assert.equal(readKey({ chat: 'r7' }, today, ist), null);
  assert.equal(readKey({ chat: 'r7', from: '2026-11-01' }, today, ist), null);
  assert.equal(readKey({ chat: 'r7', from: '2026-11-01', to: today }, today, ist), null);
  assert.equal(readKey({ from: '2026-11-28', to: `${today}T08:00` }, today, ist), null);
  assert.equal(readKey({ from: today }, today, ist), null);
  assert.equal(readKey({ from: '2026-11-20T08:00' }, today, ist), null);
  assert.equal(readKey({ cursor: 'r20' }, today, ist), null);
  assert.equal(readKey({ link: 'https://example.com/a' }, today, ist), null);
  assert.equal(readKey({}, today, ist), null);
});

test('openReadCache allowlists immutable kinds per opened item, rejects pending and mutable reads, and forgets pruned callIds', () => {
  const today = '2026-11-29';
  const utc = clockIn('UTC', 4);
  const cache = openReadCache();

  cache.remember({ from: '2026-11-28' }, today, utc, { text: JSON.stringify({ what: 'lines', span: { from: '2026-11-28T04:00Z', to: '2026-11-29T03:59Z' }, lines: [] }), images: [], pending: true }, ['r1'], 'c-pending');
  assert.equal(cache.hit({ from: '2026-11-28' }, today, utc), null, 'pending days are never cached');

  cache.remember({ ref: ['r1', 'r2'] }, today, utc, { text: JSON.stringify({ what: 'refs', opened: [{ what: 'record', ref: 'r1', day: '2026-11-20' }], unopened: ['r2'] }), images: [] }, ['r1']);
  assert.equal(cache.hit({ ref: ['r1', 'r2'] }, today, utc), null, 'unopened refs are never cached');

  for (const [label, body] of /** @type {const} */ ([
    ['gone', { what: 'gone', ref: 'r9', why: 'erased' }],
    ['row', { what: 'row', ref: 'r10', asked: 'messages', n: 5, columns: ['day'], rows: [] }],
    ['people', { what: 'people', match: { ref: 'r11', name: 'Person A' } }],
    ['place', { what: 'place', ref: 'r12', place: { slug: 'home', name: 'Home' } }],
    ['today line', { what: 'line', ref: 'r13', day: today, rev: '1', lines: [{ text: 'now' }] }],
    ['recent chat around', { what: 'chat', chat: 'r14', around: 'r14', lines: [{ day: today, text: 'hi' }] }],
    ['open live chat', { what: 'chat', chat: 'r15', lines: [{ day: '2026-11-20', text: 'old' }] }],
    ['refs batch with live chat', { what: 'refs', opened: [{ what: 'record', ref: 'r1', day: '2026-11-20' }, { what: 'chat', chat: 'r15', lines: [] }] }],
    ['unmade photo', { what: 'photo', ref: 'r16', day: '2026-11-20', image: 'no: its picture could not be made' }],
  ])) {
    cache.remember({ ref: label }, today, utc, { text: JSON.stringify(body), images: [] }, ['r1']);
    assert.equal(cache.hit({ ref: label }, today, utc), null, `${label} must not be cached`);
  }

  cache.remember({ ref: 'r1' }, today, utc, { text: JSON.stringify({ what: 'record', ref: 'r1', day: '2026-11-20', text: 'receipt', next: 'r12' }), images: [] }, ['r1', 'r2', 'r3'], 'call-r1');
  const hit = cache.hit({ ref: ['r1'] }, today, utc);
  assert.ok(hit !== null);
  assert.match(hit.text, /^Already read in this turn \(handles: r1–r3; next: r12\)\./u);
  assert.deepEqual(hit.gave, ['r1', 'r2', 'r3']);

  cache.remember({ ref: 'r20' }, today, utc, { text: JSON.stringify({ what: 'chat', chat: 'r20', around: 'r20', lines: [{ day: '2026-11-20', text: 'past' }] }), images: [] }, ['r20'], 'call-r20');
  assert.ok(cache.hit({ ref: 'r20' }, today, utc) !== null, 'past chat around is cached');

  cache.forget('call-r1');
  assert.equal(cache.hit({ ref: 'r1' }, today, utc), null, 'forgotten callId clears cache entry');
  assert.ok(cache.hit({ ref: 'r20' }, today, utc) !== null, 'unrelated entries stay cached');
});

/** @param {string} id @param {string} text @param {{ data: string, mimeType: string }[]} [images] */
function toolResult(id, text, images = []) {
  return {
    role: /** @type {const} */ ('toolResult'),
    toolCallId: id,
    toolName: 'read',
    content: [{ type: /** @type {const} */ ('text'), text }, ...images.map(image => ({ type: /** @type {const} */ ('image'), ...image }))],
    isError: false,
    timestamp: 1,
  };
}

/** @param {string} text @param {{ data: string, mimeType: string }[]} [images] */
function userMessage(text, images = []) {
  return {
    role: /** @type {const} */ ('user'),
    content: images.length === 0 ? text : [{ type: /** @type {const} */ ('text'), text }, ...images.map(image => ({ type: /** @type {const} */ ('image'), ...image }))],
    timestamp: 1,
  };
}

/** @param {string} text */
function assistantMessage(text) {
  return {
    role: /** @type {const} */ ('assistant'),
    content: [{ type: /** @type {const} */ ('text'), text }],
    api: /** @type {any} */ ('openai-completions'),
    provider: 'lifestream',
    model: 'test-model',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: /** @type {const} */ ('stop'),
    timestamp: 1,
  };
}

test('fitted strips earlier-turn tool images under budget without mutating input or touching user and current-turn images', () => {
  const jpeg = { data: 'A'.repeat(20_000), mimeType: 'image/jpeg' };
  const system = { role: /** @type {const} */ ('system'), content: 'System prompt.', timestamp: 1 };
  const earlierUser = userMessage('What is in this photo?', [{ data: 'USERPHOTO', mimeType: 'image/jpeg' }]);
  const earlierTool = toolResult('c1', 'photo r6 caption', [jpeg]);
  const earlierAssistant = assistantMessage('That is the lighthouse.');
  const currentUser = userMessage('And look at r7 now', [{ data: 'CURRENTUSER', mimeType: 'image/jpeg' }]);
  const currentTool = toolResult('c2', 'photo r7 caption', [jpeg]);

  /** @type {string[]} */
  const pruned = [];
  const underBudget = fitted([system, earlierUser, earlierTool, earlierAssistant, currentUser, currentTool], 500_000, id => pruned.push(id));
  assert.deepEqual(/** @type {any} */ (underBudget[2]).content, [
    { type: 'text', text: 'photo r6 caption' },
    { type: 'text', text: IMAGE_LEFT_OUT },
  ]);
  assert.deepEqual(pruned, ['c1']);
  assert.equal(earlierTool.content[1]?.type, 'image', 'input message is not mutated');
  assert.equal(/** @type {any} */ (underBudget[1]).content[1]?.type, 'image', 'earlier user photo kept');
  assert.equal(/** @type {any} */ (underBudget[4]).content[1]?.type, 'image', 'current user photo kept');
  assert.equal(/** @type {any} */ (underBudget[5]).content[1]?.type, 'image', 'current tool photo kept');
});

test('fitted estimates image blocks at IMAGE_TOKENS so a large JPEG does not needlessly prune text results', () => {
  const bigJpeg = { data: 'B'.repeat(400_000), mimeType: 'image/jpeg' };
  const system = { role: /** @type {const} */ ('system'), content: 'System prompt.', timestamp: 1 };
  const textNote = 'x'.repeat(2_000);
  const messages = [
    system,
    userMessage('Look at this photo and text'),
    assistantMessage('step 1'),
    toolResult('t1', textNote),
    assistantMessage('step 2'),
    toolResult('t2', 'photo r6', [bigJpeg]),
  ];
  const kept = fitted(messages, IMAGE_TOKENS + 2_000);
  assert.deepEqual(/** @type {any} */ (kept[3]).content, [{ type: 'text', text: textNote }], 'text result survives beside 400KB base64 image');
  assert.equal(/** @type {any} */ (kept[5]).content[1]?.type, 'image');
});

test('fitted prunes oldest in-turn toolResults, reports pruned callIds, preserves the newest toolResult, and throws TOO_LITTLE when minimum exceeds window', () => {
  const system = { role: /** @type {const} */ ('system'), content: 'System prompt.', timestamp: 1 };
  const big = 'x'.repeat(2_000);
  const heavyTurn = [
    system,
    userMessage('Research everything'),
    assistantMessage('step 1'),
    toolResult('t1', big),
    assistantMessage('step 2'),
    toolResult('t2', big),
    assistantMessage('step 3'),
    toolResult('t3', big),
  ];
  /** @type {string[]} */
  const prunedIds = [];
  const pruned = fitted(heavyTurn, 1_100, id => prunedIds.push(id));
  assert.deepEqual(prunedIds, ['t1', 't2']);
  assert.deepEqual(/** @type {any} */ (pruned[3]).content, [{ type: 'text', text: LEFT_OUT }]);
  assert.deepEqual(/** @type {any} */ (pruned[5]).content, [{ type: 'text', text: LEFT_OUT }]);
  assert.deepEqual(/** @type {any} */ (pruned[7]).content, [{ type: 'text', text: big }]);

  assert.throws(() => fitted([system, userMessage('Research'), assistantMessage('step 1'), toolResult('t1', 'y'.repeat(10_000))], 500),
    error => error instanceof RangeError && error.message === TOO_LITTLE);
});

const DOOR_MODEL = 'openrouter:openai/gpt-6-luna';
const CODEX_MODEL = 'codex:gpt-6.1-terra';
const CLAUDE_MODEL = 'claude:claude-opus-5-5';

const MODELS = {
  connections: [
    { id: 'openrouter', kind: 'key', name: 'OpenRouter', line: null },
    { id: 'codex', kind: 'plan', name: 'ChatGPT', line: null },
    { id: 'claude', kind: 'plan', name: 'Claude', line: null },
  ],
  uses: {
    chat: {
      value: DOOR_MODEL,
      thinking: 'medium',
      fits: [DOOR_MODEL, CODEX_MODEL, CLAUDE_MODEL],
      menu: {
        default: null,
        rows: [
          { value: DOOR_MODEL, name: 'GPT-6 Luna', account: null, chosen: true },
          { value: CODEX_MODEL, name: 'GPT-6.1 Terra', account: null, chosen: false },
          { value: CLAUDE_MODEL, name: 'Opus', account: null, chosen: false },
        ],
        local: null,
        more: { words: 'More', use: 'chat', work: null },
        off: null,
      },
    },
  },
  models: {
    [DOOR_MODEL]: { id: DOOR_MODEL, connection: 'openrouter', model: 'openai/gpt-6-luna', name: 'GPT-6 Luna', input: ['text', 'image'], tools: true, thinking: ['low', 'medium', 'high'], context_tokens: 128_000, chat: 'door', group: 'OpenRouter', leaves: 'OpenRouter', state: 'ready', line: null },
    [CODEX_MODEL]: { id: CODEX_MODEL, connection: 'codex', model: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', input: ['text', 'image'], tools: true, thinking: ['low', 'medium', 'high'], context_tokens: 128_000, chat: 'program', group: 'ChatGPT', leaves: 'OpenAI', state: 'ready', line: null },
    [CLAUDE_MODEL]: { id: CLAUDE_MODEL, connection: 'claude', model: 'opus', name: 'Opus', input: ['text', 'image'], tools: true, thinking: ['low', 'medium', 'high'], context_tokens: 200_000, chat: 'program', group: 'Claude', leaves: 'Anthropic', state: 'ready', line: null },
  },
};

/** @typedef {(body: any, dropped: () => boolean) => { status?: number, body: unknown } | Promise<{ status?: number, body: unknown }>} Route */

/** @param {Record<string, Route>} [overrides] */
async function syntheticDoor(overrides = {}) {
  /** @type {{ method: string, path: string, body: any }[]} */
  const calls = [];
  const citation = fixture('citations').r3;
  /** @type {Record<string, Route>} */
  const routes = {
    'GET /v1/me': () => ({ body: { id: 'reader-pass', kind: null, resource: null, turn: null } }),
    'GET /v1/models': () => ({ body: MODELS }),
    'GET /v1/clock': () => ({ body: { id: 'clock-1', zone: 'UTC', start_hour: 4, runs: [{ day: '2026-01-01', start_ms: Date.parse('2026-01-01T04:00:00Z'), days: 10_000, zone: 'UTC' }] } }),
    'GET /v1/privacy/chat': () => ({ body: { level: 'all', epoch: 1 } }),
    'GET /v1/people': () => ({ body: JSON.parse(readFileSync(new URL('./fake/people-you.json', import.meta.url), 'utf8')) }),
    'POST /v1/hide-details': body => ({ body: { level: 'all', epoch: 1, texts: body.texts.map((/** @type {{ text: string }[]} */ pieces) => pieces.map(piece => piece.text).join('')) } }),
    'POST /v1/restore-details': body => ({
      body: typeof body.text === 'string'
        ? { level: 'all', epoch: 1, text: body.text, marks: [], unknown: [], refs: body.text.includes('[r1]') ? [{ handle: 'r1', ref: citation.ref }] : [], citations: { r1: citation } }
        : { level: 'all', epoch: 1, params: (body.params ?? []).map((/** @type {{ value: string }} */ { value }) => ({ value, marks: [], unknown: [] })) },
    }),
    'POST /v1/count': () => ({ body: fixture('count-catalog') }),
    'POST /v1/read': body => {
      const ref = body.args?.ref;
      if (ref === 'r6') return { body: fixture('read-photo-hidden') };
      if (ref === 'r99') return { status: 404, body: { code: 'NOT_FOUND', message: 'missing ref r99' } };
      if (body.args?.last !== undefined) return { body: fixture('read-brief') };
      if (body.args?.from === '2026-11-28') return { body: { ...fixture('read-brief'), span: { from: '2026-11-28T04:00Z', to: '2026-11-29T03:59Z' }, pending: [{ day: '2026-11-28', why: 'indexing' }] } };
      return { body: { ...fixture('read-record'), ref: 'r1' } };
    },
    ...overrides,
  };
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const path = String(request.url).split('?')[0]?.replace(/^\/v1\/privacy\/chat\/.*$/u, '/v1/privacy/chat') ?? '';
    const body = raw === '' ? {} : JSON.parse(raw);
    calls.push({ method: String(request.method), path, body });
    const handler = routes[`${request.method} ${path}`];
    if (handler === undefined) return void response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'NO_ROUTE', message: `no ${path}` }));
    let dropped = false;
    response.once('close', () => { dropped = !response.writableFinished; });
    const out = await handler(body, () => dropped);
    if (dropped) return;
    response.writeHead(out.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(out.body));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  return {
    calls,
    url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(() => done(undefined)); }),
  };
}

/** @param {string} at @param {Record<string, unknown>} body */
async function postAsk(at, body) {
  const response = await fetch(`${at}/ask`, {
    method: 'POST',
    headers: { authorization: 'Bearer reader-pass', 'content-type': 'application/json' },
    body: JSON.stringify({ submission: minted(), ...body }),
  });
  return (await response.text()).split('\n').filter(line => line !== '').map(line => JSON.parse(line));
}

test('Pi ask deduplicates same-turn repeat reads, skips last/failed/pending/codemode calls, forgets pruned reads, resets each turn, and logs peak_context', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1', reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const door = await syntheticDoor();
  const machine = mkdtempSync(join(tmpdir(), 'lifestream-context-pi-'));
  /** @type {any[]} */
  const traces = [];
  /** @type {Record<string, unknown>[]} */
  const logs = [];
  /** @type {import('../lib/ask/reach.mjs').OnPruned | undefined} */
  let prune;
  const handler = createHandler({
    door: door.url,
    ask: {
      reach: (_row, onPruned) => {
        prune = onPruned;
        return { models, model: { provider: faux.getModel().provider, modelId: faux.getModel().id } };
      },
      machine,
      now: () => Date.parse('2026-11-29T12:00:00Z'),
      conversations: openMemoryConversations(),
      titles: false,
      trace: each => void traces.push(each),
    },
    log: line => void logs.push(line),
  });
  const server = createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  const at = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  try {
    /** @type {any[]} */
    const toolReplies = [];
    const firstR1 = fauxToolCall('read', { ref: 'r1' });
    const repeatR1 = fauxToolCall('read', { ref: 'r1' });
    const repeatR6 = fauxToolCall('read', { ref: 'r6' });
    const scriptCall = fauxToolCall('codemode', {
      code: 'const a = await tools.read({ ref: "r1" }); const b = await tools.read({ ref: "r1" }); return JSON.parse(a).what + ":" + JSON.parse(b).what;',
    });
    faux.setResponses([
      fauxAssistantMessage([
        firstR1,
        fauxToolCall('read', { ref: 'r6' }),
        fauxToolCall('read', { last: '3h' }),
        fauxToolCall('read', { ref: 'r99' }),
        fauxToolCall('read', { from: '2026-11-28' }),
      ], { stopReason: 'toolUse' }),
      fauxAssistantMessage([
        repeatR1,
        repeatR6,
        fauxToolCall('read', { last: '3h' }),
        fauxToolCall('read', { ref: 'r99' }),
        fauxToolCall('read', { from: '2026-11-28' }),
        scriptCall,
      ], { stopReason: 'toolUse' }),
      context => {
        toolReplies.push(...context.messages.filter(m => m.role === 'toolResult'));
        prune?.(firstR1.id);
        return fauxAssistantMessage([fauxToolCall('read', { ref: 'r1' })], { stopReason: 'toolUse' });
      },
      fauxAssistantMessage('First answer [r1].'),
      fauxAssistantMessage([fauxToolCall('read', { ref: 'r1' }), fauxToolCall('read', { ref: 'r6' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('Second answer [r1].'),
    ]);

    const first = await postAsk(at, { question: 'Check r1 and r6.' });
    const chat = first[0]?.chat;
    assert.equal(first.find(event => event.type === 'done')?.message.end, 'done');

    const readCalls = () => door.calls.filter(call => call.path === '/v1/read').map(call => call.body.args);
    assert.equal(readCalls().filter(args => args.ref === 'r1').length, 4, 'r1 hits door on first read, twice inside codemode script, and once after onPruned');
    assert.equal(readCalls().filter(args => args.ref === 'r6').length, 1, 'photo r6 hit door once in turn 1');
    assert.equal(readCalls().filter(args => args.last === '3h').length, 2, 'live last read never deduped');
    assert.equal(readCalls().filter(args => args.ref === 'r99').length, 2, 'failed read never deduped');
    assert.equal(readCalls().filter(args => args.from === '2026-11-28').length, 2, 'pending day read never deduped');

    const secondR1 = toolReplies.find(reply => reply.toolCallId === repeatR1.id);
    const secondR6 = toolReplies.find(reply => reply.toolCallId === repeatR6.id);
    const scriptReply = toolReplies.find(reply => reply.toolCallId === scriptCall.id);
    assert.match(secondR1?.content[0]?.text ?? '', /^Already read in this turn/u);
    assert.match(secondR6?.content[0]?.text ?? '', /^Already read in this turn/u);
    assert.equal(secondR6?.content.some((/** @type {any} */ part) => part.type === 'image'), false);
    const scriptText = (scriptReply?.content ?? []).map((/** @type {any} */ part) => part.text ?? '').join('');
    assert.match(scriptText, /record:record/u, 'codemode script receives real JSON on every read');

    const firstTrace = traces[0];
    assert.ok(firstTrace.tokens.peak_context > 0 && firstTrace.tokens.last_context > 0);
    assert.ok(firstTrace.tokens.peak_context >= firstTrace.tokens.last_context);
    assert.ok(firstTrace.tokens.peak_context < firstTrace.tokens.input + firstTrace.tokens.cache_read);
    assert.deepEqual(logs.find(line => line.ask === 'done')?.tokens, firstTrace.tokens);

    const beforeTurn2 = door.calls.length;
    const second = await postAsk(at, { question: 'I synced my phone, check r1 and r6 again.', chat });
    assert.equal(second.find(event => event.type === 'done')?.message.end, 'done');
    const turn2Reads = door.calls.slice(beforeTurn2).filter(call => call.path === '/v1/read').map(call => call.body.args);
    assert.equal(turn2Reads.filter(args => args.ref === 'r1').length, 1, 'new turn starts with fresh read cache');
    assert.equal(turn2Reads.filter(args => args.ref === 'r6').length, 1, 'photo r6 re-reads cleanly on new turn');
  } finally {
    await handler.close?.(5_000);
    server.closeAllConnections();
    await new Promise(done => server.close(() => done(undefined)));
    await door.close();
    rmSync(machine, { recursive: true, force: true });
  }
});

test('Pi ask: a failed call is its own answer, its sibling in the round answers, and a script\'s call cancelled by its ended script never says the person stopped', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1', reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  /** @param {string} ref */
  const asked = ref => door.calls.some(call => call.path === '/v1/read' && call.body.args?.ref === ref);
  const door = await syntheticDoor({
    'POST /v1/read': async (body, dropped) => {
      const ref = body.args?.ref;
      if (ref === 'r99') return { status: 404, body: { code: 'NOT_FOUND', message: 'missing ref r99' } };
      if (ref === 'r97') {
        await until('the script\'s second read reached the door', () => asked('r98'));
        return { status: 404, body: { code: 'NOT_FOUND', message: 'missing ref r97' } };
      }
      if (ref === 'r98') {
        await until('the ended script dropped its read of r98', dropped);
        return { body: {} };
      }
      return { body: { ...fixture('read-record'), ref } };
    },
  });
  const machine = mkdtempSync(join(tmpdir(), 'lifestream-context-siblings-'));
  /** @type {any[]} */
  const traces = [];
  const handler = createHandler({
    door: door.url,
    ask: {
      reach: () => ({ models, model: { provider: faux.getModel().provider, modelId: faux.getModel().id } }),
      machine,
      now: () => Date.parse('2026-11-29T12:00:00Z'),
      conversations: openMemoryConversations(),
      titles: false,
      trace: each => void traces.push(each),
    },
    log: () => undefined,
  });
  const server = createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  const at = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  try {
    /** @type {any[]} */
    const toolReplies = [];
    const failing = fauxToolCall('read', { ref: 'r99' });
    const sibling = fauxToolCall('read', { ref: 'r1' });
    faux.setResponses([
      fauxAssistantMessage([failing, sibling], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('codemode', {
        code: 'const [missing, held] = await Promise.all([tools.read({ ref: "r97" }), tools.read({ ref: "r98" })]); return missing + held;',
      })], { stopReason: 'toolUse' }),
      context => {
        toolReplies.push(...context.messages.filter(message => message.role === 'toolResult'));
        return fauxAssistantMessage('Answered [r1].');
      },
    ]);

    const events = await postAsk(at, { question: 'Read r99 and r1.' });
    assert.equal(events.find(event => event.type === 'done')?.message.end, 'done');

    const failed = toolReplies.find(reply => reply.toolCallId === failing.id);
    const answered = toolReplies.find(reply => reply.toolCallId === sibling.id);
    assert.equal(failed?.isError, true, 'the failed call answers with its own error');
    assert.match(failed?.content[0]?.text ?? '', /r99/u);
    assert.equal(answered?.isError, false, 'the sibling of a failed call is answered, not stopped');
    assert.notEqual(answered?.content[0]?.text, STOPPED_BY_PERSON);

    const calls = /** @type {{ args: { ref?: string }, error?: string, answer?: string }[]} */ (traces[0]?.calls ?? []);
    assert.deepEqual(calls.map(call => `${call.args.ref} ${call.error === undefined ? 'answered' : 'failed'}`).sort(), ['r1 answered', 'r97 failed', 'r98 failed', 'r99 failed']);
    assert.equal(calls.find(call => call.args.ref === 'r98')?.error, CANCELLED, 'the call its ended script cancelled says so');
    assert.ok(calls.every(call => call.error !== STOPPED_BY_PERSON && call.answer !== STOPPED_BY_PERSON), 'nobody stopped this answer');
  } finally {
    await handler.close?.(5_000);
    server.closeAllConnections();
    await new Promise(done => server.close(() => done(undefined)));
    await door.close();
    rmSync(machine, { recursive: true, force: true });
  }
});

test('Codex deduplicates direct repeat reads, never deduplicates exec script calls, and reports peak_context without double-counting cached tokens', async () => {
  const door = await syntheticDoor();
  const machine = mkdtempSync(join(tmpdir(), 'lifestream-context-codex-'));
  await ready(machine, 'codex');
  mkdirSync(join(machine, 'codex', 'fake'), { recursive: true });
  writeFileSync(join(machine, 'codex', 'fake', 'auth.json'), JSON.stringify({ email: 'person-a@example.com', plan: 'plus' }));
  const codex = fakeCodex(machine);
  /** @type {any[]} */
  const traces = [];
  /** @type {Record<string, unknown>[]} */
  const logs = [];
  const ask = {
    ...askOn(machine, { door: door.url, now: () => Date.parse('2026-11-29T12:00:00Z'), log: line => void logs.push(line) }),
    conversations: openMemoryConversations(),
    titles: false,
    trace: (/** @type {unknown} */ each) => void traces.push(each),
  };
  const handler = createHandler({ door: door.url, ask, log: line => void logs.push(line) });
  const server = createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  const at = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  try {
    await codex.script([[
      { call: { tool: 'read', args: { ref: 'r1' } } },
      { usage: { totalTokens: 4100, inputTokens: 4000, cachedInputTokens: 3000, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 20 } },
      { call: { tool: 'read', args: { ref: 'r1' } } },
      { script: [{ tool: 'read', args: { ref: 'r1' } }, { tool: 'read', args: { ref: 'r1' } }] },
      { usage: { totalTokens: 6650, inputTokens: 6500, cachedInputTokens: 5000, cacheWriteInputTokens: 0, outputTokens: 150, reasoningOutputTokens: 30 } },
      { say: 'Codex done [r1].' },
    ]]);
    const events = await postAsk(at, { question: 'Ask Codex.', model: CODEX_MODEL });
    assert.equal(events.find(event => event.type === 'done')?.message.end, 'done');
    assert.equal(door.calls.filter(call => call.path === '/v1/read').length, 3, '1 direct read + 2 exec script reads hit door; direct repeat skipped');
    const seen = (await codex.seen()).filter(line => line.answered !== undefined);
    const execAnswers = seen.filter(line => String(line.answered).startsWith('exec-'));
    assert.equal(execAnswers.length, 2);
    for (const answer of execAnswers) assert.equal(JSON.parse(answer.result.contentItems[0].text).what, 'record');
    assert.deepEqual(traces[0]?.tokens, { input: 10_500, output: 250, cache_read: 8_000, peak_context: 6_500, last_context: 6_500 });
    assert.deepEqual(logs.find(line => line.ask === 'done')?.tokens, traces[0]?.tokens);
  } finally {
    await handler.close?.(5_000);
    server.closeAllConnections();
    await new Promise(done => server.close(() => done(undefined)));
    await door.close();
    rmSync(machine, { recursive: true, force: true });
  }
});

test('Claude Code tracks per-call peak_context from message_start, falls back to result only on single-turn replies, and zeroes multi-turn result-only fallback', async () => {
  const door = await syntheticDoor();
  const machine = mkdtempSync(join(tmpdir(), 'lifestream-context-claude-'));
  await ready(machine, 'claude');
  mkdirSync(join(machine, 'claude', 'fake'), { recursive: true });
  const claude = fakeClaude(machine);
  await claude.signIn();
  /** @type {any[]} */
  const traces = [];
  /** @type {Record<string, unknown>[]} */
  const logs = [];
  const ask = {
    ...askOn(machine, { door: door.url, now: () => Date.parse('2026-11-29T12:00:00Z'), log: line => void logs.push(line) }),
    conversations: openMemoryConversations(),
    titles: false,
    trace: (/** @type {unknown} */ each) => void traces.push(each),
  };
  const handler = createHandler({ door: door.url, ask, log: line => void logs.push(line) });
  const server = createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  const at = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  try {
    await claude.script([
      [
        { call: { tool: 'read', args: { ref: 'r1' } }, usage: { input_tokens: 100, cache_read_input_tokens: 4_000, cache_creation_input_tokens: 900 } },
        { say: 'Claude streamed.', usage: { input_tokens: 50, cache_read_input_tokens: 5_000, cache_creation_input_tokens: 1_500 } },
        { resultUsage: { input_tokens: 150, output_tokens: 300, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 2_400 } },
      ],
      [
        { say: 'Claude single-turn fallback.' },
        { resultUsage: { input_tokens: 400, output_tokens: 100, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 500 } },
      ],
      [
        { call: { tool: 'read', args: { ref: 'r1' } } },
        { say: 'Claude multi-turn without message_start usage.' },
        { resultUsage: { input_tokens: 900, output_tokens: 200, cache_read_input_tokens: 8_000, cache_creation_input_tokens: 1_000 }, numTurns: 2 },
      ],
    ]);
    const first = await postAsk(at, { question: 'Streamed.', model: CLAUDE_MODEL });
    const chat = first[0]?.chat;
    assert.equal(first.find(event => event.type === 'done')?.message.end, 'done');
    assert.deepEqual(traces[0]?.tokens, { input: 150, output: 300, cache_read: 9_000, peak_context: 6_550, last_context: 6_550 });

    const second = await postAsk(at, { question: 'Single-turn fallback.', model: CLAUDE_MODEL, chat });
    assert.equal(second.find(event => event.type === 'done')?.message.end, 'done');
    assert.deepEqual(traces[1]?.tokens, { input: 400, output: 100, cache_read: 2_000, peak_context: 2_900, last_context: 2_900 });

    const third = await postAsk(at, { question: 'Multi-turn fallback.', model: CLAUDE_MODEL, chat });
    assert.equal(third.find(event => event.type === 'done')?.message.end, 'done');
    assert.deepEqual(traces[2]?.tokens, { input: 900, output: 200, cache_read: 8_000, peak_context: 0, last_context: 0 });
    assert.deepEqual(logs.filter(line => line.ask === 'done').map(line => line.tokens), traces.map(each => each.tokens));
  } finally {
    await handler.close?.(5_000);
    server.closeAllConnections();
    await new Promise(done => server.close(() => done(undefined)));
    await door.close();
    rmSync(machine, { recursive: true, force: true });
  }
});

test('peopleGave labels person, chat, same, group, you, business and elsewhere handles cleanly and bounds long lists', () => {
  assert.equal(peopleGave(JSON.stringify(fixture('people-hidden'))), 'r1 (person; chat r4; same r3), r2 (person; chat r5)');
  assert.equal(peopleGave(JSON.stringify({
    matches: [
      { ref: 'r1', kind: 'person', the_user: true, chats: [{ chat: 'r4' }, { chat: 'r5' }] },
      { ref: 'r2', kind: 'group', chats: [{ chat: 'r2' }] },
      { ref: 'r3', kind: 'business' },
    ],
    elsewhere: [
      { as: 'place', ref: 'r6' },
      { as: 'chat', ref: 'r2' },
    ],
  })), 'r1 (you; chats r4–r5), r2 (group), r3 (business), r6 (place)');
  assert.equal(peopleGave(JSON.stringify({ matches: [], elsewhere: [] })), undefined);
  assert.equal(peopleGave('not json'), undefined);
  const many = Array.from({ length: 10 }, (_, at) => ({ ref: `r${at + 1}`, kind: 'person' }));
  assert.equal(peopleGave(JSON.stringify({ matches: many })),
    'r1 (person), r2 (person), r3 (person), r4 (person), r5 (person), r6 (person), r7 (person), r8 (person), 2 more');
  assert.equal(callLine({
    name: 'search_people', words: 'Looked up Person A', failed: '', ms: 5,
    called: 'search_people {name: "[[Person 1]]"}', gave: ['r1', 'r4'], labeled: 'r1 (person; chat r4)',
  }), 'search_people {name: "[[Person 1]]"} → r1 (person; chat r4)');
});

test('threshold reset keeps warm Codex sessions at or below resetTokens, drops and rebuilds above it, labels search_people steps, and isolates per-message hiding on rebuild', async () => {
  const hideBatches = /** @type {any[]} */ ([]);
  const door = await syntheticDoor({
    'POST /v1/people/search': () => ({ body: fixture('people-hidden') }),
    'POST /v1/hide-details': body => {
      hideBatches.push(body.texts);
      const flat = body.texts.map((/** @type {{ text: string }[]} */ pieces) => pieces.map(piece => piece.text).join(''));
      const hasFull = flat.some((/** @type {string} */ text) => text.includes('Ada Example'));
      return {
        body: {
          level: 'all',
          epoch: 1,
          texts: flat.map((/** @type {string} */ text) => text
            .replaceAll('Ada Example', '[[Person 5]]')
            .replaceAll(/\bAda\b/gu, hasFull ? '[[Person 5]]' : '[[Person 1]]')),
        },
      };
    },
    'POST /v1/restore-details': body => {
      if (typeof body.text === 'string') {
        const text = body.text.replaceAll('[[Person 5]]', 'Ada Example').replaceAll('[[Person 1]]', 'Ada');
        const at = text.indexOf('Ada Example');
        const marks = at === -1 ? [] : [{ start: at, end: at + 'Ada Example'.length, type: 'person', who: 'p-example', shown: 'Ada Example', placeholder: '[[Person 5]]' }];
        return { body: { level: 'all', epoch: 1, text, marks, unknown: [], refs: [] } };
      }
      return {
        body: {
          level: 'all',
          epoch: 1,
          params: (body.params ?? []).map((/** @type {{ value: string }} */ { value }) => ({
            value: value.replaceAll('[[Person 5]]', 'Ada Example').replaceAll('[[Person 1]]', 'Ada'),
            marks: [],
            unknown: [],
          })),
        },
      };
    },
  });
  const machine = mkdtempSync(join(tmpdir(), 'lifestream-context-reset-'));
  await ready(machine, 'codex');
  mkdirSync(join(machine, 'codex', 'fake'), { recursive: true });
  writeFileSync(join(machine, 'codex', 'fake', 'auth.json'), JSON.stringify({ email: 'person-a@example.com', plan: 'plus' }));
  const codex = fakeCodex(machine);
  /** @type {Record<string, unknown>[]} */
  const logs = [];
  const ask = {
    ...askOn(machine, { door: door.url, now: () => Date.parse('2026-11-29T12:00:00Z'), log: line => void logs.push(line) }),
    resetTokens: 10_000,
    conversations: openMemoryConversations(),
    titles: false,
  };
  const handler = createHandler({ door: door.url, ask, log: line => void logs.push(line) });
  const server = createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  const at = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  try {
    await codex.script([
      [
        { call: { tool: 'search_people', args: { name: '[[Person 1]]' } } },
        { usage: { totalTokens: 6100, inputTokens: 6000, cachedInputTokens: 2000, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 20 } },
        { say: 'Found [[Person 5]].' },
      ],
      [
        { usage: { totalTokens: 12100, inputTokens: 12000, cachedInputTokens: 9000, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 20 } },
        { say: '[[Person 5]] met on Tuesday.' },
      ],
      [
        { usage: { totalTokens: 3100, inputTokens: 3000, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 20 } },
        { say: 'Checked [[Person 1]].' },
      ],
    ]);

    const first = await postAsk(at, { question: 'What did Ada say?', model: CODEX_MODEL });
    const chat = first[0]?.chat;
    assert.equal(first.find(event => event.type === 'done')?.message.end, 'done');
    assert.equal((await codex.asked('thread/start')).length, 1);

    const second = await postAsk(at, { question: 'Tell me about Ada Example.', model: CODEX_MODEL, chat });
    assert.equal(second.find(event => event.type === 'done')?.message.end, 'done');
    assert.equal((await codex.asked('thread/start')).length, 1, 'last_context 6000 <= 10000 stays warm');
    assert.equal((await codex.asked('thread/inject_items')).length, 0);

    const batchesBeforeThird = hideBatches.length;
    const third = await postAsk(at, { question: 'Is there another Ada?', model: CODEX_MODEL, chat });
    assert.equal(third.find(event => event.type === 'done')?.message.end, 'done');
    assert.equal((await codex.asked('thread/start')).length, 2, 'last_context 12000 > 10000 drops and rebuilds');

    const injected = await codex.asked('thread/inject_items');
    assert.equal(injected.length, 1);
    const items = injected[0].items.map((/** @type {any} */ item) => [item.role, item.content[0].text]);
    assert.match(items[0][1], /What did \[\[Person 1\]\] say\?$/u, 'earlier user bare name is not aliased to Ada Example');
    assert.match(items[1][1], /^Found \[\[Person 5\]\]\.\n\n\[Steps of this answer:\nsearch_people \{name: "\[\[Person 1\]\]"\} → r1 \(person; chat r4; same r3\), r2 \(person; chat r5\)\]$/u);
    assert.match(items[2][1], /Tell me about \[\[Person 5\]\]\.$/u);
    assert.equal(items[3][1], '[[Person 5]] met on Tuesday.');

    const turns = await codex.asked('turn/start');
    assert.match(turns[2].input[0].text, /Is there another \[\[Person 1\]\]\?$/u, 'current turn bare name stays [[Person 1]] rather than hijacked to [[Person 5]]');

    const rebuildBatches = hideBatches.slice(batchesBeforeThird);
    assert.ok(rebuildBatches.length >= 5, 'each earlier message, its steps, and the current turn hide in separate calls');
    assert.deepEqual(logs.filter(line => line.ask === 'done').map(line => line.session), ['new', 'warm', 'rebuilt']);
  } finally {
    await handler.close?.(5_000);
    server.closeAllConnections();
    await new Promise(done => server.close(() => done(undefined)));
    await door.close();
    rmSync(machine, { recursive: true, force: true });
  }
});
