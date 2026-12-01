import { isObject, type Adapters, type Json, type JsonObject, type SocialItem } from "@lifestreamprotocol/connect/sdk";
import { postPictures, REPOST } from "./pictures.js";
import { LIKE, POST } from "./reader.js";

const STATUS = "https://x.com/i/web/status/";
const LEADING_MENTION = /^(?:@[A-Za-z0-9_]+\s+)+/u;
const HANDLE = /^[A-Za-z0-9_]+$/u;
const DIGITS = /^\d+$/u;
const ESCAPED: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };

export const xSocial: NonNullable<Adapters["social"]> = {
  version: "1",
  kinds: [POST, LIKE],
  item: ({ version }) => version.kind === POST ? postItem(version.content) : version.kind === LIKE ? likeItem(version.content) : null,
};

function postItem(content: Json): SocialItem | null {
  if (!isObject(content) || content.type !== "x.post" || !isObject(content.tweet)) return null;
  const tweet = content.tweet;
  const id = text(tweet.id_str);
  if (id === null || !DIGITS.test(id)) return null;
  const words = plain(tweet);
  const deleted = typeof tweet.deleted_at === "string";
  const link = `${STATUS}${id}`;
  const repost = REPOST.exec(words);
  if (repost !== null) {
    const said = words.slice(repost[0].length).trim();
    return { act: "repost", text: null, on: { author: repost[1]!, ...(said === "" ? {} : { text: said }), what: "post" }, mentions: [], pictures: [], link, deleted };
  }
  const mentions = mentionsOf(tweet);
  const repliedTo = text(tweet.in_reply_to_status_id_str);
  const author = handle(tweet.in_reply_to_screen_name);
  const pictures = postPictures(tweet).map(({ name, video }) => ({ name, video }));
  if (repliedTo !== null || author !== null) {
    const said = words.replace(LEADING_MENTION, "").trim();
    const on = { ...(author === null ? {} : { author }), ...(repliedTo === null || !DIGITS.test(repliedTo) ? {} : { link: author === null ? `${STATUS}${repliedTo}` : `https://x.com/${author}/status/${repliedTo}` }), what: "post" as const };
    return { act: "reply", text: said === "" ? null : said, on, mentions, pictures, link, deleted };
  }
  return { act: "post", text: words === "" ? null : words, on: null, mentions, pictures, link, deleted };
}

function likeItem(content: Json): SocialItem | null {
  if (!isObject(content) || content.type !== "x.like" || !isObject(content.like)) return null;
  const like = content.like;
  const id = text(like.tweetId);
  if (id === null || !DIGITS.test(id)) return null;
  const words = text(like.fullText);
  const link = text(like.expandedUrl) ?? `${STATUS}${id}`;
  return { act: "like", text: null, on: { link, ...(words === null ? {} : { text: unescaped(words) }), what: "post" }, mentions: [], pictures: [], link: null, deleted: false };
}

function plain(tweet: JsonObject): string {
  let words = text(tweet.full_text) ?? "";
  const media = [tweet.entities, tweet.extended_entities].flatMap((entities) => isObject(entities) && Array.isArray(entities.media) ? entities.media : []);
  for (const each of media) {
    const url = isObject(each) ? text(each.url) : null;
    if (url !== null) words = words.replaceAll(url, "");
  }
  const urls = isObject(tweet.entities) && Array.isArray(tweet.entities.urls) ? tweet.entities.urls : [];
  for (const each of urls) {
    if (!isObject(each)) continue;
    const url = text(each.url);
    const expanded = text(each.expanded_url);
    if (url !== null && expanded !== null) words = words.replaceAll(url, expanded);
  }
  return unescaped(words).replace(/[ \t]{2,}/gu, " ").replace(/[ \t]+$/gmu, "").trim();
}

function mentionsOf(tweet: JsonObject): string[] {
  const stated = isObject(tweet.entities) && Array.isArray(tweet.entities.user_mentions) ? tweet.entities.user_mentions : [];
  return [...new Set(stated.flatMap((mention) => {
    const name = isObject(mention) ? handle(mention.screen_name) : null;
    return name === null ? [] : [name];
  }))];
}

function handle(value: Json | undefined): string | null {
  const spelled = text(value);
  return spelled !== null && HANDLE.test(spelled) ? spelled : null;
}

function unescaped(words: string): string {
  return words.replace(/&(?:amp|lt|gt);/gu, (entity) => ESCAPED[entity]!);
}

function text(value: Json | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
