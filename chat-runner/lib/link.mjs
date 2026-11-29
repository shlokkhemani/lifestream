// @ts-check
import { lookup as resolve } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { extractText } from 'unpdf';

const WAIT_MS = 15_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_HOPS = 5;

/** @typedef {{ url: string, type: string, title: string | null, text: string }} Opened */

/**
 * @param {string} url
 * @param {{ get?: Get }} [options]
 * @returns {Promise<Opened>}
 */
export function fetchLink(url, { get = guardedGet } = {}) {
  return opened(exported(url), get);
}

const PRIVATE = new BlockList();
for (const [address, prefix] of /** @type {[string, number][]} */ ([['0.0.0.0', 8], ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12],
  ['192.168.0.0', 16], ['100.64.0.0', 10], ['169.254.0.0', 16], ['224.0.0.0', 3]])) PRIVATE.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of /** @type {[string, number][]} */ ([['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]])) PRIVATE.addSubnet(address, prefix, 'ipv6');

export class Unopened extends Error {}

/**
 * @typedef {{ status: number, headers: import('node:http').IncomingHttpHeaders, body: Buffer }} Answer
 * @typedef {(url: URL, options: { signal: AbortSignal, headers: Record<string, string>, maxBytes: number }) => Promise<Answer>} Get
 */

/**
 * @param {string} first
 * @param {{ hops: number, waitMs: number, maxBytes: number, https?: boolean, headers?: Record<string, string>, hop?: (url: URL) => void, get?: Get }} options
 * @returns {Promise<Answer & { url: URL }>}
 */
export async function guardedOpen(first, { hops, waitMs, maxBytes, https = false, headers = {}, hop, get = guardedGet }) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), waitMs);
  try {
    let url = new URL(first);
    for (let at = 0; ; at++) {
      if (https && url.protocol !== 'https:') throw new Unopened(`Only an https link is opened, not ${url.protocol}`);
      const answer = await get(url, { signal: stop.signal, headers, maxBytes });
      if (answer.body.length > maxBytes) throw new Unopened(`The link's answer is larger than ${size(maxBytes)}.`);
      const location = answer.headers.location;
      if (answer.status >= 300 && answer.status < 400 && typeof location === 'string') {
        if (at === hops) throw new Unopened(hops === 0 ? 'The link redirected, and is opened only where it is.' : `The link redirected more than ${hops} times.`);
        url = new URL(location, url);
        hop?.(url);
        continue;
      }
      return { ...answer, url };
    }
  } catch (error) {
    if (error instanceof Unopened) throw error;
    throw new Unopened(stop.signal.aborted ? `The link did not answer within ${waitMs / 1000} s.` : `The link could not be opened: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** @type {Get} */
export function guardedGet(url, { signal, headers, maxBytes }) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return Promise.reject(new Unopened(`Only http and https links are opened, not ${url.protocol}`));
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  if (isIP(host) !== 0 && refused(host)) return Promise.reject(new Unopened(`fetch never opens ${host}: it is this Mac's own or its network's address.`));
  return new Promise((done, fail) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      signal,
      headers,
      lookup: (/** @type {string} */ name, /** @type {any} */ options, /** @type {(...args: any[]) => void} */ callback) => {
        resolve(name, { all: true }, (error, addresses) => {
          if (error !== null) return callback(error);
          const blocked = addresses.find(each => refused(each.address));
          if (blocked !== undefined) return callback(new Unopened(`fetch never opens ${name}: it resolves to ${blocked.address}, this Mac's own or its network's address.`));
          if (options?.all) return callback(null, addresses);
          const [chosen] = addresses;
          return callback(null, chosen?.address, chosen?.family);
        });
      },
    }, response => {
      /** @type {Buffer[]} */
      const chunks = [];
      let read = 0;
      response.on('data', chunk => {
        read += chunk.length;
        if (read > maxBytes) {
          response.destroy();
          fail(new Unopened(`The link's answer is larger than ${size(maxBytes)}.`));
        } else chunks.push(chunk);
      });
      response.on('end', () => done({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
      response.on('error', fail);
    });
    request.on('error', fail);
    request.end();
  });
}

/** @param {string} address */
function refused(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address)?.[1];
  if (mapped !== undefined) return PRIVATE.check(mapped, 'ipv4');
  return PRIVATE.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/** @param {number} bytes */
const size = bytes => bytes >= 1024 * 1024 ? `${bytes / 1024 / 1024} MB` : `${bytes / 1024} KB`;

/** @param {string} url */
function exported(url) {
  const drive = /^https:\/\/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:[^#]*&)?id=)([\w-]+)/u.exec(url);
  if (drive !== null) return `https://drive.google.com/uc?export=download&id=${drive[1]}`;
  const docs = /^https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/([\w-]+)/u.exec(url);
  if (docs === null) return url;
  const [, kind, id] = docs;
  return `https://docs.google.com/${kind}/d/${id}/${kind === 'spreadsheets' ? 'export?format=csv' : kind === 'presentation' ? 'export/txt' : 'export?format=txt'}`;
}

/**
 * @param {string} first
 * @param {Get} get
 * @returns {Promise<Opened>}
 */
async function opened(first, get) {
  /** @type {Awaited<ReturnType<typeof guardedOpen>>} */
  let answer;
  try {
    answer = await guardedOpen(first, {
      hops: MAX_HOPS, waitMs: WAIT_MS, maxBytes: MAX_BYTES, get,
      headers: { 'user-agent': 'Lifestream-Ask/1 (read-only)', accept: 'text/html, text/plain, application/pdf, */*;q=0.5' },
      hop: url => {
        if (SIGN_IN.test(url.href)) throw new Unopened(`The link needs a sign-in (it redirected to ${url.host}): only a public page or file can be read.`);
      },
    });
  } catch (error) {
    throw error instanceof Unopened ? error : new Unopened(error instanceof Error ? error.message : String(error));
  }
  const { url, status, headers, body } = answer;
  if (status === 401 || status === 403) throw new Unopened(`The link needs a sign-in (${url.host} answered ${status}): only a public page or file can be read.`);
  if (status !== 200) throw new Unopened(`${url.host} answered ${status}.`);
  return { url: url.href, ...await readOut(body, String(headers['content-type'] ?? '')) };
}

const SIGN_IN = /^https:\/\/(?:accounts\.google\.com|login\.microsoftonline\.com|login\.live\.com)\/|\/(?:sign[-_]?in|log[-_]?in|ServiceLogin)\/?(?:[?#]|$)/iu;

/**
 * @param {Buffer} body
 * @param {string} type
 * @returns {Promise<{ type: string, title: string | null, text: string }>}
 */
async function readOut(body, type) {
  const media = type.split(';')[0]?.trim().toLowerCase() || 'unknown';
  if (media === 'application/pdf' || body.subarray(0, 5).toString('latin1') === '%PDF-') {
    const { text, totalPages } = await extractText(new Uint8Array(body), { mergePages: true });
    return { type: `a PDF of ${totalPages} pages`, title: null, text: text.trim() };
  }
  const words = body.toString('utf8');
  if (media === 'text/html' || media === 'application/xhtml+xml' || /^\s*<(?:!doctype html|html)/iu.test(words)) {
    return { type: 'a page', title: decoded(/<title[^>]*>([\s\S]*?)<\/title>/iu.exec(words)?.[1] ?? '').trim() || null, text: mainText(words) };
  }
  if (media.startsWith('text/') || media === 'application/json' || media === 'application/xml') return { type: media, title: null, text: words };
  throw new Unopened(`The link is a ${media} file of ${body.length} bytes: read opens pages, PDFs and text.`);
}

/** @param {string} html */
function mainText(html) {
  const bare = html.replace(/<!--[\s\S]*?-->/gu, '').replace(/<(script|style|noscript|svg|template|head|nav|footer|form|iframe)\b[\s\S]*?<\/\1\s*>/giu, '');
  const main = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1\s*>/iu.exec(bare)?.[2] ?? /<body\b[^>]*>([\s\S]*)<\/body>/iu.exec(bare)?.[1] ?? bare;
  return decoded(main.replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section)\b[^>]*>/giu, '\n').replace(/<[^>]+>/gu, ' '))
    .split('\n').map(line => line.replace(/\s+/gu, ' ').trim()).filter(line => line !== '').join('\n');
}

/** @param {string} text */
function decoded(text) {
  /** @type {Record<string, string>} */
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return named[name.toLowerCase()] ?? whole;
  });
}
