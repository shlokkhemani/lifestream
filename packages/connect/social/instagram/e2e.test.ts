import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, type JsonObject } from "@lifestreamprotocol/core";
import { artifact, collect, counts, deliver, openTestHome, pastWholeRead, readStoring, writeZip, type Head, type TestHome } from "../../test/drive.js";
import { accountsNamed } from "../../shared/import-account.js";
import { listed } from "../../shared/members.js";
import { Refused } from "../../shared/refused.js";
import { messageKey, metaConnector } from "../../shared/meta-export.js";
import { extracted, metaJson, mojibake, zipOf } from "../meta/test/fixtures.js";
import { instagram, POSTED } from "./reader.js";
import { at, EXPORTED_AT, exportMembers, HANDLE, LATER_AT, MEDIA, PICTURELESS, PROFILE, REEL, reelAsPost, REPOSTED, SAVED, SOURCE, THREAD_B } from "./test/fixtures.js";

type Summary = [kind: string, key: string, start_ms: number | null, precision: string | null];

const GOLDEN_FILE = new URL("./test/golden.json", import.meta.url);
const readGolden = (): Summary[] => parse(readFileSync(GOLDEN_FILE, "utf8")) as unknown as Summary[];
let GOLDEN = readGolden();

const summary = (heads: Head[]): Summary[] => heads.map((head) => [head.kind, head.key, head.start_ms, head.time?.precision ?? null]);
const sha = (bytes: Buffer): string => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const facts = { exported_at: EXPORTED_AT };
const imported = { ...facts, import: { kind: "instagram", id: "import-0001" }, account: HANDLE };
const keysOf = (heads: Head[]): string[][] => heads.map((head) => [head.kind, head.key]);
const base = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const isPosted = (path: string): boolean => POSTED.some((folder) => path.startsWith(folder));

function find(heads: Head[], kind: string, test: (content: JsonObject) => boolean): Head {
  const found = heads.filter((head) => head.kind === kind && test(head.content as JsonObject));
  expect(found, kind).toHaveLength(1);
  return found[0]!;
}

async function refusal(home: TestHome, files: Record<string, Buffer>, source = SOURCE): Promise<Error> {
  const error = await home.land(instagram, deliver(home, source, files, facts)).then(() => undefined, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(Refused);
  return error as Error;
}

describe("instagram export: each of these is impossible", () => {
  it("an export lands other heads than expected, or a file it names is no blob", async () => {
    const home = openTestHome();
    const files = { "instagram-person-a.zip": zipOf(home.dir, exportMembers(), "instagram-person-a.zip") };
    const landed = await home.land(instagram, deliver(home, SOURCE, files, facts));
    const heads = home.heads(SOURCE);
    if (process.env.LIFESTREAM_UPDATE_GOLDEN === "1") {
      writeFileSync(GOLDEN_FILE, `[\n${summary(heads).map((row) => `  ${JSON.stringify(row)}`).join(",\n")}\n]\n`);
      GOLDEN = readGolden();
    }
    expect(summary(heads)).toEqual(GOLDEN);
    expect(landed).toMatchObject({ new: GOLDEN.length, refused: 0, gone: 0 });

    const post = find(heads, "post", (content) => JSON.stringify(content).includes("A synthetic caption"));
    expect(post.key).toBe("10000000000000001_n.jpg");
    const values = (post.content as { label_values: JsonObject[] }).label_values;
    expect(values[0]).toEqual({ label: "Caption", value: "A synthetic caption, café ☕ 😀" });
    const photo = MEDIA["media/posts/202509/10000000000000001_n.jpg"]!;
    const listed = { hash: sha(photo), bytes: photo.length, media_type: "image/jpeg", role: "attachment", file: "media/posts/202509/10000000000000001_n.jpg" };
    expect(post.content).not.toHaveProperty("blobs");
    expect(post.time).toEqual({ start_ms: Date.parse("2026-09-01T08:00:00Z"), precision: "s" });
    expect(find(heads, "post", (content) => JSON.stringify(content).includes("Meta left out")).content).not.toHaveProperty("blobs");
    expect(find(heads, "post", (content) => JSON.stringify(content).includes(PICTURELESS)).key).toMatch(/^sha256:[0-9a-f]{64}$/u);
    const reel = find(heads, "post", (content) => Array.isArray(content.media) && JSON.stringify(content).includes(REEL));
    expect([reel.key, reel.time]).toEqual([base(REEL), { start_ms: at("2026-09-05T19:00:00Z") * 1000, precision: "s" }]);
    expect(find(heads, "repost", () => true).key).toBe(REPOSTED);
    expect(find(heads, "bookmark", () => true).key).toBe(SAVED);
    const profile = find(heads, "profile", () => true);
    expect([profile.key, (profile.content as JsonObject).type, profile.time]).toEqual([HANDLE, "instagram.profile", null]);

    const statedUris = [
      "media/posts/202509/10000000000000001_n.jpg", "media/posts/10000000000000002_n.mp4", "media/posts/202509/10000000000000009_n.jpg",
      "media/igtv/202509/10000000000000003_n.mp4", REEL, "media/stories/202509/10000000000000004_n.jpg", "media/stories/202509/10000000000000005_n.webp",
    ];
    expect(heads.filter((head) => head.kind === "img").map((head) => [head.key, head.content])).toEqual(
      statedUris.map((uri) => [base(uri), { type: "instagram.img", uri }]).sort(([left], [right]) => (left! < right! ? -1 : 1)),
    );
    expect(find(heads, "img", (content) => content.uri === "media/stories/202509/10000000000000004_n.jpg").time).toEqual({ start_ms: Date.parse("2026-09-06T07:00:00Z"), precision: "s" });
    const postedFiles = Object.keys(MEDIA).filter(isPosted);
    expect(heads.filter((head) => head.kind === "img-file").map((head) => [head.key, (head.content as JsonObject).file, head.time])).toEqual(
      postedFiles.map((path) => [base(path), path, null]).sort(([left], [right]) => (left! < right! ? -1 : 1)),
    );
    expect(find(heads, "img-file", (content) => content.file === listed.file).content).toEqual({ type: "instagram.img-file", file: listed.file, blobs: [listed] });

    expect(heads.filter((head) => head.kind === "like").map((head) => head.key).sort()).toEqual([
      "https://www.instagram.com/p/AAAAAAAAAA1/", "https://www.instagram.com/reel/AAAAAAAAAA2/", "https://www.instagram.com/stories/person-b/3000000000000000001",
    ]);
    expect(heads.filter((head) => head.kind === "follow").map((head) => head.key)).toEqual(["person-b", "person-c"]);

    const chat = find(heads, "chat", (content) => content.thread_path === "inbox/personb_1000000000000001");
    expect(chat.key).toBe("1000000000000001");
    expect(chat.content).toEqual({ type: "instagram.chat", participants: [{ name: "Person B" }, { name: "Pérson A" }], title: "Person B", is_still_participant: true, thread_path: "inbox/personb_1000000000000001", magic_words: [] });
    const hello = find(heads, "msg", (content) => typeof content.content === "string" && content.content.startsWith("Hello"));
    expect(hello.key).toBe(messageKey("1000000000000001", { timestamp_ms: Date.parse("2026-09-10T10:00:00.125Z"), content: "Hello ✨ see you at 6" }));
    expect(hello.content).toEqual({
      type: "instagram.msg", thread_path: "inbox/personb_1000000000000001",
      sender_name: "Person B", timestamp_ms: Date.parse("2026-09-10T10:00:00.125Z"),
      content: "Hello ✨ see you at 6", reactions: [{ reaction: "❤", actor: "Pérson A", timestamp: Date.parse("2026-09-10T10:01:00Z") / 1000 }],
      is_geoblocked_for_viewer: false, is_unsent_image_by_messenger_kid_parent: false,
    });
    expect(hello.time).toEqual({ start_ms: Date.parse("2026-09-10T10:00:00.125Z"), precision: "ms" });
    const sent = find(heads, "msg", (content) => Array.isArray(content.photos));
    const sentPhoto = MEDIA[`${THREAD_B}/photos/10000000000000010_n.jpg`]!;
    expect((sent.content as { blobs: JsonObject[] }).blobs.map((blob) => blob.hash)).toEqual([sha(sentPhoto)]);
    expect(heads.filter((head) => head.kind === "msg" && (head.content as JsonObject).content === "Same words")).toHaveLength(2);

    const rows = await readStoring(instagram, deliver(home, SOURCE, files, facts), home.blobs);
    const handed = new Set(rows.flatMap((row) => (row.streamed ?? []).map((each) => each.hash)));
    expect([...handed].sort()).toEqual(Object.values(MEDIA).map(sha).sort());
    for (const row of rows) for (const each of row.streamed ?? []) expect(row.blobs).toContain(each.hash);
    for (const bytes of Object.values(MEDIA)) expect(home.blobs.bytes(sha(bytes)).equals(bytes)).toBe(true);
    expect(rows.some((row) => /posts_1|followers_1|liked_comments|your_chat_information|your_instagram_activity\/threads\//u.test(row.locator ?? ""))).toBe(false);
    artifact(home.dir, "heads.json", { landed: counts(landed), heads });
  });

  it("a video past a whole read's limit refuses its post or its file, or is stored under another name than its bytes' SHA-256", async () => {
    const home = openTestHome();
    const clip = pastWholeRead();
    const video = "media/posts/10000000000000002_n.mp4";
    const zip = join(home.dir, "instagram-person-a.zip");
    writeZip(zip, Object.entries(exportMembers()).map(([name, bytes]) => ({ name, bytes: name === video ? clip.chunks : bytes, method: "deflate" as const })));
    const delivery = deliver(home, SOURCE, { "instagram-person-a.zip": zip }, facts);
    const rows = await readStoring(instagram, delivery, home.blobs);
    const landed = await home.land(instagram, delivery, rows);
    expect(landed).toMatchObject({ new: GOLDEN.length, refused: 0 });
    const file = find(home.heads(SOURCE), "img-file", (content) => content.file === video);
    expect((file.content as { blobs: JsonObject[] }).blobs).toEqual([{ hash: clip.hash, bytes: clip.size, media_type: "video/mp4", role: "attachment", file: video }]);
    expect(home.blobs.has(clip.hash)).toBe(true);
    artifact(home.dir, "past-whole-read.json", { landed: counts(landed), hash: clip.hash, size: clip.size });
  });

  it("the extracted export lands other records than its ZIP", async () => {
    const zipped = openTestHome();
    await zipped.land(instagram, deliver(zipped, SOURCE, { "instagram-person-a.zip": zipOf(zipped.dir, exportMembers(), "instagram-person-a.zip") }, facts));
    const home = openTestHome();
    const landed = await home.land(instagram, deliver(home, SOURCE, { ...extracted(exportMembers(), "files/instagram-person-a-2026-09-20"), "files/notes.txt": Buffer.from("not the export") }, facts));
    const versions = (one: TestHome) => one.heads(SOURCE).map((head) => [head.kind, head.key, head.version]);
    expect(versions(home)).toEqual(versions(zipped));
    for (const bytes of Object.values(MEDIA)) expect(home.blobs.bytes(sha(bytes)).equals(bytes)).toBe(true);
    artifact(home.dir, "parity.json", { landed: counts(landed), versions: versions(home) });
  });

  it("the same export again writes a new version", async () => {
    const home = openTestHome();
    const files = { "instagram-person-a.zip": zipOf(home.dir, exportMembers(), "instagram-person-a.zip") };
    await home.land(instagram, deliver(home, SOURCE, files, facts));
    const again = await home.land(instagram, deliver(home, SOURCE, files, { exported_at: LATER_AT }));
    expect(again).toMatchObject({ new: 0, changed: 0, gone: 0, restated: GOLDEN.length });
    artifact(home.dir, "again.json", counts(again));
  });

  it("a later export leaves an edited item's head, re-keys a thread that moved or dropped to two people, a sender who renamed, a label renamed or added, or a comment in another language, or a missing item goes", async () => {
    const home = openTestHome();
    await home.land(instagram, deliver(home, SOURCE, { "first.zip": zipOf(home.dir, exportMembers(), "first.zip") }, facts));
    const before = home.heads(SOURCE);
    const later = await home.land(instagram, deliver(home, SOURCE, { "later.zip": zipOf(home.dir, exportMembers("later"), "later.zip") }, { exported_at: LATER_AT }));
    expect(later).toMatchObject({ new: 1, gone: 0 });
    const after = home.heads(SOURCE);
    expect(keysOf(after)).toEqual(expect.arrayContaining(keysOf(before)));
    expect(after).toHaveLength(before.length + 1);
    expect(after.filter((head) => head.gone)).toEqual([]);
    const narrowed = find(after, "chat", (content) => content.title === "Person C");
    expect([narrowed.key, narrowed.content]).toMatchObject(["1000000000000002", { thread_path: "inbox/personc_1000000000000002", participants: [{ name: "B. Person" }, { name: "Pérson A" }] }]);
    expect(after.filter((head) => head.kind === "msg" && (head.content as JsonObject).content === "Same words").map((head) => head.key).sort())
      .toEqual(before.filter((head) => head.kind === "msg" && (head.content as JsonObject).content === "Same words").map((head) => head.key).sort());
    const renamed = after.filter((head) => head.kind === "msg" && (head.content as JsonObject).sender_name === "B. Person");
    expect(renamed.map((head) => head.key).sort()).toEqual(before.filter((head) => head.kind === "msg" && (head.content as JsonObject).sender_name === "Person B").map((head) => head.key).concat(messageKey("1000000000000001", { timestamp_ms: Date.parse("2026-09-21T09:00:00.500Z"), content: "A message after the first download" })).sort());
    const lovely = (heads: Head[]) => find(heads, "comment", (content) => JSON.stringify(content).includes("Lovely"));
    expect(lovely(after).key).toBe(lovely(before).key);
    expect(Object.keys((lovely(after).content as { string_map_data: JsonObject }).string_map_data)).toEqual(["टिप्पणी", "मीडिया का मालिक", "समय"]);
    const pictureless = (heads: Head[]) => find(heads, "post", (content) => JSON.stringify(content).includes(PICTURELESS));
    expect(pictureless(after).key).toBe(pictureless(before).key);
    expect(pictureless(after).version).not.toBe(pictureless(before).version);
    artifact(home.dir, "later.json", { later: counts(later), heads: after });
  });

  it("an export of another account lands under this one", async () => {
    const home = openTestHome();
    const members = exportMembers();
    const error = await refusal(home, { "x.zip": zipOf(home.dir, members, "x.zip") }, "instagram:person-b:export");
    expect(error.message).toBe("This Instagram export is person-a's, not person-b's, so none of it is filed under person-b.");
    const { [PROFILE]: _profile, ...without } = members;
    expect((await refusal(home, without)).message).toBe("This Instagram export has no personal_information/personal_information/personal_information.json, so whose it is can't be checked.");
    expect((await refusal(home, { ...members, [PROFILE]: metaJson({ profile_user: [{ title: "", string_map_data: {} }] }) })).message).toMatch(/names no account/u);
    await expect(collect(instagram.read(deliver(home, `instagram:${HANDLE}:cloud`, members, facts), home.blobs))).rejects.toThrow(/is not a instagram:<account>:export source/u);
    expect(home.heads(SOURCE)).toEqual([]);
    expect(home.heads("instagram:person-b:export")).toEqual([]);
  });

  it("the import's account rule names another account than the reader checks, a part of a split export without the profile lands under another account than its import's, or one whose profile names another lands", async () => {
    const home = openTestHome();
    const zip = zipOf(home.dir, exportMembers(), "instagram-person-a-2026-12-01-AbCd.zip");
    const { found } = await listed(deliver(home, "upload:local:test", { "instagram-person-a-2026-12-01-AbCd.zip": zip }, {}, 0), home.blobs, (members) => accountsNamed(members, instagram.account!));
    expect(found).toEqual({ named: [HANDLE] });
    const { [PROFILE]: _profile, ...part } = exportMembers();
    const landed = await home.land(instagram, deliver(home, SOURCE, { "part-2.zip": zipOf(home.dir, part, "part-2.zip") }, imported));
    const unprofiled = GOLDEN.filter(([kind]) => kind !== "profile");
    expect(landed).toMatchObject({ new: unprofiled.length, refused: 0 });
    expect(summary(home.heads(SOURCE))).toEqual(unprofiled);
    const other = "instagram:person-b:export";
    const elsewhere = await home.land(instagram, deliver(home, other, { "part-1.zip": zip }, { ...imported, account: "person-b" })).then(() => undefined, (thrown: unknown) => thrown as Error);
    expect(elsewhere).toBeInstanceOf(Refused);
    expect(elsewhere!.message).toBe("This Instagram export is person-a's, not person-b's, so none of it is filed under person-b.");
    expect(home.heads(other)).toEqual([]);
    artifact(home.dir, "parts.json", { landed: counts(landed), refusal: elsewhere!.message });
  });

  it("a malformed file, item or thread refuses more than itself, a malformed export lands anything, or a file named .zip that is no zip is passed over unnamed", async () => {
    const home = openTestHome();
    const members = exportMembers();
    const likes = "your_instagram_activity/likes/liked_posts.json";
    const stories = "your_instagram_activity/media/stories.json";
    const thread = `${THREAD_B}/message_1.json`;
    const parts: [string, Record<string, Buffer>, string, RegExp][] = [
      ["a cut array", { ...members, [likes]: Buffer.from('[{"timestamp": 1}') }, likes, /liked_posts\.json: the top-level array is not closed/u],
      ["an element that is no object", { ...members, [likes]: Buffer.from('["x"]') }, `${likes}[0]`, /liked_posts\.json\[0\] is not a JSON object/u],
      ["an item that states the connector's own member", { ...members, [likes]: metaJson([{ timestamp: 1, type: "x" }]) }, `${likes}[0]`, /liked_posts\.json\[0\] states a type member/u],
      ["items under another member", { ...members, [stories]: metaJson({ ig_story: [] }) }, stories, /stories\.json lists its items under "ig_story", not "ig_stories"/u],
      ["the items' member twice", { ...members, [stories]: Buffer.from('{"ig_stories": [], "ig_stories": [{"uri": "x"}]}') }, stories, /stories\.json: a member named "ig_stories" twice in your_instagram_activity\/media\/stories\.json/u],
      ["a list never closed", { ...members, [stories]: Buffer.from('{"ig_stories": [{"uri": "x"}') }, stories, /stories\.json/u],
      ["a thread with no thread_path", { ...members, [thread]: metaJson({ participants: [], messages: [] }) }, thread, /message_1\.json states no thread_path/u],
      ["text that is not UTF-8", { ...members, [likes]: Buffer.from([0x5b, 0x22, 0xff, 0x22, 0x5d]) }, `${likes}[0]`, /is not UTF-8/u],
    ];
    const posts = GOLDEN.filter(([kind]) => kind === "post").length;
    const refusals: Record<string, string> = {};
    for (const [name, files, key, message] of parts) {
      const scratch = openTestHome();
      const landed = await scratch.land(instagram, deliver(scratch, SOURCE, files, facts));
      expect(landed.refusals, name).toEqual([{ kind: "file", key, violations: [expect.stringMatching(message)] }]);
      expect(scratch.heads(SOURCE, ["post"]), name).toHaveLength(posts);
      refusals[name] = landed.refusals[0]!.violations[0]!;
    }
    const damaged = await home.land(instagram, deliver(home, SOURCE, { "ig.zip": Buffer.from("PK\x03\x04 not a zip") }, facts));
    expect(damaged.refusals).toEqual([{ kind: "file", key: "ig.zip", violations: [expect.stringMatching(/not a ZIP archive/u)] }]);
    const named = await home.land(instagram, deliver(home, SOURCE, { "ig.zip": Buffer.from("{\"profile_user\": []}") }, facts));
    expect([named.new, named.refusals]).toEqual([0, [{ kind: "file", key: "ig.zip", violations: [expect.stringContaining("named .zip, its first bytes are not a zip's")] }]]);
    refusals["a file named .zip that is no zip"] = named.refusals[0]!.violations[0]!;
    const wholes: [string, Record<string, Buffer>, RegExp][] = [
      ["an export and its ZIP together", { ...extracted(members, "files/ig"), "ig.zip": zipOf(home.dir, members, "ig.zip") }, /holds connections\/followers_and_following\/followers_1\.json twice/u],
      ["two exports", { ...extracted(members, "files/one"), ...extracted(members, "files/two") }, /holds two exports/u],
    ];
    for (const [name, files, message] of wholes) {
      const error = await home.land(instagram, deliver(home, SOURCE, files, facts)).then(() => undefined, (thrown: unknown) => thrown);
      expect(error, name).toBeInstanceOf(Refused);
      expect((error as Error).message, name).toMatch(message);
      refusals[name] = (error as Error).message;
    }
    expect(home.heads(SOURCE)).toEqual([]);
    artifact(home.dir, "refusals.json", refusals);
  });

  it("a delivery holding no Instagram export yields a row, or is refused", async () => {
    const home = openTestHome();
    const files = {
      "files/notes.txt": Buffer.from("not an export"),
      "files/takeout.zip": zipOf(home.dir, { "Takeout/My Activity/Search/MyActivity.json": Buffer.from("[]") }, "takeout.zip"),
      "files/facebook/your_facebook_activity/posts/posts_on_other_pages_and_profiles.json": Buffer.from("[]"),
      "files/facebook/personal_information/profile_information/profile_information.json": exportMembers()[PROFILE]!,
    };
    const rows = await collect(instagram.read(deliver(home, SOURCE, files, facts), home.blobs));
    expect(rows).toEqual([]);
  });

  it("an item that breaks the shape lands, or refuses the others", async () => {
    const home = openTestHome();
    const members = exportMembers();
    const thread = JSON.parse(members[`${THREAD_B}/message_2.json`]!.toString("utf8")) as { messages: JsonObject[] };
    thread.messages[0]!.timestamp_ms = "yesterday";
    const files = {
      ...members,
      [`${THREAD_B}/message_2.json`]: metaJson(thread),
      "your_instagram_activity/likes/liked_posts.json": metaJson([{}, { timestamp: 1757000000, media: [], label_values: [], fbid: "17900000000000104" }]),
    };
    const landed = await home.land(instagram, deliver(home, SOURCE, files, facts));
    expect(landed.refusals.map((refusal) => refusal.violations)).toEqual([["the item states nothing"], ["timestamp_ms must be an integer"]]);
    expect(home.heads(SOURCE, ["like"]).filter((head) => head.key.startsWith("sha256:"))).toHaveLength(1);
    artifact(home.dir, "landed.json", counts(landed));
  });

  it("text Meta wrote right is changed by the repair", async () => {
    const home = openTestHome();
    const members = exportMembers();
    const kept = ["already right ☕", "café", "plain"];
    const files = { ...members, "your_instagram_activity/comments/reels_comments.json": metaJson({ comments_reels_comments: kept.map((value, index) => ({ string_map_data: { Comment: { value }, Time: { timestamp: 1757000000 + index } } })) }) };
    await home.land(instagram, deliver(home, SOURCE, files, facts));
    const comments = home.heads(SOURCE, ["comment"]).map((head) => ((head.content as { string_map_data: { Comment?: { value: string } } }).string_map_data.Comment?.value));
    expect(comments).toEqual(expect.arrayContaining([...kept, "Lovely 👍"]));
    expect(mojibake("Lovely 👍")).not.toBe("Lovely 👍");
  });
  it("a post whose files are in another zip of the export lands without its img-file, or lands it twice, in either order", async () => {
    const members = exportMembers();
    const media = Object.fromEntries(Object.entries(members).filter(([path]) => isPosted(path)));
    const rest = Object.fromEntries(Object.entries(members).filter(([path]) => !isPosted(path)));
    const whole = openTestHome();
    await whole.land(instagram, deliver(whole, SOURCE, { "whole.zip": zipOf(whole.dir, members, "whole.zip") }, facts));
    const parts = { rest, media };
    for (const order of [["rest", "media"], ["media", "rest"]] as const) {
      const home = openTestHome();
      const landed = [];
      for (const name of order) landed.push(await home.land(instagram, deliver(home, SOURCE, { [`${name}.zip`]: zipOf(home.dir, parts[name], `${name}.zip`) }, imported)));
      const mediaLanded = landed[order.indexOf("media")]!;
      expect(mediaLanded, order.join(" then ")).toMatchObject({ new: Object.keys(media).length, refused: 0 });
      expect(keysOf(home.heads(SOURCE)), order.join(" then ")).toEqual(keysOf(whole.heads(SOURCE)));
      const img = find(home.heads(SOURCE), "img", (content) => content.uri === "media/posts/202509/10000000000000001_n.jpg");
      const file = find(home.heads(SOURCE), "img-file", (content) => content.file === "media/posts/202509/10000000000000001_n.jpg");
      expect(img.key).toBe(file.key);
      expect((file.content as { blobs: { hash: string }[] }).blobs.map((blob) => blob.hash)).toEqual([sha(MEDIA["media/posts/202509/10000000000000001_n.jpg"]!)]);
      artifact(home.dir, `${order.join("-")}.json`, { landed: landed.map(counts), heads: keysOf(home.heads(SOURCE)) });
    }
  });

  it("a reel that posts.json states again lands as two posts or two pictures", async () => {
    const home = openTestHome();
    const members = exportMembers();
    const posts = JSON.parse(members["your_instagram_activity/media/posts.json"]!.toString("utf8")) as JsonObject[];
    const files = { ...members, "your_instagram_activity/media/posts.json": metaJson([...posts, reelAsPost()]) };
    const landed = await home.land(instagram, deliver(home, SOURCE, files, facts));
    expect(landed).toMatchObject({ new: GOLDEN.length, refused: 0 });
    expect(home.heads(SOURCE, ["post"]).filter((head) => head.key === base(REEL))).toHaveLength(1);
    expect(home.heads(SOURCE, ["img"]).filter((head) => head.key === base(REEL))).toHaveLength(1);
  });

  it("another Meta product finds its export inside Instagram's own activity folder", async () => {
    const home = openTestHome();
    const nested = metaConnector({
      product: "threads", title: "Threads", name: "threads-in-instagram", activity: "your_threads_activity", profile: "threads_profile.json", accounts: () => [HANDLE],
      files: [{ path: /^threads\/threads_and_replies\.json$/u, kind: "post", under: "text_post_app_text_posts", time: () => undefined }], posted: [], profiled: false,
    });
    const files = { "instagram.zip": zipOf(home.dir, exportMembers(), "instagram.zip") };
    expect(await collect(nested.read(deliver(home, `threads:${HANDLE}:export`, files, imported), home.blobs))).toEqual([]);
    expect(await collect(nested.read(deliver(home, `threads:${HANDLE}:export`, extracted(exportMembers(), "files/instagram"), imported), home.blobs))).toEqual([]);
  });
});
