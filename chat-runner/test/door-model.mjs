// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeCompletions } from './fake/completions.mjs';
import { answers, machineFor, openRunner, runTurn, SPECS } from './harness.mjs';
import { until } from './until.mjs';

const PASS = 'door-pass-0000';

/** @param {any[]} messages */
const said = messages => messages.map(message => [message.role, typeof message.content === 'string' ? message.content : (message.content ?? []).map((/** @type {any} */ part) => part.text ?? '').join('')]);

test('a turn on a door model through Pi: two tool calls over the protocol, the door\'s completions reached with its pass, a warm follow-up from the session, a new chat with no history asked for it, a title', async t => {
  const machine = await machineFor();
  const completions = await fakeCompletions({ bearer: PASS });
  t.after(() => completions.close());
  const reach = { url: completions.url, bearer: PASS };
  completions.script([
    { calls: [{ name: 'search', args: { query: 'lighthouse' } }, { name: 'count', args: { of: 'stays' } }] },
    { say: 'Two lighthouse tickets.' },
    { say: 'Still two.' },
    { say: 'Lighthouse tickets' },
  ]);
  const runner = await openRunner({ machine, answer: answers });
  t.after(() => runner.kill());
  runner.send(runTurn({ turn_id: 't1', chat: 'chat-1', way: 'door', question: 'Who got tickets?', completions: reach,
    history: [{ role: 'user', text: 'Hello', at_ms: 1_000 }, { role: 'assistant', text: 'Hi.', at_ms: 2_000 }] }));
  const first = await runner.ended('t1');
  assert.deepEqual([first.kind, first.end], ['done', 'done'], JSON.stringify(runner.events('t1')));
  assert.ok(first.tokens.output > 0, JSON.stringify(first.tokens));
  const calls = runner.heard.filter(message => message.type === 'tool_call');
  assert.deepEqual(calls.map(call => [call.name, call.args]).sort(), [['count', { of: 'stays' }], ['search', { query: 'lighthouse' }]]);
  assert.equal(runner.text('t1'), 'Two lighthouse tickets.');
  assert.ok(completions.asked.every(asked => asked.authorization === `Bearer ${PASS}` && asked.model === SPECS.door.id));
  assert.ok(['search', 'count'].every(name => completions.asked[0]?.tools.includes(name)), JSON.stringify(completions.asked[0]?.tools));
  const [system, ...asked] = said(completions.asked[0]?.messages ?? []);
  assert.equal(system?.[0], 'system');
  assert.match(system?.[1] ?? '', /declare const tools: \{ search\(args/u, 'code mode declares the door\'s tools first');
  assert.ok(system?.[1].endsWith('<instructions>\nYou answer from the person\'s record.\n</instructions>'), system?.[1]);
  assert.deepEqual(asked, [['user', 'Hello'], ['assistant', 'Hi.'], ['user', 'Who got tickets?']]);
  const results = said(completions.asked[1]?.messages ?? []).filter(([role]) => role === 'tool').map(([, text]) => text).sort();
  assert.deepEqual(results, ['Counted 7 stays.', 'Found 2 for lighthouse.']);

  runner.send(runTurn({ turn_id: 't2', chat: 'chat-1', way: 'door', question: 'And now?', completions: reach }));
  assert.equal((await runner.ended('t2')).end, 'done');
  assert.equal(runner.events('t2')[0].reused, true);
  const warm = said(completions.asked[2]?.messages ?? []);
  assert.deepEqual(warm.slice(1, 4), [['user', 'Hello'], ['assistant', 'Hi.'], ['user', 'Who got tickets?']]);
  assert.deepEqual(warm.slice(-2), [['assistant', 'Two lighthouse tickets.'], ['user', 'And now?']], 'the warm session holds the turn before');
  assert.equal(runner.text('t2'), 'Still two.');

  runner.send(runTurn({ turn_id: 't3', chat: 'chat-2', way: 'door', question: 'Anything?', completions: reach }));
  await runner.next('the miss asks for history', message => message.type === 'need_history' && message.turn_id === 't3');

  runner.send({ type: 'title', req_id: 'n1', way: 'door', model_spec: SPECS.door, question: 'Who got tickets?', answer: 'Two lighthouse tickets.', completions: reach });
  assert.equal((await runner.next('the title is told', message => message.type === 'title_result')).title, 'Lighthouse tickets');
  assert.deepEqual(said(completions.asked.at(-1)?.messages ?? []).at(-1), ['user', 'Question: Who got tickets?\n\nAnswer: Two lighthouse tickets.']);
  assert.equal(await runner.close(), 0);
  await completions.close();
});

test('a door model: a stop aborts the held request and drops the session, an eviction drops the session, a refused model call is its failure', async t => {
  const machine = await machineFor();
  const completions = await fakeCompletions({ bearer: PASS });
  t.after(() => completions.close());
  const reach = { url: completions.url, bearer: PASS };
  completions.script([{ hold: true }, { say: 'Done.' }, { say: 'Still done.' }, { status: 402, error: 'insufficient credits' }]);
  const runner = await openRunner({ machine, answer: answers });
  t.after(() => runner.kill());
  runner.send(runTurn({ turn_id: 's1', chat: 'chat-1', way: 'door', question: 'Read on.', completions: reach, history: [] }));
  await until('the model call is held', () => completions.held() === 1);
  runner.send({ type: 'stop_turn', turn_id: 's1' });
  const stopped = await runner.ended('s1');
  assert.deepEqual([stopped.kind, stopped.end], ['done', 'stopped']);
  await until('the held request was let go', () => completions.held() === 0);

  runner.send(runTurn({ turn_id: 's2a', chat: 'chat-1', way: 'door', question: 'Again.', completions: reach }));
  await runner.next('a stopped turn\'s chat is a miss', message => message.type === 'need_history' && message.turn_id === 's2a');

  runner.send(runTurn({ turn_id: 's2', chat: 'chat-1', way: 'door', question: 'Again.', completions: reach, history: [] }));
  assert.equal((await runner.ended('s2')).end, 'done');
  runner.send(runTurn({ turn_id: 's2b', chat: 'chat-1', way: 'door', question: 'Warm?' }));
  assert.equal((await runner.ended('s2b')).end, 'done');
  assert.equal(runner.events('s2b')[0].reused, true, 'a warm turn names no completions: it reaches the door with the pass its session opened with');
  assert.ok(completions.asked.every(asked => asked.authorization === `Bearer ${PASS}`));
  runner.send({ type: 'evict', chat: 'chat-1' });
  assert.deepEqual((await runner.next('the eviction is told', message => message.type === 'evict_result')).chats, ['chat-1']);
  assert.deepEqual(runner.heard.filter(message => message.type === 'evicted').map(message => message.why), ['ended', 'asked']);
  runner.send(runTurn({ turn_id: 's3', chat: 'chat-1', way: 'door', question: 'After?', completions: reach }));
  await runner.next('the evicted chat is a miss', message => message.type === 'need_history' && message.turn_id === 's3');

  runner.send(runTurn({ turn_id: 's4', chat: 'chat-1', way: 'door', question: 'Credits?', completions: reach, history: [] }));
  const refused = await runner.ended('s4');
  assert.deepEqual([refused.kind, refused.error, refused.reason, refused.message], ['failed', 'model', 'credits', undefined], JSON.stringify(refused));
  assert.match(refused.detail, /402|insufficient credits/u);
  assert.equal(await runner.close(), 0);
  await completions.close();
});
