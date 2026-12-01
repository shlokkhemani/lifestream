// @ts-check
import { readFileSync } from 'node:fs';
import { CITED_BLOCK, V2_HANDLE } from '../pieces.mjs';
import { linksIn } from '../shape.mjs';

export { V2_HANDLE };

/**
 * @typedef {'resolve' | 'search' | 'count' | 'read'} V2ToolName
 * @typedef {{ name: V2ToolName, description: string, inputSchema: { type: 'object', additionalProperties?: boolean, required?: string[], properties: Record<string, Record<string, unknown>> } }} V2SchemaDef
 * @typedef {{ handle: string, title?: string }} Cited
 * @typedef {{ text: string, images: { data: string, mimeType: string }[], links: string[], cited: Cited[], found?: number, cacheable?: boolean }} V2Answer
 */

const SCHEMAS = /** @type {Record<V2ToolName, V2SchemaDef>} */ (
  JSON.parse(readFileSync(new URL('../../../packages/home/v2/schemas.json', import.meta.url), 'utf8'))
);

/**
 * @param {unknown} wire
 * @param {string} text
 * @returns {Cited[]}
 */
function citedFrom(wire, text) {
  const raw = wire !== null && typeof wire === 'object' ? /** @type {{ cited?: unknown }} */ (wire).cited : undefined;
  if (Array.isArray(raw)) {
    return raw.filter(each => each !== null && typeof each === 'object' && typeof each.handle === 'string' && V2_HANDLE.test(each.handle))
      .map(each => ({ handle: each.handle, ...(typeof each.title === 'string' && each.title !== '' ? { title: each.title } : {}) }));
  }
  if (raw !== undefined) return [];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const [, list] of text.matchAll(CITED_BLOCK)) {
    for (const handle of String(list).split(/\s*,\s*/u)) if (V2_HANDLE.test(handle)) seen.add(handle);
  }
  return [...seen].map(handle => ({ handle }));
}

/**
 * @param {unknown} wire
 * @returns {{ data: string, mimeType: string }[]}
 */
function imagesOf(wire) {
  const raw = wire !== null && typeof wire === 'object' ? /** @type {{ images?: unknown }} */ (wire).images : undefined;
  if (!Array.isArray(raw)) return [];
  /** @type {{ data: string, mimeType: string }[]} */
  const out = [];
  for (const img of raw) {
    if (img !== null && typeof img === 'object' && typeof img.data === 'string' && typeof img.media_type === 'string') {
      out.push({ data: img.data, mimeType: img.media_type });
    }
  }
  return out;
}

/**
 * @param {V2ToolName} name
 * @param {unknown} data
 * @returns {number | undefined}
 */
function foundOf(name, data) {
  if (data === null || typeof data !== 'object') return undefined;
  const obj = /** @type {Record<string, unknown>} */ (data);
  if (name === 'search') {
    if (typeof obj.matched_items === 'number') return obj.matched_items;
    if (Array.isArray(obj.hits)) return obj.hits.length;
  }
  if (name === 'resolve' && typeof obj.total_matches === 'number') return obj.total_matches;
  if (name === 'count' && typeof obj.matched_total === 'number') return obj.matched_total;
  return undefined;
}

/**
 * @param {V2ToolName} name
 * @param {string} route
 */
function makeV2Tool(name, route) {
  const def = SCHEMAS[name];
  return {
    name: def.name,
    route,
    description: def.description,
    jsonSchema: def.inputSchema,
    /**
     * @param {Record<string, unknown>} args
     * @param {{ read: (path: string, args: Record<string, unknown>) => Promise<any> }} context
     * @returns {Promise<V2Answer>}
     */
    async run(args, { read }) {
      const wire = await read(route, args);
      const text = typeof wire?.text === 'string' ? wire.text : '';
      const images = imagesOf(wire);
      const found = foundOf(name, wire?.data);
      const cacheable = name === 'read' && wire?.data?.closed === true && images.length === 0;
      return {
        text,
        images,
        links: linksIn(text),
        cited: citedFrom(wire, text),
        ...(found === undefined ? {} : { found }),
        ...(cacheable ? { cacheable: true } : {}),
      };
    },
  };
}

export const v2ResolveRaw = makeV2Tool('resolve', '/v2/resolve');
export const v2SearchRaw = makeV2Tool('search', '/v2/search');
export const v2CountRaw = makeV2Tool('count', '/v2/count');
export const v2ReadRaw = makeV2Tool('read', '/v2/read');
