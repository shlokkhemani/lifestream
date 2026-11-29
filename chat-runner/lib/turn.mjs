// @ts-check

/**
 * @typedef {{ id: string, connection?: string, model: string, name: string, input: string[], tools?: boolean, thinking: string[], context_tokens: number | null }} ModelSpec
 * @typedef {{ data: string, mimeType: string }} Image
 * @typedef {{ role: 'user', text: string, images?: Image[], at_ms?: number } | { role: 'assistant', text: string, model?: string, at_ms?: number }} HiddenMessage
 * @typedef {{ name: string, description: string, input_schema: Record<string, unknown> }} ToolSchema
 * @typedef {{ url: string, bearer: string }} Reach
 * @typedef {{ text: string, images: Image[], error: boolean }} ToolAnswer
 * @typedef {{ input: number, output: number, cache_read: number }} Tokens
 * @typedef {'chatgpt' | 'claude'} Subscription
 * @typedef {'exited' | 'signed_out' | 'limited' | 'unreached' | 'toolless' | 'busy' | 'answering' | 'credits' | 'too_little' | 'downloading' | 'other'} Reason
 * @typedef {{ end: 'done', model?: string, tokens: Tokens } | { end: 'stopped', tokens: Tokens }
 *   | { end: 'failed', error: 'login' | 'model', reason: Reason, detail: string, subscription?: Subscription, until_ms?: number, tokens: Tokens }} End
 * @typedef {{ kind: 'message' } | { kind: 'delta', text: string } | { kind: 'usage', tokens: Tokens } | { kind: 'script_failed', error: string, ms: number }} Heard
 * @typedef {{ question: { text: string, images: Image[] }, signal: AbortSignal, emit: (event: Heard) => void,
 *   call: (name: string, args: unknown, signal?: AbortSignal) => Promise<ToolAnswer> }} TurnIO
 * @typedef {{ chat: string, model: ModelSpec, thinking: string, system_prompt: string, history: HiddenMessage[], tools: ToolSchema[],
 *   tool_endpoint?: Reach, completions?: Reach }} Opening
 * @typedef {{ answer: (io: TurnIO) => Promise<End>, close: () => Promise<void>, alive: () => boolean }} Session
 * @typedef {{ open: (opening: Opening) => Promise<Session>, title: (asked: { model: ModelSpec, text: string, completions?: Reach, signal: AbortSignal }) => Promise<string | null>,
 *   failed: (error: unknown, model: ModelSpec) => Extract<End, { end: 'failed' }> | null, subscription: Subscription | null }} Way
 */

export const NO_TOKENS = /** @type {const} */ ({ input: 0, output: 0, cache_read: 0 });

export const TITLE_PROMPT = 'Write a title for this conversation: 2 to 6 plain words naming what was asked, no quotes, no full stop. Answer with the title alone.';

/**
 * @param {string} text
 * @param {number} units
 */
function textHead(text, units) {
  if (text.length <= units) return text;
  const last = text.charCodeAt(units - 1), next = text.charCodeAt(units);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? units - 1 : units);
}

/**
 * @param {string} question
 * @param {string} answer
 */
export const titleAsk = (question, answer) => `Question: ${question}\n\nAnswer: ${textHead(answer, 4_000)}`;

export const ENDED_CALL = 'The question this call was part of has ended: its answer is dropped.';

/**
 * @param {(event: Heard) => void} emit
 */
export function openStream(emit) {
  let streamed = '';
  /** @type {Tokens} */
  const tokens = { ...NO_TOKENS };

  return {
    /** @returns {Tokens} */
    usage: () => ({ ...tokens }),
    /** @param {Tokens} used */
    used(used) {
      tokens.input += used.input;
      tokens.output += used.output;
      tokens.cache_read += used.cache_read;
      emit({ kind: 'usage', tokens: { ...tokens } });
    },
    /** @param {Tokens} total */
    total(total) {
      Object.assign(tokens, total);
      emit({ kind: 'usage', tokens: { ...tokens } });
    },
    message() {
      streamed = '';
      emit({ kind: 'message' });
    },
    /** @param {string} delta */
    delta(delta) {
      if (delta === '') return;
      streamed += delta;
      emit({ kind: 'delta', text: delta });
    },
    /** @param {string} whole */
    finish(whole) {
      if (whole.startsWith(streamed) && whole.length > streamed.length) emit({ kind: 'delta', text: whole.slice(streamed.length) });
      streamed = whole;
    },
  };
}

/**
 * @param {Tokens} tokens
 * @param {'login' | 'model'} error
 * @param {Reason} reason
 * @param {string} detail
 * @param {{ subscription?: Subscription, until_ms?: number | null }} [more]
 * @returns {Extract<End, { end: 'failed' }>}
 */
export function failed(tokens, error, reason, detail, more = {}) {
  return { end: 'failed', error, reason, detail: detail.slice(0, 300), tokens, ...(more.subscription === undefined ? {} : { subscription: more.subscription }),
    ...(more.until_ms === undefined || more.until_ms === null ? {} : { until_ms: more.until_ms }) };
}

/** @param {Image} image */
export const dataUrl = image => `data:${image.mimeType};base64,${image.data}`;
