// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { answers, FAKE_RUNNER, machineFor, openRunner, runTurn } from './harness.mjs';

test('the fake runner speaks the protocol as the worker does, for the door\'s tests: a scripted turn with a tool call, a warm hit and a miss, a stop that drops the session, a busy chat, an eviction by subscription that stops a running turn, a failure, a title and a link, each message it heard written down', async () => {
  const folder = await machineFor();
  const script = join(folder, 'script.json');
  const heard = join(folder, 'heard.jsonl');
  await writeFile(script, JSON.stringify({
    turns: [
      [{ message: true }, { delta: 'Looking.' }, { call: { name: 'search', args: { query: 'lighthouse' } } }, { message: true }, { delta: 'Two tickets.' }, { usage: { input: 10, output: 2, cache_read: 0 } }],
      [{ delta: 'Reading.' }, { hold: true }],
      [{ delta: 'On Codex.' }, { hold: true }],
      [{ delta: 'Held.' }, { hold: true }],
      [{ fail: { error: 'login', reason: 'signed_out', detail: 'not logged in', subscription: 'claude' } }],
    ],
    title: 'Lighthouse tickets',
    links: { 'https://example.com/trip': { type: 'a page', title: 'A trip', text: 'Walk to the lighthouse.' } },
  }));
  const runner = await openRunner({ machine: folder, program: FAKE_RUNNER, args: [script, heard], answer: answers });
  /** @param {string} chat */
  const evictions = chat => runner.heard.filter(message => message.type === 'evicted' && message.chat === chat).map(message => message.why);
  runner.send(runTurn({ turn_id: 'f1', chat: 'chat-1', way: 'claude', question: 'Who?', history: [] }));
  const first = await runner.ended('f1');
  assert.deepEqual([first.kind, first.end, first.tokens], ['done', 'done', { input: 10, output: 2, cache_read: 0 }]);
  assert.deepEqual(runner.events('f1').map(event => event.kind), ['started', 'message', 'delta', 'message', 'delta', 'usage', 'done']);
  assert.deepEqual(runner.heard.filter(message => message.type === 'tool_call').map(call => [call.name, call.args]), [['search', { query: 'lighthouse' }]]);

  runner.send(runTurn({ turn_id: 'f2', chat: 'chat-1', way: 'claude', question: 'Again?' }));
  await runner.next('the warm turn streamed', message => message.turn_id === 'f2' && message.kind === 'delta');
  assert.equal(runner.events('f2')[0].reused, true);
  runner.send(runTurn({ turn_id: 'f2b', chat: 'chat-1', way: 'claude', question: 'Meanwhile?' }));
  const busy = await runner.ended('f2b');
  assert.deepEqual([busy.kind, busy.reason], ['failed', 'answering']);
  runner.send({ type: 'stop_turn', turn_id: 'f2' });
  assert.equal((await runner.ended('f2')).end, 'stopped');
  await runner.next('a stop drops the session', () => evictions('chat-1').includes('ended'));
  runner.send(runTurn({ turn_id: 'f3', chat: 'chat-1', way: 'claude', question: 'After the stop?' }));
  await runner.next('a stopped chat is a miss', message => message.type === 'need_history' && message.turn_id === 'f3');

  runner.send(runTurn({ turn_id: 'c1', chat: 'chat-2', way: 'codex', question: 'On Codex?', history: [] }));
  await runner.next('the Codex turn streamed', message => message.turn_id === 'c1' && message.kind === 'delta');
  runner.send(runTurn({ turn_id: 'h1', chat: 'chat-3', way: 'claude', question: 'On Claude?', history: [] }));
  await runner.next('the Claude turn streamed', message => message.turn_id === 'h1' && message.kind === 'delta');
  runner.send({ type: 'evict', req_id: 'e1', subscription: 'chatgpt' });
  const byPlan = await runner.next('the eviction is told', message => message.type === 'evict_result' && message.req_id === 'e1');
  assert.deepEqual(byPlan.chats, ['chat-2']);
  assert.equal((await runner.ended('c1')).end, 'stopped', 'an eviction stops the running turn');
  assert.deepEqual(evictions('chat-2'), ['asked']);
  assert.deepEqual(evictions('chat-3'), [], 'a session on another subscription stays');
  runner.send({ type: 'stop_turn', turn_id: 'h1' });
  assert.equal((await runner.ended('h1')).end, 'stopped');

  runner.send(runTurn({ turn_id: 'f4', chat: 'chat-1', way: 'claude', question: 'Signed in?', history: [] }));
  const expired = await runner.ended('f4');
  assert.deepEqual([expired.kind, expired.error, expired.reason, expired.subscription, expired.detail], ['failed', 'login', 'signed_out', 'claude', 'not logged in']);
  runner.send({ type: 'evict', req_id: 'e2' });
  assert.deepEqual((await runner.next('the eviction is told', message => message.type === 'evict_result' && message.req_id === 'e2')).chats, []);

  runner.send({ type: 'title', req_id: 'n1', way: 'claude', question: 'Who?', answer: 'Two tickets.' });
  assert.equal((await runner.next('the title is told', message => message.type === 'title_result')).title, 'Lighthouse tickets');
  runner.send({ type: 'fetch_link', req_id: 'k1', url: 'https://example.com/trip' });
  runner.send({ type: 'fetch_link', req_id: 'k2', url: 'http://127.0.0.1:1/' });
  const page = await runner.next('the scripted link is read', message => message.type === 'link_result' && message.req_id === 'k1');
  assert.deepEqual(page.opened, { url: 'https://example.com/trip', type: 'a page', title: 'A trip', text: 'Walk to the lighthouse.' });
  assert.match((await runner.next('an unscripted link is refused', message => message.type === 'link_result' && message.req_id === 'k2')).error, /never opens/u);
  assert.equal(await runner.close(), 0);
  const written = (await readFile(heard, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line).type);
  assert.deepEqual(written, ['run_turn', 'tool_result', 'run_turn', 'run_turn', 'stop_turn', 'run_turn', 'run_turn', 'run_turn', 'evict', 'stop_turn', 'run_turn', 'evict', 'title', 'fetch_link', 'fetch_link']);
});
