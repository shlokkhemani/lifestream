import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import {
  canonical, isObject,
  type ChatLevel, type ChatSubmission, type ChatTurn, type Delivery, type Json, type JsonObject, type OpenView, type ReaderOutput, type Tx,
} from "@lifestreamprotocol/core";
import { ask, STATEMENTS_FILE, type OwnerReader, type Pictures } from "@lifestreamprotocol/connect";
import { CHAT_ID, missingFiles, openStage, QUESTION_FILES, voicedAudio, type Stage } from "./ask-files.js";
import { failpoint } from "./failpoint.js";
import { landSealed, sealedIndexed } from "./import.js";
import { basicInstant, deliveredFile, deliveriesOf, deliveryDirectory, inboxLane, openSealing, readDelivery, readSealed, removeDelivery, type Sealing } from "./inbox.js";
import { errorText } from "./jobs.js";
import { ASK_UNIT } from "./lifecycle.js";
import { rowsOf, statedHead, unseal, writerFailed, type WriterHost } from "./owner-act.js";
import { served } from "./reads.js";
import { notBegun, notNowRefusal, refuse, RETRY_SOON_S } from "./refusal.js";
import { readerFor } from "./registry.js";
import type { Call } from "./socket.js";
import type { Part } from "./turns.js";

export const CHAT_VERBS = ["chat-begin", "chat-finish", "chat-retitle", "chat-lease", "chat-reconcile"] as const;
export type ChatVerb = (typeof CHAT_VERBS)[number];
export const LEASE_MS = 90_000;
export const SUBMISSIONS_KEPT_MS = 30 * 24 * 3_600_000;
export const RESTARTED = "Chat restarted before this answer finished.";
export const ERASED = "This conversation was erased.";
export const CHAT_EVENT = "chat";

const ID = /^[A-Za-z0-9._:-]{1,128}$/u;
const LEVELS: readonly string[] = ["all", "names", "none"] satisfies readonly ChatLevel[];
const QUESTION_MEMBERS = ["text", "photos", "voice"];
const STATED_MEMBERS = ["type", "chat", "n", "role"];
const N_MAX = 9_999;

export function isChatVerb(verb: unknown): verb is ChatVerb {
  return (CHAT_VERBS as readonly unknown[]).includes(verb);
}

type Effect = { begins: ChatTurn } | { settles: string[] } | { titles: string };
type Statement = { kind: string; key: string; content: JsonObject };
type Work = (call: Call | null) => JsonObject | Promise<JsonObject>;
type Carried = { undo(): void };
type Told = { chat: string; change: "question" | "answer" | "title"; n?: number };

interface Begin {
  submission: string;
  chat: string;
  title: string;
  question: JsonObject;
  model: string;
  thinking: string;
  level: ChatLevel;
  door_run: string;
}

interface Finish {
  chat: string;
  submission: string;
  answer: JsonObject;
  title: string | null;
}

interface Ready {
  delivery: Delivery;
  bytes: Buffer;
  name: string;
  fetched_at: string;
  rows: ReaderOutput[];
  reader: OwnerReader;
  effect: Effect;
  answer: (position: string) => JsonObject;
}

interface Waiting {
  work: Work;
  call: Call | null;
  settle: (answer: JsonObject) => void;
  reject: (error: unknown) => void;
  drop: () => void;
}

export class OwnerChat {
  readonly #host: WriterHost;
  readonly #held: () => boolean;
  readonly #stage: Stage;
  #queue: Waiting[] = [];
  #running = false;
  #closed: string | null = null;
  #lastMs = 0;
  #reapAt = Number.POSITIVE_INFINITY;
  #reaping = false;
  readonly #carries = new Set<Promise<unknown>>();
  #unheld: { wake: () => void; fail: (error: unknown) => void }[] = [];

  constructor(host: WriterHost, held: () => boolean) {
    this.#host = host;
    this.#held = held;
    this.#stage = openStage(host.folder, host.now);
  }

  get source(): string {
    return `ask:local:${this.#host.settings.unit}`;
  }

  verb(request: JsonObject, call: Call): Promise<JsonObject> {
    const verb = request.verb;
    if (verb === "chat-begin") {
      const asked = beginOf(request);
      return this.#enqueue((under) => this.#begin(asked, under), call);
    }
    if (verb === "chat-finish") {
      const asked = finishOf(request);
      return this.#enqueue((under) => this.#finish(asked, under), call);
    }
    if (verb === "chat-retitle") {
      const chat = chatOf(request.chat, "chat-retitle");
      if (typeof request.title !== "string") throw new TypeError("chat-retitle names a chat and its new title");
      const title = request.title;
      return this.#enqueue((under) => this.#retitle(chat, title, under), call);
    }
    if (verb === "chat-lease") {
      const run = runOf(request, "chat-lease");
      return this.#enqueue(() => this.#lease(run), call);
    }
    if (verb === "chat-reconcile") {
      const run = runOf(request, "chat-reconcile");
      return this.#enqueue((under) => this.#settle("chat reconcile", (turn) => turn.owner_run !== run, under), call);
    }
    throw new TypeError(`${String(verb)} is no chat verb`);
  }

  answered(request: JsonObject): JsonObject | null {
    if (request.verb !== "chat-begin" || typeof request.submission !== "string") return null;
    return this.#look((view) => this.#keptBegin(view, request.submission as string) ?? null);
  }

  drain(): void {
    if (!this.#writable()) return;
    for (const waiting of this.#unheld.splice(0)) waiting.wake();
    if (this.#running || this.#queue.length === 0) return;
    const next = this.#queue.shift()!;
    next.call?.left.removeEventListener("abort", next.drop);
    next.call?.began();
    this.#running = true;
    let answer: Promise<JsonObject>;
    try {
      answer = Promise.resolve(next.work(next.call));
    } catch (error) {
      answer = Promise.reject(error);
    }
    void answer.then(next.settle, next.reject).finally(() => {
      this.#running = false;
      this.drain();
    });
  }

  close(words: string): void {
    this.#closed = words;
    for (const waiting of this.#queue.splice(0)) {
      waiting.call?.left.removeEventListener("abort", waiting.drop);
      waiting.reject(notNowRefusal("busy", words, RETRY_SOON_S));
    }
    for (const waiting of this.#unheld.splice(0)) waiting.fail(notNowRefusal("busy", words, RETRY_SOON_S));
  }

  due(now_ms: number): void {
    if (this.#reaping || now_ms < this.#reapAt || this.#closed !== null) return;
    this.#reaping = true;
    this.#enqueue(() => this.#settle("chat reap", (turn) => turn.lease_until_ms <= this.#host.now(), null), null)
      .then(() => {
        this.#reapAt = this.#look((view) => reapOf(view.tables.chat.turns()));
      })
      .catch((error: unknown) => {
        this.#reapAt = this.#host.now() + RETRY_SOON_S * 1_000;
        this.#host.log({ chat: "turns not reaped", error: errorText(error) });
      })
      .finally(() => {
        this.#reaping = false;
      });
  }

  async idle(): Promise<void> {
    await Promise.allSettled([...this.#carries]);
  }

  recover(): string[] {
    const host = this.#host;
    const source = this.source;
    const landed: string[] = [];
    for (const name of this.#unindexed(source)) {
      const directory = deliveryDirectory(host.folder, source, name);
      const manifest = readSealed(host.folder, directory);
      if (manifest === null) {
        if (unsealedOwn(host, directory, name)) removeDelivery(host.folder, directory);
        continue;
      }
      const effect = effectOf(manifest.facts.chat);
      if (manifest.feeder !== "owner-statements" || effect === null) continue;
      const id = `${source}/${name}`;
      const reader = this.#look((view) => this.#reader(view));
      const delivery = readDelivery(host.folder, source, name)!;
      let rows: ReaderOutput[];
      try {
        rows = rowsOf({ ...delivery, source }, (file) => deliveredFile(host.folder, directory, file.path).read() ?? gone(file.path), reader.statements);
      } catch (error) {
        host.log({ chat: "recovery", delivery: id, left: errorText(error) });
        continue;
      }
      const erased = chatsIn(rows).filter((chat) => this.#stage.erased(chat));
      if (erased.length > 0) {
        unseal(host.folder, directory);
        host.log({ chat: "recovery", delivery: id, erased });
        continue;
      }
      try {
        this.#store(rows);
      } catch (error) {
        host.log({ chat: "recovery", delivery: id, left: errorText(error) });
        continue;
      }
      host.commit((tx) => {
        landSealed(host, tx, sealedIndexed(host.folder, tx, id)!, source, rows, reader.kinds, { id: null, undoable: false });
        this.#tell(tx, effect);
        this.#apply(tx, effect);
      });
      landed.push(id);
    }
    host.commit((tx) => {
      tx.tables.chat.lease(null, host.now() + LEASE_MS);
      this.#apply(tx, null);
    });
    return landed;
  }

  #writable(): boolean {
    return this.#closed === null && !this.#held();
  }

  #enqueue(work: Work, call: Call | null): Promise<JsonObject> {
    if (this.#closed !== null) return Promise.reject(notNowRefusal("busy", this.#closed, RETRY_SOON_S));
    if (call?.left.aborted === true) return Promise.reject(notBegun());
    return new Promise((settle, reject) => {
      const waiting: Waiting = {
        work, call, settle, reject,
        drop: () => {
          const at = this.#queue.indexOf(waiting);
          if (at < 0) return;
          this.#queue.splice(at, 1);
          reject(notBegun());
        },
      };
      call?.left.addEventListener("abort", waiting.drop, { once: true });
      this.#queue.push(waiting);
      this.drain();
    });
  }

  async #ready(): Promise<void> {
    if (this.#closed !== null) throw notNowRefusal("busy", this.#closed, RETRY_SOON_S);
    if (this.#writable()) return;
    await new Promise<void>((wake, fail) => this.#unheld.push({ wake, fail }));
  }

  #look<T>(read: (view: OpenView) => T): T {
    const view = this.#host.view();
    try {
      return read(view);
    } finally {
      view.close();
    }
  }

  #unindexed(source: string): string[] {
    const names = deliveriesOf(this.#host.folder, source);
    if (names.length === 0) return [];
    return this.#look((view) => names.filter((name) => view.tables.deliveries.get(`${source}/${name}`, source) === undefined));
  }

  #reader(view: OpenView): OwnerReader {
    const row = view.tables.sources.get(this.source);
    const found = row === undefined ? undefined : readerFor(this.#host.registry, row);
    return found !== undefined && "statements" in found ? found as OwnerReader : ask.askHome;
  }

  #keptBegin(view: OpenView, submission: string): JsonObject | undefined {
    const made = view.tables.chat.submission(submission);
    if (made === undefined) return undefined;
    const turn = view.tables.chat.turn(made.chat);
    const running = turn?.submission === submission;
    return {
      chat: made.chat, question_n: made.question_n, answer_n: made.answer_n, at_ms: made.at_ms, running,
      ...(running ? { owner_run: turn.owner_run } : {}), position: view.position(),
    };
  }

  #beginChecks(view: OpenView, asked: Begin): JsonObject | null {
    const kept = this.#keptBegin(view, asked.submission);
    if (kept !== undefined) return kept;
    if (this.#stage.erased(asked.chat)) refuse(422, "CHAT_ERASED", ERASED);
    if (view.tables.chat.turn(asked.chat) !== undefined) refuse(409, "TURN_RUNNING", "This conversation is answering another question: wait for its answer, then ask again.");
    return null;
  }

  async #begin(asked: Begin, call: Call | null): Promise<JsonObject> {
    const early = this.#look((view) => this.#beginChecks(view, asked));
    if (early !== null) return early;
    const photos = blobsIn(asked.question.photos);
    const voice = isObject(asked.question.voice) ? blobsIn([asked.question.voice.audio ?? null]) : [];
    const carried = await this.#carry([...photos, ...voice], voice);
    return this.#landWhenReady(carried, call, "chat begin", (view) => {
      const kept = this.#beginChecks(view, asked);
      return kept ?? this.#draftBegin(view, asked);
    });
  }

  #draftBegin(view: OpenView, asked: Begin): Ready {
    const { chat, submission } = asked;
    const last = view.keyedUnder(this.source, "msg", `${chat}:`).at(-1);
    const question_n = last === undefined ? 1 : Number(last.key.slice(chat.length + 1)) + 1;
    const answer_n = question_n + 1;
    if (answer_n > N_MAX) refuse(409, "CHAT_FULL", "This conversation is full: start a new one.");
    const at_ms = this.#instant(view);
    const shell = statedHead(view, this.source, "chat", chat);
    const title = typeof shell?.title === "string" ? shell.title : asked.title;
    const question: JsonObject = { type: "ask.msg", chat, n: question_n, at_ms, role: "user", ...asked.question };
    const turn: ChatTurn = {
      chat, submission, question_n, answer_n, model: asked.model, thinking: asked.thinking, level: asked.level,
      started_ms: at_ms, owner_run: asked.door_run, lease_until_ms: at_ms + LEASE_MS,
    };
    return this.#sealable(view, at_ms, [shellOf(chat, title, Math.max(shellAt(shell), at_ms)), msgOf(question)], { begins: turn }, (position) => ({
      chat, question_n, answer_n, at_ms, running: true, owner_run: asked.door_run, position,
    }));
  }

  #finishChecks(view: OpenView, asked: Finish): { made: ChatSubmission; answer: JsonObject; landed: boolean } {
    if (this.#stage.erased(asked.chat)) refuse(422, "CHAT_ERASED", ERASED);
    const made = view.tables.chat.submission(asked.submission);
    if (made === undefined || made.chat !== asked.chat) refuse(409, "TURN_UNKNOWN", "Lifestream holds no turn of this conversation begun by this submission.");
    const answer: JsonObject = { type: "ask.msg", chat: made.chat, n: made.answer_n, role: "assistant", ...asked.answer };
    if (view.tables.chat.turn(made.chat)?.submission === asked.submission) return { made, answer, landed: false };
    const key = msgKey(made.chat, made.answer_n);
    const head = statedHead(view, this.source, "msg", key);
    if (head !== undefined && canonical(head) === canonical(answer)) return { made, answer, landed: true };
    if (head !== undefined && head.failed !== "restart") refuse(409, "ANSWER_LANDED", "This turn's answer is saved already: Lifestream keeps the first one.");
    if (head === undefined || view.keyedUnder(this.source, "msg", `${made.chat}:`).at(-1)?.key !== key) {
      refuse(409, "TURN_ENDED", "This turn ended before its answer came, and the conversation went on: the answer is not saved.");
    }
    return { made, answer, landed: false };
  }

  async #finish(asked: Finish, call: Call | null): Promise<JsonObject> {
    const early = this.#look((view) => {
      const checked = this.#finishChecks(view, asked);
      return checked.landed ? { chat: checked.made.chat, n: checked.made.answer_n, position: view.position() } : null;
    });
    if (early !== null) return early;
    const seen = isObject(asked.answer.seen) ? blobsIn(asked.answer.seen.photos) : [];
    const carried = await this.#carry(seen, []);
    return this.#landWhenReady(carried, call, "chat finish", (view) => {
      const { made, answer, landed } = this.#finishChecks(view, asked);
      const said = (position: string): JsonObject => ({ chat: made.chat, n: made.answer_n, position });
      if (landed) return said(view.position());
      const shell = statedHead(view, this.source, "chat", made.chat);
      const title = asked.title ?? (typeof shell?.title === "string" ? shell.title : null) ?? refuse(409, "CHAT_UNKNOWN", "Lifestream holds no conversation for this turn.");
      const at_ms = typeof answer.at_ms === "number" ? answer.at_ms : 0;
      return this.#sealable(view, this.#instant(view), [shellOf(made.chat, title, Math.max(shellAt(shell), at_ms)), msgOf(answer)], { settles: [asked.submission] }, said);
    });
  }

  #retitle(chat: string, title: string, call: Call | null): JsonObject {
    return this.#host.turn("chat retitle", (part) => {
      const ready = this.#look((view): Ready | JsonObject => {
        if (this.#stage.erased(chat)) refuse(422, "CHAT_ERASED", ERASED);
        const shell = statedHead(view, this.source, "chat", chat) ?? refuse(404, "CHAT_UNKNOWN", "Lifestream holds no such conversation.");
        if (shell.title === title) return { chat, position: view.position() };
        return this.#sealable(view, this.#instant(view), [shellOf(chat, title, shellAt(shell))], { titles: chat }, (position) => ({ chat, position }));
      });
      return isReady(ready) ? this.#land(part, ready, () => undefined) : ready;
    }, call ?? undefined);
  }

  #lease(run: string): JsonObject {
    const until_ms = this.#host.now() + LEASE_MS;
    const leased = this.#host.commit((tx) => {
      const chats = tx.tables.chat.lease(run, until_ms);
      this.#apply(tx, null);
      return chats;
    });
    return { leased, until_ms };
  }

  #settle(of: string, which: (turn: ChatTurn) => boolean, call: Call | null): JsonObject {
    return this.#host.turn(of, (part) => {
      const drafted = this.#look((view) => {
        const turns = view.tables.chat.turns().filter(which);
        const statements = turns.filter((turn) => !this.#stage.erased(turn.chat)).flatMap((turn): Statement[] => {
          const shell = statedHead(view, this.source, "chat", turn.chat);
          const marker: JsonObject = {
            type: "ask.msg", chat: turn.chat, n: turn.answer_n, at_ms: turn.started_ms, role: "assistant", text: "", end: "failed", error: RESTARTED, failed: "restart",
          };
          return [...(typeof shell?.title === "string" ? [shellOf(turn.chat, shell.title, Math.max(shellAt(shell), turn.started_ms))] : []), msgOf(marker)];
        });
        const settled = turns.map((turn) => ({ chat: turn.chat, n: turn.answer_n }));
        const effect = { settles: turns.map((turn) => turn.submission) };
        return { settled, effect, ready: statements.length === 0 ? null : this.#sealable(view, this.#instant(view), statements, effect, () => ({ settled })) };
      });
      if (drafted.ready !== null) return this.#land(part, drafted.ready, () => undefined);
      if (drafted.settled.length > 0) this.#host.commit((tx) => this.#apply(tx, drafted.effect));
      return { settled: drafted.settled };
    }, call ?? undefined);
  }

  async #carry(named: readonly string[], audio: readonly string[]): Promise<Carried> {
    if (named.length === 0) return { undo: () => undefined };
    const { blobs } = this.#host;
    const held = this.#look((view) => {
      const unstaged = audio.filter((blob) => !this.#stage.has(blob));
      const voiced = new Set(voicedAudio(view, this.source, unstaged));
      return new Set(named.filter((blob) => served(view, blobs, blob) && (!unstaged.includes(blob) || voiced.has(blob))));
    });
    const carrying = this.#stage.carry(named, inboxLane(this.#host.folder, this.source), { has: (blob) => held.has(blob), materialise: (blob) => blobs.materialise(blob) });
    this.#carries.add(carrying);
    let taken: Awaited<typeof carrying>;
    try {
      taken = await carrying;
    } finally {
      this.#carries.delete(carrying);
    }
    if (taken.missing.length > 0) {
      taken.undo();
      missingFiles({ photos: taken.missing.filter((blob) => !audio.includes(blob)), audio: taken.missing.filter((blob) => audio.includes(blob)) }, QUESTION_FILES);
    }
    return taken;
  }

  async #landWhenReady(carried: Carried, call: Call | null, of: string, draft: (view: OpenView) => Ready | JsonObject): Promise<JsonObject> {
    try {
      await this.#ready();
    } catch (error) {
      carried.undo();
      throw error;
    }
    return this.#host.turn(of, (part) => {
      part("draft");
      let ready: Ready | JsonObject;
      try {
        ready = this.#look(draft);
      } catch (error) {
        carried.undo();
        throw error;
      }
      if (isReady(ready)) return this.#land(part, ready, () => carried.undo());
      carried.undo();
      return ready;
    }, call ?? undefined);
  }

  #instant(view: OpenView): number {
    const row = view.tables.sources.get(this.source) ?? refuse(409, "NO_SOURCE", "Lifestream has no place to keep conversations yet: it makes one from this Mac's unit setting.");
    const at_ms = Math.max(this.#host.now(), (row.read_through_ms ?? 0) + 1, this.#lastMs + 1);
    this.#lastMs = at_ms;
    return at_ms;
  }

  #sealable(view: OpenView, at_ms: number, statements: readonly Statement[], effect: Effect, answer: (position: string) => JsonObject): Ready {
    const source = this.source;
    const reader = this.#reader(view);
    const fetched_at = new Date(at_ms).toISOString();
    const bytes = Buffer.from(statements.map((statement) => `${JSON.stringify(statement)}\n`).join(""));
    const hex = createHash("sha256").update(bytes).digest("hex");
    const name = `${basicInstant(fetched_at)}.${hex.slice(0, 12)}`;
    const lane = inboxLane(this.#host.folder, source);
    const carried = new Set(statements.flatMap((statement) => Object.keys(reader.statements[statement.kind]?.blobs?.(statement.content) ?? {})));
    const facts: JsonObject = { statements: statements.length, blobs_carried: carried.size, device: ASK_UNIT, chat: effect as unknown as Json };
    const delivery: Delivery = {
      id: `${source}/${name}`, source, sealed_ms: at_ms, stated_ms: at_ms, facts,
      files: [{ path: STATEMENTS_FILE, blob: `sha256:${hex}`, size: bytes.length }],
    };
    const rows = rowsOf(delivery, () => bytes, reader.statements);
    const pictures: Pictures = {
      carried: (blob) => {
        const file = lane.blob(blob);
        const size = file.stat()?.size;
        return size === undefined ? undefined : { size, bytes: () => file.read() ?? gone(blob) };
      },
      held: (blob) => served(view, this.#host.blobs, blob),
    };
    for (const [index, statement] of statements.entries()) {
      const fault = reader.statements[statement.kind]?.picture?.(statement.content, pictures);
      if (fault !== undefined) refuse(422, "STATEMENTS_BAD", `${STATEMENTS_FILE} line ${index + 1}: ${fault}`);
    }
    return { delivery, bytes, name, fetched_at, rows, reader, effect, answer };
  }

  #land(part: Part, ready: Ready, undo: () => void): JsonObject {
    const host = this.#host;
    const source = this.source;
    const { delivery, bytes, rows, reader } = ready;
    part("seal");
    failpoint("chat.seal");
    let sealing: Sealing | undefined;
    try {
      sealing = openSealing(host.folder, { source, name: ready.name, feeder: "owner-statements", fetched_at: ready.fetched_at });
      const put = sealing.put(STATEMENTS_FILE, bytes);
      if (`sha256:${put.sha256}` !== delivery.files[0]!.blob) throw new Error(`${STATEMENTS_FILE} did not seal as the statements drafted`);
      sealing.seal(delivery.facts);
    } catch (error) {
      sealing?.abandon();
      undo();
      return writerFailed(error);
    }
    part("land");
    let position: string;
    try {
      failpoint("chat.land");
      this.#store(rows);
      host.commit((tx) => {
        landSealed(host, tx, sealedIndexed(host.folder, tx, delivery.id)!, source, rows, reader.kinds, { id: null, undoable: false });
        this.#tell(tx, ready.effect);
        this.#apply(tx, ready.effect);
      });
      position = this.#look((view) => view.position());
    } catch (error) {
      if (this.#indexed(delivery.id, error)) throw error;
      try {
        unseal(host.folder, sealing.directory);
      } catch (removal) {
        this.close("Lifestream could not save this conversation: it saves it again when it starts.");
        host.log({ chat: "unsealed", delivery: delivery.id, failed: errorText(removal) });
        throw error;
      }
      undo();
      return writerFailed(error);
    }
    failpoint("chat.answer");
    return ready.answer(position);
  }

  #store(rows: readonly ReaderOutput[]): void {
    const { blobs, folder } = this.#host;
    const lane = inboxLane(folder, this.source);
    for (const row of rows) {
      for (const blob of row.blobs ?? []) {
        if (blobs.has(blob)) continue;
        const bytes = lane.blob(blob).read() ?? gone(blob);
        const mediaType = row.media?.[blob];
        blobs.put(bytes, { expect: blob, ...(mediaType === undefined ? {} : { mediaType }) });
      }
    }
  }

  #apply(tx: Tx, effect: Effect | null): void {
    if (effect !== null && "begins" in effect) {
      const turn = effect.begins;
      if (tx.tables.chat.turn(turn.chat) === undefined && tx.tables.chat.submission(turn.submission) === undefined) tx.tables.chat.begin(turn);
    }
    if (effect !== null && "settles" in effect) for (const submission of effect.settles) tx.tables.chat.finish(submission);
    this.#reapAt = reapOf(tx.tables.chat.turns());
  }

  #tell(tx: Tx, effect: Effect): void {
    const told: Told[] = "begins" in effect ? [{ chat: effect.begins.chat, change: "question", n: effect.begins.question_n }]
      : "titles" in effect ? [{ chat: effect.titles, change: "title" }]
      : effect.settles.flatMap((submission): Told[] => {
        const made = tx.tables.chat.submission(submission);
        return made === undefined ? [] : [{ chat: made.chat, change: "answer", n: made.answer_n }];
      });
    const at_ms = this.#host.now();
    for (const { chat, ...detail } of told) if (!this.#stage.erased(chat)) tx.tables.events.append({ at_ms, kind: CHAT_EVENT, key: chat, detail });
  }

  #indexed(id: string, error: unknown): boolean {
    let view: OpenView;
    try {
      view = this.#host.view();
    } catch {
      throw error;
    }
    try {
      return view.tables.deliveries.get(id, this.source) !== undefined;
    } catch {
      throw error;
    } finally {
      view.close();
    }
  }
}

function reapOf(turns: readonly ChatTurn[]): number {
  return Math.min(Number.POSITIVE_INFINITY, ...turns.map((turn) => turn.lease_until_ms));
}

function chatsIn(rows: readonly ReaderOutput[]): string[] {
  return [...new Set(rows.map((row) => (row.kind === "chat" ? row.key : row.key.split(":")[0]!)))];
}

function unsealedOwn(host: WriterHost, directory: string, name: string): boolean {
  const entries = readdirSync(directory);
  if (entries.length === 0) return true;
  if (entries.length > 1) return false;
  let bytes: Buffer | undefined;
  try {
    bytes = deliveredFile(host.folder, directory, STATEMENTS_FILE).read();
  } catch {
    return false;
  }
  return bytes !== undefined && name.endsWith(`.${createHash("sha256").update(bytes).digest("hex").slice(0, 12)}`);
}

function isReady(value: Ready | JsonObject): value is Ready {
  return "delivery" in value && "rows" in value;
}

function shellOf(chat: string, title: string, at_ms: number): Statement {
  return { kind: "chat", key: chat, content: { type: "ask.chat", title, at_ms } };
}

function shellAt(shell: JsonObject | undefined): number {
  return typeof shell?.at_ms === "number" ? shell.at_ms : 0;
}

function msgKey(chat: string, n: number): string {
  return `${chat}:${String(n).padStart(4, "0")}`;
}

function msgOf(content: JsonObject): Statement {
  return { kind: "msg", key: msgKey(String(content.chat), Number(content.n)), content };
}

function blobsIn(value: Json | undefined): string[] {
  return Array.isArray(value) ? value.filter((blob): blob is string => typeof blob === "string") : [];
}

function chatOf(value: Json | undefined, verb: string): string {
  if (typeof value !== "string" || !CHAT_ID.test(value)) throw new TypeError(`${verb} names a chat: <13 digits>-<6 hex>`);
  return value;
}

function runOf(request: JsonObject, verb: string): string {
  const run = request.door_run;
  if (typeof run !== "string" || !ID.test(run)) throw new TypeError(`${verb} names the door's run`);
  return run;
}

function beginOf(request: JsonObject): Begin {
  const { submission, title, question, model, thinking, level, door_run } = request;
  const chat = chatOf(request.chat, "chat-begin");
  if (typeof submission !== "string" || !ID.test(submission) || typeof title !== "string" || !isObject(question)
    || typeof model !== "string" || model === "" || typeof thinking !== "string" || thinking === "" || typeof level !== "string" || !LEVELS.includes(level)) {
    throw new TypeError("chat-begin names its submission, chat, title, question {text, photos?, voice?}, model, thinking, level (all, names or none) and door_run");
  }
  const stray = Object.keys(question).find((member) => !QUESTION_MEMBERS.includes(member));
  if (stray !== undefined) throw new TypeError(`a chat-begin's question holds no ${stray}`);
  return { submission, chat, title, question, model, thinking, level: level as ChatLevel, door_run: runOf(request, "chat-begin") };
}

function finishOf(request: JsonObject): Finish {
  const { submission, answer, title } = request;
  const chat = chatOf(request.chat, "chat-finish");
  if (typeof submission !== "string" || !ID.test(submission) || !isObject(answer) || (title !== undefined && typeof title !== "string")) {
    throw new TypeError("chat-finish names its chat, its submission, the answer and, when it changes, the title");
  }
  const stated = Object.keys(answer).find((member) => STATED_MEMBERS.includes(member));
  if (stated !== undefined) throw new TypeError(`a chat-finish's answer holds no ${stated}: the home states it`);
  return { chat, submission, answer, title: title ?? null };
}

function effectOf(value: Json | undefined): Effect | null {
  if (!isObject(value)) return null;
  if (isObject(value.begins)) return { begins: value.begins as unknown as ChatTurn };
  if (Array.isArray(value.settles)) return { settles: value.settles.filter((each): each is string => typeof each === "string") };
  return typeof value.titles === "string" ? { titles: value.titles } : null;
}

function gone(path: string): never {
  throw new Error(`${path} is not in the inbox`);
}
