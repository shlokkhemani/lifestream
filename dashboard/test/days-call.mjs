// @ts-check
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewer } from '../server.mjs';
import { openChrome } from '../tools/chrome.mjs';

/** @typedef {import('../public/pages.js').CallRecording} CallRecording */
/** @typedef {import('../public/types.js').Made} Made */
/** @typedef {import('../public/types.js').Step} Step */

const OUT = fileURLToPath(new URL('../.build/e2e/days-call/', import.meta.url));
/** @param {string} name */
const fixture = name => JSON.parse(readFileSync(new URL(`../../homelink/Tests/Fixtures/pages/${name}.json`, import.meta.url), 'utf8'));
/** @param {any} page @returns {CallRecording} */
const recordingOf = page => page.moment.view.recording;
const ALONE = recordingOf(fixture('moment.recording'));
const JOINED = recordingOf(fixture('moment.recording-joined'));
const MIC = `sha256:${'a'.repeat(64)}`;
const SOUND = `sha256:${'b'.repeat(64)}`;
/** @type {Step} */
const STEP = { value: 'runner:runner-macbook-pro-0001/parakeet', words: 'Parakeet', note: 'Stays on MacBook Pro' };
/** @type {Step} */
const OTHER = { value: 'openrouter:vendor-a/voice-1', words: 'Voice One', note: 'Sent to OpenRouter' };
/** @type {Step} */
const TEXT = { value: 'openrouter:vendor-a/text-1', words: 'Text One', note: null };
const AUDIO = 'Audio cannot be hidden. Choose a model on this Mac, or send parts of calls as they are.';
const VERBS = { transcript: { now: 'Transcribe now', again: 'Transcribe again' }, summary: { now: 'Summarise now', again: 'Summarise again' } };

/** @param {Made | null} base @param {Partial<Made>} more @returns {Made} */
const madeOf = (base, more) => ({ .../** @type {Made} */ (base), by: null, at_ms: null, choose: [], ...more });
/** @param {Partial<CallRecording>} more @returns {CallRecording} */
const alone = more => ({ ...structuredClone(ALONE), ...more });
/** @param {Partial<Made>} more */
const words = more => madeOf(ALONE.made, more);
/** @param {Partial<Made>} more */
const summed = more => madeOf(ALONE.summarised, more);

/** @type {[string, CallRecording][]} */
const STATES = [
  ['done, one model', ALONE],
  ['done, joined', JOINED],
  ['done, two models', alone({ summarised: summed({ state: 'done', by: 'Model B', line: 'Model B · yesterday' }) })],
  ['transcribing', alone({ summary: null, summarised: null, turns: ALONE.turns.slice(0, 2), made: words({ state: 'waiting', line: 'Transcribing, 1 of 3 parts' }) })],
  ['switched off', alone({ summary: null, summarised: null, turns: [], made: words({ state: 'off', line: null, choose: [STEP] }) })],
  ['switched off, no step', alone({ summary: null, summarised: null, turns: [], made: words({ state: 'off', line: null }) })],
  ['never set', alone({ summary: null, turns: [], made: words({ state: 'needs', line: 'Choose a model for Call transcripts', choose: [STEP, OTHER] }),
    summarised: summed({ state: 'needs', line: 'Choose a model for Call summaries', choose: [TEXT] }) })],
  ['not timed', alone({ summary: null, summarised: null, turns: [], made: words({ state: 'needs', line: 'Model A can\'t time its words', choose: [STEP] }) })],
  ['older than the range', alone({ summary: null, summarised: null, turns: [], made: words({ state: 'off', line: 'Older than this stream\'s range', choose: [OTHER] }) })],
  ['failed', alone({ summary: null, summarised: null, turns: ALONE.turns.slice(0, 4), made: words({ state: 'failed', line: '2 parts couldn\'t be read', choose: [OTHER] }) })],
  ['audio can\'t be hidden', alone({ summary: null, summarised: null, turns: [], made: words({ state: 'needs', line: AUDIO, choose: [STEP] }) })],
  ['stopped', alone({ stopped_ms: ALONE.turns[3].at_ms, stopped: 'You stopped recording at 08:30' })],
  ['summaries switched off', alone({ summary: null, summarised: summed({ state: 'off', line: null }) })],
  ['summaries never set', alone({ summary: null, summarised: summed({ state: 'needs', line: 'Choose a model for Call summaries', choose: [TEXT] }) })],
];

/** @param {Made | null} made @param {{ now: string, again: string }} verbs */
function madeWords(made, verbs) {
  if (!made) return [];
  const step = made.state !== 'done' && made.ask && made.choose.length ? made.choose[0] : null;
  return [...made.line ? [made.line] : [], ...step ? [[step.words, step.note ?? ''].filter(Boolean).join(' · '), verbs.now] : []];
}

/** @param {CallRecording} recording @param {(ms: number) => string} clock */
function expected(recording, clock) {
  const { made, summarised } = recording;
  const once = made?.state === 'done' && summarised?.state === 'done' && made.line !== null && made.line === summarised.line;
  const done = !made || made.state === 'done';
  return [
    ...recording.summary ? [recording.summary] : [], ...once ? [] : madeWords(summarised, VERBS.summary),
    ...done ? [] : madeWords(made, VERBS.transcript),
    ...recording.turns.flatMap(turn => [turn.who ?? '', ...turn.at_ms === null ? [] : [clock(turn.at_ms)], turn.words]),
    ...recording.stopped ? [recording.stopped] : [],
    ...done ? madeWords(made, VERBS.transcript) : [],
  ];
}

/** @type {string | undefined} */
let dir;
/** @type {import('node:http').Server | undefined} */
let viewer;
/** @type {Awaited<ReturnType<typeof openChrome>> | undefined} */
let chrome;
/** @type {object[]} */
const seen = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dashboard-days-call-'));
  const opened = await createViewer();
  viewer = opened;
  await new Promise(done => opened.listen(0, '127.0.0.1', () => done(undefined)));
  const address = /** @type {import('node:net').AddressInfo} */ (opened.address());
  chrome = await openChrome({ profile: join(dir, 'chrome'), origin: `http://127.0.0.1:${address.port}` });
  await mkdir(OUT, { recursive: true });
  await chrome.load('kit-gallery.html#group=__none__', '');
  await chrome.until("document.querySelector('#main')?.dataset.galleryReady === '1'", 'the gallery ready');
});

after(async () => {
  await writeFile(join(OUT, 'days-call.json'), JSON.stringify({ seen, thrown: chrome?.thrown }, null, 2));
  await chrome?.close();
  viewer?.closeAllConnections();
  await new Promise(done => viewer ? viewer.close(() => done(undefined)) : done(undefined));
  if (dir) await rm(dir, { recursive: true, force: true });
});

/**
 * @param {CallRecording} recording
 * @param {{ audio?: boolean }} [drawn]
 * @returns {Promise<{ texts: string[], clocks: Record<string, string>, turns: { src: string | null, until: string | null, sound: string | null }[], failed: string[], opens: { opens: string | null, words: string }[] }>}
 */
async function draw(recording, { audio = false } = {}) {
  const parts = audio ? recording.turns.flatMap(turn => turn.heard
    ? [[`${turn.heard.record.source}\0${turn.heard.record.kind}\0${turn.heard.record.key}`, turn.mine ? MIC : SOUND]] : []) : [];
  return /** @type {any} */ (await /** @type {NonNullable<typeof chrome>} */ (chrome).evaluate(`Promise.all([import('/ui/days/viewers.js'),
    import('/lib/words.js')]).then(([viewers, words]) => {
    const recording = ${JSON.stringify(recording)};
    const holder = document.createElement('div');
    holder.innerHTML = viewers.callRecording(recording, { audio: new Map(${JSON.stringify(parts)}), acts: true, owner: 'test:call' });
    const walk = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    const texts = [];
    for (let node = walk.nextNode(); node; node = walk.nextNode()) if (node.textContent.trim()) texts.push(node.textContent.trim());
    const clocks = Object.fromEntries(recording.turns.filter(turn => turn.at_ms !== null).map(turn => [turn.at_ms, words.clock(turn.at_ms)]));
    const turns = [...holder.querySelectorAll('.ck-spoken')].map(li => ({ src: li.getAttribute('data-voice-src'),
      until: li.getAttribute('data-voice-until'), sound: li.getAttribute('data-voice') }));
    const failed = [...holder.querySelectorAll('.ck-voice__failed')].map(line => line.textContent.trim());
    const opens = [...holder.querySelectorAll('button[data-ck-opens]')].map(button => ({ opens: button.getAttribute('data-ck-opens'), words: button.textContent.trim() }));
    return { texts, clocks, turns, failed, opens };
  })`));
}

test('C1: each state draws the answer’s lines, its steps and the kit’s verbs, in order, and nothing of its own', async () => {
  for (const [state, recording] of STATES) {
    const { texts, clocks } = await draw(recording);
    seen.push({ state, texts });
    assert.deepEqual(texts, expected(recording, ms => clocks[ms]), state);
  }
});

test('C2: the model line once, at the transcript’s end, when both say the same model and day; each under its own block when not', async () => {
  const one = (await draw(ALONE)).texts;
  assert.deepEqual([one.filter(text => text === 'Model A · today').length, one.at(-1)], [1, 'Model A · today']);
  const two = (await draw(alone({ summarised: summed({ state: 'done', by: 'Model B', line: 'Model B · yesterday' }) }))).texts;
  assert.deepEqual([two.indexOf('Model B · yesterday'), two.at(-1)], [1, 'Model A · today'], 'the summary’s own line under it, the transcript’s last');
  const waiting = (await draw(alone({ made: words({ state: 'waiting', line: 'Transcribing, 5 of 6 parts' }) }))).texts;
  assert.equal(waiting[1], 'Model A · today', 'a done summary beside a transcript still waiting keeps its own line');
});

test('C3: a turn’s play starts at its from_ms and stops at its to_ms, in the part its words came from', async () => {
  const { turns } = await draw(ALONE, { audio: true });
  assert.equal(turns.length, ALONE.turns.length);
  ALONE.turns.forEach((turn, n) => {
    const heard = /** @type {NonNullable<typeof turn.heard>} */ (turn.heard);
    const audio = turn.mine ? MIC : SOUND;
    const fragment = `#t=${heard.from_ms / 1000},${heard.to_ms / 1000}`;
    assert.deepEqual(turns[n], { src: `/api/life/media?hash=${encodeURIComponent(audio)}${fragment}`, until: String(heard.to_ms / 1000),
      sound: `${audio}${fragment}` }, `turn ${n}`);
  });
  const unheard = await draw(ALONE);
  assert.deepEqual(unheard.turns.map(turn => turn.sound), ALONE.turns.map(() => null), 'a turn whose part is unread plays nothing');
});

test('C4: a turn that fails to play says the answer’s line for a recording, never the voice note’s', async () => {
  const { failed } = await draw(ALONE, { audio: true });
  assert.equal(failed.length, ALONE.turns.length);
  assert.equal(ALONE.unplayed, "This recording didn't play.");
  for (const line of failed) {
    assert.ok(line.startsWith(ALONE.unplayed), line);
    assert.doesNotMatch(line, /voice note/u);
  }
  const said = 'A part of this call didn’t play.';
  assert.ok((await draw(alone({ unplayed: said }), { audio: true })).failed.every(line => line.startsWith(said)), 'whatever the home says');
});

test('C5: a need the answer opens Providers for is its line as an act, as the stream dialog’s row; one it opens nothing for stays a line', async () => {
  const LINE = 'Needs a model that times its words';
  const needs = alone({ summary: null, summarised: null, turns: [], made: words({ state: 'needs', line: LINE, opens: 'providers' }) });
  assert.deepEqual((await draw(needs)).opens, [{ opens: 'providers', words: LINE }]);
  assert.deepEqual((await draw(alone({ ...needs, made: words({ state: 'needs', line: LINE, opens: null }) }))).opens, []);
  assert.deepEqual((await draw(ALONE)).opens, [], 'done, nothing to open');
});

/** @param {{ day: string, moment: import('../public/pages.js').DayMoment }} page */
async function head(page) {
  return /** @type {string} */ (await /** @type {NonNullable<typeof chrome>} */ (chrome).evaluate(`import('/ui/days/inspector.js').then(({ inspectorOf }) => {
    const holder = document.createElement('div');
    holder.innerHTML = inspectorOf(${JSON.stringify(page.day)}, ${JSON.stringify(page.moment)}, {});
    return holder.querySelector('.ck-inspector__meta')?.textContent ?? '';
  })`));
}

test('C6: the head line is the answer’s: time · length · who called on a joined call, and every product the home sends, none filtered', async () => {
  const joined = fixture('moment.recording-joined');
  const said = await head(joined);
  assert.match(said, / · They called · Phone call$/u, said);
  const lone = fixture('moment.recording');
  assert.deepEqual(lone.moment.products, [], 'the home sends no product its title names');
  assert.doesNotMatch(await head(lone), /Zoom|called/u, 'no product, no call record, no way');
  assert.match(await head({ ...lone, moment: { ...lone.moment, products: ['Zoom'] } }), / · Zoom$/u, 'the app draws what it is sent');
});
