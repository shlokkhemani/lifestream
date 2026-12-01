import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openHomeFolder } from "@lifestreamprotocol/core";
import { HELD, type HeldImport } from "./imports.js";
import type { ImportAnswer } from "./verbs/import.js";
import { mintPrincipal } from "./principals.js";
import { readRef } from "./refs.js";
import { askHome } from "./socket.js";
import { artifact, makeRoot, readHome, removeRoot, searchIndexed, TICK_MS, until } from "./test/harness-root.js";
import { doorHere } from "./test/harness-door.js";
import { startHere } from "./test/harness-home.js";
import { zip } from "./test/support.js";
import { testSocket } from "./test/folder.js";

const instagram = (await import(new URL("../connect/social/instagram/test/fixtures.ts", import.meta.url).href)) as typeof import("../connect/social/instagram/test/fixtures.js");
const x = (await import(new URL("../connect/social/x/test/fixtures.ts", import.meta.url).href)) as typeof import("../connect/social/x/test/fixtures.js");
const threads = (await import(new URL("../connect/social/threads/test/fixtures.ts", import.meta.url).href)) as typeof import("../connect/social/threads/test/fixtures.js");

const REGISTRY = new URL("./test/social-registry.ts", import.meta.url);
const MAC = "macbook-pro-0001";
const UPLOAD = `upload:local:${MAC}`;
const READER = "synthetic-token-social-reader".padEnd(43, "r");
const POSTED = "10000000000000001_n.jpg";
const DAYS = ["2026-09-01", "2026-09-02", "2026-09-07", "2026-09-08", "2026-09-10"];

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) removeRoot(root);
});

async function home(prefix: string) {
  const root = makeRoot(prefix, { sources: { [UPLOAD]: "upload" } });
  roots.push(root);
  const folder = openHomeFolder(root);
  mintPrincipal(folder, { unit: MAC, kind: "mac", scopes: ["deliver"], sources: [UPLOAD], now_ms: 0 });
  mintPrincipal(folder, { unit: "reader-0001", scopes: ["read"], token: READER, now_ms: 0 });
  const door = await doorHere(root, { registry: REGISTRY });
  await startHere(root, { registry: REGISTRY, tickMs: TICK_MS, slot: null, log: () => undefined });
  const downloads = mkdtempSync(join(tmpdir(), "lifestream-social-downloads-"));
  roots.push(downloads);
  const sock = testSocket(root);
  const answers: unknown[] = [];
  return {
    root, sock, answers,
    put(name: string, bytes: Buffer): string {
      const path = join(downloads, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes);
      return path;
    },
    async import(kind: string, path: string, account?: string): Promise<ImportAnswer> {
      const answer = await askHome(sock, "import", [kind, path, ...(account === undefined ? [] : ["--account", account])]) as ImportAnswer;
      answers.push(answer);
      return answer;
    },
    async search(words: string): Promise<string[]> {
      const response = await fetch(`${door.url}/v1/search?lists=record&query=${encodeURIComponent(words)}`, { headers: { authorization: `Bearer ${READER}` } });
      const body = await response.json() as { record: { hits: { ref: string }[] } };
      expect(response.status, JSON.stringify(body)).toBe(200);
      answers.push({ search: words, body });
      return body.record.hits.flatMap((hit) => {
        const ref = readRef(hit.ref, "ref", ["record", "line"]);
        return ref.kind === "record" ? [`${ref.parts.source} ${ref.parts.kind} ${ref.parts.key}`] : [];
      });
    },
  };
}

const held = (root: string): Record<string, HeldImport> =>
  JSON.parse((readHome(root, (db) => db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(HELD)) as string | undefined) ?? "{}") as Record<string, HeldImport>;
const rows = (root: string, delivery: string) => readHome(root, (db) => db.prepare("SELECT source, state FROM deliveries WHERE id = ? ORDER BY source").all(delivery)) as { source: string; state: string }[];
const read = (root: string, delivery: string): boolean => rows(root, delivery).length > 0 && rows(root, delivery).every((row) => row.state === "imported");
const heads = (root: string, source: string): string[] => readHome(root, (db) => db.prepare("SELECT kind || ' ' || key FROM heads WHERE source = ? AND version <> 'gone' ORDER BY 1").pluck().all(source)) as string[];
const dayText = (root: string, day: string): string => {
  const path = join(root, "days", `${day}.day.txt`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};
const atoms = (text: string, family: string): number => Number(new RegExp(`\\b${family} (\\d+)`, "u").exec(text.split("\n")[1] ?? "")?.[1] ?? 0);

function threadsZip(): Buffer {
  const own = (words: string, head: readonly number[]) => Buffer.concat([Buffer.from(head), Buffer.from(words)]);
  return zip(Object.entries({
    ...threads.exportMembers(),
    [threads.PHOTO]: own("synthetic threads photo", [0xff, 0xd8, 0xff, 0xe0]),
    [threads.CLIP]: own("ftypmp42 synthetic threads clip", [0, 0, 0, 0x18]),
  }));
}

function instagramZips(): { first: Buffer; second: Buffer } {
  const members = Object.entries(instagram.exportMembers());
  const later = (path: string) => path === instagram.PROFILE || path.startsWith("media/");
  return { first: zip(members.filter(([path]) => !later(path))), second: zip(members.filter(([path]) => later(path))) };
}

describe("Instagram, X and Threads downloads dropped on a fresh home", () => {
  it("print posts, likes lines, posted photos and DMs on days, find a liked post, refuse a download handed to the wrong window, and erase a post with its photos", async () => {
    const at = await home("lifestream-social-");
    const split = instagramZips();
    const firstZip = at.put("instagram-person-a-2026-09-20-part-1.zip", split.first);

    const wrong = await at.import("threads", firstZip);
    expect(held(at.root)[wrong.import!]).toMatchObject({ kind: "threads", refused: "This file belongs to Instagram: drop it there." });
    expect(rows(at.root, wrong.delivery)).toEqual([]);

    const first = await at.import("instagram", firstZip, instagram.HANDLE);
    await until("the first Instagram zip read and its days printed", () => read(at.root, first.delivery) && searchIndexed(at.root) && dayText(at.root, "2026-09-10") !== "");
    expect(rows(at.root, first.delivery).map((row) => row.source)).toEqual([instagram.SOURCE]);
    const before = dayText(at.root, "2026-09-01");
    expect(before).toContain(`Posted: "A synthetic caption, café ☕ 😀" (photo)`);
    expect(atoms(before, "photos")).toBe(0);
    const dms = dayText(at.root, "2026-09-10");
    expect(dms).toContain("Person B: Hello ✨ see you at 6");
    expect(dms).toMatch(/the user: \[photo/u);

    const second = await at.import("instagram", at.put("instagram-person-a-2026-09-20-part-2.zip", split.second));
    await until("the posted media read and the post's photo on its day", () => read(at.root, second.delivery) && searchIndexed(at.root) && atoms(dayText(at.root, "2026-09-01"), "photos") === 1);
    expect(heads(at.root, instagram.SOURCE)).toEqual(expect.arrayContaining([`img ${POSTED}`, `img-file ${POSTED}`, `post ${POSTED}`]));

    const archive = await at.import("x", at.put(x.ZIP_NAME, zip(Object.entries(x.archiveMembers()))));
    const download = await at.import("threads", at.put("threads-person.a-2026-09-20.zip", threadsZip()));
    await until("the X archive and the Threads download read and printed", () => read(at.root, archive.delivery) && read(at.root, download.delivery) && searchIndexed(at.root));
    expect([rows(at.root, archive.delivery).map((row) => row.source), rows(at.root, download.delivery).map((row) => row.source)]).toEqual([[x.SOURCE], [threads.SOURCE]]);

    const days = Object.fromEntries(DAYS.map((day) => [day, dayText(at.root, day)]));
    expect(days["2026-09-01"]).toContain(`Posted: "A synthetic caption, café ☕ 😀" (photo)`);
    expect(days["2026-09-01"]).toContain(`Posted: "synthetic post one" (photo)`);
    expect(days["2026-09-01"]).toContain(`Posted: "Long day, good day ☕ with @person.b"`);
    expect(days["2026-09-01"]).toContain("Liked 2 posts");
    expect(atoms(days["2026-09-01"]!, "photos")).toBeGreaterThanOrEqual(3);
    expect(days["2026-09-02"]).toContain(`Replied to @person_b: "synthetic reply two"`);
    expect(days["2026-09-02"]).toContain(": synthetic reply message");
    expect(days["2026-09-07"]).toContain("Liked 2 posts");
    expect(days["2026-09-08"]).toContain("Liked 1 story");
    expect(days["2026-09-10"]).toContain("Person B: Hello ✨ see you at 6");
    expect(await at.search("synthetic liked post one")).toContain(`${x.SOURCE} like 1600000000000000001`);

    const photos = atoms(days["2026-09-01"]!, "photos");
    const erased = await askHome(at.sock, "erase", ["social", `${instagram.SOURCE}/post/${POSTED}`, "--apply"]);
    at.answers.push({ erased });
    expect(erased).toMatchObject({ applied: true });
    await until("the erased post and its photo gone from its day", () => searchIndexed(at.root) && !dayText(at.root, "2026-09-01").includes("A synthetic caption"));
    const after = dayText(at.root, "2026-09-01");
    expect([atoms(after, "photos"), after.includes(`Posted: "synthetic post one" (photo)`)]).toEqual([photos - 1, true]);
    expect(heads(at.root, instagram.SOURCE).filter((head) => head.endsWith(` ${POSTED}`))).toEqual([]);

    artifact(at.root, "social", { answers: at.answers, days: { ...days, "2026-09-01 after the erasure": after } });
  });
});
