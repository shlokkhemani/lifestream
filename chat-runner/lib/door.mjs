// @ts-check

/**
 * @typedef {{ json: (path: string) => Promise<any>, post: (path: string, body: unknown) => Promise<any>, during: (signal: AbortSignal) => Door }} Door
 */

export class DoorError extends Error {}

/**
 * @param {import('./turn.mjs').Reach} reach
 * @param {AbortSignal} [signal]
 * @returns {Door}
 */
export function doorOf(reach, signal) {
  /**
   * @param {'GET' | 'POST'} method
   * @param {string} path
   * @param {unknown} [body]
   */
  const call = async (method, path, body) => {
    const response = await fetch(new URL(path, reach.url), {
      method, signal,
      headers: { authorization: `Bearer ${reach.bearer}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    /** @type {any} */
    let said = null;
    try {
      said = JSON.parse(text);
    } catch {}
    if (!response.ok) throw new DoorError(typeof said?.error === 'string' ? said.error : `Lifestream answered ${response.status}.`);
    return said;
  };
  return {
    json: path => call('GET', path),
    post: (path, body) => call('POST', path, body),
    during: inner => doorOf(reach, signal === undefined ? inner : AbortSignal.any([signal, inner])),
  };
}
