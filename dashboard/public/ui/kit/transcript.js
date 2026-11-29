// @ts-check
import { attributes, esc } from '../../lib/html.js';
import { clock } from '../../lib/words.js';
import { spinner } from './button.js';
import { icon } from './icon.js';
import { DIDNT_PLAY, heardFrom, voiceBar, voiceFailed } from './voice.js';

/**
 * @typedef {object} TranscriptTurn
 * @property {number | null} at_ms
 * @property {string} who
 * @property {boolean} mine
 * @property {string} words
 * @property {boolean} marked
 * @property {string | null} audio
 * @property {number} from_ms
 * @property {number | null} to_ms
 */

const faces = () => '<span class="ck-spoken__face" aria-hidden="true">'
  + `<span class="ck-voice-face" data-voice-face="play">${icon('play', { size: 'xs' })}</span>`
  + `<span class="ck-voice-face" data-voice-face="pause">${icon('pause', { size: 'xs' })}</span>`
  + `<span class="ck-voice-face" data-voice-face="loading">${spinner()}</span></span>`;

/**
 * @param {TranscriptTurn} turn
 * @param {string} owner
 * @param {string} failed
 */
function turnOf(turn, owner, failed) {
  const heard = turn.audio ? heardFrom(turn.audio, turn.from_ms / 1000, turn.to_ms === null ? null : turn.to_ms / 1000) : null;
  const bar = heard ? voiceBar({ sound: heard.sound, owner, seconds: null, src: heard.src, until: heard.until }) : {};
  const head = `<span class="ck-spoken__head"><span class="ck-spoken__who mac-headline">${esc(turn.who)}</span>`
    + `${turn.at_ms === null ? '' : `<span class="ck-spoken__at mac-mono-time">${esc(clock(turn.at_ms))}</span>`}</span>`;
  const words = `<span class="ck-spoken__words mac-body">${esc(turn.words)}</span>`;
  const body = heard
    ? `<button${attributes({ type: 'button', class: 'ck-spoken__play', 'data-voice-play': true })}>`
      + `${faces()}${head}${words}</button>${voiceFailed(failed)}`
    : `<div class="ck-spoken__play">${head}${words}</div>`;
  return `<li${attributes({ class: `ck-spoken${turn.mine ? ' is-mine' : ''}${turn.marked ? ' is-marked' : ''}`, ...bar })}>${body}</li>`;
}

/** @param {string} words */
const endLine = words => `<li class="ck-spoken-end"><span class="ck-spoken-end__mark">${icon('stopped', { size: 'xs' })}</span>`
  + `<span class="mac-subhead">${esc(words)}</span></li>`;

/**
 * @param {TranscriptTurn[]} turns
 * @param {{ owner: string, failed?: string, ended?: string | null }} drawn
 */
export const transcript = (turns, { owner, failed = DIDNT_PLAY, ended = null }) => turns.length || ended
  ? `<ol class="ck-spoken-list">${turns.map(turn => turnOf(turn, owner, failed)).join('')}${ended ? endLine(ended) : ''}</ol>` : '';
