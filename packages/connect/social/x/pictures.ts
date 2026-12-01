import { isObject, type Json, type JsonObject } from "@lifestreamprotocol/connect/sdk";

export const REPOST = /^RT @([A-Za-z0-9_]+): ?/u;

export interface PostPicture {
  name: string;
  video: boolean;
  uri: string;
}

export function postPictures(tweet: JsonObject): PostPicture[] {
  const id = text(tweet.id_str);
  const entities = isObject(tweet.extended_entities) ? tweet.extended_entities : isObject(tweet.entities) ? tweet.entities : null;
  if (id === null || entities === null || !Array.isArray(entities.media) || REPOST.test(text(tweet.full_text) ?? "")) return [];
  const names = new Set<string>();
  const pictures: PostPicture[] = [];
  for (const media of entities.media) {
    if (!isObject(media)) continue;
    const video = media.type === "video" || media.type === "animated_gif";
    const uri = video ? bestVariant(media) : text(media.media_url_https) ?? text(media.media_url);
    const base = uri === null ? null : baseName(uri);
    if (uri === null || base === null) continue;
    const name = `${id}-${base}`;
    if (names.has(name)) continue;
    names.add(name);
    pictures.push({ name, video, uri });
  }
  return pictures;
}

function bestVariant(media: JsonObject): string | null {
  const variants = isObject(media.video_info) && Array.isArray(media.video_info.variants) ? media.video_info.variants : [];
  let best: { url: string; bitrate: number } | null = null;
  for (const variant of variants) {
    if (!isObject(variant) || variant.content_type !== "video/mp4") continue;
    const url = text(variant.url);
    const bitrate = Number(variant.bitrate ?? 0);
    if (url !== null && (best === null || (Number.isFinite(bitrate) ? bitrate : 0) > best.bitrate)) best = { url, bitrate: Number.isFinite(bitrate) ? bitrate : 0 };
  }
  return best?.url ?? null;
}

function baseName(url: string): string | null {
  const path = url.split(/[?#]/u)[0]!;
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base === "" ? null : base;
}

function text(value: Json | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
