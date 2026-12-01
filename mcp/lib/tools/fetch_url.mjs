// @ts-check
import { z } from 'zod';
import { argumentError } from '../errors.mjs';
import { Hidden, joined } from '../pieces.mjs';
import { cut, textHead } from '../shape.mjs';
import { exported, opened, parseCursor, requireSeenUrl } from './read/link.mjs';

export const MAX_ENTRIES = 64;
export const TTL_MS = 5 * 60_000;
export const DEFAULT_MAX_CHARS = 12_000;
export const MIN_MAX_CHARS = 2_000;
export const MAX_MAX_CHARS = 16_000;

/**
 * @typedef {{ url: string, type: string, title: string | null, text: string }} FetchedPage
 * @typedef {{ scope: string, epoch: number | null, url: string, at: number, page: FetchedPage }} CacheEntry
 */

/** @param {string} url */
function normalizedUrl(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url.replace(/#[\s\S]*$/u, '');
  }
}

/**
 * @param {{ maxEntries?: number, ttlMs?: number, now?: () => number }} [options]
 */
export function openUrlCache({ maxEntries = MAX_ENTRIES, ttlMs = TTL_MS, now = Date.now } = {}) {
  /** @type {Map<string, CacheEntry>} */
  const entries = new Map();

  /**
   * @param {string} scope
   * @param {number | null} epoch
   * @param {string} url
   */
  const keyOf = (scope, epoch, url) => `${scope}\0${epoch === null ? 'none' : epoch}\0${url}`;

  /** @param {number | null} epoch */
  const prune = epoch => {
    const t = now();
    for (const [key, entry] of entries) {
      if (t - entry.at >= ttlMs || entry.epoch !== epoch) {
        entries.delete(key);
      }
    }
  };

  return {
    /**
     * @param {string} scope
     * @param {number | null} epoch
     * @param {string} url
     * @returns {FetchedPage | undefined}
     */
    get(scope, epoch, url) {
      prune(epoch);
      const key = keyOf(scope, epoch, url);
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry.page;
    },

    /**
     * @param {string} scope
     * @param {number | null} epoch
     * @param {string} url
     * @param {FetchedPage} page
     */
    set(scope, epoch, url, page) {
      prune(epoch);
      const key = keyOf(scope, epoch, url);
      entries.delete(key);
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(key, { scope, epoch, url, at: now(), page });
    },

    clear: () => void entries.clear(),

    size: () => entries.size,
  };
}

/**
 * @param {{ cache?: ReturnType<typeof openUrlCache>, fetchPage?: (url: string) => Promise<FetchedPage> }} [options]
 */
export function fetchUrlTool({ cache = openUrlCache(), fetchPage = url => opened(exported(url)) } = {}) {
  return {
    name: 'fetch_url',
    description: 'Open and read a public web page, PDF, or text document from a URL that appeared in the user\'s message or a Lifestream tool result. Supports cursor pagination with a 5-minute cache.',
    inputSchema: {
      url: z.string().min(1).describe('The exact URL from the user\'s message or a Lifestream record to open.'),
      cursor: z.string().optional().describe('Offset cursor returned by the previous page of this URL.'),
      max_chars: z.number().int().min(MIN_MAX_CHARS).max(MAX_MAX_CHARS).optional().describe('Maximum characters to return per page (2000..16000, default 12000).'),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    /**
     * @param {{ url?: string, cursor?: string, max_chars?: number }} args
     * @param {{ seen?: (url: string) => boolean, written?: Record<string, unknown>, outbound?: (link: string) => Promise<void>, scope?: string, epoch?: number | null, currentEpoch?: () => number | null }} context
     * @returns {Promise<import('../pieces.mjs').Answer>}
     */
    async run({ url, cursor, max_chars }, context) {
      if (typeof url !== 'string' || url.trim() === '') throw argumentError('url is the link to open, exactly as the record or the person wrote it');
      const at = parseCursor(cursor, 'A fetch_url `cursor` is the offset number its last page named: pass it with the same `url`.');
      const budget = max_chars === undefined ? DEFAULT_MAX_CHARS : max_chars;
      if (!Number.isInteger(budget) || budget < MIN_MAX_CHARS || budget > MAX_MAX_CHARS) {
        throw argumentError(`max_chars must be an integer between ${MIN_MAX_CHARS} and ${MAX_MAX_CHARS}.`);
      }
      const { seen, written, outbound, scope = 'default' } = context;
      const asWritten = requireSeenUrl(url, written?.url, seen, 'That URL is in neither the person\'s words nor a record a tool showed: fetch_url opens only a URL the person or the record gave, word for word, never one an opened page holds.');
      const epochNow = () => context.currentEpoch?.() ?? context.epoch ?? null;
      const startEpoch = epochNow();
      const cacheUrl = normalizedUrl(url);
      let read = cache.get(scope, startEpoch, cacheUrl);
      if (read === undefined) {
        await outbound?.(url);
        read = await fetchPage(url);
        const endEpoch = epochNow();
        if (endEpoch === startEpoch) cache.set(scope, endEpoch, cacheUrl, read);
      }
      const len = read.text.length;
      const start = Math.min(at, len);
      const slice = start >= len ? '' : textHead(read.text.slice(start), budget);
      const end = start + slice.length;
      const next = end < len ? String(end) : null;
      const range = slice.length === 0 ? `${start}..${start}` : `${start + 1}..${end}`;
      return {
        lines: [
          joined(
            'fetch_url ',
            new Hidden(asWritten),
            read.url === url ? '' : joined(' (at ', read.url, ')'),
            ` | ${read.type}`,
            ...(read.title ? [' | “', cut(read.title, 300), '”'] : []),
            ` | chars ${range} of ${len} | next_cursor: ${next ?? 'none'}`,
          ),
          '',
          slice,
        ],
      };
    },
  };
}

export const fetchUrl = fetchUrlTool();
