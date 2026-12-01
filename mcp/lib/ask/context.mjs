// @ts-check
import { HANDLE } from '../pieces.mjs';
import { unnoticed } from '../shape.mjs';

/**
 * @typedef {{ dayAt: (ms: number) => { day: string } }} HomeDay
 * @typedef {{ handles: string[], next: string | null, callId: string | undefined }} CachedRead
 * @typedef {{ text: string, gave: string[] }} ReadHit
 * @typedef {{ text: string, images: unknown[], pending?: boolean, cacheable?: boolean }} ReadRan
 */

const DAY_PREFIX = /^(\d{4}-\d{2}-\d{2})(?:$|T)/u;
const WHOLE_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const HAS_OFFSET = /(?:Z|[+-]\d{2}:\d{2})$/u;
const HANDLE_NUMBER = /^([pcliwgr])([0-9]+)$/u;
const MOST_HANDLES = 12;
const MOST_PEOPLE = 8;

/**
 * @param {unknown} value
 * @param {HomeDay} home
 * @returns {string | null}
 */
function dayInHome(value, home) {
  if (typeof value !== 'string') return null;
  if (WHOLE_DAY.test(value)) return value;
  if (HAS_OFFSET.test(value)) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : home.dayAt(ms).day;
  }
  return DAY_PREFIX.exec(value)?.[1] ?? null;
}

/**
 * @param {unknown} value
 * @returns {string[] | undefined}
 */
function sortedStrings(value) {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const items = value.filter(each => typeof each === 'string' && each !== '');
  return items.length === value.length ? [...new Set(items)].sort() : undefined;
}

/**
 * @param {Record<string, unknown>} args
 * @param {string} today
 * @param {HomeDay} home
 * @returns {{ from: string | undefined, to: string | undefined } | null}
 */
function closedRange(args, today, home) {
  const from = typeof args.from === 'string' ? args.from : undefined;
  const to = typeof args.to === 'string' ? args.to : undefined;
  if (to !== undefined) {
    const toDay = dayInHome(to, home);
    return toDay !== null && toDay < today ? { from, to } : null;
  }
  if (from !== undefined && args.chat === undefined && WHOLE_DAY.test(from) && from < today) {
    return { from, to: from };
  }
  return null;
}

/**
 * @param {unknown} args
 * @param {string} today
 * @param {HomeDay} home
 * @returns {string | null}
 */
export function readKey(args, today, home) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const given = /** @type {Record<string, unknown>} */ (args);
  if (given.link !== undefined || given.cursor !== undefined || given.last !== undefined || given.arrived !== undefined) return null;

  const isV1 = given.ref !== undefined || given.chat !== undefined || given.detail !== undefined || given.history !== undefined || given.products !== undefined;

  if (!isV1) {
    /** @type {string[] | undefined} */
    let ids;
    /** @type {string | undefined} */
    let thread;
    /** @type {string | undefined} */
    let date;
    /** @type {string | undefined} */
    let from;
    /** @type {string | undefined} */
    let to;
    if (given.ids !== undefined) {
      if (!Array.isArray(given.ids) || given.ids.length === 0 || !given.ids.every(each => typeof each === 'string' && each !== '')) return null;
      ids = [...new Set(given.ids)].sort();
    } else if (given.thread !== undefined) {
      if (typeof given.thread !== 'string' || given.thread === '') return null;
      if (typeof given.date === 'string' && WHOLE_DAY.test(given.date) && given.date < today) {
        date = given.date;
      } else {
        const range = closedRange({ ...given, chat: given.thread }, today, home);
        if (range === null || range.to === undefined) return null;
        from = range.from;
        to = range.to;
      }
      thread = given.thread;
    } else if (given.date !== undefined) {
      if (typeof given.date !== 'string' || !WHOLE_DAY.test(given.date) || given.date >= today) return null;
      date = given.date;
    } else if (given.from !== undefined || given.to !== undefined) {
      const range = closedRange(given, today, home);
      if (range === null) return null;
      from = range.from;
      to = range.to;
    } else {
      return null;
    }
    return JSON.stringify({
      v: 2,
      ...(ids === undefined ? {} : { ids }),
      ...(thread === undefined ? {} : { thread }),
      ...(date === undefined ? {} : { date }),
      ...(from === undefined ? {} : { from }),
      ...(to === undefined ? {} : { to }),
      ...(given.view === undefined ? {} : { view: given.view }),
      ...(given.before === undefined ? {} : { before: given.before }),
      ...(given.after === undefined ? {} : { after: given.after }),
      ...(given.order === undefined ? {} : { order: given.order }),
      ...(given.include_history === undefined ? {} : { include_history: given.include_history }),
      ...(given.max_chars === undefined ? {} : { max_chars: given.max_chars }),
      ...(given.max_images === undefined ? {} : { max_images: given.max_images }),
      ...(given.families === undefined ? {} : { families: sortedStrings(given.families) }),
      ...(given.sources === undefined ? {} : { sources: sortedStrings(given.sources) }),
      ...(given.people === undefined ? {} : { people: sortedStrings(given.people) }),
      ...(given.people_mode === undefined ? {} : { people_mode: given.people_mode }),
      ...(given.place === undefined ? {} : { place: given.place }),
    });
  }

  /** @type {string[] | undefined} */
  let ref;
  /** @type {string | undefined} */
  let chat;
  /** @type {string | undefined} */
  let from;
  /** @type {string | undefined} */
  let to;

  if (given.ref !== undefined) {
    const raw = Array.isArray(given.ref) ? given.ref : typeof given.ref === 'string' ? [given.ref] : null;
    if (raw === null || raw.length === 0 || !raw.every(each => typeof each === 'string' && each !== '')) return null;
    ref = [...new Set(raw)].sort();
    if (given.from !== undefined || given.to !== undefined) {
      const range = closedRange(given, today, home);
      if (range === null) return null;
      from = range.from;
      to = range.to;
    }
    if (typeof given.chat === 'string' && given.chat !== '') chat = given.chat;
  } else if (given.chat !== undefined) {
    if (typeof given.chat !== 'string' || given.chat === '') return null;
    const range = closedRange(given, today, home);
    if (range === null || range.to === undefined) return null;
    chat = given.chat;
    from = range.from;
    to = range.to;
  } else if (given.from !== undefined || given.to !== undefined) {
    const range = closedRange(given, today, home);
    if (range === null) return null;
    from = range.from;
    to = range.to;
  } else {
    return null;
  }

  return JSON.stringify({
    ...(ref === undefined ? {} : { ref }),
    ...(chat === undefined ? {} : { chat }),
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
    ...(given.detail === undefined ? {} : { detail: given.detail }),
    ...(given.history === undefined ? {} : { history: given.history }),
    ...(given.families === undefined ? {} : { families: sortedStrings(given.families) }),
    ...(given.products === undefined ? {} : { products: sortedStrings(given.products) }),
  });
}

/**
 * @param {readonly string[]} handles
 * @returns {string}
 */
export function runsOf(handles) {
  /** @type {[string, number, number][]} */
  const runs = [];
  for (const handle of new Set(handles)) {
    const matched = HANDLE_NUMBER.exec(handle);
    if (matched === null) continue;
    const prefix = /** @type {string} */ (matched[1]);
    const n = Number(matched[2]);
    const last = runs.at(-1);
    if (last !== undefined && last[0] === prefix && last[1] > 0 && n === last[2] + 1) last[2] = n;
    else runs.push([prefix, n, n]);
  }
  const shown = runs.slice(0, MOST_HANDLES).map(([prefix, start, end]) => (start === end ? `${prefix}${start}` : `${prefix}${start}–${prefix}${end}`));
  const left = runs.slice(MOST_HANDLES).reduce((sum, [, start, end]) => sum + end - start + 1, 0);
  return `${shown.join(', ')}${left === 0 ? '' : `, ${left} more`}`;
}

/**
 * @param {string} text
 * @returns {string | undefined}
 */
export function peopleGave(text) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(unnoticed(text));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const answer = /** @type {Record<string, unknown>} */ (parsed);
  if (!Array.isArray(answer.matches) && !Array.isArray(answer.elsewhere)) return undefined;
  /** @type {string[]} */
  const entries = [];
  /** @type {Set<string>} */
  const matched = new Set();
  /** @type {Set<string>} */
  const seen = new Set();
  if (Array.isArray(answer.matches)) {
    for (const raw of answer.matches) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const match = /** @type {Record<string, unknown>} */ (raw);
      if (typeof match.ref !== 'string' || !HANDLE.test(match.ref) || matched.has(match.ref)) continue;
      matched.add(match.ref);
      seen.add(match.ref);
      const role = match.the_user === true ? 'you' : typeof match.kind === 'string' && match.kind !== '' ? match.kind : 'person';
      /** @type {string[]} */
      const chats = [];
      if (Array.isArray(match.chats)) {
        for (const each of match.chats) {
          if (each === null || typeof each !== 'object') continue;
          const chat = /** @type {Record<string, unknown>} */ (each).chat;
          if (typeof chat === 'string' && HANDLE.test(chat) && chat !== match.ref && !chats.includes(chat)) {
            chats.push(chat);
            seen.add(chat);
          }
        }
      }
      /** @type {string[]} */
      const same = [];
      if (Array.isArray(match.same)) {
        for (const each of match.same) {
          if (each === null || typeof each !== 'object') continue;
          const ref = /** @type {Record<string, unknown>} */ (each).ref;
          if (typeof ref === 'string' && HANDLE.test(ref) && ref !== match.ref && !same.includes(ref)) {
            same.push(ref);
            seen.add(ref);
          }
        }
      }
      const parts = [role];
      if (chats.length > 0) parts.push(`${chats.length === 1 ? 'chat' : 'chats'} ${runsOf(chats)}`);
      if (same.length > 0) parts.push(`same ${runsOf(same)}`);
      entries.push(`${match.ref} (${parts.join('; ')})`);
    }
  }
  if (Array.isArray(answer.elsewhere)) {
    for (const raw of answer.elsewhere) {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = /** @type {Record<string, unknown>} */ (raw);
      if (typeof item.ref !== 'string' || !HANDLE.test(item.ref) || seen.has(item.ref)) continue;
      seen.add(item.ref);
      const role = typeof item.as === 'string' && item.as !== '' ? item.as : 'ref';
      entries.push(`${item.ref} (${role})`);
    }
  }
  if (entries.length === 0) return undefined;
  const shown = entries.slice(0, MOST_PEOPLE);
  const left = entries.length - shown.length;
  return `${shown.join(', ')}${left === 0 ? '' : `, ${left} more`}`;
}

/**
 * @param {CachedRead} entry
 * @returns {string}
 */
function repeatNote(entry) {
  const handles = runsOf(entry.handles);
  /** @type {string[]} */
  const parts = [];
  if (handles !== '') parts.push(`handles: ${handles}`);
  if (entry.next !== null) parts.push(`next: ${entry.next}`);
  const detail = parts.length === 0 ? '' : ` (${parts.join('; ')})`;
  const follow = entry.next === null ? 'Reuse the earlier result in context.' : `Reuse the earlier result in context, or pass \`cursor: "${entry.next}"\` to read on.`;
  return `Already read in this turn${detail}. ${follow}`;
}

/**
 * @param {Record<string, unknown>} item
 * @param {string} today
 * @param {HomeDay} home
 * @returns {boolean}
 */
function closedSpan(item, today, home) {
  const span = item.span;
  if (span === null || typeof span !== 'object' || Array.isArray(span)) return false;
  const toDay = dayInHome(/** @type {Record<string, unknown>} */ (span).to, home);
  return toDay !== null && toDay < today;
}

/**
 * @param {Record<string, unknown>} item
 * @param {string} today
 * @param {HomeDay} home
 * @returns {boolean}
 */
function pastChat(item, today, home) {
  if (closedSpan(item, today, home)) return true;
  if (!Array.isArray(item.lines) || item.lines.length === 0) return false;
  const last = item.lines.at(-1);
  if (last === null || typeof last !== 'object') return false;
  const entry = /** @type {Record<string, unknown>} */ (last);
  const lastDay = dayInHome(entry.day ?? entry.at, home);
  return lastDay !== null && lastDay < today;
}

/**
 * @param {unknown} value
 * @param {string} today
 * @param {HomeDay} home
 * @returns {boolean}
 */
function cacheableItem(value, today, home) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = /** @type {Record<string, unknown>} */ (value);
  switch (item.what) {
    case 'record': {
      const day = dayInHome(item.day ?? item.at, home);
      return day === null || day < today;
    }
    case 'photo': {
      if (typeof item.image === 'string' && item.image.startsWith('no:')) return false;
      const day = dayInHome(item.day ?? item.at, home);
      return day === null || day < today;
    }
    case 'window':
    case 'line': {
      const day = dayInHome(item.day, home);
      return day !== null && day < today;
    }
    case 'chat':
      return item.around !== undefined ? pastChat(item, today, home) : closedSpan(item, today, home);
    case 'lines':
    case 'brief':
    case 'raw':
    case 'screen':
      return closedSpan(item, today, home);
    default:
      return false;
  }
}

/**
 * @param {unknown} parsed
 * @param {string} today
 * @param {HomeDay} home
 * @returns {boolean}
 */
function cacheableAnswer(parsed, today, home) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const answer = /** @type {Record<string, unknown>} */ (parsed);
  if (Array.isArray(answer.unopened) && answer.unopened.length > 0) return false;
  if (answer.what === 'refs') {
    return Array.isArray(answer.opened) && answer.opened.length > 0 && answer.opened.every(each => cacheableItem(each, today, home));
  }
  return cacheableItem(answer, today, home);
}

export function openReadCache() {
  /** @type {Map<string, CachedRead>} */
  const entries = new Map();

  return {
    /**
     * @param {unknown} args
     * @param {string} today
     * @param {HomeDay} home
     * @returns {ReadHit | null}
     */
    hit(args, today, home) {
      const key = readKey(args, today, home);
      if (key === null) return null;
      const entry = entries.get(key);
      if (entry === undefined) return null;
      return { text: repeatNote(entry), gave: [...entry.handles] };
    },

    /**
     * @param {unknown} args
     * @param {string} today
     * @param {HomeDay} home
     * @param {ReadRan} ran
     * @param {readonly string[]} gave
     * @param {string} [callId]
     */
    remember(args, today, home, ran, gave, callId) {
      if (ran.pending === true) return;
      const key = readKey(args, today, home);
      if (key === null) return;
      const raw = unnoticed(ran.text);
      if (!raw.startsWith('{')) {
        if (ran.cacheable === true && ran.images.length === 0) {
          const next = /next_cursor:\s*(cur_[1-9][0-9]*)/u.exec(ran.text)?.[1] ?? null;
          entries.set(key, { handles: [...gave], next, callId });
        }
        return;
      }
      /** @type {unknown} */
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      if (!cacheableAnswer(parsed, today, home)) return;
      const record = /** @type {Record<string, unknown>} */ (parsed);
      const next = typeof record.next === 'string' && record.next !== '' ? record.next : null;
      entries.set(key, { handles: [...gave], next, callId });
    },

    /** @param {string} callId */
    forget(callId) {
      for (const [key, entry] of entries) {
        if (entry.callId === callId) entries.delete(key);
      }
    },
  };
}

/** @typedef {ReturnType<typeof openReadCache>} ReadCache */
