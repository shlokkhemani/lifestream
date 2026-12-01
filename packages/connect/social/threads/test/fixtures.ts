import { dirname, join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import type { JsonObject } from "@lifestreamprotocol/core";
import type { Fixture, Spoiled } from "../../../test/drive.js";
import { firstFile, statedKey } from "../../../shared/meta-export.js";
import { JPEG, metaJson, MP4, mojibake } from "../../meta/test/fixtures.js";

export const HANDLE = "person.a";
export const SOURCE = `threads:${HANDLE}:export`;
export const PROFILE = "threads/personal_information.json";
export const POSTS = "threads/threads_and_replies.json";
export const LIKES = "threads/liked_threads.json";
export const EXPORTED_AT = "2026-09-20T12:00:00.000Z";
export const LATER_AT = "2026-10-01T12:00:00.000Z";

export const at = (iso: string): number => Date.parse(iso) / 1000;

export const PHOTO = "media/posts/20000000000000001/20000000000000001.jpg";
export const CLIP = "media/posts/20000000000000001/20000000000000002.mp4";
export const WORDS_FILE = "media/posts/20000000000000003/20000000000000003";
export const NO_FILE = "A synthetic reply with no file";

export const MEDIA: Record<string, Buffer> = {
  [PHOTO]: JPEG(1),
  [CLIP]: MP4(2),
  [WORDS_FILE]: Buffer.from("synthetic text post 3"),
  "media/other/20000000000000000.jpg": JPEG(0),
};

function media(uri: string, time: number, title: string, reply = false): JsonObject {
  return {
    uri, title, creation_timestamp: time,
    cross_post_source: { source_app: "THREADS" },
    text_app_post: { is_reply: reply, reply_control: "everyone", geo_gated_country_list: [] },
    media_metadata: uri.endsWith(".jpg") ? { photo_metadata: { exif_data: [] } } : {},
  };
}

function liked(by: string, post: string, time: number): JsonObject {
  return { title: by, string_list_data: [{ href: `https://www.threads.net/@${by}/post/${post}`, value: "", timestamp: time }] };
}

export function posts(version: "first" | "later" = "first"): JsonObject[] {
  const first = version === "first";
  return [
    { media: [media(PHOTO, at("2026-09-01T13:05:00Z"), mojibake(first ? "Long day, good day ☕ with @person.b" : "Long day, good day ☕ edited")), media(CLIP, at("2026-09-01T13:06:00Z"), "")] },
    { media: [media(WORDS_FILE, at("2026-09-02T09:00:00Z"), "A synthetic text thread")] },
    { media: [media("", at("2026-09-03T10:00:00Z"), NO_FILE, true)] },
  ];
}

export function likes(version: "first" | "later" = "first"): JsonObject[] {
  return [
    liked("person.b", "AAAAAAAAAA1", at("2026-09-01T20:00:00Z")),
    liked("person.c", "AAAAAAAAAA2", at("2026-09-01T20:05:00Z")),
    ...(version === "later" ? [liked("person.b", "AAAAAAAAAA3", at("2026-09-21T08:00:00Z"))] : []),
  ];
}

export function exportMembers(version: "first" | "later" = "first"): Record<string, Buffer> {
  const listed = (title: string, by: string) => ({ title, string_list_data: [{ href: `https://www.threads.net/@${by}`, value: by, timestamp: at("2026-08-01T10:00:00Z") }] });
  return {
    [PROFILE]: metaJson({
      text_post_app_text_post_app_profile: [{
        title: "",
        media_map_data: { "Profile Photo": { uri: "media/other/20000000000000000.jpg", creation_timestamp: at("2026-01-01T00:00:00Z"), title: "" } },
        string_map_data: {
          Username: { href: "", value: HANDLE, timestamp: 0 },
          Name: { href: "", value: mojibake("Pérson A"), timestamp: 0 },
          Bio: { href: "", value: "", timestamp: 0 },
        },
      }],
    }),
    [POSTS]: metaJson({ text_post_app_text_posts: posts(version) }),
    [LIKES]: metaJson({ text_post_app_media_likes: likes(version) }),
    "threads/following.json": metaJson({ text_post_app_text_post_app_following: [listed("person.b", "person.b")] }),
    "threads/followers.json": metaJson({ text_post_app_text_post_app_followers: [listed("person.c", "person.c")] }),
    "threads/blocked_profiles.json": metaJson({ text_post_app_text_post_app_blocked_profiles: [] }),
    "threads/interest_feeds_on_threads.json": metaJson({ text_post_app_interest_feeds: [] }),
    "messages/inbox/personb_1000000000000001/message_1.json": metaJson({
      participants: [{ name: "Person B" }, { name: mojibake("Pérson A") }],
      messages: [{ sender_name: "Person B", timestamp_ms: Date.parse("2026-09-10T10:00:00.125Z"), content: "A synthetic message", is_geoblocked_for_viewer: false }],
      title: "Person B", is_still_participant: true, thread_path: "inbox/personb_1000000000000001", magic_words: [],
    }),
    "settings/consents.json": metaJson({ consents: [] }),
    "login_and_profile_creation/login_activity.json": metaJson({ account_history_login_history: [] }),
    ...MEDIA,
  };
}

export function postHeads(item: JsonObject): string[] {
  const file = firstFile(item);
  const time = Math.min(...(item.media as JsonObject[]).map((each) => each.creation_timestamp as number));
  const pictures = (item.media as JsonObject[]).flatMap((each) => {
    const uri = each.uri as string;
    return /\.(?:jpg|mp4)$/u.test(uri) ? [`img ${uri.slice(uri.lastIndexOf("/") + 1)}`] : [];
  });
  return [`post ${file ?? statedKey(item, time)}`, ...pictures];
}

export function likeHeads(item: JsonObject): string[] {
  return [`like ${(item.string_list_data as JsonObject[])[0]!.href as string}`];
}

function wrapped(under: string, items: readonly JsonObject[], heads: (item: JsonObject) => string[]): Spoiled {
  const bytes = metaJson({ [under]: items });
  const half = Math.floor(bytes.length / 2);
  const tail = "\n  ]\n}".length;
  const closed = items.filter((_, index) => metaJson({ [under]: items.slice(0, index + 1) }).length - tail <= half);
  return { alone: items.flatMap(heads), prefix: closed.flatMap(heads) };
}

export const threadsFixture: Fixture = (folder) => {
  const members = exportMembers();
  const files: Record<string, Spoiled> = {};
  for (const [path, bytes] of Object.entries(members)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), bytes);
    files[path] = path === PROFILE ? "trust"
      : path === POSTS ? wrapped("text_post_app_text_posts", posts(), postHeads)
      : path === LIKES ? wrapped("text_post_app_media_likes", likes(), likeHeads)
      : { alone: [] };
  }
  return { source: SOURCE, facts: { exported_at: EXPORTED_AT }, files };
};
