// @ts-check
/** @import { CallRecording, DayMoment, Made, MomentRecord } from './pages.js' */
import { esc } from './lib/html.js';
import { sectionLabel } from './ui/kit/index.js';
import { inspectorOf } from './ui/days/inspector.js';
import { callRecording } from './ui/days/viewers.js';
import { dayRow, plainCount, saidRun, stayRows } from './kit-gallery-days.js';

/** @param {string} label @param {string} html @param {string} [shot] */
const specimen = (label, html, shot = '') => `<div class="gallery__specimen"><p class="gallery__label mac-mono-label">${esc(label)}</p>`
  + (shot ? `<div class="gallery__window gallery__call" data-shot="${esc(shot)}">${html}</div>` : html) + '</div>';
/** @param {string} name @param {string} body */
const group = (name, body) => `<section class="gallery__group">${sectionLabel(name)}${body}</section>`;

/** @type {{ day: string, moment: DayMoment }} */
const ALONE = {
 "day": "2026-10-05",
 "moment": {
  "key": "e1",
  "row": "e1",
  "kind": "call",
  "icon": "call",
  "title": "Zoom",
  "name": "Zoom",
  "near": null,
  "start_ms": 1791189000000,
  "end_ms": 1791190200000,
  "untimed": null,
  "length_ms": null,
  "way": null,
  "products": [],
  "people": [],
  "place": null,
  "out": null,
  "record": {
   "source": "audio:local:macbook-pro-0001",
   "kind": "mic-recording",
   "key": "20261005T083000.000Z"
  },
  "letter": null,
  "marks": [],
  "pictures": [],
  "source": {
   "records": [
    {
     "source": "audio:local:macbook-pro-0001",
     "kind": "mic-recording",
     "key": "20261005T083000.000Z",
     "at_ms": 1791189000000
    },
    {
     "source": "audio:local:macbook-pro-0001",
     "kind": "sound-recording",
     "key": "20261005T083000.000Z",
     "at_ms": 1791189011000
    },
    {
     "source": "audio:local:macbook-pro-0001",
     "kind": "mic-recording",
     "key": "20261005T084000.000Z",
     "at_ms": 1791189602000
    },
    {
     "source": "audio:local:macbook-pro-0001",
     "kind": "sound-recording",
     "key": "20261005T084000.000Z",
     "at_ms": 1791189608000
    }
   ],
   "more": 0,
   "units": [
    {
     "family": "callaudio",
     "unit": "audio:local:macbook-pro-0001/mic-recording/20261005T083000.000Z"
    }
   ],
   "atoms": 7,
   "start_ms": 1791189000000,
   "end_ms": 1791190200000
  },
  "view": {
   "figure": {
    "length_ms": 1200000,
    "words": null,
    "label": "Call"
   },
   "group": "",
   "name": "Zoom",
   "others": [],
   "week": null,
   "recording": {
    "summary": "You and they went over the lease renewal; you will send the signed copy.",
    "stopped_ms": null,
    "stopped": null,
    "turns": [
     {
      "at_ms": 1791189001000,
      "mine": true,
      "who": "You",
      "words": "Hello, can you hear me?",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "mic-recording",
        "key": "20261005T083000.000Z"
       },
       "from_ms": 1000,
       "to_ms": 4000
      }
     },
     {
      "at_ms": 1791189011000,
      "mine": false,
      "who": "Them",
      "words": "Yes, I can hear you.",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "sound-recording",
        "key": "20261005T083000.000Z"
       },
       "from_ms": 11000,
       "to_ms": 14000
      }
     },
     {
      "at_ms": 1791189021000,
      "mine": true,
      "who": "You",
      "words": "Good. Shall we go over the lease?",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "mic-recording",
        "key": "20261005T083000.000Z"
       },
       "from_ms": 21000,
       "to_ms": 24000
      }
     },
     {
      "at_ms": 1791189031000,
      "mine": false,
      "who": "Them",
      "words": "Sure, the renewal is due next month.",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "sound-recording",
        "key": "20261005T083000.000Z"
       },
       "from_ms": 31000,
       "to_ms": 35000
      }
     },
     {
      "at_ms": 1791189602000,
      "mine": true,
      "who": "You",
      "words": "I will send the signed copy tonight.",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "mic-recording",
        "key": "20261005T084000.000Z"
       },
       "from_ms": 2000,
       "to_ms": 5000
      }
     },
     {
      "at_ms": 1791189608000,
      "mine": false,
      "who": "Them",
      "words": "Great, thanks.",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "sound-recording",
        "key": "20261005T084000.000Z"
       },
       "from_ms": 8000,
       "to_ms": 10000
      }
     }
    ],
    "unplayed": "This recording didn't play.",
    "made": {
     "by": "Model A",
     "at_ms": 1791153000000,
     "state": "done",
     "line": "Model A · today",
     "ask": {
      "family": "callaudio",
      "item": "stretch:audio:local:macbook-pro-0001/mic-recording/20261005T083000.000Z",
      "prompt": "call-transcript"
     },
     "choose": [],
     "opens": null
    },
    "summarised": {
     "by": "Model A",
     "at_ms": 1791153000000,
     "state": "done",
     "line": "Model A · today",
     "ask": {
      "family": "callaudio",
      "item": "stretch:audio:local:macbook-pro-0001/mic-recording/20261005T083000.000Z",
      "prompt": "call-summary"
     },
     "choose": [],
     "opens": null
    }
   },
   "view": "call"
  }
 }
};

/** @type {{ day: string, moment: DayMoment }} */
const JOINED = {
 "day": "2026-10-05",
 "moment": {
  "key": "e8",
  "row": "e8",
  "kind": "call",
  "icon": "call",
  "title": "Person B",
  "name": "Person B",
  "near": null,
  "start_ms": 1791196170000,
  "end_ms": 1791196800000,
  "untimed": null,
  "length_ms": null,
  "way": "They called",
  "products": [
   "Phone call"
  ],
  "people": [
   {
    "name": "Person B",
    "person": null,
    "chat": null,
    "call": {
     "source": "test-calls:local:iphone-aa01",
     "kind": "call",
     "key": "CALL-0001"
    }
   }
  ],
  "place": null,
  "out": null,
  "record": {
   "source": "test-calls:local:iphone-aa01",
   "kind": "call",
   "key": "CALL-0001"
  },
  "letter": null,
  "marks": [],
  "pictures": [],
  "source": {
   "records": [
    {
     "source": "test-calls:local:iphone-aa01",
     "kind": "call",
     "key": "CALL-0001",
     "at_ms": 1791196170000
    },
    {
     "source": "audio:local:macbook-pro-0001",
     "kind": "mic-recording",
     "key": "20261005T103000.000Z",
     "at_ms": 1791196200000
    },
    {
     "source": "audio:local:macbook-pro-0001",
     "kind": "sound-recording",
     "key": "20261005T103000.000Z",
     "at_ms": 1791196211000
    }
   ],
   "more": 0,
   "units": [
    {
     "family": "calls",
     "unit": "test-calls:CALL-0001"
    },
    {
     "family": "callaudio",
     "unit": "audio:local:macbook-pro-0001/mic-recording/20261005T103000.000Z"
    }
   ],
   "atoms": 5,
   "start_ms": 1791196170000,
   "end_ms": 1791196800000
  },
  "view": {
   "figure": {
    "length_ms": 630000,
    "words": null,
    "label": "They called"
   },
   "group": "",
   "name": "Person B",
   "others": [],
   "week": null,
   "recording": {
    "summary": "You and they settled on Saturday; you will book the table.",
    "stopped_ms": null,
    "stopped": null,
    "turns": [
     {
      "at_ms": 1791196201000,
      "mine": true,
      "who": "You",
      "words": "Are we still on for Saturday?",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "mic-recording",
        "key": "20261005T103000.000Z"
       },
       "from_ms": 1000,
       "to_ms": 3000
      }
     },
     {
      "at_ms": 1791196211000,
      "mine": false,
      "who": "Person B",
      "words": "Yes, Saturday works for me.",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "sound-recording",
        "key": "20261005T103000.000Z"
       },
       "from_ms": 11000,
       "to_ms": 14000
      }
     },
     {
      "at_ms": 1791196241000,
      "mine": true,
      "who": "You",
      "words": "I will book the table.",
      "full": true,
      "files": [],
      "tools": [],
      "marked": false,
      "heard": {
       "record": {
        "source": "audio:local:macbook-pro-0001",
        "kind": "mic-recording",
        "key": "20261005T103000.000Z"
       },
       "from_ms": 41000,
       "to_ms": 44000
      }
     }
    ],
    "unplayed": "This recording didn't play.",
    "made": {
     "by": "Model A",
     "at_ms": 1791153000000,
     "state": "done",
     "line": "Model A · today",
     "ask": {
      "family": "callaudio",
      "item": "stretch:audio:local:macbook-pro-0001/mic-recording/20261005T103000.000Z",
      "prompt": "call-transcript"
     },
     "choose": [],
     "opens": null
    },
    "summarised": {
     "by": "Model A",
     "at_ms": 1791153000000,
     "state": "done",
     "line": "Model A · today",
     "ask": {
      "family": "callaudio",
      "item": "stretch:audio:local:macbook-pro-0001/mic-recording/20261005T103000.000Z",
      "prompt": "call-summary"
     },
     "choose": [],
     "opens": null
    }
   },
   "view": "call"
  }
 }
};

const MIC = `sha256:${'a'.repeat(64)}`;
const SOUND = `sha256:${'b'.repeat(64)}`;
const STEP = { value: 'runner:runner-macbook-pro-0001/parakeet', words: 'Parakeet', note: 'Stays on MacBook Pro' };
const CLOUD = { value: 'openrouter:vendor-a/voice-1', words: 'Voice One', note: 'Sent to OpenRouter' };
const TEXT = { value: 'openrouter:vendor-a/text-1', words: 'Text One', note: 'Sent to OpenRouter' };
const AUDIO_LINE = 'Audio cannot be hidden. Choose a model on this Mac, or send parts of calls as they are.';

/** @param {DayMoment} moment */
const recordingOf = moment => /** @type {CallRecording} */ (moment.view.view === 'call' ? moment.view.recording : null);

/** @param {CallRecording} recording @param {Partial<Made>} more @returns {Made} */
const transcripts = (recording, more) => ({ .../** @type {Made} */ (recording.made), by: null, at_ms: null, choose: [], ...more });

/** @param {CallRecording} recording @param {Partial<Made>} more @returns {Made} */
const summaries = (recording, more) => ({ .../** @type {Made} */ (recording.summarised), by: null, at_ms: null, choose: [], ...more });

/**
 * @param {{ day: string, moment: DayMoment }} fixture
 * @param {(recording: CallRecording) => Partial<CallRecording>} change
 * @returns {{ day: string, moment: DayMoment }}
 */
function changed(fixture, change) {
  const copy = /** @type {{ day: string, moment: DayMoment }} */ (structuredClone(fixture));
  const recording = recordingOf(copy.moment);
  Object.assign(recording, change(recording));
  return copy;
}

/** @param {MomentRecord} ref */
const keyOf = ref => `${ref.source}\0${ref.kind}\0${ref.key}`;

/**
 * @param {{ day: string, moment: DayMoment }} fixture
 * @param {{ playing?: number, failed?: number }} [voice]
 */
function card({ day, moment }, { playing, failed } = {}) {
  const recording = recordingOf(moment);
  const audio = new Map(recording.turns.flatMap(turn => turn.heard
    ? [[keyOf(turn.heard.record), turn.heard.record.kind === 'mic-recording' ? MIC : SOUND]] : []));
  const holder = '<div class="dy-call" data-d-fill="recording">';
  let html = inspectorOf(day, moment, {}).replace(`${holder}${callRecording(recording)}</div>`,
    () => `${holder}${callRecording(recording, { audio, acts: true, owner: 'gallery:call' })}</div>`);
  for (const [n, state] of /** @type {[number | undefined, string][]} */ ([[playing, 'playing'], [failed, 'failed']])) {
    if (n === undefined) continue;
    let seen = -1;
    html = html.replace(/<li class="ck-spoken([^"]*)" data-voice=/gu, (all, more) => (seen += 1) === n
      ? `<li class="ck-spoken${more}" data-voice-state="${state}" data-voice=` : all);
  }
  return `<div class="gallery__call-card ck-panel is-open">${html}</div>`;
}

/** @type {[string, string, { day: string, moment: DayMoment }][]} */
const CALL_STATES = [
  ['done', 'Done: the summary, a rule, each turn (You in ink, the other side plain), the one model line last, as both say the same', ALONE],
  ['two-models', 'Done by two models: each block ends in its own model line',
    changed(ALONE, r => ({ summarised: summaries(r, { state: 'done', by: 'Model B', line: 'Model B · yesterday' }) }))],
  ['joined', 'Done, joined with its call record: the call’s person, its summary and turns', JOINED],
  ['transcribing', 'Transcribing: the home’s line and the turns so far, no summary yet',
    changed(ALONE, r => ({ summary: null, turns: r.turns.slice(0, 4), made: transcripts(r, { state: 'waiting', line: 'Transcribing, 2 of 4 parts' }),
      summarised: null }))],
  ['off', 'Switched off with its one-off step: Transcribe now and where it goes',
    changed(ALONE, r => ({ summary: null, turns: [], made: transcripts(r, { state: 'off', line: null, choose: [STEP] }), summarised: null }))],
  ['unset', 'Never set: the home’s line for each work and the model ready to pick',
    changed(ALONE, r => ({ summary: null, turns: [],
      made: transcripts(r, { state: 'needs', line: 'Choose a model for Call transcripts', choose: [STEP, CLOUD] }),
      summarised: summaries(r, { state: 'needs', line: 'Choose a model for Call summaries', choose: [TEXT] }) }))],
  ['not-timed', 'Not timed: the home’s need and the model that would do it',
    changed(ALONE, r => ({ summary: null, turns: [], made: transcripts(r, { state: 'needs', line: 'Model A can\'t time its words', choose: [STEP] }),
      summarised: null }))],
  ['untimed', 'No model times its words: the home’s need, its line opening Settings › Providers as the stream’s row does',
    changed(ALONE, r => ({ summary: null, turns: [], made: transcripts(r, { state: 'needs', line: 'Needs a model that times its words', opens: 'providers' }),
      summarised: null }))],
  ['unhidden', 'Audio can’t be hidden: the home’s line and its model on this Mac',
    changed(ALONE, r => ({ summary: null, turns: [], made: transcripts(r, { state: 'needs', line: AUDIO_LINE, choose: [STEP] }), summarised: null }))],
  ['older', 'Older than the range: the home’s line and Transcribe now',
    changed(ALONE, r => ({ summary: null, turns: [], made: transcripts(r, { state: 'off', line: 'Older than this stream\'s range', choose: [CLOUD] }),
      summarised: null }))],
  ['failed', 'Failed: the home’s line, another ready model, then the turns that landed',
    changed(ALONE, r => ({ summary: null, turns: r.turns.slice(0, 4), made: transcripts(r, { state: 'failed', line: '2 parts couldn\'t be read', choose: [CLOUD] }),
      summarised: null }))],
  ['stopped', 'Stopped: the turns, then the home’s stopped line',
    changed(ALONE, r => ({ stopped_ms: (r.turns[3].at_ms ?? 0) + 60_000, stopped: 'You stopped recording at 08:31', turns: r.turns.slice(0, 4) }))],
  ['text-off', 'Summaries switched off: the turns alone',
    changed(ALONE, r => ({ summary: null, summarised: summaries(r, { state: 'off', line: null }) }))],
  ['no-summary-model', 'Summaries never set: the home’s line and its model above the turns',
    changed(ALONE, r => ({ summary: null, summarised: summaries(r, { state: 'needs', line: 'Choose a model for Call summaries', choose: [TEXT] }) }))],
  ['marked', 'Opened from a search hit or a cite: its turn ringed and scrolled to',
    changed(ALONE, r => ({ turns: r.turns.map((turn, n) => ({ ...turn, marked: n === 3 })) }))],
];

const ROWS = [
  dayRow('c1', '08:30', 'call', 'Zoom', [saidRun('Lease renewal')], plainCount('20m'), { kind: 'call' }),
  dayRow('c2', '09:10', 'video', 'Meet', [saidRun('Weekly planning')], plainCount('47m'), { kind: 'call' }),
  dayRow('c3', '10:30', 'call', 'Person B', [saidRun('They called'), saidRun('Saturday dinner')], plainCount('10m'), { kind: 'call' }),
  dayRow('c4', '11:00', 'call', 'Zoom', [], plainCount('12m'), { kind: 'call' }),
];

export const calls = () => group('Calls · a recorded call on the day page, its row and its card in every state',
  specimen('The rows: icon call or video, time, the holder or the joined call’s person, the summary’s title, the length', stayRows(ROWS), 'call-rows')
  + CALL_STATES.map(([shot, label, fixture]) => specimen(label, card(fixture), `call-${shot}`)).join('')
  + specimen('A turn playing: its row lit, Pause in place of Play', card(ALONE, { playing: 1 }), 'call-playing')
  + specimen('A turn that didn’t play: the home’s line for a recording and Try again under it', card(ALONE, { failed: 1 }), 'call-unplayed'));
