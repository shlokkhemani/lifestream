import { describe, expect, it } from "vitest";
import type { InputRecord, ReaderOutput } from "@lifestreamprotocol/core";
import { deliver, openTestHome, readStoring } from "../test/drive.js";
import { instagram } from "../social/instagram/reader.js";
import { EXPORTED_AT, exportMembers, HANDLE, PICTURELESS, REPOSTED, SAVED, SOURCE } from "../social/instagram/test/fixtures.js";
import { metaSocial } from "./meta-social.js";

const source = { id: SOURCE, connector: "instagram", product: "instagram", account: HANDLE, copy: "export" };

async function rows(version: "first" | "later" = "first"): Promise<ReaderOutput[]> {
  const home = openTestHome("meta-social-");
  return readStoring(instagram, deliver(home, SOURCE, exportMembers(version), { exported_at: EXPORTED_AT }), home.blobs);
}

function record(row: ReaderOutput): InputRecord {
  return { source, version: { kind: row.kind, key: row.key, content: row.content } };
}

function items(read: readonly ReaderOutput[]): Record<string, unknown> {
  return Object.fromEntries(read.filter((row) => metaSocial.kinds.includes(row.kind)).map((row) => [`${row.kind} ${row.key}`, metaSocial.item(record(row))]));
}

const own = { on: null, link: null, deleted: false };
const actedOn = { text: null, mentions: [], pictures: [], link: null, deleted: false };

describe("Meta's social adapter over Instagram's export", () => {
  it("a post, reel, video or story reads otherwise than its caption and its files; a repost, comment, like or saved post loses its target's author, link or words; a follow, profile, chat or message is an item", async () => {
    const read = await rows();
    const byKey = items(read);
    const picturelessKey = Object.keys(byKey).find((key) => key.startsWith("post sha256:"))!;
    expect(byKey).toEqual({
      "post 10000000000000001_n.jpg": { act: "post", text: "A synthetic caption, café ☕ 😀", mentions: [], pictures: [{ name: "10000000000000001_n.jpg", video: false }], ...own },
      "post 10000000000000002_n.mp4": { act: "post", text: "Second synthetic post", mentions: [], pictures: [{ name: "10000000000000002_n.mp4", video: true }], ...own },
      "post 10000000000000009_n.jpg": { act: "post", text: "A post whose file Meta left out", mentions: [], pictures: [{ name: "10000000000000009_n.jpg", video: false }], ...own },
      [picturelessKey]: { act: "post", text: PICTURELESS, mentions: [], pictures: [], ...own },
      "post 10000000000000003_n.mp4": { act: "post", text: "A synthetic video", mentions: [], pictures: [{ name: "10000000000000003_n.mp4", video: true }], ...own },
      "post 10000000000000006_n.mp4": { act: "post", text: "A synthetic reel", mentions: [], pictures: [{ name: "10000000000000006_n.mp4", video: true }], ...own },
      "story 10000000000000004_n.jpg": { act: "story", text: null, mentions: [], pictures: [{ name: "10000000000000004_n.jpg", video: false }], ...own },
      "story 10000000000000005_n.webp": { act: "story", text: "Good morning ☀", mentions: [], pictures: [{ name: "10000000000000005_n.webp", video: false }], ...own },
      [`repost ${REPOSTED}`]: { act: "repost", on: { author: "person-c", link: REPOSTED, text: "A synthetic repost", what: "post" }, ...actedOn },
      [`bookmark ${SAVED}`]: { act: "bookmark", on: { author: "person-d", link: SAVED, text: "A synthetic saved post", what: "post" }, ...actedOn },
      ...Object.fromEntries(read.filter((row) => row.kind === "comment").map((row) => [`comment ${row.key}`, expect.objectContaining({ act: "comment" })])),
      "like https://www.instagram.com/p/AAAAAAAAAA1/": { act: "like", on: { author: "person-b", link: "https://www.instagram.com/p/AAAAAAAAAA1/", what: "post" }, ...actedOn },
      "like https://www.instagram.com/reel/AAAAAAAAAA2/": { act: "like", on: { author: "person-c", link: "https://www.instagram.com/reel/AAAAAAAAAA2/", what: "post" }, ...actedOn },
      "like https://www.instagram.com/stories/person-b/3000000000000000001": {
        act: "like", on: { author: "person-b", link: "https://www.instagram.com/stories/person-b/3000000000000000001", what: "story" }, ...actedOn,
      },
    });
    const comments = read.filter((row) => row.kind === "comment").map((row) => metaSocial.item(record(row)));
    expect(comments).toEqual(expect.arrayContaining([
      { act: "comment", text: "Lovely 👍", on: { author: "person-b", what: "post" }, mentions: [], pictures: [], link: null, deleted: false },
      { act: "comment", text: "A comment on a post of an unknown owner", on: null, mentions: [], pictures: [], link: null, deleted: false },
      { act: "comment", text: "A synthetic reel comment", on: { author: "person-c", what: "post" }, mentions: [], pictures: [], link: null, deleted: false },
    ]));
    expect(comments).toHaveLength(3);
    expect(read.filter((row) => !metaSocial.kinds.includes(row.kind)).map((row) => metaSocial.item(record(row)))).toEqual(read.filter((row) => !metaSocial.kinds.includes(row.kind)).map(() => null));
  });

  it("a post's or a story's picture is named otherwise than the img record of its file, or a file it states that is no picture (a reel's subtitles) counts", async () => {
    const read = await rows();
    const named = read.filter((row) => row.kind === "post" || row.kind === "story").flatMap((row) => metaSocial.item(record(row))!.pictures.map((picture) => picture.name));
    expect(named.sort()).toEqual(read.filter((row) => row.kind === "img").map((row) => row.key).sort());
  });

  it("an export in another language loses an item's line: its caption and comment read as no words, and the item still is one", async () => {
    const later = await rows("later");
    const pictureless = later.find((row) => row.kind === "post" && row.key.startsWith("sha256:"))!;
    expect(metaSocial.item(record(pictureless))).toEqual({ act: "post", text: null, mentions: [], pictures: [], ...own });
    const lovely = later.find((row) => row.kind === "comment" && JSON.stringify(row.content).includes("Lovely"))!;
    expect(metaSocial.item(record(lovely))).toEqual({ act: "comment", text: null, on: null, mentions: [], pictures: [], link: null, deleted: false });
  });

  it("a caption's mentions are lost, spelled with their @ or a trailing full stop, or a record of another product's type reads as an item", () => {
    const post = (type: string, caption: string): InputRecord => ({
      source, version: { kind: "post", key: "10000000000000001_n.jpg", content: { type, timestamp: 1, media: [], label_values: [{ label: "Caption", value: caption }] } },
    });
    expect(metaSocial.item(post("instagram.post", "Market day with @person.b and @person_c. Mail person-d@example.com")))
      .toEqual({ act: "post", text: "Market day with @person.b and @person_c. Mail person-d@example.com", mentions: ["person.b", "person_c"], pictures: [], ...own });
    expect(metaSocial.item(post("threads.post", "Words"))).toBeNull();
  });
});
