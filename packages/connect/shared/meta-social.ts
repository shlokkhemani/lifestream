import { isObject, type InputRecord, type Json, type JsonObject, type SocialAdapter, type SocialItem, type SocialPicture, type SocialTarget } from "@lifestreamprotocol/core";
import { labelledLink, mediaTypeOf, soleLink, uris } from "./meta-export.js";

const POST = "post";
const STORY = "story";
const REPOST = "repost";
const COMMENT = "comment";
const LIKE = "like";
const BOOKMARK = "bookmark";

const WEB_ADDRESS = /^[a-z][a-z0-9+.-]*:/iu;
const MENTION = /(?<![\w.@])@([A-Za-z0-9._]+)/gu;
const STORY_LINK = /\/stories\//u;

export const metaSocial: SocialAdapter = {
  version: "1",
  kinds: [POST, STORY, REPOST, COMMENT, LIKE, BOOKMARK],
  item: (record) => itemOf(record),
};

function itemOf({ source, version }: InputRecord): SocialItem | null {
  const content = version.content;
  if (!isObject(content) || content.type !== `${source.product}.${version.kind}`) return null;
  switch (version.kind) {
    case POST:
      return ownItem("post", caption(content), content);
    case STORY:
      return ownItem("story", words(content.title), content);
    case REPOST:
      return actedOn("repost", null, { ...targetOf(content, soleLink(content)), ...stated(labelled(content, "Caption") ?? labelled(content, "Text")) });
    case COMMENT:
      return commentOf(content);
    case LIKE:
      return actedOn("like", null, { ...targetOf(content, labelledLink(content) ?? soleLink(content)), ...stated(labelled(content, "Caption")) });
    case BOOKMARK:
      return actedOn("bookmark", null, { ...targetOf(content, soleLink(content)), ...stated(labelled(content, "Caption")) });
    default:
      return null;
  }
}

function ownItem(act: "post" | "story", text: string | null, content: JsonObject): SocialItem {
  return { act, text, on: null, mentions: mentionsIn(text), pictures: picturesOf(content), link: null, deleted: false };
}

function actedOn(act: "repost" | "like" | "bookmark", text: string | null, on: SocialTarget): SocialItem {
  return { act, text, on, mentions: [], pictures: [], link: null, deleted: false };
}

function commentOf(content: JsonObject): SocialItem {
  const map = isObject(content.string_map_data) ? content.string_map_data : {};
  const owner = handle(mapped(map, "Media Owner"));
  return { act: "comment", text: words(mapped(map, "Comment")), on: owner === null ? null : { author: owner, what: "post" }, mentions: [], pictures: [], link: null, deleted: false };
}

function caption(content: JsonObject): string | null {
  const labelledCaption = labelled(content, "Caption");
  if (labelledCaption !== null) return labelledCaption;
  const media = Array.isArray(content.media) ? content.media : [];
  for (const each of media) {
    const title = isObject(each) ? words(each.title) : null;
    if (title !== null) return title;
  }
  return words(content.title);
}

function targetOf(content: JsonObject, link: string | undefined): SocialTarget {
  const author = handle(username(content.label_values) ?? content.title);
  return {
    ...(author === null ? {} : { author }),
    ...(link === undefined ? {} : { link }),
    what: link !== undefined && STORY_LINK.test(link) ? "story" : "post",
  };
}

function stated(text: string | null): Pick<SocialTarget, "text"> {
  return text === null ? {} : { text };
}

function picturesOf(content: JsonObject): SocialPicture[] {
  const out = new Map<string, SocialPicture>();
  for (const uri of uris(content)) {
    if (uri === "" || WEB_ADDRESS.test(uri)) continue;
    const name = uri.slice(uri.lastIndexOf("/") + 1);
    const type = mediaTypeOf(uri);
    if (name === "" || out.has(name) || !/^(?:image|video)\//u.test(type)) continue;
    out.set(name, { name, video: type.startsWith("video/") });
  }
  return [...out.values()];
}

function mentionsIn(text: string | null): string[] {
  if (text === null) return [];
  return [...new Set([...text.matchAll(MENTION)].flatMap((match) => {
    const name = match[1]!.replace(/\.+$/u, "");
    return name === "" ? [] : [name];
  }))];
}

function labelled(content: JsonObject, label: string): string | null {
  const values = Array.isArray(content.label_values) ? content.label_values : [];
  for (const entry of values) if (isObject(entry) && entry.label === label) return words(entry.value);
  return null;
}

function username(value: Json | undefined): Json | undefined {
  if (Array.isArray(value)) {
    for (const each of value) {
      const found = username(each);
      if (found !== undefined) return found;
    }
  } else if (isObject(value)) {
    if (value.label === "Username" && typeof value.value === "string") return value.value;
    for (const member of Object.values(value)) {
      const found = username(member);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function mapped(map: JsonObject, label: string): Json | undefined {
  const entry = map[label];
  return isObject(entry) ? entry.value : undefined;
}

function handle(value: Json | undefined): string | null {
  const spelled = words(value)?.replace(/^@/u, "") ?? null;
  return spelled === null || spelled === "" || /\s/u.test(spelled) ? null : spelled;
}

function words(value: Json | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
