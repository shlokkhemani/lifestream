// @ts-check
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dataUrl, failed, NO_TOKENS, openStream, TITLE_PROMPT } from './turn.mjs';

/**
 * @typedef {{ method: string, params: any, id?: number | string }} Message
 * @typedef {(message: Message) => unknown} Listener
 * @typedef {ReturnType<typeof openCodex>} Codex
 * @typedef {import('./turn.mjs').Way} Way
 * @typedef {import('./turn.mjs').End} End
 * @typedef {import('./turn.mjs').ToolAnswer} ToolAnswer
 */


const CONFIG = [
  'check_for_update_on_startup=false', 'analytics.enabled=false', 'approval_policy="never"', 'sandbox_mode="read-only"',
  'web_search="disabled"', 'project_doc_max_bytes=0', 'skills.include_instructions=false', 'skills.bundled.enabled=false',
  'include_permissions_instructions=false', 'include_environment_context=false', 'include_collaboration_mode_instructions=false',
  'include_apps_instructions=false',
  ...['shell_tool', 'unified_exec', 'shell_snapshot', 'multi_agent', 'goals', 'view_image', 'image_generation', 'skill_search',
    'plugins', 'remote_plugin', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'sleep_tool', 'hooks',
    'tool_suggest', 'workspace_dependencies', 'realtime_conversation', 'memories', 'skill_mcp_dependency_install'].map(feature => `features.${feature}=false`),
].flatMap(setting => ['-c', setting]);

/**
 * @param {string} home
 * @param {NodeJS.ProcessEnv} [env]
 */
function codexEnv(home, env = process.env) {
  const { OPENAI_API_KEY: _openai, CODEX_API_KEY: _codex, ...rest } = env;
  return { ...rest, CODEX_HOME: home, HOME: home };
}

/** @param {{ at: () => import('./programs.mjs').At | null, log: (line: Record<string, unknown>) => void }} options */
export function openCodex({ at, log }) {
  /** @type {import('node:child_process').ChildProcessWithoutNullStreams | null} */
  let child = null;
  /** @type {Promise<void> | null} */
  let ready = null;
  let next = 0;
  /** @type {Map<number, { done: (value: any) => void, fail: (error: Error) => void }>} */
  const pending = new Map();
  /** @type {Map<string, Listener>} */
  const threads = new Map();
  /** @type {Map<string, Set<Listener>>} */
  const methods = new Map();
  let closed = false;

  /** @param {unknown} message */
  const write = message => child?.stdin.write(`${JSON.stringify(message)}\n`);

  /**
   * @param {string} method
   * @param {unknown} params
   */
  const send = (method, params) => new Promise((done, fail) => {
    const id = ++next;
    pending.set(id, { done, fail });
    write({ id, method, params });
  });

  /** @param {Message & { result?: unknown, error?: { message?: string } }} message */
  const heard = async message => {
    if (message.method === undefined) {
      const waiting = pending.get(Number(message.id));
      pending.delete(Number(message.id));
      if (message.error !== undefined) waiting?.fail(new CodexError(String(message.error?.message ?? 'Codex refused the request')));
      else waiting?.done(message.result);
      return;
    }
    const thread = typeof message.params?.threadId === 'string' ? threads.get(message.params.threadId) : undefined;
    const listeners = thread === undefined ? [...methods.get(message.method) ?? []] : [thread];
    if (message.id === undefined) {
      for (const listener of listeners) listener(message);
      return;
    }
    try {
      if (listeners.length === 0) throw new Error(`Chat does not answer ${message.method} here`);
      write({ id: message.id, result: await listeners[0](message) });
    } catch (error) {
      write({ id: message.id, error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
    }
  };

  const start = () => {
    if (ready !== null) return ready;
    ready = (async () => {
      const where = at();
      if (where === null) throw new NoCodex();
      mkdirSync(where.home, { recursive: true, mode: 0o700 });
      const started = Date.now();
      const process_ = spawn(where.binary, ['app-server', ...CONFIG], { stdio: ['pipe', 'pipe', 'pipe'], env: codexEnv(where.home), cwd: where.home });
      child = process_;
      let said = '';
      process_.stderr.on('data', chunk => { said = `${said}${chunk}`.slice(-2_000); });
      createInterface({ input: process_.stdout }).on('line', line => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          return;
        }
        void heard(message);
      });
      const exited = new Promise(done => {
        process_.once('error', error => done(error));
        process_.once('exit', code => done(code));
      });
      void exited.then(how => {
        if (child === process_) {
          child = null;
          ready = null;
        }
        const why = new CodexError(closed ? 'Codex was closed.' : `Codex stopped (${how instanceof Error ? how.message : `exit ${how}`})`);
        for (const [id, waiting] of pending) {
          pending.delete(id);
          waiting.fail(why);
        }
        const exit = { method: 'codex/exited', params: { why: why.message } };
        for (const listener of [...threads.values(), ...methods.get('codex/exited') ?? []]) listener(exit);
        if (!closed) log({ codex: 'exited', how: how instanceof Error ? how.message : how, said: said.trim().slice(-300) });
      });
      await Promise.race([
        send('initialize', { clientInfo: { name: 'lifestream-chat', title: 'Lifestream Chat', version: '1' }, capabilities: { experimentalApi: true } }),
        exited.then(how => { throw new CodexError(`Codex did not start (${how instanceof Error ? how.message : `exit ${how}`}): ${said.trim().slice(-300)}`); }),
      ]);
      write({ method: 'initialized' });
      log({ codex: 'started', ms: Date.now() - started });
    })();
    ready.catch(() => { ready = null; });
    return ready;
  };

  /**
   * @param {string} method
   * @param {unknown} params
   * @returns {Promise<any>}
   */
  const request = async (method, params) => {
    if (closed) throw new CodexError('Codex was closed.');
    await start();
    const answer = await send(method, params);
    return answer;
  };

  return {
    request,

    /**
     * @param {string} thread
     * @param {Listener} listener
     */
    thread(thread, listener) {
      threads.set(thread, listener);
      return () => void (threads.get(thread) === listener && threads.delete(thread));
    },

    /**
     * @param {string} method
     * @param {Listener} listener
     */
    on(method, listener) {
      const set = methods.get(method) ?? new Set();
      set.add(listener);
      methods.set(method, set);
      return () => void set.delete(listener);
    },

    async close() {
      closed = true;
      const running = child;
      if (running === null) return;
      const gone = new Promise(done => running.once('exit', done));
      running.kill('SIGTERM');
      const late = setTimeout(() => running.kill('SIGKILL'), 3_000);
      await gone;
      clearTimeout(late);
    },
  };
}

export class CodexError extends Error {}

export class NoCodex extends CodexError {}

const ALONE = 'Answer alone, with the record\'s tools: never start, message or wait on other agents, never ask the person for input before you answer, and never edit files.';
const CODE_MODE_OFF = /\bcode mode is unavailable\b/iu;
const UNREACHED_INFO = ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected'];

/**
 * @param {any} error
 * @returns {number | null}
 */
function statusOf(error) {
  const info = error?.codexErrorInfo;
  if (info === null || typeof info !== 'object') return null;
  const status = Object.values(info)[0]?.httpStatusCode;
  return typeof status === 'number' ? status : null;
}

/** @param {any} error */
function unreachedOf(error) {
  const info = error?.codexErrorInfo;
  return info !== null && typeof info === 'object' && UNREACHED_INFO.some(name => name in info) && statusOf(error) === null;
}

/** @param {any} error */
export function signedOutOf(error) {
  return error?.codexErrorInfo === 'unauthorized' || statusOf(error) === 401;
}

/**
 * @param {any} error
 * @returns {import('./turn.mjs').Reason}
 */
function reasonOf(error) {
  const info = error?.codexErrorInfo;
  if (info === 'usageLimitExceeded') return 'limited';
  if (info === 'serverOverloaded' || info === 'rateLimitExceeded') return 'busy';
  if (info === 'exited') return 'exited';
  if (unreachedOf(error)) return 'unreached';
  return 'other';
}

/**
 * @param {ToolAnswer} answer
 */
function codexAnswer({ text, images, error }) {
  return {
    contentItems: [{ type: 'inputText', text }, ...images.map(image => ({ type: 'inputImage', imageUrl: dataUrl(image) }))],
    success: !error,
  };
}

/**
 * @param {Codex} client
 * @param {{ log: (line: Record<string, unknown>) => void }} options
 * @returns {Way}
 */
export function codexWay(client, { log }) {
  return {
    subscription: 'chatgpt',
    failed: error => error instanceof NoCodex ? failed(NO_TOKENS, 'model', 'downloading', 'Codex is not on this Mac yet')
      : error instanceof CodexError ? failed(NO_TOKENS, 'model', 'exited', error.message) : null,
    async open({ model, thinking, system_prompt, history, tools }) {
      const started = await client.request('thread/start', {
        model: model.model, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only',
        baseInstructions: system_prompt, developerInstructions: ALONE,
        dynamicTools: tools.map(tool => ({ type: 'function', name: tool.name, description: tool.description, inputSchema: tool.input_schema })),
      });
      const thread = String(started.thread.id);
      const named = new Set(tools.map(tool => tool.name));
      /** @type {Listener | null} */
      let listener = null;
      let gone = false;
      const unlisten = client.thread(thread, message => {
        if (message.method === 'codex/exited') gone = true;
        if (listener !== null) return listener(message);
        if (message.id !== undefined) throw new Error('No question is being answered.');
        return undefined;
      });
      const close = async () => {
        unlisten();
        if (!gone) await client.request('thread/unsubscribe', { threadId: thread }).catch(() => undefined);
      };
      const items = history.flatMap(message => message.role === 'user'
        ? [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: message.text }, ...(message.images ?? []).map(image => ({ type: 'input_image', image_url: dataUrl(image) }))] }]
        : message.text === '' ? [] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message.text }] }]);
      try {
        if (items.length > 0) await client.request('thread/inject_items', { threadId: thread, items });
      } catch (error) {
        await close();
        throw error;
      }
      return {
        alive: () => !gone,
        close,
        async answer({ question, signal, emit, call }) {
          const stream = openStream(emit);
          /** @type {string | null} */
          let turnId = null;
          /** @type {Map<string, { status: string, error?: any }>} */
          const completedEarly = new Map();
          /** @type {(how: { status: string, error?: any }) => void} */
          let ended = () => undefined;
          const over = /** @type {Promise<{ status: string, error?: any }>} */ (new Promise(done => {
            let decided = false;
            ended = how => {
              if (decided) return;
              decided = true;
              listener = null;
              done(how);
            };
          }));
          let unreached = 0;
          let interrupting = false;
          const interrupt = () => {
            interrupting = true;
            if (turnId !== null) void client.request('turn/interrupt', { threadId: thread, turnId }).catch(() => undefined);
          };
          listener = message => {
            const params = message.params ?? {};
            const of = typeof params.turnId === 'string' ? params.turnId : typeof params.turn?.id === 'string' ? params.turn.id : null;
            if (message.method === 'turn/completed' && turnId === null && of !== null) return void completedEarly.set(of, params.turn);
            if (of !== null && turnId !== null && of !== turnId) {
              if (message.id !== undefined) return Promise.reject(new Error('That question has ended.'));
              return undefined;
            }
            switch (message.method) {
              case 'item/tool/call': {
                const name = String(params.tool ?? '');
                if (!named.has(name)) return Promise.reject(new Error(`No tool ${name}.`));
                return call(name, params.arguments, signal).then(codexAnswer);
              }
              case 'item/started':
                if (params.item?.type === 'agentMessage') stream.message();
                return undefined;
              case 'item/agentMessage/delta': return void stream.delta(String(params.delta ?? ''));
              case 'item/completed':
                if (params.item?.type === 'agentMessage') stream.finish(String(params.item.text ?? ''));
                return undefined;
              case 'thread/tokenUsage/updated': {
                const last = params.tokenUsage?.last;
                if (last !== undefined && last !== null) stream.used({ input: Number(last.inputTokens ?? 0), output: Number(last.outputTokens ?? 0), cache_read: Number(last.cachedInputTokens ?? 0) });
                return undefined;
              }
              case 'warning':
                log({ codex: 'warning', detail: String(params.message ?? '').slice(0, 300) });
                if (CODE_MODE_OFF.test(String(params.message ?? ''))) {
                  ended({ status: 'toolless' });
                  interrupt();
                }
                return undefined;
              case 'error':
                if (params.willRetry === true && unreachedOf(params.error) && ++unreached === 2) {
                  ended({ status: 'unreached' });
                  interrupt();
                }
                return undefined;
              case 'turn/completed': return void ended(params.turn ?? { status: 'failed' });
              case 'codex/exited': return void ended({ status: 'failed', error: { message: params.why, codexErrorInfo: 'exited' } });
              default: return undefined;
            }
          };
          const stopped = () => {
            ended({ status: 'stopped' });
            interrupt();
          };
          if (signal.aborted) stopped();
          else signal.addEventListener('abort', stopped, { once: true });
          let how;
          try {
            const begun = await client.request('turn/start', {
              threadId: thread, input: [{ type: 'text', text: question.text, text_elements: [] }, ...question.images.map(image => ({ type: 'image', url: dataUrl(image) }))],
              model: model.model, effort: thinking,
            });
            turnId = String(begun.turn?.id ?? '');
            const early = completedEarly.get(turnId);
            if (early !== undefined) ended(early);
            if (interrupting) interrupt();
            how = await over;
          } finally {
            signal.removeEventListener('abort', stopped);
            listener = null;
          }
          const tokens = stream.usage();
          if (how.status === 'stopped') return { end: 'stopped', tokens };
          if (how.status === 'unreached') return failed(tokens, 'model', 'unreached', 'Codex retried twice and could not reach its provider');
          if (how.status === 'toolless') return failed(tokens, 'model', 'toolless', 'Codex says code mode is unavailable');
          if (how.status !== 'completed') {
            const error = how.error ?? { message: `the turn ended ${how.status}` };
            const detail = String(error.message ?? '');
            log({ codex: 'turn failed', detail: detail.slice(0, 300), info: error.codexErrorInfo ?? null });
            if (signedOutOf(error)) return failed(tokens, 'login', 'signed_out', detail, { subscription: 'chatgpt' });
            return failed(tokens, 'model', reasonOf(error), detail);
          }
          return { end: 'done', tokens };
        },
      };
    },
    async title({ model, text: asked, signal }) {
      const started = await client.request('thread/start', { model: model.model, ephemeral: true, approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: TITLE_PROMPT, developerInstructions: ALONE });
      const thread = String(started.thread.id);
      let text = '';
      /** @type {(status: string) => void} */
      let ended = () => undefined;
      const over = /** @type {Promise<string>} */ (new Promise(done => { ended = done; }));
      const unlisten = client.thread(thread, message => {
        if (message.id !== undefined) throw new Error('A title calls no tool.');
        if (message.method === 'item/completed' && message.params?.item?.type === 'agentMessage') text = String(message.params.item.text ?? '');
        if (message.method === 'turn/completed') ended(String(message.params?.turn?.status));
        if (message.method === 'codex/exited') ended('failed');
      });
      try {
        const begun = await client.request('turn/start', { threadId: thread, input: [{ type: 'text', text: asked, text_elements: [] }], model: model.model, effort: 'low' });
        const leave = () => {
          void client.request('turn/interrupt', { threadId: thread, turnId: String(begun.turn?.id ?? '') }).catch(() => undefined);
          ended('interrupted');
        };
        if (signal.aborted) leave();
        signal.addEventListener('abort', leave, { once: true });
        const status = await over;
        signal.removeEventListener('abort', leave);
        return status === 'completed' ? text : null;
      } finally {
        unlisten();
        await client.request('thread/unsubscribe', { threadId: thread }).catch(() => undefined);
      }
    },
  };
}
