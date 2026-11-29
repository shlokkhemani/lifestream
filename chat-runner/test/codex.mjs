// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { answers, fakeOf, machineFor, openRunner, ready, runTurn } from './harness.mjs';
import { until } from './until.mjs';

/** @param {string} machine */
async function codexOn(machine) {
  await ready(machine, 'codex');
  const fake = await fakeOf(machine, 'codex');
  await fake.signIn();
  return fake;
}

test('a turn on Codex: two tool calls over the protocol, text streamed, a warm follow-up on the same thread, a new chat with no history asked for it', async () => {
  const machine = await machineFor();
  const fake = await codexOn(machine);
  await fake.script([
    [{ say: 'Looking.' }, { call: { tool: 'search', args: { query: 'lighthouse' } } }, { call: { tool: 'count', args: { of: 'stays' } } },
      { usage: { inputTokens: 900, outputTokens: 80, cachedInputTokens: 600 } }, { say: 'Two lighthouse tickets.' }],
    [{ say: 'Still two.' }],
  ]);
  const runner = await openRunner({ machine, answer: answers });
  runner.send(runTurn({ turn_id: 't1', chat: 'chat-1', way: 'codex', question: 'Who got tickets?', history: [{ role: 'user', text: 'Hello' }, { role: 'assistant', text: 'Hi.' }] }));
  const first = await runner.ended('t1');
  assert.equal(first.kind, 'done', JSON.stringify(runner.events('t1')));
  assert.equal(first.end, 'done');
  assert.deepEqual(first.tokens, { input: 900, output: 80, cache_read: 600 });
  assert.deepEqual(runner.events('t1')[0], { type: 'turn_event', turn_id: 't1', kind: 'started', reused: false });
  const calls = runner.heard.filter(message => message.type === 'tool_call');
  assert.deepEqual(calls.map(call => [call.turn_id, call.name, call.args]), [['t1', 'search', { query: 'lighthouse' }], ['t1', 'count', { of: 'stays' }]]);
  const results = (await fake.seen()).filter(line => line.answered !== undefined);
  assert.deepEqual(results.map(line => [line.tool, line.result.success, line.result.contentItems[0].text]), [['search', true, 'Found 2 for lighthouse.'], ['count', true, 'Counted 7 stays.']]);
  assert.equal(runner.text('t1'), 'Looking.Two lighthouse tickets.');
  assert.equal(runner.events('t1').filter(event => event.kind === 'message').length, 2);
  const injected = (await fake.seen()).filter(line => line.method === 'thread/inject_items');
  assert.deepEqual(injected[0].params.items.map((/** @type {any} */ item) => [item.role, item.content[0].text]), [['user', 'Hello'], ['assistant', 'Hi.']]);

  runner.send(runTurn({ turn_id: 't2', chat: 'chat-1', way: 'codex', question: 'And now?' }));
  assert.equal((await runner.ended('t2')).end, 'done');
  assert.deepEqual(runner.events('t2')[0], { type: 'turn_event', turn_id: 't2', kind: 'started', reused: true });
  assert.equal((await fake.seen()).filter(line => line.method === 'thread/start').length, 1, 'the follow-up is on the warm thread');
  assert.equal(runner.text('t2'), 'Still two.');

  runner.send(runTurn({ turn_id: 't3', chat: 'chat-2', way: 'codex', question: 'Anything?' }));
  await runner.next('the miss asks for history', message => message.type === 'need_history' && message.turn_id === 't3');
  assert.equal(runner.events('t3').length, 0, 'a miss starts no turn');

  runner.send(runTurn({ turn_id: 't4', chat: 'chat-1', way: 'codex', question: 'Again?', key: { level: 'none' } }));
  await runner.next('a changed session key is a miss', message => message.type === 'need_history' && message.turn_id === 't4');
  assert.deepEqual(runner.heard.filter(message => message.type === 'evicted').map(message => [message.chat, message.why]), [['chat-1', 'replaced']]);
  await until('the changed key dropped the old thread', async () => (await fake.seen()).some(line => line.method === 'thread/unsubscribe'));
  assert.equal(await runner.close(), 0);
});

test('Codex: a stop interrupts the turn and drops its thread, an eviction drops the thread, a sign-in expiry and a Codex that exits mid-turn are their failures', async () => {
  const machine = await machineFor();
  const fake = await codexOn(machine);
  await fake.script([
    [{ say: 'Reading.' }, { hold: true }],
    [{ say: 'Done.' }],
    [{ fail: { message: 'Your access token could not be refreshed.', codexErrorInfo: 'unauthorized' } }],
    [{ say: 'Partly.' }, { exit: true }],
  ]);
  /** @param {string} chat */
  const evictions = chat => runner.heard.filter(message => message.type === 'evicted' && message.chat === chat).map(message => message.why);
  const runner = await openRunner({ machine, answer: answers });
  runner.send(runTurn({ turn_id: 's1', chat: 'chat-1', way: 'codex', question: 'Read on.', history: [] }));
  await runner.next('the held turn streamed', message => message.turn_id === 's1' && message.kind === 'delta');
  runner.send({ type: 'stop_turn', turn_id: 's1' });
  const stopped = await runner.ended('s1');
  assert.deepEqual([stopped.kind, stopped.end], ['done', 'stopped']);
  await until('Codex was told to interrupt', async () => (await fake.seen()).some(line => line.method === 'turn/interrupt'));
  await until('the stopped turn\'s thread was let go', async () => (await fake.seen()).some(line => line.method === 'thread/unsubscribe'));
  assert.deepEqual(evictions('chat-1'), ['ended']);
  runner.send(runTurn({ turn_id: 's2a', chat: 'chat-1', way: 'codex', question: 'Again.' }));
  await runner.next('a stopped turn\'s chat is a miss', message => message.type === 'need_history' && message.turn_id === 's2a');

  runner.send(runTurn({ turn_id: 's2', chat: 'chat-1', way: 'codex', question: 'Again.', history: [] }));
  assert.equal((await runner.ended('s2')).end, 'done');
  assert.equal(runner.events('s2')[0].reused, false);
  runner.send({ type: 'evict', req_id: 'e1', chat: 'chat-1' });
  const evicted = await runner.next('the eviction is told', message => message.type === 'evict_result' && message.req_id === 'e1');
  assert.deepEqual(evicted.chats, ['chat-1']);
  assert.deepEqual(evictions('chat-1'), ['ended', 'asked']);
  assert.equal((await fake.seen()).filter(line => line.method === 'thread/unsubscribe').length, 2);
  runner.send(runTurn({ turn_id: 's3', chat: 'chat-1', way: 'codex', question: 'After the eviction?' }));
  await runner.next('the evicted chat is a miss', message => message.type === 'need_history' && message.turn_id === 's3');

  runner.send(runTurn({ turn_id: 's4', chat: 'chat-1', way: 'codex', question: 'Signed in?', history: [] }));
  const expired = await runner.ended('s4');
  assert.deepEqual([expired.kind, expired.error, expired.reason, expired.subscription, expired.detail, expired.message],
    ['failed', 'login', 'signed_out', 'chatgpt', 'Your access token could not be refreshed.', undefined]);
  runner.send(runTurn({ turn_id: 's5', chat: 'chat-1', way: 'codex', question: 'Signed in now?' }));
  await runner.next('a sign-in expiry drops the session', message => message.type === 'need_history' && message.turn_id === 's5');

  runner.send(runTurn({ turn_id: 's6', chat: 'chat-1', way: 'codex', question: 'Still there?', history: [] }));
  const crashed = await runner.ended('s6');
  assert.deepEqual([crashed.kind, crashed.error, crashed.reason], ['failed', 'model', 'exited']);
  assert.match(crashed.detail, /^Codex stopped/u);
  await fake.script([[{ say: 'Back.' }]]);
  runner.send(runTurn({ turn_id: 's7', chat: 'chat-1', way: 'codex', question: 'Back?', history: [] }));
  assert.equal((await runner.ended('s7')).end, 'done', 'the next turn starts a new Codex');
  assert.equal((await fake.starts()).length, 2);
  assert.equal(await runner.close(), 0);
});

test('Codex: a turn whose program is not on this Mac is a downloading failure, and a login state reads the account', async () => {
  const machine = await machineFor();
  const runner = await openRunner({ machine, answer: answers });
  runner.send(runTurn({ turn_id: 'd1', chat: 'chat-1', way: 'codex', question: 'Here?', history: [] }));
  const absent = await runner.ended('d1');
  assert.deepEqual([absent.kind, absent.reason, absent.message], ['failed', 'downloading', undefined]);
  await codexOn(machine);
  runner.send({ type: 'login', req_id: 'l1', action: 'state', payload: {}, door: { url: 'http://127.0.0.1:9/', bearer: 'door-pass' } });
  const state = await runner.next('the login state is told', message => message.type === 'login_result' && message.req_id === 'l1');
  assert.equal(state.state.claude.state, 'absent');
  assert.deepEqual([state.state.chatgpt.state, state.state.chatgpt.account, state.state.chatgpt.plan], ['signed_in', 'person-a@example.com', 'plus']);
  assert.equal(await runner.close(), 0);
});

test('Codex: a turn replacing a warm session, a second turn and an eviction sent together for one chat never run at once, and a refused history lets its thread go', async () => {
  const machine = await machineFor();
  const fake = await codexOn(machine);
  await fake.script([[{ say: 'Hi.' }], [{ say: 'Reading.' }, { hold: true }]]);
  const runner = await openRunner({ machine, answer: answers });
  runner.send(runTurn({ turn_id: 'r0', chat: 'chat-1', way: 'codex', question: 'Hello', history: [] }));
  assert.equal((await runner.ended('r0')).end, 'done');
  runner.send(runTurn({ turn_id: 'r1', chat: 'chat-1', way: 'codex', question: 'Read on.', history: [{ role: 'user', text: 'Hello' }], key: { day: '2026-11-30' } }));
  runner.send(runTurn({ turn_id: 'r2', chat: 'chat-1', way: 'codex', question: 'And this?', history: [], key: { level: 'none' } }));
  runner.send({ type: 'evict', req_id: 'e1', chat: 'chat-1' });
  const second = await runner.ended('r2');
  assert.deepEqual([second.kind, second.reason], ['failed', 'answering']);
  assert.equal(runner.events('r2').length, 1, 'the second turn starts nothing');
  const first = await runner.ended('r1');
  assert.deepEqual([first.kind, first.end], ['done', 'stopped']);
  const evicted = await runner.next('the eviction is told', message => message.type === 'evict_result' && message.req_id === 'e1');
  assert.deepEqual(evicted.chats, ['chat-1']);
  assert.deepEqual(runner.heard.filter(message => message.type === 'evicted').map(message => [message.chat, message.why]), [['chat-1', 'replaced'], ['chat-1', 'asked']]);
  await until('both threads were let go', async () => (await fake.seen()).filter(line => line.method === 'thread/unsubscribe').length === 2);
  runner.send(runTurn({ turn_id: 'r3', chat: 'chat-1', way: 'codex', question: 'After?' }));
  await runner.next('the evicted chat is a miss', message => message.type === 'need_history' && message.turn_id === 'r3');

  await writeFile(join(fake.dir, 'refuse'), JSON.stringify('thread/inject_items'));
  runner.send(runTurn({ turn_id: 'r4', chat: 'chat-2', way: 'codex', question: 'Earlier?', history: [{ role: 'user', text: 'Hello' }] }));
  const refused = await runner.ended('r4');
  assert.deepEqual([refused.kind, refused.reason], ['failed', 'exited']);
  assert.match(refused.detail, /refuses thread\/inject_items/u);
  const seen = await fake.seen();
  const thread = seen.filter(line => line.method === 'thread/inject_items').at(-1).params.threadId;
  assert.ok(seen.some(line => line.method === 'thread/unsubscribe' && line.params.threadId === thread), 'the refused thread was let go');
  assert.deepEqual(runner.heard.filter(message => message.type === 'evicted' && message.chat === 'chat-2').map(message => message.why), ['ended']);
  assert.equal(await runner.close(), 0);
});
