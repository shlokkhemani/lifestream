// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { answers, fakeOf, machineFor, openRunner, ready, runTurn, running, SPECS, toolEndpoint } from './harness.mjs';
import { until } from './until.mjs';

const BEARER = 'tools-pass-0000000000000000000000000000000000000000';

/** @param {string} machine */
async function claudeOn(machine) {
  await ready(machine, 'claude');
  const fake = await fakeOf(machine, 'claude');
  await fake.signIn();
  return fake;
}

/** @param {Awaited<ReturnType<typeof fakeOf>>} fake */
const chatStarts = async fake => (await fake.starts()).filter(line => Array.isArray(line.argv) && line.argv[0] === '-p' && line.argv.includes('--mcp-config'));

test('a turn on Claude Code: its scratch emptied at start, two tool calls through the door\'s tool endpoint, the history replayed once, a warm follow-up in the same process, a title, an eviction ending the process and its files', async () => {
  const machine = await machineFor();
  const fake = await claudeOn(machine);
  const scratch = join(machine, 'scratch', 'chat');
  await mkdir(scratch, { recursive: true });
  await writeFile(join(scratch, 'left-by-a-crash.prompt.md'), 'old words');
  const tools = await toolEndpoint({ bearer: BEARER, answer: answers });
  await fake.script([
    [{ say: 'Looking.' }, { calls: [{ tool: 'search', args: { query: 'lighthouse' } }, { tool: 'count', args: { of: 'stays' } }] }, { say: 'Two lighthouse tickets.' }],
    [{ say: 'Still two.' }],
  ]);
  const runner = await openRunner({ machine });
  assert.deepEqual(await readdir(scratch).catch(() => []), [], 'the runner empties its scratch when it starts');
  runner.send(runTurn({ turn_id: 't1', chat: 'chat-1', way: 'claude', question: 'Who got tickets?', tool_endpoint: tools.reach,
    history: [{ role: 'user', text: 'Hello' }, { role: 'assistant', text: 'Hi.' }] }));
  const first = await runner.ended('t1');
  assert.deepEqual([first.kind, first.end, first.model], ['done', 'done', 'claude-opus-5-5'], JSON.stringify(runner.events('t1')));
  assert.deepEqual(first.tokens, { input: 1000, output: 200, cache_read: 800 });
  assert.deepEqual(tools.called.map(call => [call.name, call.args]).sort(), [['count', { of: 'stays' }], ['search', { query: 'lighthouse' }]]);
  assert.equal(runner.heard.filter(message => message.type === 'tool_call').length, 0, 'Claude Code calls the tool endpoint itself');
  assert.equal(runner.text('t1'), 'Looking.Two lighthouse tickets.');
  const asked = (await fake.seen()).filter(line => line.asked !== undefined);
  assert.match(asked[0].asked, /^\[The conversation so far, which you answered before:\]\n\nQuestion: Hello\n\nYour answer: Hi\.\n\n\[The question now:\]\n\nWho got tickets\?$/u);
  assert.equal(asked[0].effort, 'medium');
  const [started] = await chatStarts(fake);
  const files = (await fake.starts()).find(line => line.config_mode !== undefined);
  assert.deepEqual([files.config_mode, files.prompt_mode], ['600', '600']);
  const kept = await readdir(scratch);
  assert.equal(kept.length, 2, `the prompt and the tools' address, while the process runs: ${kept}`);
  const toolsFile = /** @type {string} */ (kept.find(name => name.endsWith('.tools.json')));
  assert.deepEqual(JSON.parse(await readFile(join(scratch, toolsFile), 'utf8')).mcpServers.lifestream, { type: 'http', url: tools.reach.url, headers: { Authorization: `Bearer ${BEARER}` } });
  assert.equal(await readFile(join(scratch, /** @type {string} */ (kept.find(name => name.endsWith('.prompt.md')))), 'utf8'), 'You answer from the person\'s record.');

  runner.send(runTurn({ turn_id: 't2', chat: 'chat-1', way: 'claude', question: 'And now?', tool_endpoint: tools.reach }));
  assert.equal((await runner.ended('t2')).end, 'done');
  assert.equal(runner.events('t2')[0].reused, true);
  assert.equal((await chatStarts(fake)).length, 1, 'the follow-up is asked of the same process');
  assert.equal((await fake.seen()).filter(line => line.asked !== undefined)[1].asked, 'And now?', 'a warm turn sends the question alone');

  runner.send({ type: 'title', req_id: 'n1', way: 'claude', model_spec: SPECS.claude, question: 'Who got tickets?', answer: 'Two lighthouse tickets.' });
  const titled = await runner.next('the title is told', message => message.type === 'title_result' && message.req_id === 'n1');
  assert.equal(titled.title, 'A synthetic title');
  const titleAsked = (await fake.seen()).find(line => line.title !== undefined);
  assert.equal(titleAsked.title, 'Question: Who got tickets?\n\nAnswer: Two lighthouse tickets.');
  assert.equal(titleAsked.effort, 'low');

  runner.send({ type: 'evict', req_id: 'e1', chat: 'chat-1' });
  assert.deepEqual((await runner.next('the eviction is told', message => message.type === 'evict_result')).chats, ['chat-1']);
  assert.deepEqual(runner.heard.filter(message => message.type === 'evicted').map(message => [message.chat, message.why, message.req_id]), [['chat-1', 'asked', 'e1']]);
  await until('the evicted process ended', () => !running(started.pid));
  await until('its two files went with it', async () => (await readdir(scratch)).length === 0);
  runner.send(runTurn({ turn_id: 't3', chat: 'chat-1', way: 'claude', question: 'After?', tool_endpoint: tools.reach }));
  await runner.next('the evicted chat is a miss', message => message.type === 'need_history' && message.turn_id === 't3');
  assert.equal(await runner.close(), 0);
  await tools.close();
});

test('Claude Code: a stop ends the process, a sign-in expiry and a process that exits mid-turn are their failures', async () => {
  const machine = await machineFor();
  const fake = await claudeOn(machine);
  const tools = await toolEndpoint({ bearer: BEARER, answer: answers });
  await fake.script([
    [{ say: 'Reading.' }, { hold: true }],
    [{ say: 'Partly.' }, { exit: true }],
    [{ signedOut: true }],
  ]);
  const runner = await openRunner({ machine });
  runner.send(runTurn({ turn_id: 's1', chat: 'chat-1', way: 'claude', question: 'Read on.', tool_endpoint: tools.reach, history: [] }));
  await runner.next('the held turn streamed', message => message.turn_id === 's1' && message.kind === 'delta');
  const [held] = await chatStarts(fake);
  runner.send({ type: 'stop_turn', turn_id: 's1' });
  const stopped = await runner.ended('s1');
  assert.deepEqual([stopped.kind, stopped.end], ['done', 'stopped']);
  await until('the stopped process ended', () => !running(held.pid));
  runner.send(runTurn({ turn_id: 's2', chat: 'chat-1', way: 'claude', question: 'Again?', tool_endpoint: tools.reach }));
  await runner.next('a stopped Claude Code is a miss', message => message.type === 'need_history' && message.turn_id === 's2');
  assert.deepEqual(runner.heard.filter(message => message.type === 'evicted').map(message => [message.chat, message.why]), [['chat-1', 'ended']], 'the door hears it may revoke the session\'s pass');

  runner.send(runTurn({ turn_id: 's3', chat: 'chat-1', way: 'claude', question: 'Still there?', tool_endpoint: tools.reach, history: [] }));
  const crashed = await runner.ended('s3');
  assert.deepEqual([crashed.kind, crashed.error, crashed.reason, crashed.message], ['failed', 'model', 'exited', undefined]);
  assert.match(crashed.detail, /^exit /u);

  runner.send(runTurn({ turn_id: 's4', chat: 'chat-1', way: 'claude', question: 'Signed in?', tool_endpoint: tools.reach, history: [] }));
  const expired = await runner.ended('s4');
  assert.deepEqual([expired.kind, expired.error, expired.reason, expired.subscription, expired.message], ['failed', 'login', 'signed_out', 'claude', undefined]);
  assert.equal(typeof expired.detail, 'string');
  assert.equal(existsSync(join(fake.dir, 'auth.json')), false);
  runner.send(runTurn({ turn_id: 's5', chat: 'chat-1', way: 'claude', question: 'Now?', tool_endpoint: tools.reach }));
  await runner.next('a sign-in expiry drops the session', message => message.type === 'need_history' && message.turn_id === 's5');
  assert.equal(await runner.close(), 0);
  await tools.close();
});
