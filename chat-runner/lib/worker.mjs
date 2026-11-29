// @ts-check
import { openClaude, claudeWay } from './claude.mjs';
import { codexWay, openCodex } from './codex.mjs';
import { doorOf } from './door.mjs';
import { doorWay } from './door-model.mjs';
import { fetchLink } from './link.mjs';
import { programAt } from './programs.mjs';
import { openSignIn } from './sign-in.mjs';
import { ENDED_CALL, failed, NO_TOKENS, titleAsk } from './turn.mjs';

/**
 * @typedef {import('./turn.mjs').Way} Way
 * @typedef {import('./turn.mjs').Session} Session
 * @typedef {import('./turn.mjs').End} End
 * @typedef {import('./turn.mjs').ToolAnswer} ToolAnswer
 * @typedef {'door' | 'codex' | 'claude'} WayName
 * @typedef {{ model: string, thinking: string, level: string, receiver: string, epoch: number | null, clock_id: string, day: string }} SessionKey
 * @typedef {{ turn_id: string, controller: AbortController, calls: Map<string, (answer: ToolAnswer) => void>, over: Promise<void> }} Running
 * @typedef {'asked' | 'idle' | 'crowded' | 'replaced' | 'ended' | 'closing'} Why
 * @typedef {{ chat: string, way: WayName, key: SessionKey, session: Session | null, opening: Promise<Session> | null, turn: Running | null, idle: number, timer?: NodeJS.Timeout }} Live
 * @typedef {(message: Record<string, unknown>) => void} Send
 */

export const MOST_LIVE = 12;
export const LIVE_MS = 60 * 60_000;
const WAYS = /** @type {const} */ (['door', 'codex', 'claude']);
const KEY_FIELDS = /** @type {const} */ (['model', 'thinking', 'level', 'receiver', 'epoch', 'clock_id', 'day']);

/**
 * @param {SessionKey} one
 * @param {SessionKey} other
 */
const sameKey = (one, other) => KEY_FIELDS.every(field => one[field] === other[field]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {{ machine: string, send: Send, log: (line: Record<string, unknown>) => void, ways?: Partial<Record<WayName, Way>>, liveMs?: number, now?: () => number }} options
 */
export function openWorker({ machine, send, log, ways: given = {}, liveMs = LIVE_MS, now = Date.now }) {
  const codex = openCodex({ at: () => programAt(machine, 'codex'), log });
  const claude = openClaude({ at: () => programAt(machine, 'claude'), machine, log, now });
  /** @type {Record<WayName, Way>} */
  const ways = { door: doorWay({ log, now }), codex: codexWay(codex, { log }), claude: claudeWay(claude, { log, now }), ...given };
  const signIn = openSignIn({ codex, claude, machine, log, now, reread: async () => send({ type: 'models_changed' }) });
  /** @type {Map<string, Live>} */
  const sessions = new Map();
  /** @type {Map<string, Live>} */
  const turns = new Map();
  /** @type {Map<string, AbortController>} */
  const titles = new Map();
  let calls = 0;
  let idled = 0;
  let closing = false;

  /**
   * @param {Live} live
   * @param {Why} why
   * @param {unknown} [req_id]
   */
  const drop = async (live, why, req_id) => {
    if (sessions.get(live.chat) !== live) return;
    sessions.delete(live.chat);
    clearTimeout(live.timer);
    send({ type: 'evicted', chat: live.chat, why, ...(req_id === undefined ? {} : { req_id }) });
    if (live.turn !== null) {
      live.turn.controller.abort();
      await live.turn.over;
    }
    const session = live.session ?? await live.opening?.catch(() => null);
    await session?.close().catch(() => undefined);
  };

  /** @param {Live} live */
  const rest = live => {
    clearTimeout(live.timer);
    live.idle = ++idled;
    live.timer = setTimeout(() => { if (live.turn === null) void drop(live, 'idle'); }, liveMs);
    live.timer.unref();
    const resting = [...sessions.values()].filter(each => each.turn === null).sort((one, other) => one.idle - other.idle);
    for (const old of resting.slice(0, Math.max(0, sessions.size - MOST_LIVE))) void drop(old, 'crowded');
  };

  /**
   * @param {string} turn_id
   * @param {Record<string, unknown>} event
   */
  const told = (turn_id, event) => send({ type: 'turn_event', turn_id, ...event });

  /**
   * @param {string} turn_id
   * @param {End} end
   */
  const ended = (turn_id, end) => {
    const { end: how, ...said } = end;
    told(turn_id, how === 'failed' ? { kind: 'failed', ...said } : { kind: 'done', end: how, ...said });
  };

  /** @param {Record<string, any>} message */
  const runTurn = async message => {
    const { turn_id, chat, session_key: key, way: wayName } = message;
    if (typeof turn_id !== 'string' || typeof chat !== 'string' || !isObject(key) || !WAYS.includes(wayName) || !isObject(message.model_spec) || !isObject(message.question)) {
      return refused('run_turn names turn_id, chat, session_key, way, model_spec and question', message);
    }
    const way = ways[/** @type {WayName} */ (wayName)];
    const model = /** @type {import('./turn.mjs').ModelSpec} */ (message.model_spec);
    let live = sessions.get(chat);
    if (live?.turn != null) return ended(turn_id, failed(NO_TOKENS, 'model', 'answering', `turn ${live.turn.turn_id} is still running in this chat`));
    const gone = live?.session != null && !live.session.alive();
    const warm = live !== undefined && !gone && live.way === wayName && sameKey(live.key, /** @type {SessionKey} */ (key));
    if (!warm) {
      if (live !== undefined) void drop(live, gone ? 'ended' : 'replaced');
      if (!Array.isArray(message.history)) return send({ type: 'need_history', turn_id });
      const opening = way.open({
        chat, model, thinking: String(key.thinking ?? ''), system_prompt: String(message.system_prompt ?? ''), history: message.history,
        tools: Array.isArray(message.tools) ? message.tools : [], tool_endpoint: message.tool_endpoint, completions: message.completions,
      });
      live = { chat, way: /** @type {WayName} */ (wayName), key: /** @type {SessionKey} */ ({ ...key }), session: null, opening, turn: null, idle: 0 };
      sessions.set(chat, live);
    }
    const held = /** @type {Live} */ (live);
    clearTimeout(held.timer);
    /** @type {() => void} */
    let finished = () => undefined;
    /** @type {Running} */
    const running = { turn_id, controller: new AbortController(), calls: new Map(), over: new Promise(done => { finished = done; }) };
    held.turn = running;
    turns.set(turn_id, held);
    told(turn_id, { kind: 'started', reused: warm });
    /** @type {End} */
    let end;
    try {
      if (held.session === null) {
        held.session = await /** @type {Promise<Session>} */ (held.opening);
        held.opening = null;
      }
      const { signal } = running.controller;
      end = signal.aborted ? { end: 'stopped', tokens: { ...NO_TOKENS } } : await held.session.answer({
        question: { text: String(message.question.text ?? ''), images: Array.isArray(message.question.images) ? message.question.images : [] },
        signal,
        emit: event => told(turn_id, event),
        call: (name, args, inner) => toolCall(running, name, args, inner),
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      end = way.failed(error, model) ?? failed(NO_TOKENS, 'model', 'other', why);
      log({ runner: 'turn threw', way: wayName, why });
    }
    for (const done of running.calls.values()) done({ text: ENDED_CALL, images: [], error: true });
    running.calls.clear();
    held.turn = null;
    turns.delete(turn_id);
    finished();
    ended(turn_id, end);
    if (end.end !== 'done' || held.session === null || !held.session.alive()) void drop(held, 'ended');
    else rest(held);
  };

  /**
   * @param {Running} running
   * @param {string} name
   * @param {unknown} args
   * @param {AbortSignal} [inner]
   * @returns {Promise<ToolAnswer>}
   */
  const toolCall = (running, name, args, inner) => new Promise((done, fail) => {
    const signals = [running.controller.signal, ...(inner === undefined ? [] : [inner])];
    if (signals.some(signal => signal.aborted)) return fail(new Error(ENDED_CALL));
    const call_id = String(++calls);
    const leave = () => {
      running.calls.delete(call_id);
      fail(new Error(ENDED_CALL));
    };
    for (const signal of signals) signal.addEventListener('abort', leave, { once: true });
    running.calls.set(call_id, answer => {
      for (const signal of signals) signal.removeEventListener('abort', leave);
      running.calls.delete(call_id);
      done(answer);
    });
    send({ type: 'tool_call', turn_id: running.turn_id, call_id, name, args: args ?? {} });
  });

  /** @param {Record<string, any>} message */
  const toolResult = message => {
    const done = turns.get(String(message.turn_id))?.turn?.calls.get(String(message.call_id));
    done?.({ text: String(message.text ?? ''), images: Array.isArray(message.images) ? message.images : [], error: message.error === true });
  };

  /** @param {Record<string, any>} message */
  const evict = async message => {
    const subscription = message.subscription;
    const all = message.chat === undefined && subscription === undefined;
    const gone = [...sessions.values()].filter(live => all || live.chat === message.chat || (subscription !== undefined && ways[live.way].subscription === subscription));
    await Promise.all(gone.map(live => drop(live, 'asked', message.req_id)));
    send({ type: 'evict_result', ...(message.req_id === undefined ? {} : { req_id: message.req_id }), chats: gone.map(live => live.chat) });
  };

  /** @param {Record<string, any>} message */
  const title = async message => {
    const { req_id } = message;
    const way = ways[/** @type {WayName} */ (message.way)];
    if (way === undefined || !isObject(message.model_spec)) return send({ type: 'title_result', req_id, title: null });
    const stopping = new AbortController();
    titles.set(String(req_id), stopping);
    const said = await way.title({ model: /** @type {import('./turn.mjs').ModelSpec} */ (message.model_spec), text: titleAsk(String(message.question ?? ''), String(message.answer ?? '')), completions: message.completions, signal: stopping.signal })
      .catch(error => {
        log({ runner: 'title failed', why: error instanceof Error ? error.message : String(error) });
        return null;
      });
    titles.delete(String(req_id));
    send({ type: 'title_result', req_id, title: said });
  };

  /** @param {Record<string, any>} message */
  const login = async message => {
    const { req_id, action } = message;
    const payload = isObject(message.payload) ? message.payload : {};
    if (!isObject(message.door) || typeof message.door.url !== 'string' || typeof message.door.bearer !== 'string') return refused('login names the door it reads programs from', message);
    const door = doorOf({ url: message.door.url, bearer: message.door.bearer });
    const of = payload.of === 'chatgpt' || payload.of === 'claude' ? payload.of : null;
    try {
      const state = action === 'state' ? await signIn.state(door)
        : of === null ? { refused: 400, error: 'of is chatgpt or claude.' }
          : action === 'start' ? await signIn.start(of, door)
            : action === 'cancel' ? await signIn.cancel(of, door)
              : action === 'sign_out' ? await signIn.signOut(of, door)
                : action === 'code' ? await signIn.code(String(payload.attempt ?? ''), String(payload.code ?? ''), door)
                  : { refused: 400, error: 'action is state, start, code, cancel or sign_out.' };
      send({ type: 'login_result', req_id, ...('refused' in state ? state : { state }) });
    } catch (error) {
      log({ runner: 'login failed', action, why: error instanceof Error ? error.message : String(error) });
      send({ type: 'login_result', req_id, refused: 500, error: 'Lifestream couldn\'t sign in here. Try again.' });
    }
  };

  /** @param {Record<string, any>} message */
  const fetched = async message => {
    const { req_id, url } = message;
    if (typeof url !== 'string') return send({ type: 'link_result', req_id, error: 'fetch_link names its url.' });
    try {
      send({ type: 'link_result', req_id, opened: await fetchLink(url) });
    } catch (error) {
      send({ type: 'link_result', req_id, error: error instanceof Error ? error.message : String(error) });
    }
  };

  /**
   * @param {string} why
   * @param {Record<string, any>} message
   */
  const refused = (why, message) => {
    log({ runner: 'refused', type: message.type ?? null, why });
    send({ type: 'refused', of: message.type ?? null, ...(message.turn_id === undefined ? {} : { turn_id: message.turn_id }),
      ...(message.req_id === undefined ? {} : { req_id: message.req_id }), error: why });
  };

  return {
    /** @param {unknown} message */
    heard(message) {
      if (closing) return;
      if (!isObject(message)) return refused('a message is one JSON object', {});
      const work = message.type === 'run_turn' ? runTurn(message)
        : message.type === 'tool_result' ? toolResult(message)
          : message.type === 'stop_turn' ? turns.get(String(message.turn_id))?.turn?.controller.abort()
            : message.type === 'evict' ? evict(message)
              : message.type === 'title' ? title(message)
                : message.type === 'login' ? login(message)
                  : message.type === 'fetch_link' ? fetched(message)
                    : refused(`no message ${String(message.type)}`, message);
      void Promise.resolve(work).catch(error => log({ runner: 'message failed', type: message.type, why: error instanceof Error ? error.stack : String(error) }));
    },

    async close() {
      closing = true;
      for (const stopping of titles.values()) stopping.abort();
      await Promise.all([...sessions.values()].map(live => drop(live, 'closing')));
      await signIn.close().catch(() => undefined);
      await Promise.all([codex.close(), claude.close()]);
    },
  };
}
