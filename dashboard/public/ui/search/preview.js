// @ts-check
/** @import { SearchRow, Track, TrackPlay } from '../../pages.js' */
import { dayAt } from '../../lib/home-clock.js';
import { esc } from '../../lib/html.js';
import { familyWords } from '../../lib/kinds.js';
import { clock, count, counted, dateTitle, monthName, monthShort, rowDay } from '../../lib/words.js';
import {
  ARRIVES, button, figureRowReading, listRow, listRows, listRowReading, matched, sectionLabel, thingLead, thingRow,
  weekFigure,
} from '../kit/index.js';
import { LISTENING, SCREEN } from './query.js';

/**
 * @typedef {Extract<SearchRow, { kind: 'track' }>} TrackRow
 * @typedef {Extract<SearchRow, { kind: 'sitting' }>} SittingRow
 * @typedef {{ track: { title: string, artist: string | null }, page: Track | null, plays: TrackPlay[], next: string | null,
 *   paging?: boolean, failed?: string }} TrackRead
 */

/**
 * @param {TrackRead} read
 * @param {string} today
 */
export function trackFacts({ track, page, plays, next }, today) {
  return {
    plays: page ? page.total : null,
    album: page?.album ?? '',
    list: plays,
    bars: (page?.bars ?? []).map(each => ({ month: each.month, n: each.plays })),
    first: page?.first_day ? rowDay(page.first_day, today) : '',
    last: page?.last_day ? rowDay(page.last_day, today) : '',
    more: next !== null,
    artist: track.artist ?? '',
  };
}

/**
 * @param {{ lead: string, title: string, line: string }} head
 */
const headOf = ({ lead, title, line }) => `<header class="sx-thing__head"><span class="sx-thing__lead" aria-hidden="true">${lead}</span>`
  + `<div class="sx-thing__names"><h2 class="sx-thing__title mac-title-2">${esc(title)}</h2>`
  + (line ? `<p class="sx-thing__line mac-body">${esc(line)}</p>` : '') + '</div></header>';

/**
 * @param {TrackRead} read
 * @param {string} today
 */
export function trackPage(read, today) {
  const facts = trackFacts(read, today);
  const head = headOf({ lead: thingLead.art(familyWords(LISTENING).icon), title: read.track.title,
    line: [facts.artist, facts.album].filter(Boolean).join(' · ') });
  if (facts.plays === null) return `<div class="sx-thing">${head}${figureRowReading()}${listRows(listRowReading(6, 3))}</div>`;
  const figure = weekFigure({
    amount: count(facts.plays), words: facts.plays === 1 ? 'play' : 'plays',
    line: [facts.first && `First ${facts.first}`, facts.last && `last ${facts.last}`].filter(Boolean).join(' · '),
    bars: facts.bars.map(each => ({ count: each.n, words: monthName(each.month),
      spoken: `${monthName(each.month)}, ${counted(each.n, 'play')}` })),
    labels: facts.bars.map(each => monthShort(`${each.month}-01`).slice(0, 1)),
    label: `${read.track.title}, plays a month`,
  });
  const rows = facts.list.map(play => listRow({ title: dateTitle(play.day, today), value: [play.clock, play.app].filter(Boolean).join(' · '),
    short: true, attrs: { 'data-search-play': play.day } })).join('');
  const more = read.failed ? `<p class="sx-unread mac-footnote">${esc(read.failed)}</p>`
    + button('Try again', { variant: 'plain', size: 'sm', attrs: { 'data-search-earlier': '' } })
    : facts.more ? button(read.paging ? 'Reading…' : 'Earlier', { variant: 'plain', size: 'sm', busy: Boolean(read.paging),
      attrs: { 'data-search-earlier': '' } }) : '';
  return `<div class="sx-thing ${ARRIVES}">${head}${figure}${sectionLabel('Plays')}${listRows(rows)}${more}</div>`;
}

/**
 * @param {SittingRow} sitting
 * @param {string} today
 */
export function sittingPage(sitting, today) {
  const at = sitting.when.kind === 'at' ? sitting.when.at_ms : null;
  const when = at === null ? '' : `${dateTitle(dayAt(at).day, today)} ${clock(at)}`;
  const head = headOf({ lead: thingLead.square(familyWords(SCREEN).icon), title: sitting.title,
    line: [familyWords(SCREEN).label, when].filter(Boolean).join(' · ') });
  const said = sitting.said ? `<p class="sx-thing__said mac-reading">${matched(sitting.said)}</p>` : '';
  const windows = sitting.windows.map((window, at) => {
    const time = window.when?.kind === 'at' ? clock(window.when.at_ms) : '';
    return thingRow({
      lead: thingLead.square(familyWords(SCREEN).icon), title: window.title, when: time, line: window.line ?? '',
      attrs: { 'data-search-window': at, 'aria-label': [window.title, window.app, time].filter(Boolean).join(', ') },
    });
  }).join('');
  const day = button('Open the day', { variant: 'secondary', size: 'sm', icon: 'days', attrs: { 'data-search-day': '' } });
  return `<div class="sx-thing ${ARRIVES}">${head}${said}`
    + (windows && sitting.windows_line ? sectionLabel(sitting.windows_line) : '')
    + (windows ? `<div class="ck-trows">${windows}</div>` : '')
    + `<div class="sx-thing__acts">${day}</div></div>`;
}

/**
 * @param {{ lead: string, title: string, line: string }} head
 * @param {string} open
 */
export const namedPage = (head, open) => `<div class="sx-thing ${ARRIVES}">${headOf(head)}<div class="sx-thing__acts">`
  + `${button(open, { variant: 'secondary', size: 'sm', attrs: { 'data-search-go': '' } })}</div></div>`;

/**
 * @param {string} words
 * @param {boolean} retry
 */
export const previewFailed = (words, retry) => `<div class="sx-thing"><p class="sx-unread mac-body">${esc(words)}</p>`
  + (retry ? button('Try again', { variant: 'plain', size: 'sm', attrs: { 'data-search-preview-retry': '' } }) : '') + '</div>';

/** @param {string} words */
export const previewNone = words => `<div class="sx-thing"><p class="sx-unread mac-body">${esc(words)}</p></div>`;
