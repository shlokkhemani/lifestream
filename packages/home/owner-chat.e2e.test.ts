import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ask as askConnector, STATEMENTS_FILE } from "@lifestreamprotocol/connect";
import { openHome, openHomeFolder, type HomeDb, type HomeFolder, type JsonObject, type OpenView } from "@lifestreamprotocol/core";
import { keyedFolder } from "@lifestreamprotocol/core/test/keyed";
import { openStage } from "./ask-files.js";
import { startHome, type Home } from "./home.js";
import { basicInstant, deliveryDirectory, openSealing, UPLOAD } from "./inbox.js";
import { statedHead, type WriterHost } from "./owner-act.js";
import { LEASE_MS, OwnerChat, RESTARTED, SUBMISSIONS_KEPT_MS } from "./owner-chat.js";
import type { Refusal } from "./refusal.js";
import { ask } from "./socket.js";
import { testSocket } from "./test/folder.js";
import { ChildHome, LOOK_MS, makeRoot, readHome, removeRoot, TICK_MS, until } from "./test/harness-root.js";
import { openTurns } from "./turns.js";

const UNIT = "macbook-pro-0001";
const ASK = `ask:local:${UNIT}`;
const T = Date.parse("2026-11-20T10:00:00Z");
const CHAT = "1795168800000-0a1b2c";
const OTHER = "1795168800001-0d0e0f";
const REGISTRY = new URL("./test/ask-registry.ts", import.meta.url);
const QUESTION = "How did I sleep in the synthetic week?";

type Body = Record<string, any>;

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const jpeg = (name: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`synthetic photo ${name}`)]);
const key = (chat: string, n: number) => `${chat}:${String(n).padStart(4, "0")}`;
const begin = (submission: string, chat = CHAT, question: JsonObject = { text: QUESTION }, door_run = "door-run-a"): JsonObject => ({
  verb: "chat-begin", submission, chat, title: "Sleep in the synthetic week", question, model: "synthetic-model", thinking: "low", level: "all", door_run,
});
const finish = (submission: string, answer: JsonObject, chat = CHAT): JsonObject => ({ verb: "chat-finish", chat, submission, answer });
const done = (at_ms: number, text = "About 7 h a night."): JsonObject => ({ at_ms, text, model: "synthetic-model", ms: 1_200, end: "done" });

function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

function writerAt(folder: HomeFolder, clock: { now: number }, held: { now: boolean }) {
  const db: HomeDb = openHome(folder, "migrate");
  const faults = { commits: 0 };
  const logged: JsonObject[] = [];
  db.commit((tx) => tx.tables.sources.add({ id: ASK, vendor: "lifestream", connector: "ask-home", added_ms: 0 }));
  const blobs = folder.blobs(join(folder.root, "blobs"));
  const turns = openTurns({ log: () => undefined });
  const host: WriterHost = {
    folder, blobs, machine: process.env.LIFESTREAM_MACHINE_DIR!, now: () => clock.now, log: (line) => { logged.push(line as JsonObject); },
    settings: { unit: UNIT } as WriterHost["settings"],
    registry: { connectors: [], readers: [askConnector.askHome], families: [], code: "synthetic-code" },
    view: () => db.view(),
    commit: (work) => {
      if (faults.commits > 0) {
        faults.commits -= 1;
        throw new Error("a synthetic commit fault");
      }
      return db.commit(work);
    },
    turn: (of, work, under) => turns.run(of, work, under),
  };
  const chat = new OwnerChat(host, () => held.now);
  chat.recover();
  const left = new AbortController();
  const call = (began: string[] = []) => ({ left: left.signal, sent_ms: null, began: () => { began.push("began"); } });
  const look = <T>(read: (view: OpenView) => T): T => {
    const view = db.view();
    try {
      return read(view);
    } finally {
      view.close();
    }
  };
  return {
    db, blobs, chat, faults, logged,
    verb: (request: JsonObject) => chat.verb(request, call()),
    refused: (request: JsonObject) => chat.verb(request, call()).then((answer) => ({ answered: answer }), (error: Refusal) => ({ status: error.status, code: error.code, extra: error.extra })),
    stated: (kind: string, name: string) => look((view) => statedHead(view, ASK, kind, name) ?? null),
    turn: (name = CHAT) => look((view) => view.tables.chat.turn(name) ?? null),
    submission: (submission: string) => look((view) => view.tables.chat.submission(submission) ?? null),
    deliveries: () => look((view) => view.tables.deliveries.list().filter((row) => row.source === ASK).map((row) => row.facts)),
    stagePhoto: async (bytes: Buffer): Promise<string> => {
      const kept = folder.file(UPLOAD, join(folder.root, `upload-${sha(bytes)}`));
      await kept.writing((async function* () { yield bytes; })());
      await openStage(folder, () => clock.now).adopt(kept, sha(bytes));
      return `sha256:${sha(bytes)}`;
    },
  };
}

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) removeRoot(root);
});

describe.each(["plain", "keyed"] as const)("Chat's writer on a %s home", (form) => {
  const opened = () => {
    const root = mkdtempSync(join(tmpdir(), `lifestream-chat-${form}-`));
    roots.push(root);
    const folder = form === "plain" ? openHomeFolder(root) : keyedFolder(root, process.env.LIFESTREAM_MACHINE_DIR!);
    const clock = { now: T };
    const held = { now: false };
    return { root, folder, clock, held, at: writerAt(folder, clock, held) };
  };

  it("C1-C4: a turn begun lands its conversation and question with its photo, the turn and its submission at once; a replay of it answers the same turn and lands nothing twice; another question waits; the answer lands and settles the turn", async () => {
    const { root, clock, at } = opened();
    try {
      const photo = await at.stagePhoto(jpeg("a question's"));
      const begun = await at.verb(begin("submission-a", CHAT, { text: QUESTION, photos: [photo] }));
      expect(begun).toEqual({ chat: CHAT, question_n: 1, answer_n: 2, at_ms: T, running: true, owner_run: "door-run-a", position: expect.stringMatching(/^\d+:\d+$/u) });
      expect(at.stated("chat", CHAT)).toEqual({ type: "ask.chat", title: "Sleep in the synthetic week", at_ms: T });
      expect(at.stated("msg", key(CHAT, 1))).toEqual({ type: "ask.msg", chat: CHAT, n: 1, at_ms: T, role: "user", text: QUESTION, photos: [photo] });
      expect(at.blobs.has(photo)).toBe(true);
      expect(at.turn()).toEqual({ chat: CHAT, submission: "submission-a", question_n: 1, answer_n: 2, model: "synthetic-model", thinking: "low", level: "all", started_ms: T, owner_run: "door-run-a", lease_until_ms: T + LEASE_MS });
      expect(at.submission("submission-a")).toEqual({ submission: "submission-a", chat: CHAT, question_n: 1, answer_n: 2, at_ms: T });
      expect(at.deliveries()).toEqual([expect.objectContaining({ statements: 2, blobs_carried: 1, device: "ask", chat: { begins: at.turn() } })]);

      clock.now = T + 5_000;
      const replayed = await at.verb(begin("submission-a", CHAT, { text: QUESTION, photos: [photo] }));
      expect({ ...replayed, position: null }).toEqual({ ...begun, position: null });
      expect(at.chat.answered(begin("submission-a"))).toMatchObject({ chat: CHAT, question_n: 1, running: true });
      expect(at.deliveries()).toHaveLength(1);
      expect(await at.refused(begin("submission-b"))).toMatchObject({ status: 409, code: "TURN_RUNNING" });
      expect(at.deliveries()).toHaveLength(1);

      clock.now = T + 14_000;
      const finished = await at.verb(finish("submission-a", done(T + 14_000)));
      expect(finished).toMatchObject({ chat: CHAT, n: 2 });
      expect(at.stated("msg", key(CHAT, 2))).toEqual({ type: "ask.msg", chat: CHAT, n: 2, role: "assistant", ...done(T + 14_000) });
      expect(at.stated("chat", CHAT)).toEqual({ type: "ask.chat", title: "Sleep in the synthetic week", at_ms: T + 14_000 });
      expect(at.turn()).toBeNull();
      expect(at.submission("submission-a")).not.toBeNull();
      expect((await at.verb(finish("submission-a", done(T + 14_000)))).n).toBe(2);
      expect(await at.verb(begin("submission-a"))).toMatchObject({ question_n: 1, answer_n: 2, running: false });
      expect(at.deliveries()).toHaveLength(2);

      clock.now = T + 60_000;
      expect(await at.verb(begin("submission-b", CHAT, { text: "And the week before?" }))).toMatchObject({ question_n: 3, answer_n: 4, running: true });
      expect(at.stated("chat", CHAT)).toMatchObject({ title: "Sleep in the synthetic week", at_ms: T + 60_000 });

      if (form === "keyed") {
        expect(readFileSync(join(root, "home.db")).subarray(0, 15).toString("latin1")).not.toBe("SQLite format 3");
        const plain = filesUnder(root).filter((file) => readFileSync(file).includes(QUESTION) || readFileSync(file).includes("submission-a"));
        expect(plain, "a keyed home holds the question or its submission in a plain file").toEqual([]);
      }
    } finally {
      at.db.close();
    }
  });

  it("C5-C8: a dead door run's turn settles as restarted; a lease keeps a live run's until it lapses, then the clock reaps it; a late answer still lands; a retitle restates the shell alone; submissions go after 30 days", async () => {
    const { clock, at } = opened();
    try {
      await at.verb(begin("submission-dead", CHAT, { text: QUESTION }, "door-run-dead"));
      await at.verb(begin("submission-live", OTHER, { text: "Where was I on the synthetic Sunday?" }, "door-run-live"));
      clock.now = T + 30_000;
      expect(await at.verb({ verb: "chat-lease", door_run: "door-run-live" })).toEqual({ leased: [OTHER], until_ms: T + 30_000 + LEASE_MS });

      expect(await at.verb({ verb: "chat-reconcile", door_run: "door-run-live" })).toEqual({ settled: [{ chat: CHAT, n: 2 }] });
      expect(at.stated("msg", key(CHAT, 2))).toEqual({ type: "ask.msg", chat: CHAT, n: 2, at_ms: T, role: "assistant", text: "", end: "failed", error: RESTARTED, failed: "restart" });
      expect(at.turn(CHAT)).toBeNull();
      expect(at.turn(OTHER)).toMatchObject({ owner_run: "door-run-live" });
      expect(await at.verb({ verb: "chat-reconcile", door_run: "door-run-live" })).toEqual({ settled: [] });

      clock.now = T + 30_000 + LEASE_MS - 1;
      at.chat.due(clock.now);
      expect(at.turn(OTHER)).not.toBeNull();
      clock.now = T + 30_000 + LEASE_MS + 1;
      at.chat.due(clock.now);
      await until("the lapsed turn was reaped", () => at.turn(OTHER) === null);
      expect(at.stated("msg", key(OTHER, 2))).toMatchObject({ role: "assistant", end: "failed", failed: "restart" });

      await at.verb(finish("submission-dead", done(T + 20_000, "A late synthetic answer.")));
      expect(at.stated("msg", key(CHAT, 2))).toMatchObject({ text: "A late synthetic answer.", end: "done" });

      const shell = at.stated("chat", OTHER)!;
      await at.verb({ verb: "chat-retitle", chat: OTHER, title: "The synthetic Sunday" });
      expect(at.stated("chat", OTHER)).toEqual({ ...shell, title: "The synthetic Sunday" });
      const before = at.deliveries().length;
      await at.verb({ verb: "chat-retitle", chat: OTHER, title: "The synthetic Sunday" });
      expect(at.deliveries()).toHaveLength(before);

      const pruned = (now_ms: number) => at.db.commit((tx) => tx.tables.chat.pruneSubmissions(now_ms - SUBMISSIONS_KEPT_MS));
      expect(pruned(T + SUBMISSIONS_KEPT_MS)).toBe(0);
      expect(pruned(T + SUBMISSIONS_KEPT_MS + 1)).toBe(1);
      expect(pruned(T + SUBMISSIONS_KEPT_MS + 2)).toBe(1);
      expect([at.submission("submission-dead"), at.submission("submission-live")]).toEqual([null, null]);
    } finally {
      at.db.close();
    }
  });

  it("C9-C11: an erased conversation, a missing file, a bad question or an unknown turn is refused and lands nothing; a turn waits out a hold, begun and then landed once it lifts", async () => {
    const { folder, held, at } = opened();
    try {
      openStage(folder).erasing([OTHER]);
      expect(await at.refused(begin("submission-erased", OTHER))).toMatchObject({ status: 422, code: "CHAT_ERASED" });
      expect(await at.refused(finish("submission-erased", done(T), OTHER))).toMatchObject({ status: 422, code: "CHAT_ERASED" });
      expect(await at.refused({ verb: "chat-retitle", chat: OTHER, title: "Gone" })).toMatchObject({ status: 422, code: "CHAT_ERASED" });
      const absent = `sha256:${sha(jpeg("never staged"))}`;
      expect(await at.refused(begin("submission-missing", CHAT, { text: QUESTION, photos: [absent] }))).toMatchObject({ status: 409, code: "FILES_MISSING", extra: { missing: { photos: [absent] } } });
      expect(await at.refused(begin("submission-empty", CHAT, { text: "  " }))).toMatchObject({ status: 422, code: "STATEMENTS_BAD" });
      expect(await at.refused(finish("submission-never", done(T)))).toMatchObject({ status: 409, code: "TURN_UNKNOWN" });
      expect(await at.refused({ verb: "chat-retitle", chat: CHAT, title: "Nothing yet" })).toMatchObject({ status: 404, code: "CHAT_UNKNOWN" });
      expect(at.deliveries()).toEqual([]);
      expect(at.submission("submission-missing")).toBeNull();

      held.now = true;
      const began: string[] = [];
      let settled = false;
      const waiting = at.chat.verb(begin("submission-held"), { left: new AbortController().signal, sent_ms: null, began: () => { began.push("began"); } }).finally(() => { settled = true; });
      await Promise.resolve();
      expect([began, settled, at.deliveries()]).toEqual([[], false, []]);
      held.now = false;
      at.chat.drain();
      expect(await waiting).toMatchObject({ question_n: 1, running: true });
      expect(began).toEqual(["began"]);
    } finally {
      at.db.close();
    }
  });

  it("C14: the clock reaps a turn in the very millisecond its lease ends; a reap that failed is tried again, and the next lease's end is read from the table", async () => {
    const { clock, at } = opened();
    try {
      await at.verb(begin("submission-a"));
      clock.now = T + LEASE_MS;
      at.chat.due(clock.now);
      await until("the turn reaped at its lease's end", () => at.turn(CHAT) === null);

      clock.now = T + 2 * LEASE_MS;
      await at.verb(begin("submission-b", OTHER));
      clock.now += LEASE_MS;
      at.faults.commits = 1;
      at.chat.due(clock.now);
      await until("the failed reap said so", () => at.logged.some((line) => line.chat === "turns not reaped"));
      at.chat.due(clock.now);
      expect(at.turn(OTHER)).not.toBeNull();
      clock.now += 5_000;
      at.chat.due(clock.now);
      await until("the reap tried again", () => at.turn(OTHER) === null);
      expect(at.stated("msg", key(OTHER, 2))).toMatchObject({ failed: "restart" });
    } finally {
      at.db.close();
    }
  });

  it("C15: a landed answer is never replaced: another answer of its turn is refused ANSWER_LANDED, a late one over its restart marker once the conversation went on TURN_ENDED, and neither lands", async () => {
    const { clock, at } = opened();
    try {
      await at.verb(begin("submission-a"));
      await at.verb(finish("submission-a", done(T + 1_000)));
      expect(await at.refused(finish("submission-a", done(T + 2_000, "Another synthetic answer.")))).toMatchObject({ status: 409, code: "ANSWER_LANDED" });
      expect(at.stated("msg", key(CHAT, 2))).toMatchObject({ text: "About 7 h a night." });

      clock.now = T + 10_000;
      await at.verb(begin("submission-b", CHAT, { text: "And the week before?" }));
      expect(await at.verb({ verb: "chat-reconcile", door_run: "door-run-b" })).toEqual({ settled: [{ chat: CHAT, n: 4 }] });
      clock.now = T + 20_000;
      expect(await at.verb(begin("submission-c", CHAT, { text: "And the month before?" }))).toMatchObject({ question_n: 5, running: true });
      const before = at.deliveries().length;
      expect(await at.refused(finish("submission-b", done(T + 15_000, "A late synthetic answer.")))).toMatchObject({ status: 409, code: "TURN_ENDED" });
      expect(at.stated("msg", key(CHAT, 4))).toMatchObject({ end: "failed", failed: "restart" });
      expect(at.turn(CHAT)).toMatchObject({ submission: "submission-c" });
      expect(at.deliveries()).toHaveLength(before);
    } finally {
      at.db.close();
    }
  });

  it("C16: a start removes a delivery of Chat's a crash left unsealed, and keeps an unsealed one it cannot tell is its own", async () => {
    const { folder, at } = opened();
    try {
      const fetched_at = new Date(T).toISOString();
      const statements = (title: string) => Buffer.from(`${JSON.stringify({ kind: "chat", key: CHAT, content: { type: "ask.chat", title, at_ms: T } })}\n`);
      const named = (bytes: Buffer) => `${basicInstant(fetched_at)}.${sha(bytes).slice(0, 12)}`;
      const own = statements("Left unsealed");
      openSealing(folder, { source: ASK, name: named(own), feeder: "owner-statements", fetched_at }).put(STATEMENTS_FILE, own);
      const theirs = statements("Still arriving");
      const arriving = openSealing(folder, { source: ASK, name: named(theirs), feeder: "owner-statements", fetched_at });
      arriving.put(STATEMENTS_FILE, theirs);
      arriving.put("photo.jpg", jpeg("a bundle still arriving"));
      at.chat.recover();
      expect([named(own), named(theirs)].map((name) => existsSync(deliveryDirectory(folder, ASK, name)))).toEqual([false, true]);
      expect(at.stated("chat", CHAT)).toBeNull();
    } finally {
      at.db.close();
    }
  });
});

describe("Chat's writer killed at each handoff", () => {
  const started = async (root: string): Promise<Home> => startHome(root, { registry: REGISTRY, tickMs: TICK_MS, lookMs: LOOK_MS, stopGraceMs: 50, log: () => undefined });
  const begins = (root: string, submission: string) => readHome(root, (db) => (db.prepare("SELECT facts FROM deliveries WHERE source = ?").pluck().all(ASK) as string[])
    .filter((facts) => (JSON.parse(facts) as Body).chat?.begins?.submission === submission));
  const heads = (root: string) => readHome(root, (db) => db.prepare("SELECT key FROM heads WHERE source = ? AND kind = 'msg' ORDER BY key").pluck().all(ASK) as string[]);
  const told = (root: string) => readHome(root, (db) => (db.prepare("SELECT key, detail FROM events WHERE kind = 'chat' ORDER BY seq").all() as { key: string; detail: string }[])
    .map((row) => ({ key: row.key, detail: JSON.parse(row.detail) as Body })));
  const tables = (root: string) => readHome(root, (db) => ({
    turns: db.prepare("SELECT chat, submission FROM chat_turns").all(),
    submissions: db.prepare("SELECT submission, chat, question_n FROM chat_submissions").all(),
  }));

  it.each(["chat.seal", "chat.land", "chat.answer"])("C12: the home killed at %s while it begins a turn, started again, holds the turn once, and the replayed submission is answered it", async (failpoint) => {
    const root = makeRoot(`lifestream-chat-kill-${failpoint.replace(".", "-")}-`, { sources: {}, settings: { unit: UNIT } });
    roots.push(root);
    let home: Home | null = await started(root);
    const child = new ChildHome(root);
    try {
      await home.stop();
      home = null;
      child.start(failpoint, { env: { LIFESTREAM_TEST_REGISTRY: REGISTRY.href } });
      await child.ready();
      const submission = randomUUID();
      await expect(ask(testSocket(root), begin(submission))).rejects.toThrow();
      expect(await child.exited()).toEqual({ code: null, signal: "SIGKILL" });

      rmSync(testSocket(root).path, { force: true });
      home = await started(root);
      const recovered = failpoint === "chat.seal" ? 0 : 1;
      expect(begins(root, submission)).toHaveLength(recovered);
      expect(tables(root)).toEqual(recovered === 0 ? { turns: [], submissions: [] } : { turns: [{ chat: CHAT, submission }], submissions: [{ submission, chat: CHAT, question_n: 1 }] });

      const replayed = await ask(testSocket(root), begin(submission)) as Body;
      expect(replayed).toMatchObject({ chat: CHAT, question_n: 1, answer_n: 2, running: true });
      expect(begins(root, submission)).toHaveLength(1);
      expect(heads(root)).toEqual([key(CHAT, 1)]);
      expect(tables(root).turns).toEqual([{ chat: CHAT, submission }]);

      await ask(testSocket(root), finish(submission, done(Date.now())));
      expect(heads(root)).toEqual([key(CHAT, 1), key(CHAT, 2)]);
      expect(tables(root)).toEqual({ turns: [], submissions: [{ submission, chat: CHAT, question_n: 1 }] });
    } finally {
      child.kill();
      await home?.stop().catch(() => undefined);
    }
  });

  it("C17: the home killed while it lands a turn, its conversation erased before it starts again, lands none of it", async () => {
    const root = makeRoot("lifestream-chat-kill-erased-", { sources: {}, settings: { unit: UNIT } });
    roots.push(root);
    let home: Home | null = await started(root);
    const child = new ChildHome(root);
    try {
      await home.stop();
      home = null;
      child.start("chat.land", { env: { LIFESTREAM_TEST_REGISTRY: REGISTRY.href } });
      await child.ready();
      const submission = randomUUID();
      await expect(ask(testSocket(root), begin(submission))).rejects.toThrow();
      expect(await child.exited()).toEqual({ code: null, signal: "SIGKILL" });

      openStage(openHomeFolder(root)).erasing([CHAT]);
      rmSync(testSocket(root).path, { force: true });
      home = await started(root);
      expect([begins(root, submission), heads(root), tables(root), told(root)]).toEqual([[], [], { turns: [], submissions: [] }, []]);
      expect(readdirSync(join(root, "inbox", ASK)).filter((name) => name !== "blobs")).toEqual([]);
      await expect(ask(testSocket(root), begin(submission))).rejects.toMatchObject({ code: "CHAT_ERASED" });
    } finally {
      child.kill();
      await home?.stop().catch(() => undefined);
    }
  });

  it("C13: the home killed while it lands an answer, started again, has landed it and settled the turn", async () => {
    const root = makeRoot("lifestream-chat-kill-finish-", { sources: {}, settings: { unit: UNIT } });
    roots.push(root);
    let home: Home | null = await started(root);
    const child = new ChildHome(root);
    try {
      const submission = randomUUID();
      await ask(testSocket(root), begin(submission));
      await home.stop();
      home = null;
      child.start("chat.land", { env: { LIFESTREAM_TEST_REGISTRY: REGISTRY.href } });
      await child.ready();
      await expect(ask(testSocket(root), finish(submission, done(Date.now())))).rejects.toThrow();
      expect(await child.exited()).toEqual({ code: null, signal: "SIGKILL" });

      rmSync(testSocket(root).path, { force: true });
      home = await started(root);
      expect(heads(root)).toEqual([key(CHAT, 1), key(CHAT, 2)]);
      expect(tables(root).turns).toEqual([]);
      expect(await ask(testSocket(root), begin(submission))).toMatchObject({ running: false });
      await ask(testSocket(root), { verb: "chat-retitle", chat: CHAT, title: "A synthetic title" });
      expect(told(root)).toEqual([
        { key: CHAT, detail: { change: "question", n: 1 } }, { key: CHAT, detail: { change: "answer", n: 2 } }, { key: CHAT, detail: { change: "title" } },
      ]);
    } finally {
      child.kill();
      await home?.stop().catch(() => undefined);
    }
  });
});
