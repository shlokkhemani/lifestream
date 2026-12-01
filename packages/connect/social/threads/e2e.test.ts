import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse, type JsonObject } from "@lifestreamprotocol/core";
import { artifact, collect, counts, deliver, openTestHome, readStoring, type Head, type TestHome } from "../../test/drive.js";
import { accountsNamed } from "../../shared/import-account.js";
import { listed } from "../../shared/members.js";
import { Refused } from "../../shared/refused.js";
import { extracted, zipOf } from "../meta/test/fixtures.js";
import { instagram } from "../instagram/reader.js";
import { exportMembers as instagramMembers, HANDLE as INSTAGRAM_HANDLE } from "../instagram/test/fixtures.js";
import { threads } from "./reader.js";
import { CLIP, EXPORTED_AT, exportMembers, HANDLE, LATER_AT, MEDIA, NO_FILE, PHOTO, PROFILE, SOURCE, WORDS_FILE } from "./test/fixtures.js";

type Summary = [kind: string, key: string, start_ms: number | null, precision: string | null];

const GOLDEN_FILE = new URL("./test/golden.json", import.meta.url);
const readGolden = (): Summary[] => parse(readFileSync(GOLDEN_FILE, "utf8")) as unknown as Summary[];
let GOLDEN = readGolden();

const summary = (heads: Head[]): Summary[] => heads.map((head) => [head.kind, head.key, head.start_ms, head.time?.precision ?? null]);
const sha = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const facts = { exported_at: EXPORTED_AT };
const imported = { ...facts, import: { kind: "threads", id: "import-0001" }, account: HANDLE };
const base = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const keysOf = (heads: Head[]): string[][] => heads.map((head) => [head.kind, head.key]);

function find(heads: Head[], kind: string, test: (content: JsonObject) => boolean): Head {
  const found = heads.filter((head) => head.kind === kind && test(head.content as JsonObject));
  expect(found, kind).toHaveLength(1);
  return found[0]!;
}

async function refusal(home: TestHome, files: Record<string, Buffer>, source = SOURCE): Promise<Error> {
  const error = await home.land(threads, deliver(home, source, files, facts)).then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Refused);
  return error as Error;
}

describe("threads export: each of these is impossible", () => {
  it("an export lands other heads than expected, a chat, message, follow or profile, or a file it names is no blob", async () => {
    const home = openTestHome();
    const files = { "threads-person.a.zip": zipOf(home.dir, exportMembers(), "threads-person.a.zip") };
    const landed = await home.land(threads, deliver(home, SOURCE, files, facts));
    const heads = home.heads(SOURCE);
    if (process.env.LIFESTREAM_UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_FILE, `[\n${summary(heads).map((row) => `  ${JSON.stringify(row)}`).join(",\n")}\n]\n`);
      GOLDEN = readGolden();
    }
    expect(summary(heads)).toEqual(GOLDEN);
    expect(landed).toMatchObject({ new: GOLDEN.length, refused: 0, gone: 0 });
    expect([...new Set(heads.map((head) => head.kind))].sort()).toEqual(["img", "img-file", "like", "post"]);

    const post = find(heads, "post", (content) => JSON.stringify(content).includes("Long day"));
    expect([post.key, post.time]).toEqual([base(PHOTO), { start_ms: Date.parse("2026-09-01T13:05:00Z"), precision: "s" }]);
    expect((post.content as { type: string; media: JsonObject[] }).type).toBe("threads.post");
    expect((post.content as { media: JsonObject[] }).media[0]!.title).toBe("Long day, good day ☕ with @person.b");
    expect(post.content).not.toHaveProperty("blobs");
    const words = find(heads, "post", (content) => JSON.stringify(content).includes("A synthetic text thread"));
    expect(words.key).toBe(base(WORDS_FILE));
    expect((words.content as { blobs: JsonObject[] }).blobs.map((blob) => blob.media_type)).toEqual(["application/octet-stream"]);
    expect(find(heads, "post", (content) => JSON.stringify(content).includes(NO_FILE)).key).toMatch(/^sha256:[0-9a-f]{64}$/u);

    expect(heads.filter((head) => head.kind === "img").map((head) => [head.key, head.content, head.start_ms])).toEqual([
      [base(PHOTO), { type: "threads.img", uri: PHOTO }, Date.parse("2026-09-01T13:05:00Z")],
      [base(CLIP), { type: "threads.img", uri: CLIP }, Date.parse("2026-09-01T13:06:00Z")],
    ]);
    expect(heads.filter((head) => head.kind === "img-file").map((head) => [head.key, (head.content as JsonObject).file, head.time])).toEqual([
      [base(PHOTO), PHOTO, null], [base(CLIP), CLIP, null],
    ]);
    expect(heads.filter((head) => head.kind === "like").map((head) => [head.key, head.start_ms])).toEqual([
      ["https://www.threads.net/@person.b/post/AAAAAAAAAA1", Date.parse("2026-09-01T20:00:00Z")],
      ["https://www.threads.net/@person.c/post/AAAAAAAAAA2", Date.parse("2026-09-01T20:05:00Z")],
    ]);
    await readStoring(threads, deliver(home, SOURCE, files, facts), home.blobs);
    for (const bytes of [MEDIA[PHOTO]!, MEDIA[CLIP]!, MEDIA[WORDS_FILE]!]) expect(home.blobs.bytes(sha(bytes)).equals(bytes)).toBe(true);
    artifact(home.dir, "heads.json", { landed: counts(landed), heads });
  });

  it("the extracted export, or one unzipped into a folder named threads, lands other records than its ZIP, or the same export again writes a new version", async () => {
    const zipped = openTestHome();
    const zip = { "threads.zip": zipOf(zipped.dir, exportMembers(), "threads.zip") };
    await zipped.land(threads, deliver(zipped, SOURCE, zip, facts));
    const home = openTestHome();
    await home.land(threads, deliver(home, SOURCE, { ...extracted(exportMembers(), "files/threads-person.a-2026-09-20"), "files/notes.txt": Buffer.from("not the export") }, facts));
    const named = openTestHome();
    await named.land(threads, deliver(named, SOURCE, extracted(exportMembers(), "files/threads"), facts));
    const versions = (one: TestHome) => one.heads(SOURCE).map((head) => [head.kind, head.key, head.version]);
    expect([versions(home), versions(named)]).toEqual([versions(zipped), versions(zipped)]);
    const again = await zipped.land(threads, deliver(zipped, SOURCE, zip, { exported_at: LATER_AT }));
    expect(again).toMatchObject({ new: 0, changed: 0, gone: 0, restated: GOLDEN.length });
    artifact(home.dir, "parity.json", { again: counts(again), versions: versions(home) });
  });

  it("a later export re-keys an edited thread, or leaves a new like out", async () => {
    const home = openTestHome();
    await home.land(threads, deliver(home, SOURCE, { "first.zip": zipOf(home.dir, exportMembers(), "first.zip") }, facts));
    const before = home.heads(SOURCE);
    const later = await home.land(threads, deliver(home, SOURCE, { "later.zip": zipOf(home.dir, exportMembers("later"), "later.zip") }, { exported_at: LATER_AT }));
    expect(later).toMatchObject({ new: 1, changed: 1, gone: 0 });
    const after = home.heads(SOURCE);
    expect(keysOf(after)).toEqual(expect.arrayContaining(keysOf(before)));
    const edited = find(after, "post", (content) => JSON.stringify(content).includes("edited"));
    expect(edited.key).toBe(base(PHOTO));
    expect(after.filter((head) => head.kind === "like").map((head) => head.key)).toContain("https://www.threads.net/@person.b/post/AAAAAAAAAA3");
    artifact(home.dir, "later.json", { later: counts(later), heads: after });
  });

  it("an export of another account lands under this one, or one with no profile outside an import", async () => {
    const home = openTestHome();
    const members = exportMembers();
    expect((await refusal(home, members, "threads:person.b:export")).message).toBe("This Threads export is person.a's, not person.b's, so none of it is filed under person.b.");
    const { [PROFILE]: _profile, ...without } = members;
    expect((await refusal(home, without)).message).toBe("This Threads export has no threads/personal_information.json, so whose it is can't be checked.");
    const landed = await home.land(threads, deliver(home, SOURCE, without, imported));
    expect(summary(home.heads(SOURCE))).toEqual(GOLDEN);
    expect(home.heads("threads:person.b:export")).toEqual([]);
    artifact(home.dir, "accounts.json", counts(landed));
  });

  it("an Instagram download handed to Threads, or a Threads download handed to Instagram, yields a row, or one's profile names the other's account", async () => {
    const home = openTestHome();
    const instagramZip = { "instagram.zip": zipOf(home.dir, instagramMembers(), "instagram.zip") };
    const threadsZip = { "threads.zip": zipOf(home.dir, exportMembers(), "threads.zip") };
    const threadsSource = `threads:${INSTAGRAM_HANDLE}:export`;
    const instagramSource = `instagram:${HANDLE}:export`;
    expect(await collect(threads.read(deliver(home, threadsSource, instagramZip, imported), home.blobs))).toEqual([]);
    expect(await collect(threads.read(deliver(home, threadsSource, extracted(instagramMembers(), "files/instagram"), imported), home.blobs))).toEqual([]);
    const asInstagram = { ...imported, import: { kind: "instagram", id: "import-0002" } };
    expect(await collect(instagram.read(deliver(home, instagramSource, threadsZip, asInstagram), home.blobs))).toEqual([]);
    expect(await collect(instagram.read(deliver(home, instagramSource, extracted(exportMembers(), "files/threads"), asInstagram), home.blobs))).toEqual([]);

    const named = async (members: Record<string, Buffer>, reader: typeof threads) =>
      (await listed(deliver(home, "upload:local:test", { "download.zip": zipOf(home.dir, members, "download.zip") }, {}, 0), home.blobs, (found) => accountsNamed(found, reader.account!))).found;
    expect(await named(exportMembers(), threads)).toEqual({ named: [HANDLE] });
    expect(await named(exportMembers(), instagram)).toEqual({ named: [] });
    expect(await named(instagramMembers(), instagram)).toEqual({ named: [INSTAGRAM_HANDLE] });
    expect(await named(instagramMembers(), threads)).toEqual({ named: [] });
  });

  it("a file with no extension in the posted folder is taken for a photo, or a thread's file in another zip lands it twice", async () => {
    const members = exportMembers();
    const posted = (path: string) => path.startsWith("media/posts/");
    const media = Object.fromEntries(Object.entries(members).filter(([path]) => posted(path)));
    const rest = Object.fromEntries(Object.entries(members).filter(([path]) => !posted(path)));
    const whole = openTestHome();
    await whole.land(threads, deliver(whole, SOURCE, { "whole.zip": zipOf(whole.dir, members, "whole.zip") }, facts));
    expect(whole.heads(SOURCE, ["img", "img-file"]).map((head) => head.key)).not.toContain(base(WORDS_FILE));
    const home = openTestHome();
    for (const [name, part] of [["rest", rest], ["media", media]] as const) await home.land(threads, deliver(home, SOURCE, { [`${name}.zip`]: zipOf(home.dir, part, `${name}.zip`) }, imported));
    expect(keysOf(home.heads(SOURCE))).toEqual(keysOf(whole.heads(SOURCE)));
  });
});
