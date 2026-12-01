import { isObject, type Adapters, type InputRecord, type Json, type JsonObject, type MessageFact, type MessageImages } from "@lifestreamprotocol/connect/sdk";
import { MESSAGES, MSG } from "./reader.js";

type Part = MessageFact["parts"][number];

interface Media {
  hash: string;
  media_type: string;
  file: string;
}

const DIGITS = /^\d+$/u;
const ONE_TO_ONE = /^(\d+)-(\d+)$/u;
const BLOB_REF = /^sha256:[0-9a-f]{64}$/u;
const SHORT_LINK = /https:\/\/t\.co\/[A-Za-z0-9]+/gu;
const TRAILING_SHORT_LINK = /\s*https:\/\/t\.co\/[A-Za-z0-9]+\s*$/u;
const MEDIA_LINK = /^https?:\/\/(?:www\.)?(?:twitter|x)\.com\/messages\/media\//u;
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", mp4: "video/mp4", mov: "video/quicktime",
};

export const xMessages: NonNullable<Adapters["messages"]> = {
  version: "1",
  kinds: [MSG],
  owner: "account",
  asks: ["caption"],
  message: (record) => messageOf(record),
  images: (record) => imagesOf(record),
  group: isGroup,
  members: (chat) => isGroup(chat) ? [] : [{ id: chat, kind: "network" }],
  unknown: (id) => `X user …${id.slice(-5)}`,
  self: (account) => DIGITS.test(account) ? account : null,
};

function isGroup(chat: string): boolean {
  return chat.startsWith("g");
}

interface Read {
  chat: string;
  id: string;
  sender: string;
  message: JsonObject;
  media: Media[];
}

function read({ source, version }: InputRecord): Read | null {
  const content = version.content;
  if (version.kind !== MSG || !isObject(content) || content.type !== "x.msg" || typeof content.conversationId !== "string") return null;
  const stated = MESSAGES.find((member) => isObject(content[member]));
  const message = stated === undefined ? undefined : content[stated];
  if (!isObject(message)) return null;
  const id = text(message.id);
  const sender = text(message.senderId);
  const chat = chatOf(content.conversationId, source.account);
  if (id === null || !DIGITS.test(id) || sender === null || !DIGITS.test(sender) || chat === null) return null;
  return { chat, id, sender, message, media: mediaOf(content.blobs) };
}

function chatOf(conversation: string, account: string): string | null {
  if (DIGITS.test(conversation)) return `g${conversation}`;
  const pair = ONE_TO_ONE.exec(conversation);
  if (pair === null) return null;
  if (pair[1] === account) return pair[2]!;
  return pair[2] === account ? pair[1]! : null;
}

function messageOf(record: InputRecord): MessageFact | null {
  const stated = read(record);
  if (stated === null) return null;
  const { chat, id, sender, message, media } = stated;
  const parts = partsOf(id, message, media);
  return {
    chat,
    from: sender === record.source.account ? { id: "me", kind: "me" } : { id: sender, kind: "network" },
    text: wordsOf(message, parts.length > 0),
    parts,
    forwarded: false,
    edited: Array.isArray(message.editHistory) && message.editHistory.length > 0,
    withdrawn: false,
    reply_to: null,
  };
}

function imagesOf(record: InputRecord): MessageImages | null {
  const stated = read(record);
  if (stated === null) return null;
  const blobs = stated.media.filter((each) => each.media_type.startsWith("image/")).map((each) => each.hash);
  if (blobs.length === 0) return null;
  const sent = stated.sender === record.source.account || isGroup(stated.chat);
  return { blobs, sender: sent ? null : { kind: "network", value: stated.sender } };
}

function mediaOf(blobs: Json | undefined): Media[] {
  if (!Array.isArray(blobs)) return [];
  return blobs.flatMap((blob) => {
    if (!isObject(blob)) return [];
    const hash = text(blob.hash);
    const media_type = text(blob.media_type);
    const file = text(blob.file);
    return hash === null || !BLOB_REF.test(hash) || media_type === null || file === null ? [] : [{ hash, media_type, file }];
  });
}

function partsOf(id: string, message: JsonObject, media: readonly Media[]): Part[] {
  const urls = Array.isArray(message.mediaUrls) ? message.mediaUrls.flatMap((url) => text(url) ?? []) : [];
  const held = new Map(media.map((each) => [each.file, each]));
  const parts: Part[] = [];
  for (const url of urls) {
    const base = baseName(url);
    const file = base === null ? undefined : held.get(`${id}-${base}`);
    if (file !== undefined) held.delete(file.file);
    parts.push(partOf(file ?? null, base));
  }
  for (const rest of held.values()) parts.push(partOf(rest, null));
  return parts;
}

function partOf(media: Media | null, base: string | null): Part {
  const media_type = media?.media_type ?? (base === null ? undefined : EXTENSION_TYPES[extension(base)]);
  const what = media_type?.startsWith("image/") === true ? "photo" : media_type?.startsWith("video/") === true ? "video" : `attachment (${media_type ?? "unknown"})`;
  if (media === null) return { what };
  return { what, blob: media.hash, media_type: media.media_type, ...(what === "photo" ? { ask: "caption" as const } : {}) };
}

function wordsOf(message: JsonObject, carriesMedia: boolean): string | null {
  let words = typeof message.text === "string" ? message.text : "";
  const listed = new Map<string, string | null>();
  for (const each of Array.isArray(message.urls) ? message.urls : []) {
    if (!isObject(each)) continue;
    const url = text(each.url);
    const expanded = text(each.expanded);
    if (url !== null) listed.set(url, expanded === null || MEDIA_LINK.test(expanded) ? null : expanded);
  }
  if (carriesMedia) {
    const trailing = TRAILING_SHORT_LINK.exec(words)?.[0].trim();
    if (trailing !== undefined && !listed.has(trailing)) listed.set(trailing, null);
  }
  words = words.replace(SHORT_LINK, (url) => listed.has(url) ? listed.get(url) ?? "" : url);
  const plain = words.replace(/[ \t]{2,}/gu, " ").replace(/[ \t]+$/gmu, "").trim();
  return plain === "" ? null : plain;
}

function baseName(url: string): string | null {
  const path = url.split(/[?#]/u)[0]!;
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base === "" ? null : base;
}

function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function text(value: Json | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}
