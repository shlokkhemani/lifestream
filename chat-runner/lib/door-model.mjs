// @ts-check
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { Type } from '@earendil-works/pi-ai';
import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createRegistry, defineExtension, defineTool, Harness, MemoryStorage, ProviderDoc, watchEvents } from '@earendil-works/pi-durable';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream';
import { failed, openStream, TITLE_PROMPT } from './turn.mjs';

export const DOOR_PROVIDER = 'lifestream';
export const UNSTATED_WINDOW = 32_000;
export const LEFT_OUT = 'left out to fit this model';
export const TOO_LITTLE = 'holds too little text for this';
const MAX_ANSWER = 16_384;
const SAFETY = 4_096;
const LEVELS = /** @type {const} */ (['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/** @type {import('@earendil-works/pi-ai').OpenAICompletionsCompat} */
const COMPAT = {
  supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, supportsUsageInStreaming: true, supportsFinishReason: true,
  maxTokensField: 'max_tokens', requiresToolResultName: false, requiresAssistantAfterToolResult: false, requiresThinkingAsText: false,
  requiresReasoningContentOnAssistantMessages: false, thinkingFormat: 'openai', openRouterRouting: {}, vercelGatewayRouting: {}, chatTemplateKwargs: {},
  chatTemplateArgs: {}, zaiToolStream: false, supportsThinkingTokenBudget: false, supportsStrictMode: false, supportsOpenAIGrammarTools: false,
  supportsMidConvoSystemMessages: false, supportsMidConvoToolAdditions: false, sendSessionAffinityHeaders: false, sessionAffinityFormat: 'openai',
  supportsLongCacheRetention: false,
};

/**
 * @typedef {import('./turn.mjs').ModelSpec} Row
 * @typedef {import('./turn.mjs').Reach} Reach
 * @typedef {import('./turn.mjs').Image} Image
 * @typedef {import('./turn.mjs').Tokens} Tokens
 * @typedef {import('./turn.mjs').Way} Way
 * @typedef {import('@earendil-works/pi-ai').Message} Message
 * @typedef {import('@earendil-works/pi-ai').ThinkingLevel} Thinking
 * @typedef {import('@earendil-works/pi-durable').AgentEvent} AgentEvent
 * @typedef {import('@earendil-works/pi-durable').SubmissionRecord} SubmissionRecord
 * @typedef {(row: Row, completions: Reach) => { models: import('@earendil-works/pi-ai').Models, model: { provider: string, modelId: string } }} Reaching
 */

/** @param {Pick<Row, 'context_tokens'>} row */
export const windowOf = row => row.context_tokens ?? UNSTATED_WINDOW;

/** @param {number} window */
export const answerRoom = window => Math.min(MAX_ANSWER, Math.floor(window / 4));

/** @param {unknown} value */
const sizeOf = value => Math.ceil(JSON.stringify(value ?? '').length / 4);

/**
 * @param {readonly Message[]} messages
 * @param {number} window
 * @returns {Message[]}
 */
export function fitted(messages, window) {
  const kept = [...messages];
  const sizes = kept.map(sizeOf);
  const total = () => sizes.reduce((sum, size) => sum + size, 0);
  const newest = kept.findLastIndex(message => message.role === 'user');
  const always = kept.reduce((sum, message, at) => sum + (message.role === 'system' || at >= newest ? /** @type {number} */ (sizes[at]) : 0), 0);
  if (always > window) throw new RangeError(TOO_LITTLE);
  for (let at = 0; at < newest && total() > window; at++) {
    const message = /** @type {Message} */ (kept[at]);
    if (message.role !== 'toolResult') continue;
    kept[at] = { ...message, content: [{ type: 'text', text: LEFT_OUT }] };
    sizes[at] = sizeOf(kept[at]);
  }
  while (total() > window) {
    const first = kept.findIndex(message => message.role === 'user');
    const next = kept.findIndex((message, at) => at > first && message.role === 'user');
    if (next < 0) break;
    const turn = kept.map((message, at) => at < next && message.role !== 'system');
    for (let at = kept.length - 1; at >= 0; at--) {
      if (!turn[at]) continue;
      kept.splice(at, 1);
      sizes.splice(at, 1);
    }
  }
  return kept;
}

/**
 * @template {(model: any, context: any, options?: any) => import('@earendil-works/pi-ai').AssistantMessageEventStream} Stream
 * @param {Stream} ask
 * @param {number} window
 * @returns {Stream}
 */
function budgeted(ask, window) {
  return /** @type {Stream} */ ((model, context, options) => {
    let messages;
    try {
      messages = fitted(context.messages, window - answerRoom(window) - sizeOf(context.tools) - SAFETY);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      const refused = createAssistantMessageEventStream();
      refused.push({ type: 'error', reason: 'error', error: { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'error', errorMessage: TOO_LITTLE, timestamp: Date.now() } });
      refused.end();
      return refused;
    }
    return ask(model, { ...context, messages }, options);
  });
}

/** @type {Reaching} */
export function doorModels(row, { url, bearer }) {
  const window = windowOf(row);
  const api = openAICompletionsApi();
  const models = createModels();
  models.setProvider(createProvider({
    id: DOOR_PROVIDER, name: 'Lifestream', baseUrl: url,
    auth: { apiKey: { name: 'Chat\'s pass', resolve: async () => ({ auth: { apiKey: bearer }, source: 'Chat\'s pass' }) } },
    models: [{
      id: row.id, name: row.name, api: 'openai-completions', provider: DOOR_PROVIDER, baseUrl: url,
      input: row.input.includes('image') ? ['text', 'image'] : ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: row.thinking.length > 0, thinkingLevelMap: Object.fromEntries(LEVELS.map(level => [level, row.thinking.includes(level) ? level : null])),
      contextWindow: window, maxTokens: answerRoom(window), compat: COMPAT,
    }],
    api: { stream: budgeted(api.stream, window), streamSimple: budgeted(api.streamSimple, window) },
  }));
  return { models, model: { provider: DOOR_PROVIDER, modelId: row.id } };
}

const context = BACKGROUND_CONTEXT;
const UNFINISHED = 'The tool did not finish.';
const UNREACHED = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|getaddrinfo|connection.?(?:refused|error|lost)|socket hang up|network.?error/iu;
const NO_CREDIT = /^402\b|"code":\s*402\b|insufficient credits/iu;

/**
 * @param {string} detail
 * @returns {import('./turn.mjs').Reason}
 */
function reasonOf(detail) {
  if (detail === TOO_LITTLE) return 'too_little';
  if (NO_CREDIT.test(detail)) return 'credits';
  if (UNREACHED.test(detail)) return 'unreached';
  return 'other';
}

/**
 * @param {string} text
 * @param {Image[]} images
 */
function piContent(text, images) {
  return images.length === 0 ? text : [{ type: /** @type {const} */ ('text'), text }, ...images.map(image => ({ type: /** @type {const} */ ('image'), data: image.data, mimeType: image.mimeType }))];
}

/**
 * @param {string} text
 * @param {number} at
 * @param {string} api
 * @param {{ provider: string, modelId: string }} model
 * @returns {import('@earendil-works/pi-ai').AssistantMessage}
 */
function earlierAnswer(text, at, api, model) {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  return {
    role: 'assistant', content: [{ type: 'text', text }], api: /** @type {any} */ (api), provider: model.provider, model: model.modelId,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost }, stopReason: 'stop', timestamp: at,
  };
}

/** @param {import('@earendil-works/pi-ai').Message | undefined} message */
function textOf(message) {
  if (message?.role !== 'assistant') return '';
  return message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
}

/**
 * @param {import('@earendil-works/pi-durable').UsageState} usage
 * @returns {Tokens}
 */
function tokensOf(usage) {
  const all = Object.values(usage.models);
  return {
    input: all.reduce((sum, each) => sum + each.input, 0),
    output: all.reduce((sum, each) => sum + each.output, 0),
    cache_read: all.reduce((sum, each) => sum + each.cacheRead, 0),
  };
}

/** @param {string} text */
const unwrapped = text => text.replace(/^<harness>\s*(?:\[error\]\s*)?/u, '').replace(/\s*<\/harness>$/u, '').trim();

/**
 * @param {Extract<AgentEvent, { type: 'tool_execution_end' }>} event
 * @returns {{ ms: number, error?: string }}
 */
function endOf(event) {
  const message = event.entry?.model?.[0];
  /** @type {{ isError: boolean, durationMs?: number } | undefined} */
  let result;
  let said = '';
  if (message?.role === 'toolResult') {
    result = message;
    said = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('');
  } else if (event.result !== undefined) {
    result = event.result;
    const errors = event.result.diagnostics.filter(each => each.severity === 'error').map(each => each.message);
    const output = event.result.structuredOutput;
    said = errors.length > 0 ? errors.join('\n') : typeof output === 'string' ? output : '';
  }
  const ms = typeof result?.durationMs === 'number' ? Math.round(result.durationMs) : 0;
  return { ms, ...(result === undefined || result.isError ? { error: unwrapped(said) || UNFINISHED } : {}) };
}

/** @param {(event: import('./turn.mjs').Heard) => void} emit */
function following(emit) {
  const stream = openStream(emit);
  /** @type {Map<number, SubmissionRecord>} */
  const ended = new Map();
  /** @type {Map<string, boolean>} */
  const scripts = new Map();
  /** @type {Map<number, (record: SubmissionRecord) => void>} */
  const waiting = new Map();
  /** @type {string[]} */
  let blocks = [];
  /** @type {Tokens} */
  let before = { input: 0, output: 0, cache_read: 0 };

  /** @param {readonly { type: string, text?: string }[]} content */
  const textBlocks = content => content.map(block => block.type === 'text' ? block.text ?? '' : '');

  return {
    finish: stream.finish,
    /** @param {import('@earendil-works/pi-durable').SnapshotEvent} snapshot */
    begin(snapshot) {
      before = tokensOf(snapshot.usage);
    },
    /** @param {readonly AgentEvent[]} batch */
    read(batch) {
      for (const event of batch) {
        if (event.type === 'message_start' && event.message.role === 'assistant') {
          blocks = textBlocks(event.message.content);
          stream.message();
          stream.finish(blocks.join(''));
        } else if (event.type === 'message_update') {
          for (const change of event.changes) {
            if (change.type === 'message') blocks = textBlocks(change.message.content);
            else if (change.type === 'text_delta') blocks[change.contentIndex] = (blocks[change.contentIndex] ?? '') + change.delta;
            else if (change.type === 'text_start' || change.type === 'thinking_start' || change.type === 'toolcall_start' || change.type === 'block') {
              blocks[change.contentIndex] = change.block.type === 'text' ? change.block.text : '';
            }
          }
          stream.finish(blocks.join(''));
        } else if (event.type === 'message_end') {
          const message = event.entry.model?.[0];
          if (message?.role === 'assistant') stream.finish(textOf(message));
        } else if (event.type === 'tool_execution_start' && event.toolName === 'codemode' && event.parentToolCallId === undefined) {
          scripts.set(event.toolCallId, false);
        } else if (event.type === 'tool_execution_end') {
          const end = endOf(event);
          const failedInside = scripts.get(event.toolCallId);
          if (failedInside !== undefined) {
            scripts.delete(event.toolCallId);
            if (end.error !== undefined && !failedInside) emit({ kind: 'script_failed', error: end.error, ms: end.ms });
          } else if (end.error !== undefined && event.parentToolCallId !== undefined && scripts.has(event.parentToolCallId)) scripts.set(event.parentToolCallId, true);
        } else if (event.type === 'usage_changed') {
          const after = tokensOf(event.usage);
          stream.total({ input: after.input - before.input, output: after.output - before.output, cache_read: after.cache_read - before.cache_read });
        } else if (event.type === 'submission' && (event.record.status === 'done' || event.record.status === 'unanswered')) {
          ended.set(event.record.id, event.record);
          waiting.get(event.record.id)?.(event.record);
        }
      }
    },
    /**
     * @param {number} id
     * @returns {Promise<SubmissionRecord>}
     */
    settled(id) {
      const record = ended.get(id);
      return record !== undefined ? Promise.resolve(record) : new Promise(done => waiting.set(id, done));
    },
    usage: stream.usage,
  };
}

/**
 * @param {{ log: (line: Record<string, unknown>) => void, reach?: Reaching, now?: () => number }} options
 * @returns {Way}
 */
export function doorWay({ log, reach = doorModels, now = Date.now }) {
  const sandbox = new CodemodeSandbox();
  return {
    subscription: null,
    failed: () => null,
    async open({ chat, model: row, thinking, system_prompt, history, tools: schemas, completions }) {
      if (completions === undefined) throw new TypeError('A turn on a door model names its completions.');
      /** @type {import('./turn.mjs').TurnIO | null} */
      let current = null;
      const tools = schemas.map(schema => defineTool({
        name: schema.name,
        description: schema.description,
        parameters: Type.Unsafe(schema.input_schema),
        execute: async (args, _api, call) => {
          if (current === null) throw new Error('No question is being answered.');
          const { text, images, error } = await current.call(schema.name, args, call.abortSignal);
          if (error) throw new Error(text);
          return { output: [{ type: /** @type {const} */ ('text'), text }, ...images.map(image => ({ type: /** @type {const} */ ('image'), ...image }))] };
        },
      }));
      const registry = createRegistry();
      registry.install(defineExtension({ name: 'lifestream', tools }));
      registry.install(createCodemodeExtension({ sandbox, models: false }));
      const { models, model } = reach(row, completions);
      const pi = await Harness.open(new MemoryStorage(), { models, registry, settings: { toolExecution: 'parallel', compaction: { enabled: false } } }, context);
      const api = models.getModel(model.provider, model.modelId)?.api ?? 'unknown';
      const conversation = await pi.createConversation({
        ownership: { kind: 'ownerless' },
        agent: { model, thinkingLevel: /** @type {Thinking} */ (thinking), instructions: system_prompt },
        init: async (tx, id) => {
          (await tx.doc(ProviderDoc, id)).sessionId = `lifestream-chat-${chat}`;
          for (const message of history) {
            const at = message.at_ms ?? now();
            if (message.role === 'user') await tx.appendEntry(id, { kind: 'chat.earlier', model: [{ role: 'user', content: piContent(message.text, message.images ?? []), timestamp: at }] });
            else if (message.text !== '') await tx.appendEntry(id, { kind: 'chat.earlier', model: [earlierAnswer(message.text, at, api, { provider: model.provider, modelId: message.model ?? model.modelId })] });
          }
        },
      }, context);
      return {
        alive: () => true,
        close: () => pi.close(context),
        async answer(io) {
          const { question, signal } = io;
          current = io;
          const follow = following(io.emit);
          const events = await watchEvents(pi, conversation.id, context);
          follow.begin(events.snapshot);
          events.start(async batch => follow.read(batch));
          /** @type {() => void} */
          let leave = () => undefined;
          const stopped = new Promise(done => { leave = () => done(null); });
          signal.addEventListener('abort', leave, { once: true });
          /** @type {SubmissionRecord | null} */
          let settled = null;
          try {
            const submission = await conversation.submit({ type: 'input', content: piContent(question.text, question.images) }, context);
            if (!signal.aborted) settled = await Promise.race([follow.settled(submission.id), stopped]);
            if (settled === null) await conversation.abort(context);
          } finally {
            signal.removeEventListener('abort', leave);
            await events.stop();
            current = null;
          }
          if (settled === null) return { end: 'stopped', tokens: follow.usage() };
          if (settled.status !== 'done') {
            const detail = typeof settled.detail === 'string' ? settled.detail : settled.reason ?? 'unanswered';
            log({ pi: 'turn failed', detail: detail.slice(0, 300) });
            return failed(follow.usage(), 'model', reasonOf(detail), detail);
          }
          const answerId = settled.answer;
          const entry = (await conversation.context(context)).entries.find(each => each.id === answerId);
          follow.finish(textOf(entry?.model?.[0]));
          return { end: 'done', tokens: follow.usage() };
        },
      };
    },
    async title({ model: row, text, completions, signal }) {
      if (completions === undefined) return null;
      const { models, model } = reach(row, completions);
      const info = models.getModel(model.provider, model.modelId);
      if (info === undefined) return null;
      const reply = await models.completeSimple(info, { systemPrompt: TITLE_PROMPT, messages: [{ role: 'user', content: text, timestamp: now() }] }, { signal });
      return reply.stopReason === 'error' || reply.stopReason === 'aborted' ? null : textOf(reply);
    },
  };
}
