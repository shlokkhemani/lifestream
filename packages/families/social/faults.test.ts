import { describe, expect, it } from "vitest";
import type { InputRecord, SocialAdapter, SocialItem } from "@lifestreamprotocol/core";
import { AT_MS, recordOf, statedOf } from "../test/stated.js";
import { socialFaults } from "./faults.js";
import { SOCIAL_ACTS } from "./family.js";

const POST: SocialItem = {
  act: "post",
  text: "Synthetic caption",
  on: null,
  mentions: ["person.b", "person_c"],
  pictures: [{ name: "photo-0001.jpg", video: false }, { name: "clip-0001.mp4", video: true }],
  link: "https://social.example.com/p/0001",
  deleted: false,
};

const ADAPTER: SocialAdapter = {
  version: "1",
  kinds: ["item"],
  item: (record: InputRecord) => record.version.content as unknown as SocialItem,
};

const faultsOf = (changed: Record<string, unknown>): string[] => {
  const timed = recordOf("item-1", { start_ms: AT_MS });
  const record = { ...timed, version: { ...timed.version, content: { ...POST, ...changed } } } as unknown as InputRecord;
  return socialFaults(statedOf<SocialAdapter>(ADAPTER, "item", ADAPTER.item(record), record));
};

describe("socialFaults", () => {
  it("passes an item of every act that keeps every rule", () => {
    for (const act of SOCIAL_ACTS) expect(faultsOf({ act })).toEqual([]);
    expect(faultsOf({ act: "like", text: null, on: { author: "person.b", link: "https://social.example.com/p/0002", text: "Their words", what: "post" }, mentions: [], pictures: [] })).toEqual([]);
  });

  it("names each rule an item breaks", () => {
    expect(faultsOf({ act: "share" })).toEqual(["`act` is one of post, story, repost, reply, comment, like, bookmark: `share` is none"]);
    expect(faultsOf({ text: 4 })).toEqual(["`text` is words or null: `4` is neither"]);
    expect(faultsOf({ on: { author: "@person.b" } })).toEqual(["`on.author` is a handle as the network spells it, not empty, with no space and no leading `@`: `@person.b` is none"]);
    expect(faultsOf({ mentions: ["person b", ""] })).toEqual([
      "`mentions[0]` is a handle as the network spells it, not empty, with no space and no leading `@`: `person b` is none",
      "`mentions[1]` is a handle as the network spells it, not empty, with no space and no leading `@`: `` is none",
    ]);
    expect(faultsOf({ pictures: [{ name: "media/posts/photo-0001.jpg", video: false }, { name: "", video: false }] })).toEqual([
      "`pictures[0].name` is a file's base name, not empty and with no `/`: `media/posts/photo-0001.jpg` is none",
      "`pictures[1].name` is a file's base name, not empty and with no `/`: `` is none",
    ]);
  });

  it("reads no member but the item, and no item the adapter does not state", () => {
    expect(socialFaults(statedOf<SocialAdapter>(ADAPTER, "kinds", ["item"]))).toEqual([]);
    expect(socialFaults(statedOf<SocialAdapter>(ADAPTER, "item", null))).toEqual([]);
  });
});
