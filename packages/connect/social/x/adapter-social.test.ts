import { describe, expect, it } from "vitest";
import type { InputRecord, Json, JsonObject } from "@lifestreamprotocol/core";
import { xSocial } from "./adapter-social.js";
import { ACCOUNT, archiveMembers, MEDIA_FILES, SOURCE } from "./test/fixtures.js";

const source = { id: SOURCE, connector: "x", product: "x", account: ACCOUNT, copy: "export" };

function elements(path: string): JsonObject[] {
  const text = archiveMembers("first")[path]!.toString("utf8");
  return JSON.parse(text.slice(text.indexOf("=") + 1)) as JsonObject[];
}

function record(kind: string, key: string, content: Json): InputRecord {
  return { source, version: { kind, key, content } };
}

function posted(element: JsonObject): InputRecord {
  const tweet = element.tweet as JsonObject;
  return record("post", tweet.id_str as string, { type: "x.post", ...element });
}

const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

describe("X's social adapter", () => {
  it("a post, reply or deleted post of the archive reads otherwise than its words, people, pictures and link; a picture is named otherwise than its file in the archive", () => {
    const [photo, reply] = elements("data/tweets.js");
    const [video] = elements("data/tweets-part1.js");
    const [deleted] = elements("data/deleted-tweets.js");
    expect(xSocial.item(posted(photo!))).toEqual({
      act: "post", text: "synthetic post one", on: null, mentions: [], pictures: [{ name: base(MEDIA_FILES.photo), video: false }],
      link: "https://x.com/i/web/status/1800000000000000001", deleted: false,
    });
    expect(xSocial.item(posted(reply!))).toEqual({
      act: "reply", text: "synthetic reply two", on: { author: "person_b", link: "https://x.com/person_b/status/1700000000000000001", what: "post" },
      mentions: ["person_b"], pictures: [], link: "https://x.com/i/web/status/1800000000000000002", deleted: false,
    });
    expect(xSocial.item(posted(video!))?.pictures).toEqual([{ name: base(MEDIA_FILES.video), video: true }]);
    expect(xSocial.item(posted(deleted!))).toMatchObject({ act: "post", text: "synthetic deleted post four", deleted: true });
  });

  it("a repost reads as the owner's words, keeps X's escapes, or states pictures", () => {
    const repost = record("post", "1800000000000000010", {
      type: "x.post",
      tweet: {
        id_str: "1800000000000000010", full_text: "RT @person_c: their words &lt;3 &amp; more", created_at: "Tue Sep 01 08:00:00 +0000 2026",
        entities: { user_mentions: [{ screen_name: "person_c" }], urls: [] },
        extended_entities: { media: [{ type: "photo", url: "https://t.co/AAAAAAAAA9", media_url_https: "https://pbs.twimg.com/media/TheirPhoto.jpg" }] },
      },
    });
    expect(xSocial.item(repost)).toEqual({
      act: "repost", text: null, on: { author: "person_c", text: "their words <3 & more", what: "post" }, mentions: [], pictures: [],
      link: "https://x.com/i/web/status/1800000000000000010", deleted: false,
    });
  });

  it("a like states a time, an author it does not know, or loses its words and link", () => {
    const [first] = elements("data/like.js");
    expect(xSocial.item(record("like", "1600000000000000001", { type: "x.like", ...first! }))).toEqual({
      act: "like", text: null, on: { link: "https://x.com/i/web/status/1600000000000000001", text: "synthetic liked post one", what: "post" },
      mentions: [], pictures: [], link: null, deleted: false,
    });
    expect(xSocial.item(record("like", "1600000000000000004", { type: "x.like", like: { tweetId: "1600000000000000004" } }))?.on).toEqual({
      link: "https://x.com/i/web/status/1600000000000000004", what: "post",
    });
  });

  it("a record of another kind or shape is an item", () => {
    expect(xSocial.kinds).toEqual(["post", "like"]);
    expect(xSocial.item(record("msg", "1900000000000000001", { type: "x.msg", conversationId: "1-2", messageCreate: {} }))).toBeNull();
    expect(xSocial.item(record("post", "1", { type: "x.like", like: { tweetId: "1" } }))).toBeNull();
    expect(xSocial.item(record("post", "1", { type: "x.post", tweet: { id_str: "not digits" } }))).toBeNull();
  });
});
