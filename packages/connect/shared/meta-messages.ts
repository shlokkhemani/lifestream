import { isObject, type InputRecord, type Json, type JsonObject, type MessageFact, type MessageImages, type MessageLabel, type MessagePart, type MessagesAdapter } from "@lifestreamprotocol/core";
import { mediaTypeOf, threadId } from "./meta-export.js";

const MSG = "msg";
const CHAT = "chat";
const PROFILE = "profile";
const THREAD_PARTY = "thread-";
const GROUP = "g";

interface Held {
  hash: string;
  media_type: string;
}

const PARTS: readonly { member: string; part: (held: Held | null, uri: string) => MessagePart }[] = [
  { member: "photos", part: (held) => file("photo", held, "caption") },
  { member: "videos", part: (held) => file("video", held) },
  { member: "gifs", part: (held) => file("GIF", held) },
  { member: "audio_files", part: (held, uri) => ({ ...file("voice note", held, "transcript"), ...(held === null ? {} : { format: extension(uri) }) }) },
];

export function metaMessages(title: string): MessagesAdapter {
  return {
    version: "1",
    kinds: [MSG],
    owner: "account",
    asks: ["caption", "transcript"],
    message: messageOf,
    senders: "name",
    images: imagesOf,
    group: isGroup,
    members: (chat) => isGroup(chat) ? [] : [{ id: `${THREAD_PARTY}${chat}`, kind: "network" }],
    chatShown: chatShownOf,
    unknown: (id) => id.startsWith(THREAD_PARTY) ? `${title} chat` : id,
    labels: { kinds: [CHAT, PROFILE] },
    label: labelOf,
    labelText: labelTextOf,
    self: (account) => account,
  };
}

function isGroup(chat: string): boolean {
  return chat.startsWith(GROUP);
}

function stated(record: InputRecord, kind: string): JsonObject | null {
  const { source, version } = record;
  const content = version.content;
  return version.kind === kind && isObject(content) && content.type === `${source.product}.${kind}` ? content : null;
}

function threadOf(content: JsonObject): string | null {
  return typeof content.thread_path !== "string" || content.thread_path === "" ? null : threadId(content.thread_path);
}

function shownOf(chat: JsonObject): string | null {
  const thread = threadOf(chat);
  if (thread === null) return null;
  return namesOf(chat.participants).length === 2 ? thread : `${GROUP}${thread}`;
}

function chatShownOf(record: InputRecord): readonly [string, string] | null {
  const chat = stated(record, CHAT);
  const thread = chat === null ? null : threadOf(chat);
  return chat === null || thread === null ? null : [thread, shownOf(chat)!];
}

function namesOf(participants: Json | undefined): string[] {
  if (!Array.isArray(participants)) return [];
  return participants.flatMap((each) => isObject(each) && typeof each.name === "string" && each.name.trim() !== "" ? [each.name] : []);
}

function messageOf(record: InputRecord): MessageFact | null {
  const content = stated(record, MSG);
  if (content === null) return null;
  const chat = threadOf(content);
  const sender = content.sender_name;
  if (chat === null || typeof sender !== "string" || sender.trim() === "") return null;
  const parts = partsOf(content);
  const share = isObject(content.share) ? content.share : null;
  return {
    chat,
    from: { id: sender, kind: "name" },
    text: words(content.content) ?? (share === null ? null : words(share.share_text)),
    parts,
    forwarded: false,
    edited: false,
    withdrawn: content.is_unsent === true,
    reply_to: null,
  };
}

function imagesOf(record: InputRecord): MessageImages | null {
  const content = stated(record, MSG);
  if (content === null || threadOf(content) === null) return null;
  const blobs = partsOf(content).flatMap((part) => part.blob !== undefined && part.media_type?.startsWith("image/") === true ? [part.blob] : []);
  return blobs.length === 0 ? null : { blobs: [...new Set(blobs)], sender: null };
}

function partsOf(content: JsonObject): MessagePart[] {
  const held = heldOf(content.blobs);
  const parts: MessagePart[] = [];
  for (const { member, part } of PARTS) {
    const listed = content[member];
    if (!Array.isArray(listed)) continue;
    for (const each of listed) {
      const uri = isObject(each) && typeof each.uri === "string" ? each.uri : "";
      parts.push(part(held.get(uri) ?? null, uri));
    }
  }
  if (isObject(content.share)) {
    const link = words(content.share.link);
    parts.push({ what: link === null ? "shared post" : `shared post: ${link}` });
  }
  return parts;
}

function heldOf(blobs: Json | undefined): Map<string, Held> {
  const held = new Map<string, Held>();
  if (!Array.isArray(blobs)) return held;
  for (const blob of blobs) {
    if (isObject(blob) && typeof blob.file === "string" && typeof blob.hash === "string") {
      held.set(blob.file, { hash: blob.hash, media_type: typeof blob.media_type === "string" ? blob.media_type : mediaTypeOf(blob.file) });
    }
  }
  return held;
}

function file(what: string, held: Held | null, ask?: MessagePart["ask"]): MessagePart {
  if (held === null) return { what };
  return { what, blob: held.hash, media_type: held.media_type, ...(ask === undefined ? {} : { ask }) };
}

function labelOf(record: InputRecord): MessageLabel | null {
  const chat = stated(record, CHAT);
  if (chat !== null) {
    const spelled = shownOf(chat);
    const title = words(chat.title);
    if (spelled === null || title === null) return null;
    if (isGroup(spelled)) return { names: [[spelled, title]] };
    const owner = namesOf(chat.participants).map(sameName).filter((name) => name !== sameName(title));
    return { names: [[`${THREAD_PARTY}${spelled}`, title]], ...(owner.length === 1 ? { owner } : {}) };
  }
  const profile = stated(record, PROFILE);
  if (profile === null) return null;
  const owner = ownerNames(profile);
  return owner.length === 0 ? null : { names: [], owner };
}

function labelTextOf(record: InputRecord): { title: string | null; who: readonly string[] } | null {
  const said = labelOf(record);
  if (said === null) return null;
  const named = said.names[0];
  if (named === undefined) return { title: said.owner?.join(", ") ?? null, who: [] };
  return { title: named[1], who: isGroup(named[0]) ? [] : [named[0]] };
}

function ownerNames(profile: JsonObject): string[] {
  const users = Array.isArray(profile.profile_user) ? profile.profile_user : [];
  const names = users.flatMap((user) => {
    const map = isObject(user) && isObject(user.string_map_data) ? user.string_map_data : {};
    return ["Name", "Username"].flatMap((member) => {
      const entry = map[member];
      const value = isObject(entry) ? words(entry.value) : null;
      return value === null ? [] : [value];
    });
  });
  return [...new Set(names)];
}

function sameName(name: string): string {
  return name.normalize("NFC").trim();
}

function words(value: Json | undefined): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function extension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}
