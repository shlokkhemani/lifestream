import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { InputRecord, Json, JsonObject } from "@lifestreamprotocol/connect/sdk";
import { xMessages } from "./adapter-messages.js";
import { ACCOUNT, archiveMembers, MEDIA, MEDIA_FILES, OTHER, SOURCE } from "./test/fixtures.js";

const source = { id: SOURCE, connector: "x", product: "x", account: ACCOUNT, copy: "export" };
const HELD: Readonly<Record<string, { bytes: Buffer; media_type: string }>> = {
  [MEDIA_FILES.dm]: { bytes: MEDIA.dm, media_type: "image/jpeg" },
  [MEDIA_FILES.group]: { bytes: MEDIA.group, media_type: "video/mp4" },
};
const hashOf = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);

function messages(path: string): Map<string, InputRecord> {
  const text = archiveMembers("first")[path]!.toString("utf8");
  const out = new Map<string, InputRecord>();
  for (const element of JSON.parse(text.slice(text.indexOf("=") + 1)) as JsonObject[]) {
    const { conversationId, messages: stated } = element.dmConversation as { conversationId: string; messages: JsonObject[] };
    for (const each of stated) {
      const message = (each.messageCreate ?? each.welcomeMessageCreate) as JsonObject | undefined;
      if (message === undefined) continue;
      const id = message.id as string;
      const blobs = Object.entries(HELD).filter(([file]) => base(file).startsWith(`${id}-`))
        .map(([file, held]) => ({ hash: hashOf(held.bytes), bytes: held.bytes.length, media_type: held.media_type, role: "attachment", file: base(file) }));
      out.set(id, record(id, { type: "x.msg", conversationId, ...each, ...(blobs.length === 0 ? {} : { blobs }) }));
    }
  }
  return out;
}

function record(key: string, content: Json, kind = "msg"): InputRecord {
  return { source, version: { kind, key, content } };
}

const direct = messages("data/direct-messages.js");
const group = messages("data/direct-messages-group.js");

describe("X's messages adapter", () => {
  it("a one-to-one message of the archive is spelled by its conversation rather than its partner, keeps X's link to its photo, or loses the photo's blob", () => {
    expect(xMessages.message(direct.get("1900000000000000001")!)).toEqual({
      chat: OTHER, from: { id: "me", kind: "me" }, text: "synthetic message with a photo",
      parts: [{ what: "photo", blob: hashOf(MEDIA.dm), media_type: "image/jpeg", ask: "caption" }],
      forwarded: false, edited: false, withdrawn: false, reply_to: null,
    });
    expect(xMessages.message(direct.get("1900000000000000002")!)).toMatchObject({ chat: OTHER, from: { id: OTHER, kind: "network" }, text: "synthetic reply message", parts: [] });
    expect(xMessages.message(direct.get("1900000000000000003")!)).toMatchObject({ chat: OTHER, from: { id: OTHER, kind: "network" }, text: "synthetic welcome message https://example.com/welcome" });
  });

  it("a group message is spelled by a member, or its clip read as a photo", () => {
    expect(xMessages.message(group.get("1950000000000000011")!)).toEqual({
      chat: "g1950000000000000001", from: { id: OTHER, kind: "network" }, text: "synthetic group message with a clip",
      parts: [{ what: "video", blob: hashOf(MEDIA.group), media_type: "video/mp4" }],
      forwarded: false, edited: false, withdrawn: false, reply_to: null,
    });
    expect(xMessages.images!(group.get("1950000000000000011")!)).toBeNull();
  });

  it("the faces labeler is told the owner sent a photo they received, or is given a video", () => {
    expect(xMessages.images!(direct.get("1900000000000000001")!)).toEqual({ blobs: [hashOf(MEDIA.dm)], sender: null });
    const received = record("1900000000000000004", {
      type: "x.msg", conversationId: `${OTHER}-${ACCOUNT}`,
      messageCreate: { id: "1900000000000000004", senderId: OTHER, text: "", mediaUrls: ["https://ton.twitter.com/1.1/ton/data/dm/1900000000000000004/1/Photo.png"], createdAt: "2026-09-02T11:00:00.000Z" },
      blobs: [{ hash: hashOf(MEDIA.dm), bytes: MEDIA.dm.length, media_type: "image/png", role: "attachment", file: "1900000000000000004-Photo.png" }],
    });
    expect(xMessages.images!(received)).toEqual({ blobs: [hashOf(MEDIA.dm)], sender: { kind: "network", value: OTHER } });
    expect(xMessages.message(received)).toMatchObject({ chat: OTHER, text: null, parts: [{ what: "photo", blob: hashOf(MEDIA.dm), media_type: "image/png", ask: "caption" }] });
  });

  it("a link X lists keeps its short form, X's link to the message's media stays in its words, media the archive lacks invents a blob, or an edit goes unmarked", () => {
    const linked = record("1900000000000000005", {
      type: "x.msg", conversationId: `${ACCOUNT}-${OTHER}`,
      messageCreate: {
        id: "1900000000000000005", senderId: ACCOUNT, createdAt: "2026-09-02T12:00:00.000Z", editHistory: [{ text: "earlier" }],
        text: "see https://t.co/AAAAAAAAC1 and https://t.co/AAAAAAAAC2",
        urls: [{ url: "https://t.co/AAAAAAAAC1", expanded: "https://example.com/page" }, { url: "https://t.co/AAAAAAAAC2", expanded: "https://twitter.com/messages/media/1900000000000000005" }],
        mediaUrls: ["https://video.twimg.com/dm_video/1/vid/avc1/320x568/Clip.mp4?tag=1"],
      },
    });
    expect(xMessages.message(linked)).toMatchObject({ text: "see https://example.com/page and", parts: [{ what: "video" }], edited: true });
  });

  it("a conversation that is not the source's, a message with no sender, or a record of another kind reads as a message", () => {
    const stated = (conversationId: string, message: JsonObject) => record("1900000000000000009", { type: "x.msg", conversationId, messageCreate: { id: "1900000000000000009", createdAt: "2026-09-02T12:00:00.000Z", text: "hi", ...message } });
    expect(xMessages.message(stated(`${OTHER}-1000000000000000003`, { senderId: OTHER }))).toBeNull();
    expect(xMessages.message(stated(`${ACCOUNT}-${OTHER}`, {}))).toBeNull();
    expect(xMessages.message(record("1800000000000000001", { type: "x.post", tweet: { id_str: "1800000000000000001" } }, "post"))).toBeNull();
  });

  it("a chat's spelling reads otherwise than a group by its `g`, a one-to-one chat by its partner, an unnamed partner by the end of its id, and the account as the owner's id", () => {
    expect([xMessages.kinds, xMessages.owner]).toEqual([["msg"], "account"]);
    expect([xMessages.group("g1950000000000000001"), xMessages.group(OTHER)]).toEqual([true, false]);
    expect([xMessages.members("g1950000000000000001"), xMessages.members(OTHER)]).toEqual([[], [{ id: OTHER, kind: "network" }]]);
    expect(xMessages.unknown!(OTHER)).toBe("X user …00002");
    expect([xMessages.self!(ACCOUNT), xMessages.self!("person_a")]).toEqual([ACCOUNT, null]);
  });
});
