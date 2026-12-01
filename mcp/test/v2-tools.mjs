// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHandler } from '../server.mjs';
import { spelledOut } from '../lib/ask/ask.mjs';
import { openReadCache, readKey, runsOf } from '../lib/ask/context.mjs';
import { openHandles } from '../lib/ask/handles.mjs';
import { DoorRefusal } from '../lib/errors.mjs';
import { openWrapper } from '../lib/hiding.mjs';
import { INSTRUCTIONS, NOTE_IT, SKILL, SKILL_ROUTE, V1_INSTRUCTIONS, V1_SKILL, V2_CATALOG_BUILDING, V2_TOOLS, openCapabilityCache, probeV2Catalog, toolFor, unfit } from '../lib/tools.mjs';
import { TTL_MS, fetchUrlTool, openUrlCache } from '../lib/tools/fetch_url.mjs';
import { v2CountRaw, v2ReadRaw, v2ResolveRaw, v2SearchRaw } from '../lib/tools/v2.mjs';
import { clockIn } from './fake/clock.mjs';
import { openMemoryConversations } from './fake/conversations.mjs';

const minted = () => randomBytes(16).toString('hex');

const V2_CATALOG_TEXT = [
  '## Lifestream Data Catalog (catalog snapshot 2026-11-29; zone Asia/Kolkata, day starts 04:00)',
  'Families (pass in `families`, sources in `sources`):',
  '- messages (2024-01-01..2026-11-29): whatsapp',
  '- money (2024-01-01..2026-11-29): hdfc',
  '- screen (2026-06-01..2026-11-29): mac-screen (sittings + window episodes; semantic vectors ready)',
  '',
  'Countable Collections (required `collection` in `count`; `+` = summable measure):',
  '- messages: keys [chat, direction=sent|received, product, searchable=yes|no]',
  '- payments: keys [payee, account, direction=debit|credit, channel, currency] | measures: amount+ (currency)',
].join('\n');

const ACCESS_TEXT = 'Your access to this Lifestream:\n1. Everything · all time\n2. nothing hidden\nAsk for more, or drop a line, with `access`.';
const JPEG_B64 = Buffer.from('synthetic-v2-jpeg').toString('base64');

const REMOTE_MODEL = 'openrouter:openai/gpt-6-luna';
const LOCAL_MODEL = 'fake:local-chat';
const MODELS = {
  connections: [
    { id: 'openrouter', kind: 'key', name: 'OpenRouter', line: null },
    { id: 'fake', kind: 'runner', name: 'Local Runner', line: null },
  ],
  uses: {
    chat: {
      value: REMOTE_MODEL,
      thinking: 'medium',
      fits: [REMOTE_MODEL, LOCAL_MODEL],
      menu: {
        default: null,
        rows: [{ value: REMOTE_MODEL, name: 'GPT-6 Luna', account: null, chosen: true }],
        local: { label: 'On this Mac', rows: [{ value: LOCAL_MODEL, name: 'Local Chat', account: null, chosen: false }] },
        more: { words: 'More', use: 'chat', work: null },
        off: null,
      },
    },
  },
  models: {
    [REMOTE_MODEL]: {
      id: REMOTE_MODEL, connection: 'openrouter', model: 'openai/gpt-6-luna', name: 'GPT-6 Luna',
      input: ['text', 'image'], tools: true, thinking: ['low', 'medium', 'high'], context_tokens: 128_000,
      chat: 'door', suggested: ['chat'], group: 'OpenRouter', leaves: 'OpenRouter', state: 'ready', line: null,
    },
    [LOCAL_MODEL]: {
      id: LOCAL_MODEL, connection: 'fake', model: 'local-chat', name: 'Local Chat',
      input: ['text', 'image'], tools: true, thinking: ['medium'], context_tokens: 32_000,
      chat: 'door', suggested: ['chat'], group: 'Local', leaves: null, state: 'ready', line: null,
    },
  },
};

/**
 * @param {Record<string, (req: { url: string, query: URLSearchParams, headers: Record<string, string | string[] | undefined>, body: any, pass: string }) => { status?: number, headers?: Record<string, string>, body: unknown }>} handlers
 */
async function mockDoor(handlers) {
  /** @type {{ method: string, path: string, query: string, headers: Record<string, string | string[] | undefined>, body: any, pass: string }[]} */
  const calls = [];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const parsedUrl = new URL(request.url ?? '/', 'http://door');
    const path = parsedUrl.pathname.replace(/^\/v1\/privacy\/chat\/.*$/u, '/v1/privacy/chat');
    const body = raw === '' ? {} : JSON.parse(raw);
    const pass = String(request.headers.authorization ?? '').replace(/^Bearer /u, '');
    calls.push({ method: String(request.method), path, query: parsedUrl.search, headers: request.headers, body, pass });
    const route = handlers[`${request.method} ${path}`];
    if (route === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, code: 'NO_ROUTE', message: `no ${path}` }));
      return;
    }
    const out = route({ url: parsedUrl.pathname, query: parsedUrl.searchParams, headers: request.headers, body, pass });
    response.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...(out.headers ?? {}) }).end(JSON.stringify(out.body));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  return {
    calls,
    url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(() => done(undefined)); }),
  };
}

/** @param {import('node:http').RequestListener} handler */
async function startServer(handler) {
  const server = createServer(handler);
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  return {
    url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    close: () => new Promise(done => { server.closeAllConnections(); server.close(() => done(undefined)); }),
  };
}

test('1: /mcp on an unhidden agent pass injects /v2/catalog + access, exposes v2 tools, forwards 1:1, returns wire.text + images, retries 503, and surfaces structured v2 errors', async () => {
  let searchTries = 0;
  const door = await mockDoor({
    'GET /v1/me': ({ pass }) => ({ body: { id: pass, kind: 'agent', resource: null, turn: null } }),
    'GET /v1/access': () => ({ body: { text: ACCESS_TEXT } }),
    'GET /v2/catalog': () => ({ body: { ok: true, data: { snapshot_day: '2026-11-29' }, text: V2_CATALOG_TEXT, images: [] } }),
    'POST /v2/resolve': () => ({
      body: {
        ok: true,
        data: {
          mode: 'queries', count: 1, total_matches: 1,
          sections: [{ label: 'Alex', matches: [{ type: 'person', handle: 'p1', name: 'Alex Rivera', threads: [{ handle: 'c4', title: 'Alex Rivera', source: 'whatsapp', count: 12 }] }] }],
        },
        cited: [{ handle: 'p1', title: 'Alex Rivera' }, { handle: 'c4', title: 'Alex Rivera' }],
        text: 'resolve | 1 query | 1 match\n\n### "Alex" (1 person)\n- [p1] Alex Rivera (person)',
        images: [],
      },
    }),
    'POST /v2/search': ({ body }) => {
      if (body.query === 'retry-me' && searchTries++ === 0) {
        return {
          status: 503,
          headers: { 'retry-after': '0' },
          body: { ok: false, code: 'INDEX_BUILDING', message: 'building', text: 'error INDEX_BUILDING (503): building (retry_after: 0s)' },
        };
      }
      if (body.people?.[0] === 'Alex') {
        return {
          status: 422,
          body: {
            ok: false,
            code: 'AMBIGUOUS_ENTITY',
            message: 'Multiple people match "Alex"',
            text: 'error AMBIGUOUS_ENTITY (422): Multiple people match "Alex"\ncandidates: [p1] Alex Rivera | [p2] Alex Kim',
            candidates: [{ handle: 'p1', name: 'Alex Rivera' }, { handle: 'p2', name: 'Alex Kim' }],
          },
        };
      }
      return {
        body: {
          ok: true,
          data: {
            order: 'relevance', matched_items: 1,
            hits: [{ kind: 'item', handle: 'i12', family: 'mail', source: 'gmail', day: '2026-11-18', text: 'Booking 6E-402' }],
          },
          cited: [{ handle: 'i12', title: 'Booking 6E-402' }],
          text: 'search "flight" | order: relevance | showing 1 threads/items (1 matched item) | next_cursor: none\n\n1. [i12] mail · gmail · 2026-11-18 | Booking 6E-402',
          images: [],
        },
      };
    },
    'POST /v2/count': () => ({
      body: {
        ok: true,
        data: { collection: 'payments', op_spec: 'sum(amount)', scope_label: 'all', matched_total: 2, totals: [{ value: '6,420.00', partition: 'INR', facts: 2, handle: 'g0' }] },
        cited: [{ handle: 'g0' }],
        text: 'count payments | sum(amount) | all | matched: 2 facts\ntotals: 6,420.00 INR (2 facts) [g0]\nnext_cursor: none',
        images: [],
      },
    }),
    'POST /v2/read': ({ body }) => {
      if (body.ids?.[0] === 'i99') {
        return {
          status: 403,
          body: { ok: false, code: 'OUTSIDE_ACCESS', message: 'Outside your access', text: 'error OUTSIDE_ACCESS (403): Outside your access' },
        };
      }
      return {
        body: {
          ok: true,
          data: { kind: 'full', records: [{ handle: 'i12', family: 'photos', source: 'apple-photos', day: '2026-11-18', total_chars: 16, text: 'Whiteboard photo' }] },
          cited: [{ handle: 'i12', title: 'Whiteboard photo' }],
          text: 'read full | [i12] photos · apple-photos · 2026-11-18\nWhiteboard photo',
          images: [{ handle: 'i12', media_type: 'image/jpeg', data: JPEG_B64 }],
        },
      };
    },
  });
  const handler = createHandler({ door: door.url, log: () => undefined });
  const mcp = await startServer(handler);
  const client = new Client({ name: 'v2-agent', version: '1.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${mcp.url}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer unhidden-agent-pass' } },
    }));
    const instructions = String(client.getInstructions());
    assert.equal(instructions, `${INSTRUCTIONS}\n\n${V2_CATALOG_TEXT}\n\n${ACCESS_TEXT}`);
    assert.ok(instructions.includes(SKILL));

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ['resolve', 'search', 'count', 'read', 'feedback', 'access']);
    const schemas = JSON.parse(readFileSync(new URL('../../packages/home/v2/schemas.json', import.meta.url), 'utf8'));
    for (const name of ['resolve', 'search', 'count', 'read']) {
      const listed = tools.find(tool => tool.name === name);
      assert.equal(listed?.description, schemas[name].description);
      assert.deepEqual(Object.keys(listed?.inputSchema.properties ?? {}), Object.keys(schemas[name].inputSchema.properties));
    }

    const resolved = /** @type {any} */ (await client.callTool({ name: 'resolve', arguments: { queries: ['Alex'] } }));
    assert.equal(resolved.isError, undefined);
    assert.equal(resolved.content[0].text, 'resolve | 1 query | 1 match\n\n### "Alex" (1 person)\n- [p1] Alex Rivera (person)');

    const searched = /** @type {any} */ (await client.callTool({ name: 'search', arguments: { query: 'flight', limit: 5 } }));
    assert.equal(searched.isError, undefined);
    assert.match(searched.content[0].text, /^search "flight" \| order: relevance/u);
    assert.doesNotMatch(searched.content[0].text, /^\{/u, 'v2 returns rendered text directly, not JSON');

    const retried = /** @type {any} */ (await client.callTool({ name: 'search', arguments: { query: 'retry-me' } }));
    assert.equal(retried.isError, undefined);
    assert.equal(searchTries, 2, '503 INDEX_BUILDING with retry_after <= 10s retries once (2 total attempts)');

    const counted = /** @type {any} */ (await client.callTool({ name: 'count', arguments: { collection: 'payments', measure: 'amount', op: 'sum' } }));
    assert.equal(counted.isError, undefined);
    assert.match(counted.content[0].text, /^count payments \| sum\(amount\)/u);

    const readRes = /** @type {any} */ (await client.callTool({ name: 'read', arguments: { ids: ['i12'], view: 'full' } }));
    assert.equal(readRes.isError, undefined);
    assert.deepEqual(readRes.content, [
      { type: 'text', text: 'read full | [i12] photos · apple-photos · 2026-11-18\nWhiteboard photo' },
      { type: 'image', data: JPEG_B64, mimeType: 'image/jpeg' },
    ]);

    const ambiguous = /** @type {any} */ (await client.callTool({ name: 'search', arguments: { people: ['Alex'] } }));
    assert.equal(ambiguous.isError, true);
    assert.equal(ambiguous.content[0].text, 'error AMBIGUOUS_ENTITY (422): Multiple people match "Alex"\ncandidates: [p1] Alex Rivera | [p2] Alex Kim');
    assert.ok(!ambiguous.content[0].text.includes(NOTE_IT), 'designed v2 4xx refusals do not append feedback note');

    const outside = /** @type {any} */ (await client.callTool({ name: 'read', arguments: { ids: ['i99'] } }));
    assert.equal(outside.isError, true);
    assert.equal(outside.content[0].text, 'error OUTSIDE_ACCESS (403): Outside your access');
    assert.ok(!outside.content[0].text.includes(NOTE_IT), '403 OUTSIDE_ACCESS does not append feedback note');

    const v1Only = /** @type {any} */ (await client.callTool({ name: 'search_people', arguments: { name: 'Alex' } }));
    assert.doesNotMatch(v1Only.content[0].text, /tools\/list/u);
    assert.ok(door.calls.some(call => call.path.startsWith('/v1/people/search')), 'a tool only v1 lists runs v1\'s, on a home serving v2');

    const v2Posts = door.calls.filter(call => call.path.startsWith('/v2/') && call.method === 'POST');
    assert.deepEqual(v2Posts[0], { ...v2Posts[0], path: '/v2/resolve', body: { queries: ['Alex'] } });
    assert.deepEqual(v2Posts[1], { ...v2Posts[1], path: '/v2/search', body: { query: 'flight', limit: 5 } });
    assert.deepEqual(v2Posts[4], { ...v2Posts[4], path: '/v2/count', body: { collection: 'payments', measure: 'amount', op: 'sum' } });
    assert.deepEqual(v2Posts[5], { ...v2Posts[5], path: '/v2/read', body: { ids: ['i12'], view: 'full' } });
  } finally {
    await client.close();
    await handler.close(5_000);
    await mcp.close();
    await door.close();
  }
});

test('2: /mcp on 503 INDEX_BUILDING or NOT_NOW, on 403 OUTSIDE_ACCESS (privacy gate), 404 or a catalog whose home picks v1 falls back cleanly to v1, and a call of a tool only v2 lists runs v2\'s; /mcp/skill respects Bearer mode', async () => {
  for (const [label, catalogReply] of /** @type {const} */ ([
    ['INDEX_BUILDING', { status: 503, body: { ok: false, code: 'INDEX_BUILDING', message: 'building' } }],
    ['NOT_NOW', { status: 503, headers: { 'retry-after': '0' }, body: { ok: false, code: 'NOT_NOW', message: 'busy' } }],
    ['OUTSIDE_ACCESS_PRIVACY', { status: 403, body: { ok: false, code: 'OUTSIDE_ACCESS', gate: 'privacy', message: 'hidden access', text: 'error OUTSIDE_ACCESS (403): hidden access' } }],
    ['LEGACY_404', { status: 404, body: { code: 'NO_ROUTE', message: 'no /v2/catalog' } }],
    ['HOME_PICKS_V1', { status: 200, body: { ok: true, data: { snapshot_day: '2026-11-29', retrieval: 'v1' }, text: V2_CATALOG_TEXT, images: [] } }],
  ])) {
    const door = await mockDoor({
      'GET /v1/me': ({ pass }) => ({ body: { id: pass, kind: 'agent', resource: null, turn: null } }),
      'GET /v1/access': () => ({ body: { text: ACCESS_TEXT } }),
      'GET /v2/catalog': () => catalogReply,
      'POST /v1/search': () => ({ body: { record: { hits: [{ ref: 'r1', snippet: 'legacy hit' }], total: 1 } } }),
      'POST /v2/resolve': () => ({ body: { ok: true, data: {}, text: 'resolve | 1 query | 1 match', images: [] } }),
    });
    const handler = createHandler({ door: door.url, log: () => undefined });
    const mcp = await startServer(handler);
    const client = new Client({ name: `agent-${label}`, version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`${mcp.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer pass-${label}` } },
      }));
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map(tool => tool.name), ['search_people', 'search', 'count', 'read', 'feedback', 'access'], label);
      assert.equal(client.getInstructions(), `${V1_INSTRUCTIONS}\n\n${ACCESS_TEXT}`);
      const found = /** @type {any} */ (await client.callTool({ name: 'search', arguments: { query: 'legacy' } }));
      assert.equal(found.isError, undefined, label);
      assert.equal(JSON.parse(found.content[0].text).record.hits[0].snippet, 'legacy hit');
      const otherVersion = /** @type {any} */ (await client.callTool({ name: 'resolve', arguments: { queries: ['Alex'] } }));
      assert.equal(otherVersion.isError, undefined, label);
      assert.match(otherVersion.content[0].text, /^resolve \| 1 query/u, label);
      const skillRes = await fetch(`${mcp.url}${SKILL_ROUTE}`, { headers: { authorization: `Bearer pass-${label}` } });
      assert.equal(await skillRes.text(), V1_SKILL, label);
    } finally {
      await client.close();
      await handler.close(5_000);
      await mcp.close();
      await door.close();
    }
  }

  let catalogCalls = 0;
  const retryingDoor = /** @type {any} */ ({
    pass: 'retry-pass',
    async json() {
      if (catalogCalls++ === 0) throw new DoorRefusal(503, 'NOT_NOW', 'busy', 0, { ok: false, code: 'NOT_NOW', message: 'busy' });
      return { ok: true, text: V2_CATALOG_TEXT };
    },
  });
  const recovered = await probeV2Catalog(retryingDoor, { wait: async () => undefined });
  assert.equal(catalogCalls, 2, '503 NOT_NOW retries once via onceMore');
  assert.deepEqual(recovered, { mode: 'v2', catalog: V2_CATALOG_TEXT, building: false });

  const busyDoor = /** @type {any} */ ({
    pass: 'busy-pass',
    async json() {
      throw new DoorRefusal(503, 'NOT_NOW', 'busy', 0, { ok: false, code: 'NOT_NOW', message: 'busy' });
    },
  });
  const transient = await probeV2Catalog(busyDoor, { version: 'auto', wait: async () => undefined });
  assert.deepEqual(transient, { mode: 'v1', catalog: null, transient: true });
  const asked = await probeV2Catalog(busyDoor, { version: 'v2', wait: async () => undefined });
  assert.deepEqual(asked, { mode: 'v2', catalog: V2_CATALOG_BUILDING, building: true, transient: true });

  const picked = (/** @type {'v1' | 'v2'} */ mode, /** @type {string} */ name, /** @type {Record<string, unknown>} */ args) => {
    const found = toolFor(mode, name, args);
    return found === undefined ? undefined : [found.mode, found.tool.name];
  };
  assert.deepEqual(picked('v2', 'search_people', { name: 'Alex' }), ['v1', 'search_people'], 'a v1 tool cached past the flip runs v1');
  assert.deepEqual(picked('v1', 'resolve', { queries: ['Alex'] }), ['v2', 'resolve'], 'a v2 tool cached past a step back runs v2');
  assert.deepEqual(picked('v2', 'search', { query: 'flight', chat: 'r7' }), ['v1', 'search'], 'arguments only v1 takes run v1');
  assert.deepEqual(picked('v2', 'count', { of: 'payments' }), ['v1', 'count']);
  assert.deepEqual(picked('v1', 'read', { ids: ['i12'], view: 'full' }), ['v2', 'read'], 'arguments only v2 takes run v2');
  assert.deepEqual(picked('v2', 'search', { query: 'flight' }), ['v2', 'search'], 'arguments both take run the served version');
  assert.deepEqual(picked('v1', 'search', { query: 'flight' }), ['v1', 'search']);
  assert.deepEqual(picked('v2', 'search', { query: 'flight', chat: 'r7', group_by: 'day' }), ['v2', 'search'], 'arguments neither takes stay with the served version');
  assert.equal(picked('v2', 'nothing', {}), undefined);

  const cache = openCapabilityCache();
  cache.set('pass-1', 'v2');
  cache.set('pass-1', 'v1');
  assert.equal(cache.get('pass-1'), 'v2', 'non-forced v1 does not overwrite cached v2');
  cache.set('pass-1', 'v1', { force: true });
  assert.equal(cache.get('pass-1'), 'v1', 'explicit 403/404 forces v1 downgrade');

  let privacySwitched = false;
  const midSessionDoor = await mockDoor({
    'GET /v1/me': ({ pass }) => ({ body: { id: pass, kind: 'agent', resource: null, turn: null } }),
    'GET /v1/access': () => ({ body: { text: ACCESS_TEXT } }),
    'GET /v2/catalog': () => privacySwitched
      ? { status: 403, body: { ok: false, code: 'OUTSIDE_ACCESS', gate: 'privacy', message: 'hidden', text: 'error OUTSIDE_ACCESS (403): hidden' } }
      : { body: { ok: true, data: {}, text: V2_CATALOG_TEXT, images: [] } },
    'POST /v2/search': () => ({
      status: 403,
      body: { ok: false, code: 'OUTSIDE_ACCESS', gate: 'privacy', message: 'hidden', text: 'error OUTSIDE_ACCESS (403): hidden' },
    }),
  });
  const midHandler = createHandler({ door: midSessionDoor.url, log: () => undefined });
  const midMcp = await startServer(midHandler);
  const midClient = new Client({ name: 'mid-session', version: '1.0.0' });
  try {
    await midClient.connect(new StreamableHTTPClientTransport(new URL(`${midMcp.url}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer mid-pass' } },
    }));
    assert.deepEqual((await midClient.listTools()).tools.map(t => t.name), ['resolve', 'search', 'count', 'read', 'feedback', 'access']);
    privacySwitched = true;
    const denied = /** @type {any} */ (await midClient.callTool({ name: 'search', arguments: { query: 'hello' } }));
    assert.equal(denied.isError, true);
    assert.deepEqual((await midClient.listTools()).tools.map(t => t.name), ['search_people', 'search', 'count', 'read', 'feedback', 'access'], '403 gate=privacy evicts capability cache');
  } finally {
    await midClient.close();
    await midHandler.close(5_000);
    await midMcp.close();
    await midSessionDoor.close();
  }
});

test('3: Ask on an unhidden conversation / local model uses v2 tools + fetch_url, threads shown without query echo, keeps only canonical citations (never bare {ref: handle}), preserves seeded citations, and deduplicates closed v2 reads', async () => {
  const faux = fauxProvider({ models: [{ id: 'faux-1', reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const machine = mkdtempSync(join(tmpdir(), 'lifestream-v2-ask-'));
  /** @type {any[]} */
  const traces = [];
  let dropRestoreI1 = false;
  const canonicalCitations = {
    i1: { ref: 'record.flight-6e402', kind: 'record', day: '2026-11-18', title: 'Flight 6E-402', opens: { page: 'days', day: '2026-11-18' } },
    w1: { ref: 'window.arc-makemytrip', kind: 'window', day: '2026-11-18', app: 'Arc', title: 'MakeMyTrip', opens: { page: 'days', day: '2026-11-18' } },
    g0: { ref: 'row.payments-sum', kind: 'row', asked: 'payments', n: 1, opens: { page: 'read' } },
  };
  const door = await mockDoor({
    'GET /v1/me': () => ({ body: { id: 'reader-pass', kind: null, resource: null, turn: null } }),
    'GET /v1/models': () => ({ body: MODELS }),
    'GET /v1/clock': () => ({ body: { id: 'clock-1', zone: 'Asia/Kolkata', start_hour: 4, runs: [{ day: '2026-01-01', start_ms: Date.parse('2026-01-01T04:00:00+05:30'), days: 10_000, zone: 'Asia/Kolkata' }] } }),
    'GET /v1/privacy/chat': () => ({ body: { level: 'names', epoch: 1 } }),
    'GET /v1/people': () => ({ body: JSON.parse(readFileSync(new URL('./fake/people-you.json', import.meta.url), 'utf8')) }),
    'POST /v1/hide-details': ({ body }) => ({
      body: {
        level: 'none', epoch: 1,
        texts: body.texts.map((/** @type {any} */ pieces) => (Array.isArray(pieces) ? pieces.map((/** @type {any} */ p) => p.text).join('') : '')),
        spans: body.texts.map(() => []),
      },
    }),
    'POST /v1/restore-details': ({ body }) => {
      if (typeof body.text === 'string') {
        /** @type {{ handle: string, ref: string }[]} */
        const refs = [];
        /** @type {Record<string, unknown>} */
        const citations = {};
        for (const [handle, citation] of Object.entries(canonicalCitations)) {
          if (dropRestoreI1 && handle === 'i1') continue;
          if (body.text.includes(handle)) {
            refs.push({ handle, ref: citation.ref });
            citations[handle] = citation;
          }
        }
        return { body: { level: 'none', epoch: 1, text: body.text, marks: [], unknown: [], refs, citations } };
      }
      return {
        body: { level: 'none', epoch: 1, params: (body.params ?? []).map((/** @type {{ value: string }} */ { value }) => ({ value, marks: [], unknown: [] })) },
      };
    },
    'GET /v2/catalog': ({ query }) => {
      if (query.get('to') === LOCAL_MODEL) {
        return { body: { ok: true, data: { snapshot_day: '2026-11-29' }, text: V2_CATALOG_TEXT, images: [] } };
      }
      return { status: 403, body: { ok: false, code: 'OUTSIDE_ACCESS', gate: 'privacy', message: 'hidden remote', text: 'error OUTSIDE_ACCESS (403): hidden remote' } };
    },
    'POST /v2/resolve': () => ({
      body: {
        ok: true,
        data: { mode: 'queries', count: 1, total_matches: 1, sections: [{ label: 'Alex', matches: [{ type: 'person', handle: 'p1', name: 'Alex Rivera' }] }] },
        cited: [{ handle: 'p1', title: 'Alex Rivera' }],
        text: 'resolve | 1 query | 1 match\n\n### "Alex" (1 person)\n- [p1] Alex Rivera (person)',
        images: [],
      },
    }),
    'POST /v2/search': () => ({
      body: {
        ok: true,
        data: {
          query: 'secretprobequery',
          order: 'relevance', matched_items: 2,
          hits: [
            { kind: 'item', handle: 'i1', family: 'mail', source: 'gmail', day: '2026-11-18', text: 'Flight 6E-402 https://example.com/flight' },
            { kind: 'screen', handle: 'w1', app: 'Arc', title: 'MakeMyTrip', machine: 'mac-1', day: '2026-11-18', time_span: '13:52–13:57', lines: [{ text: 'Fare 6,420 INR' }] },
          ],
        },
        cited: [{ handle: 'i1', title: 'Flight 6E-402' }, { handle: 'w1', title: 'Arc: MakeMyTrip' }],
        text: 'search "secretprobequery" | order: relevance | showing 2 threads/items (2 matched items) | next_cursor: none\n\n1. [i1] mail · gmail · 2026-11-18 | Flight 6E-402 https://example.com/flight\n\n2. [w1] screen · Arc "MakeMyTrip" (mac-1) — 2026-11-18 13:52–13:57 (seen on screen)\n   Fare 6,420 INR',
        images: [],
      },
    }),
    'POST /v2/count': () => ({
      body: {
        ok: true,
        data: { collection: 'payments', op_spec: 'sum(amount)', scope_label: 'all', matched_total: 1, totals: [{ value: '6,420.00', partition: 'INR', facts: 1, handle: 'g0' }] },
        cited: [{ handle: 'g0' }],
        text: 'count payments | sum(amount) | all | matched: 1 fact\ntotals: 6,420.00 INR (1 fact) [g0]\nnext_cursor: none',
        images: [],
      },
    }),
    'POST /v2/read': ({ body }) => ({
      body: {
        ok: true,
        data: {
          kind: 'items',
          scope_label: String(body.args?.date ?? body.args?.arrived ?? 'window'),
          ...(body.args?.date === '2026-11-18' ? { closed: true } : {}),
          days: [],
        },
        cited: [{ handle: 'i2', title: 'Confirmed' }],
        text: `read items | ${body.args?.date ?? body.args?.arrived ?? 'window'} | next_cursor: none\n## 2026-11-18 Wed (+05:30)\n14:00 [i2] messages: Confirmed.`,
        images: body.args?.ids?.includes('i1') ? [{ handle: 'i1', media_type: 'image/jpeg', data: JPEG_B64 }] : [],
      },
    }),
  });
  const handler = createHandler({
    door: door.url,
    ask: {
      reach: () => ({ models, model: { provider: faux.getModel().provider, modelId: faux.getModel().id } }),
      machine,
      now: () => Date.parse('2026-11-29T12:00:00+05:30'),
      conversations: openMemoryConversations(),
      titles: false,
      liveMs: 0,
      trace: each => void traces.push(each),
    },
    log: () => undefined,
  });
  const mcp = await startServer(handler);
  try {
    /** @type {string[]} */
    let advertisedTools = [];
    let readImageSeen = false;
    let duplicateReplyText = '';
    faux.setResponses([
      context => {
        advertisedTools = context.messages
          .filter(m => m.role === 'system')
          .flatMap(m => m.toolsAdded ?? [])
          .map(tool => tool.name);
        return fauxAssistantMessage([
          fauxToolCall('resolve', { queries: ['Alex'] }),
          fauxToolCall('search', { query: 'secretprobequery' }),
          fauxToolCall('count', { collection: 'payments', measure: 'amount', op: 'sum' }),
          fauxToolCall('read', { date: '2026-11-18' }),
          fauxToolCall('read', { ids: ['i1'], view: 'full' }),
          fauxToolCall('read', { arrived: '1h' }),
        ], { stopReason: 'toolUse' });
      },
      context => {
        const toolResults = context.messages.filter((/** @type {any} */ m) => m.role === 'toolResult');
        readImageSeen = toolResults.some((/** @type {any} */ m) => m.content.some((/** @type {any} */ part) => part.type === 'image' && part.data === JPEG_B64));
        return fauxAssistantMessage([
          fauxToolCall('read', { date: '2026-11-18' }),
          fauxToolCall('read', { arrived: '1h' }),
        ], { stopReason: 'toolUse' });
      },
      context => {
        const readReplies = /** @type {any[]} */ (context.messages.filter((/** @type {any} */ m) => m.role === 'toolResult' && m.toolName === 'read'));
        duplicateReplyText = readReplies.find(m => /Already read in this turn/u.test(m.content[0]?.text ?? ''))?.content[0]?.text ?? '';
        return fauxAssistantMessage('Booked flight 6E-402 [i1], seen on screen [w1], total 6,420 INR [g0], unrestored [i2], unissued [i99].');
      },
      fauxAssistantMessage('Re-citing earlier flight [i1] and unissued [i99].'),
    ]);

    const response = await fetch(`${mcp.url}/ask`, {
      method: 'POST',
      headers: { authorization: 'Bearer reader-pass', 'content-type': 'application/json' },
      body: JSON.stringify({ submission: minted(), question: 'Check my flight with Alex.', model: LOCAL_MODEL }),
    });
    const events = (await response.text()).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const done = events.find(event => event.type === 'done')?.message;
    assert.equal(done?.end, 'done', JSON.stringify(events));
    assert.deepEqual(advertisedTools.filter(name => name !== 'codemode'), ['resolve', 'search', 'count', 'read', 'fetch_url', 'feedback', 'agents']);
    assert.equal(readImageSeen, true, 'v2 read native image block reaches Ask model');
    assert.match(duplicateReplyText, /^Already read in this turn/u, 'closed past v2 read deduplicates within turn');

    assert.equal(done.text, 'Booked flight 6E-402 [i1], seen on screen [w1], total 6,420 INR [g0], unrestored [i2], unissued [i99].');
    assert.deepEqual(done.refs, canonicalCitations, 'only canonical citations kept; neither unissued [i99] nor unrestored [i2] gets bare { ref: handle }');
    const refEvents = events.filter(event => event.type === 'ref');
    assert.deepEqual(refEvents.map(event => event.handle), ['i1', 'w1', 'g0']);

    assert.ok(traces[0]?.prompt.includes(SKILL), 'Ask prompt embeds v2 SKILL');
    assert.ok(traces[0]?.prompt.includes(V2_CATALOG_TEXT), 'Ask prompt embeds /v2/catalog text');

    const catalogCalls = door.calls.filter(call => call.path === '/v2/catalog');
    assert.equal(catalogCalls.length, 1);
    assert.equal(catalogCalls[0]?.query, `?to=${encodeURIComponent(LOCAL_MODEL)}`);
    assert.equal(typeof catalogCalls[0]?.headers['lifestream-chat'], 'string');

    const readPosts = door.calls.filter(call => call.path === '/v2/read');
    assert.equal(readPosts.filter(call => call.body.args?.date === '2026-11-18').length, 1, 'closed past date hit door once');
    assert.equal(readPosts.filter(call => call.body.args?.arrived === '1h').length, 2, 'arrived window never deduplicated');
    assert.ok(readPosts.every(call => call.body.to === LOCAL_MODEL && Array.isArray(call.body.shown)), 'Chat v2 POSTs pass { args, to, shown }');
    const laterReadShown = readPosts.at(-1)?.body.shown.join(' ').toLowerCase() ?? '';
    assert.ok(laterReadShown.includes('makemytrip'), 'v2 shown captures data content');
    assert.ok(!laterReadShown.includes('secretprobequery'), 'v2 shown excludes echoed query key');

    dropRestoreI1 = true;
    const followUp = await fetch(`${mcp.url}/ask`, {
      method: 'POST',
      headers: { authorization: 'Bearer reader-pass', 'content-type': 'application/json' },
      body: JSON.stringify({ submission: minted(), chat: done.chat, question: 'Remind me of the flight.', model: LOCAL_MODEL }),
    });
    const followEvents = (await followUp.text()).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const followDone = followEvents.find(event => event.type === 'done')?.message;
    assert.equal(followDone?.end, 'done', JSON.stringify(followEvents));
    assert.deepEqual(followDone.refs, { i1: canonicalCitations.i1 }, 'seeded canonical Citation survives when restore-details no longer returns it, while [i99] is omitted');
  } finally {
    await handler.close(5_000);
    await mcp.close();
    await door.close();
    rmSync(machine, { recursive: true, force: true });
  }
});

test('4: fetch_url caches slices for 5 minutes keyed by (scope, epoch), strips #hash, clamps out-of-range cursor, enforces allowlist + LRU, and evicts on epoch transitions', async () => {
  let clockMs = 1_000_000;
  let fetches = 0;
  let outbounds = 0;
  const cache = openUrlCache({ maxEntries: 2, ttlMs: TTL_MS, now: () => clockMs });
  const bodyA = `${'A'.repeat(2_500)}${'B'.repeat(2_500)}`;
  const tool = fetchUrlTool({
    cache,
    fetchPage: async url => {
      fetches++;
      return { url, type: 'a page', title: `Title ${fetches}`, text: bodyA };
    },
  });
  const allowed = new Set([
    'https://example.com/a',
    'https://example.com/a#sec1',
    'https://example.com/a#sec2',
    'https://example.com/b',
    'https://example.com/c',
  ]);
  const baseContext = {
    seen: (/** @type {string} */ u) => allowed.has(u),
    outbound: async () => { outbounds++; },
  };

  await assert.rejects(
    tool.run({ url: 'https://evil.example/secret' }, { ...baseContext, scope: 'chat:c1', epoch: 1 }),
    /fetch_url opens only a URL/u,
  );
  assert.equal(fetches, 0);

  const page1 = await tool.run({ url: 'https://example.com/a#sec1', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c1', epoch: 1 });
  assert.equal(fetches, 1);
  assert.equal(outbounds, 1);
  assert.match(JSON.stringify(page1), /next_cursor: 2500/u);

  const hashHit = await tool.run({ url: 'https://example.com/a#sec2', cursor: '2500', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c1', epoch: 1 });
  assert.equal(fetches, 1, 'different #hash fragments share the same cache entry');
  assert.equal(outbounds, 1);
  assert.match(JSON.stringify(hashHit), /chars 2501\.\.5000 of 5000 \| next_cursor: none/u);

  const clamped = await tool.run({ url: 'https://example.com/a', cursor: '99999', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c1', epoch: 1 });
  assert.equal(fetches, 1);
  assert.match(JSON.stringify(clamped), /chars 5000\.\.5000 of 5000 \| next_cursor: none/u);

  await tool.run({ url: 'https://example.com/a', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c2', epoch: 1 });
  assert.equal(fetches, 2, 'different scope does not share cache entry');

  await tool.run({ url: 'https://example.com/a', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c1', epoch: 2 });
  assert.equal(fetches, 3, 'epoch increment evicts stale entries immediately');
  assert.equal(cache.size(), 1, 'all epoch-1 entries evicted across scopes');

  const nullCache = openUrlCache({ maxEntries: 4, ttlMs: TTL_MS, now: () => clockMs });
  let nullFetches = 0;
  const nullTool = fetchUrlTool({
    cache: nullCache,
    fetchPage: async url => {
      nullFetches++;
      return { url, type: 'a page', title: null, text: 'hello' };
    },
  });
  await nullTool.run({ url: 'https://example.com/a' }, { ...baseContext, scope: 'chat:c1', epoch: null });
  assert.equal(nullFetches, 1);
  await nullTool.run({ url: 'https://example.com/a' }, { ...baseContext, scope: 'chat:c1', epoch: 1 });
  assert.equal(nullFetches, 2, 'null -> non-null epoch transition evicts cached entry');

  clockMs += TTL_MS + 1;
  await tool.run({ url: 'https://example.com/a', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c1', epoch: 2 });
  assert.equal(fetches, 4, 'TTL expiry triggers re-fetch');

  await tool.run({ url: 'https://example.com/b', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c1', epoch: 2 });
  await tool.run({ url: 'https://example.com/c', max_chars: 2_500 }, { ...baseContext, scope: 'chat:c1', epoch: 2 });
  assert.equal(cache.size(), 2, 'bounded to maxEntries');

  let wrapperEpoch = 10;
  let wrappedFetches = 0;
  const wrappedTool = fetchUrlTool({
    cache: openUrlCache({ now: () => clockMs }),
    fetchPage: async url => {
      wrappedFetches++;
      return { url, type: 'a page', title: 'Secret Page', text: 'Alex Rivera confirmed flight 6E-402.' };
    },
  });
  const door = /** @type {any} */ ({
    pass: 'p',
    async post(/** @type {string} */ path, /** @type {any} */ body) {
      if (path === '/v1/restore-details') {
        return {
          level: 'all',
          epoch: wrapperEpoch,
          params: (body.params ?? []).map((/** @type {{ value: string }} */ { value }) => ({
            value: value.replace('[[Token 1]]', 'secret-id'),
            marks: [],
            unknown: [],
          })),
        };
      }
      if (path === '/v1/hide-details') {
        return {
          level: 'all',
          epoch: wrapperEpoch,
          texts: body.texts.map((/** @type {{ text: string }[]} */ pieces) => pieces.map(p => p.text).join('').replaceAll('Alex Rivera', '[[Person 1]]')),
          spans: body.texts.map(() => []),
        };
      }
      throw new Error(`unexpected ${path}`);
    },
  });
  const wrapper = openWrapper({ table: 'chat:hidden-1', agent: false });
  const hiddenUrl = 'https://example.com/doc/[[Token 1]]';
  const r1 = await wrapper.run(/** @type {any} */ (wrappedTool), { url: hiddenUrl }, { door, seen: u => u === hiddenUrl });
  assert.equal(wrappedFetches, 1);
  assert.match(r1.text, /\[\[Person 1\]\]/u);
  assert.doesNotMatch(r1.text, /Alex Rivera/u);

  await wrapper.run(/** @type {any} */ (wrappedTool), { url: hiddenUrl }, { door, seen: u => u === hiddenUrl });
  assert.equal(wrappedFetches, 1, 'cached at same wrapper epoch');

  wrapperEpoch = 11;
  await wrapper.run(/** @type {any} */ (wrappedTool), { url: hiddenUrl }, { door, seen: u => u === hiddenUrl });
  assert.equal(wrappedFetches, 2, 'wrapper epoch increment evicts cached page immediately');
});

test('5: v2 cited reading, runsOf, spelledOut, readKey, openReadCache closed flag, unfit passthrough, and openHandles work across v2 and legacy rN handles', async () => {
  const fromWire = await v2SearchRaw.run({ query: 'x' }, {
    read: async () => ({
      ok: true,
      data: { matched_items: 2 },
      cited: [{ handle: 'c4', title: 'Alex Rivera' }, { handle: 'i11' }, { handle: 'g0' }],
      text: 'search "x"\n1. [c4] [i11] [g0]',
    }),
  });
  assert.deepEqual(fromWire.cited, [{ handle: 'c4', title: 'Alex Rivera' }, { handle: 'i11' }, { handle: 'g0' }]);

  const fallbackWire = await v2SearchRaw.run({ query: 'x' }, {
    read: async () => ({
      ok: true,
      data: { matched_items: 1 },
      text: 'search "x"\n1. [i50, g0] [w5]',
    }),
  });
  assert.deepEqual(fallbackWire.cited, [{ handle: 'i50' }, { handle: 'g0' }, { handle: 'w5' }]);

  assert.equal(runsOf(['p0', 'p1', 'p2', 'g0', 'g1', 'i10', 'i11', 'i12', 'w5', 'r1', 'r2']), 'p0, p1–p2, g0, g1, i10–i12, w5, r1–r2');

  const handles = openHandles();
  const gave = handles.ran({
    cited: [
      { handle: 'p0', title: 'You' },
      { handle: 'p1', title: 'Alex Rivera' },
      { handle: 'g0' },
      { handle: 'g1' },
      { handle: 'i10' },
      { handle: 'i11' },
      { handle: 'i12', title: 'Flight' },
      { handle: 'w2' },
      { handle: 'w4' },
      { handle: 'r3' },
      { handle: 'r5' },
    ],
    text: 'search "flight" | [i12] https://example.com/ok',
    links: ['https://example.com/ok'],
  });
  assert.deepEqual(gave, ['p0', 'p1', 'g0', 'g1', 'i10', 'i11', 'i12', 'w2', 'w4', 'r3', 'r5']);
  assert.equal(handles.name('p1'), 'Alex Rivera');
  assert.equal(handles.has('g0'), true);
  assert.equal(handles.seen('https://example.com/ok'), true);
  assert.equal(spelledOut('Items [i10–i12], screen [w2-w4], legacy [r3-5].', handles), 'Items [i10, i11, i12], screen [w2, w4], legacy [r3, r5].');
  assert.equal(spelledOut('Zero handles [p0–p1] and [g0–g1] never expand.', handles), 'Zero handles [p0–p1] and [g0–g1] never expand.');

  const utc = clockIn('UTC', 4);
  assert.equal(readKey({ arrived: '1h' }, '2026-11-29', utc), null);
  assert.equal(readKey({ date: '2026-11-29' }, '2026-11-29', utc), null);
  assert.ok(readKey({ date: '2026-11-28' }, '2026-11-29', utc) !== null);
  assert.equal(readKey({ ids: ['i2', 'i1'] }, '2026-11-29', utc), readKey({ ids: ['i1', 'i2'] }, '2026-11-29', utc));
  assert.equal(readKey({ thread: 'c4' }, '2026-11-29', utc), null);
  assert.ok(readKey({ thread: 'c4', date: '2026-11-28' }, '2026-11-29', utc) !== null);
  assert.notEqual(
    readKey({ from: '2026-11-20', to: '2026-11-25', people: ['p1'] }, '2026-11-29', utc),
    readKey({ from: '2026-11-20', to: '2026-11-25', people: ['p2'] }, '2026-11-29', utc),
  );
  assert.notEqual(
    readKey({ from: '2026-11-20', to: '2026-11-25', sources: ['whatsapp'] }, '2026-11-29', utc),
    readKey({ from: '2026-11-20', to: '2026-11-25', sources: ['gmail'] }, '2026-11-29', utc),
  );
  assert.notEqual(
    readKey({ from: '2026-11-20', to: '2026-11-25', view: 'summary' }, '2026-11-29', utc),
    readKey({ from: '2026-11-20', to: '2026-11-25', view: 'items' }, '2026-11-29', utc),
  );

  const closedAnswer = await v2ReadRaw.run({ date: '2026-11-28' }, {
    read: async () => ({ ok: true, data: { kind: 'items', closed: true }, text: 'read items | 2026-11-28 | next_cursor: cur_4\n## 2026-11-28', images: [] }),
  });
  assert.equal(closedAnswer.cacheable, true);
  const openAnswer = await v2ReadRaw.run({ date: '2026-11-28' }, {
    read: async () => ({ ok: true, data: { kind: 'items' }, text: 'read items | 2026-11-28 | next_cursor: none\n## 2026-11-28', images: [] }),
  });
  assert.equal(openAnswer.cacheable, undefined);

  const cache = openReadCache();
  cache.remember({ date: '2026-11-27' }, '2026-11-29', utc, { text: 'read items | 2026-11-27\n## 2026-11-27', images: [] }, ['i1'], 'call-unclosed');
  assert.equal(cache.hit({ date: '2026-11-27' }, '2026-11-29', utc), null, 'non-JSON read without cacheable: true is not cached');

  cache.remember({ date: '2026-11-28' }, '2026-11-29', utc, { text: 'read items | 2026-11-28 | next_cursor: cur_4\n## 2026-11-28', images: [], cacheable: true }, ['i1', 'i2'], 'call-1');
  const hit = cache.hit({ date: '2026-11-28' }, '2026-11-29', utc);
  assert.ok(hit !== null);
  assert.match(hit.text, /handles: i1–i2; next: cur_4/u);

  cache.remember({ date: '2026-11-26' }, '2026-11-29', utc, { text: 'read items | 2026-11-26', images: [{ data: JPEG_B64, mimeType: 'image/jpeg' }], cacheable: true }, ['i3'], 'call-img');
  assert.equal(cache.hit({ date: '2026-11-26' }, '2026-11-29', utc), null, 'reads with images are not cached');

  assert.equal(unfit(v2ResolveRaw, { queries: ['Alex'] }), null);
  assert.equal(unfit(v2SearchRaw, { query: 'flight', limit: 200 }), null, 'search limit >100 passes to Door for clamping');
  assert.equal(unfit(v2CountRaw, { cursor: 'cur_9' }), null, 'cursor-only count passes through');
  assert.equal(unfit(v2CountRaw, { of: 'payments' }), null, 'jsonSchema tools defer field validation to the Door');
  assert.equal(unfit(v2ReadRaw, { ref: 'r1' }), null, 'jsonSchema tools defer field validation to the Door');
  assert.match(String(unfit(v2ReadRaw, ['bad'])), /expected an object/u);
  assert.deepEqual(V2_TOOLS.map(tool => tool.name), ['resolve', 'search', 'count', 'read', 'feedback', 'access']);
});

test('6: /mcp and Ask on hidden (names/all) and sealed sessions cut over to /v2/catalog + /v2/*, thread shown words on follow-ups, and resolve [i1]/[p1] citations alongside [[Person 1]] restoration', async () => {
  const hiddenCatalog = [
    '## Lifestream Data Catalog (catalog snapshot 2026-11-29; zone Asia/Kolkata, day starts 04:00)',
    'Families (pass in `families`, sources in `sources`):',
    '- messages (2024-01-01..2026-11-29): whatsapp',
    '- mail (2024-01-01..2026-11-29): gmail',
    '',
    'Countable Collections (required `collection` in `count`; `+` = summable measure):',
    '- messages: keys [chat, direction=sent|received, product, searchable=yes|no]',
  ].join('\n');

  const hiddenAccess = 'Your access to this Lifestream:\n1. Everything · all time\n2. names hidden\nAsk for more, or drop a line, with `access`.';

  const mcpDoor = await mockDoor({
    'GET /v1/me': ({ pass }) => ({ body: { id: pass, kind: 'agent', resource: null, turn: null } }),
    'GET /v1/access': () => ({ body: { text: hiddenAccess } }),
    'GET /v2/catalog': () => ({ body: { ok: true, data: { snapshot_day: '2026-11-29' }, text: hiddenCatalog, images: [] } }),
    'POST /v2/resolve': () => ({
      body: {
        ok: true,
        data: {
          mode: 'queries', count: 1, total_matches: 1,
          sections: [{ label: '[[Person 1]]', matches: [{ type: 'person', handle: 'p1', name: '[[Person 1]]' }] }],
        },
        cited: [{ handle: 'p1', title: '[[Person 1]]' }],
        text: 'resolve | 1 query | 1 match\n\n### "[[Person 1]]" (1 person)\n- [p1] [[Person 1]] (person)',
        images: [],
      },
    }),
    'POST /v2/search': ({ body }) => ({
      body: {
        ok: true,
        data: {
          query: body.query ?? '',
          order: 'relevance',
          matched_items: 1,
          hits: [{ kind: 'item', handle: 'i1', family: 'messages', source: 'whatsapp', day: '2026-11-28', text: '[[Person 1]] confirmed itinerary.' }],
        },
        cited: [{ handle: 'i1', title: '[[Person 1]]' }],
        text: 'search "itinerary" | order: relevance | showing 1 threads/items (1 matched item) | next_cursor: none\n\n1. [i1] messages · whatsapp · 2026-11-28 | [[Person 1]] confirmed itinerary.',
        images: [],
      },
    }),
  });
  const mcpHandler = createHandler({ door: mcpDoor.url, log: () => undefined });
  const mcpServer = await startServer(mcpHandler);
  const hiddenClient = new Client({ name: 'hidden-v2-agent', version: '1.0.0' });
  try {
    await hiddenClient.connect(new StreamableHTTPClientTransport(new URL(`${mcpServer.url}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer hidden-names-pass' } },
    }));
    const { tools } = await hiddenClient.listTools();
    assert.deepEqual(tools.map(t => t.name), ['resolve', 'search', 'count', 'read', 'feedback', 'access']);
    assert.equal(hiddenClient.getInstructions(), `${INSTRUCTIONS}\n\n${hiddenCatalog}\n\n${hiddenAccess}`);
    const searched = /** @type {any} */ (await hiddenClient.callTool({ name: 'search', arguments: { query: 'itinerary' } }));
    assert.equal(searched.isError, undefined);
    assert.match(searched.content[0].text, /\[\[Person 1\]\]/u);
    const resolved = /** @type {any} */ (await hiddenClient.callTool({ name: 'resolve', arguments: { queries: ['[[Person 1]]'] } }));
    assert.equal(resolved.isError, undefined);
    assert.match(resolved.content[0].text, /\[p1\] \[\[Person 1\]\]/u);
  } finally {
    await hiddenClient.close();
    await mcpHandler.close(5_000);
    await mcpServer.close();
    await mcpDoor.close();
  }

  const faux = fauxProvider({ models: [{ id: 'faux-hidden-1', reasoning: true }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const machine = mkdtempSync(join(tmpdir(), 'lifestream-v2-hidden-ask-'));
  const canonicalCitations = {
    p1: { ref: 'person.alex-rivera', kind: 'person', title: 'Alex Rivera', opens: { page: 'people' } },
    i1: { ref: 'record.msg-itinerary', kind: 'record', day: '2026-11-28', title: 'Alex Rivera', opens: { page: 'days', day: '2026-11-28' } },
  };
  const askDoor = await mockDoor({
    'GET /v1/me': () => ({ body: { id: 'reader-pass', kind: null, resource: null, turn: null } }),
    'GET /v1/models': () => ({ body: MODELS }),
    'GET /v1/clock': () => ({ body: { id: 'clock-1', zone: 'Asia/Kolkata', start_hour: 4, runs: [{ day: '2026-01-01', start_ms: Date.parse('2026-01-01T04:00:00+05:30'), days: 10_000, zone: 'Asia/Kolkata' }] } }),
    'GET /v1/privacy/chat': () => ({ body: { level: 'all', epoch: 2 } }),
    'GET /v1/people': () => ({ body: JSON.parse(readFileSync(new URL('./fake/people-you.json', import.meta.url), 'utf8')) }),
    'POST /v1/hide-details': ({ body }) => ({
      body: {
        level: 'all', epoch: 2,
        texts: body.texts.map((/** @type {any} */ pieces) => (Array.isArray(pieces) ? pieces.map((/** @type {any} */ p) => p.text).join('').replaceAll('Alex Rivera', '[[Person 1]]') : '')),
        spans: body.texts.map(() => []),
      },
    }),
    'POST /v1/restore-details': ({ body }) => {
      if (typeof body.text === 'string') {
        /** @type {{ handle: string, ref: string }[]} */
        const refs = [];
        /** @type {Record<string, unknown>} */
        const citations = {};
        for (const [handle, citation] of Object.entries(canonicalCitations)) {
          if (body.text.includes(handle)) {
            refs.push({ handle, ref: citation.ref });
            citations[handle] = citation;
          }
        }
        return {
          body: {
            level: 'all',
            epoch: 2,
            text: body.text.replaceAll('[[Person 1]]', 'Alex Rivera'),
            marks: [],
            unknown: [],
            refs,
            citations,
          },
        };
      }
      return {
        body: { level: 'all', epoch: 2, params: (body.params ?? []).map((/** @type {{ value: string }} */ { value }) => ({ value, marks: [], unknown: [] })) },
      };
    },
    'GET /v2/catalog': () => ({ body: { ok: true, data: { snapshot_day: '2026-11-29' }, text: hiddenCatalog, images: [] } }),
    'POST /v2/search': () => ({
      body: {
        ok: true,
        data: {
          query: 'itinerary',
          order: 'relevance',
          matched_items: 1,
          hits: [{ kind: 'item', handle: 'i1', family: 'messages', source: 'whatsapp', day: '2026-11-28', text: '[[Person 1]] shared the launchboard details.' }],
        },
        cited: [{ handle: 'i1', title: '[[Person 1]]' }],
        text: 'search "itinerary" | order: relevance | showing 1 threads/items (1 matched item) | next_cursor: none\n\n1. [i1] messages · whatsapp · 2026-11-28 | [[Person 1]] shared the launchboard details.',
        images: [],
      },
    }),
    'POST /v2/resolve': ({ body }) => {
      const queries = Array.isArray(body.args?.queries) ? body.args.queries : ['[[Person 1]]'];
      const hasUnshown = queries.includes('UnshownGuess');
      return {
        body: {
          ok: true,
          data: {
            mode: 'queries',
            count: queries.length,
            total_matches: 1,
            sections: [
              ...(hasUnshown ? [{ label: 'UnshownGuess', matches: [] }] : []),
              { label: '[[Person 1]]', matches: [{ type: 'person', handle: 'p1', name: '[[Person 1]]' }] },
            ],
          },
          cited: [{ handle: 'p1', title: '[[Person 1]]' }],
          text: 'resolve | 1 query | 1 match\n\n### "[[Person 1]]" (1 person)\n- [p1] [[Person 1]] (person)',
          images: [],
        },
      };
    },
  });
  const askHandler = createHandler({
    door: askDoor.url,
    ask: {
      reach: () => ({ models, model: { provider: faux.getModel().provider, modelId: faux.getModel().id } }),
      machine,
      now: () => Date.parse('2026-11-29T12:00:00+05:30'),
      conversations: openMemoryConversations(),
      titles: false,
      liveMs: 0,
    },
    log: () => undefined,
  });
  const askServer = await startServer(askHandler);
  try {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall('search', { query: 'itinerary' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('resolve', { queries: ['UnshownGuess', '[[Person 1]]'] })], { stopReason: 'toolUse' }),
      fauxAssistantMessage([fauxToolCall('search', { query: 'follow-up' })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('[[Person 1]] sent the itinerary [i1].'),
      fauxAssistantMessage([fauxToolCall('resolve', { queries: ['[[Person 1]]'] })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('That is [[Person 1]] [p1] from [i1].'),
    ]);

    const turn1 = await fetch(`${askServer.url}/ask`, {
      method: 'POST',
      headers: { authorization: 'Bearer reader-pass', 'content-type': 'application/json' },
      body: JSON.stringify({ submission: minted(), question: 'Check the itinerary from Alex Rivera.', model: REMOTE_MODEL, level: 'all' }),
    });
    const events1 = (await turn1.text()).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const done1 = events1.find(e => e.type === 'done')?.message;
    assert.equal(done1?.end, 'done', JSON.stringify(events1));
    assert.equal(done1.text, 'Alex Rivera sent the itinerary [i1].');
    assert.deepEqual(done1.refs, { i1: canonicalCitations.i1 });

    const turn2 = await fetch(`${askServer.url}/ask`, {
      method: 'POST',
      headers: { authorization: 'Bearer reader-pass', 'content-type': 'application/json' },
      body: JSON.stringify({ submission: minted(), chat: done1.chat, question: 'Who was that?', model: REMOTE_MODEL, level: 'all' }),
    });
    const events2 = (await turn2.text()).split('\n').filter(Boolean).map(line => JSON.parse(line));
    const done2 = events2.find(e => e.type === 'done')?.message;
    assert.equal(done2?.end, 'done', JSON.stringify(events2));
    assert.equal(done2.text, 'That is Alex Rivera [p1] from [i1].');
    assert.deepEqual(done2.refs, canonicalCitations);

    const resolvePosts = askDoor.calls.filter(c => c.path === '/v2/resolve');
    const searchPosts = askDoor.calls.filter(c => c.path === '/v2/search');
    assert.equal(resolvePosts.length, 2);
    assert.equal(searchPosts.length, 2);

    const turn1Resolve = resolvePosts[0];
    assert.equal(turn1Resolve.body.to, REMOTE_MODEL);
    assert.ok(Array.isArray(turn1Resolve.body.shown));
    assert.ok(turn1Resolve.body.shown.join(' ').toLowerCase().includes('launchboard'), 'second tool call in live session carries shown words from first tool output');

    const turn1FollowUpSearch = searchPosts[1];
    assert.ok(Array.isArray(turn1FollowUpSearch.body.shown));
    const afterResolveShown = turn1FollowUpSearch.body.shown.join(' ').toLowerCase();
    assert.ok(afterResolveShown.includes('launchboard'), 'live session retains earlier shown tool output');
    assert.ok(!afterResolveShown.includes('unshownguess'), 'resolve sections[].label echo must not pollute shown');
    assert.ok(!afterResolveShown.includes('sections'), 'object property keys must not pollute v2 shown');

    const turn2Resolve = resolvePosts[1];
    assert.equal(turn2Resolve.body.to, REMOTE_MODEL);
    assert.ok(Array.isArray(turn2Resolve.body.shown));
    const coldReplayShown = turn2Resolve.body.shown.join(' ').toLowerCase();
    assert.ok(coldReplayShown.includes('itinerary'), 'cold replay preserves words from replayed turn1 messages');
    assert.ok(!coldReplayShown.includes('launchboard'), 'cold replay drops un-replayed tool output');
  } finally {
    await askHandler.close(5_000);
    await askServer.close();
    await askDoor.close();
    rmSync(machine, { recursive: true, force: true });
  }
});
