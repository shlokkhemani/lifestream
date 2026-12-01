import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { InputRecord, Json, JsonObject, ReaderOutput } from "@lifestreamprotocol/core";
import { deliver, openTestHome, readStoring } from "../test/drive.js";
import { instagram } from "../social/instagram/reader.js";
import { EXPORTED_AT, exportMembers, HANDLE, MEDIA, SOURCE, THREAD_B } from "../social/instagram/test/fixtures.js";
import { metaMessages } from "./meta-messages.js";

const source = { id: SOURCE, connector: "instagram", product: "instagram", account: HANDLE, copy: "export" };
const adapter = metaMessages("Instagram");
const sha = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const ONE = "1000000000000001";
const THREAD = "1000000000000002";
const GROUP = `g${THREAD}`;

async function rows(): Promise<ReaderOutput[]> {
  const home = openTestHome("meta-messages-");
  return readStoring(instagram, deliver(home, SOURCE, exportMembers(), { exported_at: EXPORTED_AT }), home.blobs);
}

function record(kind: string, key: string, content: Json): InputRecord {
  return { source, version: { kind, key, content } };
}

function of(row: ReaderOutput): InputRecord {
  return record(row.kind, row.key, row.content);
}

function stated(read: readonly ReaderOutput[], test: (content: JsonObject) => boolean): InputRecord {
  const found = read.filter((row) => row.kind === "msg" && test(row.content as JsonObject));
  expect(found).toHaveLength(1);
  return of(found[0]!);
}

const message = (fields: JsonObject): InputRecord => record("msg", "synthetic", {
  type: "instagram.msg", thread_path: `inbox/personb_${ONE}`, sender_name: "Person B", timestamp_ms: 1757500000000, ...fields,
});

describe("Meta's messages adapter over Instagram's export", () => {
  it("a sender is read as anyone but the name it states, a message spells its chat otherwise than by its thread's number, or a photo loses its blob", async () => {
    const read = await rows();
    expect(adapter.message(stated(read, (content) => typeof content.content === "string" && content.content.startsWith("Hello")))).toEqual({
      chat: ONE, from: { id: "Person B", kind: "name" }, text: "Hello ✨ see you at 6", parts: [],
      forwarded: false, edited: false, withdrawn: false, reply_to: null,
    });
    const photo = sha(MEDIA[`${THREAD_B}/photos/10000000000000010_n.jpg`]!);
    expect(adapter.message(stated(read, (content) => Array.isArray(content.photos)))).toEqual({
      chat: ONE, from: { id: "Pérson A", kind: "name" }, text: null, parts: [{ what: "photo", blob: photo, media_type: "image/jpeg", ask: "caption" }],
      forwarded: false, edited: false, withdrawn: false, reply_to: null,
    });
    expect(adapter.message(stated(read, (content) => typeof content.thread_path === "string" && content.thread_path.startsWith("message_requests/")))).toMatchObject({
      chat: THREAD, from: { id: "Person B", kind: "name" }, text: "Same words",
    });
    expect(adapter.message(stated(read, (content) => content.share !== undefined))).toMatchObject({ text: "An older message", parts: [{ what: "shared post: https://www.instagram.com/p/AAAAAAAAAA3/" }] });
    expect(adapter.images!(stated(read, (content) => Array.isArray(content.photos)))).toEqual({ blobs: [photo], sender: null });
    expect(adapter.images!(stated(read, (content) => typeof content.content === "string" && content.content.startsWith("Hello")))).toBeNull();
  });

  it("a chat names anything but its thread party or its group by its title, a one-to-one chat names the owner otherwise than as its participant besides the title, a chat is shown otherwise than by its participants, or the profile names the owner otherwise than by its name and handle", async () => {
    const read = await rows();
    const labels = Object.fromEntries(read.filter((row) => row.kind === "chat" || row.kind === "profile").map((row) => [`${row.kind} ${row.key}`, adapter.label!(of(row))]));
    expect(labels).toEqual({
      [`chat ${ONE}`]: { names: [[`thread-${ONE}`, "Person B"]], owner: ["Pérson A"] },
      [`chat ${THREAD}`]: { names: [[GROUP, "Person C"]] },
      [`profile ${HANDLE}`]: { names: [], owner: ["Pérson A", HANDLE] },
    });
    const shown = Object.fromEntries(read.filter((row) => ["msg", "chat", "profile"].includes(row.kind)).map((row) => [`${row.kind} ${row.key}`, adapter.chatShown!(of(row))]));
    expect(Object.entries(shown).filter(([, said]) => said !== null)).toEqual([[`chat ${ONE}`, [ONE, ONE]], [`chat ${THREAD}`, [THREAD, GROUP]]]);
    const named = (participants: JsonObject[], title = "Person B") => adapter.label!(record("chat", ONE, { type: "instagram.chat", thread_path: `inbox/personb_${ONE}`, title, participants }));
    expect(named([{ name: "Person B" }, { name: " Pe\u0301rson A " }])).toEqual({ names: [[`thread-${ONE}`, "Person B"]], owner: ["Pérson A"] });
    expect(named([{ name: "Person B Later" }, { name: "Pérson A" }])).toEqual({ names: [[`thread-${ONE}`, "Person B"]] });
    expect(named([{ name: "Same Name" }, { name: "Same Name" }], "Same Name")).toEqual({ names: [[`thread-${ONE}`, "Same Name"]] });
    const texts = Object.fromEntries(read.filter((row) => row.kind === "chat" || row.kind === "profile").map((row) => [`${row.kind} ${row.key}`, adapter.labelText!(of(row))]));
    expect(texts).toEqual({
      [`chat ${ONE}`]: { title: "Person B", who: [`thread-${ONE}`] },
      [`chat ${THREAD}`]: { title: "Person C", who: [] },
      [`profile ${HANDLE}`]: { title: `Pérson A, ${HANDLE}`, who: [] },
    });
    expect(read.filter((row) => !["msg", "chat", "profile"].includes(row.kind)).map((row) => [adapter.message(of(row)), adapter.label!(of(row))])).toEqual(
      read.filter((row) => !["msg", "chat", "profile"].includes(row.kind)).map(() => [null, null]),
    );
  });

  it("a voice note asks for no transcript, a video or GIF is a photo, a share's words are lost from a message with none, an unsent message reads as sent, or a file the delivery lacks invents a blob", () => {
    const voice = Buffer.from("synthetic voice");
    const clip = Buffer.from("synthetic clip");
    const held = (bytes: Buffer, file: string, media_type: string) => ({ hash: sha(bytes), bytes: bytes.length, media_type, role: "attachment", file });
    const audio = `your_instagram_activity/messages/inbox/personb_${ONE}/audio/10000000000000020_n.mp4`;
    const video = `your_instagram_activity/messages/inbox/personb_${ONE}/videos/10000000000000021_n.mp4`;
    expect(adapter.message(message({
      audio_files: [{ uri: audio }], videos: [{ uri: video }], gifs: [{ uri: "https://media.example.com/synthetic.gif" }], photos: [{ uri: "your_instagram_activity/messages/inbox/elsewhere/photos/1_n.jpg" }],
      blobs: [held(voice, audio, "video/mp4"), held(clip, video, "video/mp4")],
    }))!.parts).toEqual([
      { what: "photo" },
      { what: "video", blob: sha(clip), media_type: "video/mp4" },
      { what: "GIF" },
      { what: "voice note", blob: sha(voice), media_type: "video/mp4", ask: "transcript", format: "mp4" },
    ]);
    expect(adapter.message(message({ share: { link: "https://www.instagram.com/p/AAAAAAAAAA6/", share_text: "Their synthetic words" } }))).toMatchObject({
      text: "Their synthetic words", parts: [{ what: "shared post: https://www.instagram.com/p/AAAAAAAAAA6/" }],
    });
    expect(adapter.message(message({ content: "Taken back", is_unsent: true }))).toMatchObject({ withdrawn: true });
    expect(adapter.message(message({ sender_name: " " }))).toBeNull();
    expect(adapter.message(record("msg", "synthetic", { type: "facebook.msg", thread_path: "inbox/x_1", sender_name: "Person B", timestamp_ms: 1 }))).toBeNull();
  });

  it("a chat's spelling reads otherwise than a group by its `g`, a thread party as anything but `Instagram chat`, or the account as anything but the owner's handle", () => {
    expect([adapter.kinds, adapter.owner, adapter.asks, adapter.labels]).toEqual([["msg"], "account", ["caption", "transcript"], { kinds: ["chat", "profile"] }]);
    expect([adapter.group(GROUP), adapter.group(ONE)]).toEqual([true, false]);
    expect([adapter.members(GROUP), adapter.members(ONE)]).toEqual([[], [{ id: `thread-${ONE}`, kind: "network" }]]);
    expect([adapter.unknown!(`thread-${ONE}`), metaMessages("Facebook").unknown!(`thread-${ONE}`)]).toEqual(["Instagram chat", "Facebook chat"]);
    expect(adapter.self!(HANDLE)).toBe(HANDLE);
  });
});
