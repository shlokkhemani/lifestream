import { describe, expect, it } from "vitest";
import { instantIn, type JsonObject } from "@lifestreamprotocol/core";
import type { V2HandleEntry, V2HandleMeta } from "@lifestreamprotocol/model";
import { makeRef, personRef, readRef } from "../refs.js";
import { Refusal, RETRY_SOON_S } from "../refusal.js";
import { citation as citationShape, type Citation } from "../search-contract.js";
import {
  ALL_CITED_BLOCK_RE,
  citedHandlesIn,
  resolveV2Citations,
  V2_CITED_HANDLE_RE,
} from "./citations.js";
import { encodeGroupRowRef } from "./handles.js";

function entry(handle: string, target_key: string, meta: V2HandleMeta): V2HandleEntry {
  return {
    scope: "chat:c1",
    handle,
    prefix: handle[0] as V2HandleEntry["prefix"],
    target_key,
    meta,
    created_ms: 1_760_000_000_000,
  };
}

describe("v2 citation regexes and handle extraction", () => {
  it("matches valid v2 handles and mixed v1/v2 citation blocks in order", () => {
    for (const valid of ["p0", "g0", "p1", "c12", "l3", "i18", "w5", "g99"]) {
      expect(V2_CITED_HANDLE_RE.test(valid), valid).toBe(true);
    }
    for (const invalid of ["r1", "i0", "w0", "c0", "l0", "p01", "g00", "x1", ""]) {
      expect(V2_CITED_HANDLE_RE.test(invalid), invalid).toBe(false);
    }

    const text = "See [i12, w5], then [r1, g0], also [p0, c2, l1], ignore [i0] and [[Person 1]], repeat [w5, i12].";
    expect([...text.matchAll(ALL_CITED_BLOCK_RE)].map((m) => m[1])).toEqual([
      "i12, w5",
      "r1, g0",
      "p0, c2, l1",
      "w5, i12",
    ]);
    expect(citedHandlesIn(text)).toEqual(["i12", "w5", "r1", "g0", "p0", "c2", "l1"]);
  });
});

describe("resolveV2Citations", () => {
  it("resolves all six v2 handle kinds into valid Citation descriptors", async () => {
    const atMs = Date.UTC(2026, 10, 18, 8, 32);
    const record = { source: "whatsapp:15550000001:iphone-0001", kind: "msg", key: "m-42" };
    const recordRef = makeRef("record", record);
    const groupRowRef = encodeGroupRowRef({ collection: "payments", n: 42 });

    const entries: V2HandleEntry[] = [
      entry("i1", "rec:whatsapp:m-42", {
        kind: "item",
        title: "Flight confirmation 6E-402",
        family: "messages",
        record,
        day: "2026-11-18",
        at_ms: atMs,
        chat_key: "whatsapp:alex-dm",
        opens: { page: "days", day: "2026-11-18" },
      }),
      entry("w1", "episode:ep-1", {
        kind: "episode",
        episode_id: "ep-1",
        machine: "macbook-pro-0001",
        day: "2026-11-18",
        app: "Arc",
        site: "example.com",
        title: "Flights BLR to DEL",
        start_ms: atMs - 300_000,
        end_ms: atMs,
        matched_at_ms: atMs - 60_000,
      }),
      entry("g0", `group:${groupRowRef}`, {
        kind: "group",
        title: "payments total (INR)",
        row_ref: groupRowRef,
        collection: "payments",
      }),
      entry("p1", "person:alex-rivera", {
        kind: "person",
        entity_id: "person:alex-rivera",
        title: "Alex Rivera",
      }),
      entry("c1", "thread:whatsapp:alex-dm", {
        kind: "thread",
        thread_key: "whatsapp:alex-dm",
        title: "Alex Rivera",
        family: "messages",
        source: "whatsapp",
        opens: { page: "days", day: "2026-11-18" },
      }),
      entry("l1", "place:office", {
        kind: "place",
        place_id: "place:office",
        title: "Office",
      }),
    ];

    const logs: JsonObject[] = [];
    const resolved = await resolveV2Citations(entries, {
      zone: "Asia/Kolkata",
      log: (line) => logs.push(line),
    });

    const expectedPersonRef = personRef({ id: "person:alex-rivera", handles: [] });
    const expectedPlaceRef = makeRef("place", { id: "office" });
    expect(resolved.refs).toEqual([
      { handle: "i1", ref: recordRef },
      { handle: "w1", ref: resolved.citations.w1!.ref },
      { handle: "g0", ref: groupRowRef },
      { handle: "p1", ref: expectedPersonRef },
      { handle: "c1", ref: makeRef("chat", { key: "whatsapp:alex-dm" }) },
      { handle: "l1", ref: expectedPlaceRef },
    ]);

    for (const cited of Object.values(resolved.citations)) {
      expect(() => citationShape.parse(cited)).not.toThrow();
      if (!cited.ref.startsWith("row.")) {
        expect(() => readRef(cited.ref), cited.ref).not.toThrow();
      }
    }

    expect(resolved.citations.i1).toEqual({
      ref: recordRef,
      kind: "message",
      day: "2026-11-18",
      at: instantIn(atMs, "Asia/Kolkata"),
      title: "Flight confirmation 6E-402",
      chat: makeRef("chat", { key: "whatsapp:alex-dm" }),
      opens: { page: "days", day: "2026-11-18", focus: "rec:whatsapp:15550000001:iphone-0001 msg m-42" },
    });
    expect(resolved.citations.w1).toMatchObject({
      kind: "window",
      day: "2026-11-18",
      app: "Arc",
      title: "Flights BLR to DEL",
      at: instantIn(atMs - 60_000, "Asia/Kolkata"),
      opens: { page: "days", day: "2026-11-18" },
    });
    expect(resolved.citations.g0).toEqual({
      ref: groupRowRef,
      kind: "row",
      asked: "payments total (INR)",
      n: 42,
      opens: { page: "read" },
    });
    expect(resolved.citations.p1).toEqual({
      ref: expectedPersonRef,
      kind: "person",
      name: "Alex Rivera",
      opens: { page: "people", id: "person:alex-rivera" },
    });
    expect(resolved.citations.c1).toEqual({
      ref: makeRef("chat", { key: "whatsapp:alex-dm" }),
      kind: "chat",
      name: "Alex Rivera",
      opens: { page: "days", day: "2026-11-18" },
    });
    expect(resolved.citations.l1).toEqual({
      ref: expectedPlaceRef,
      kind: "place",
      name: "Office",
      opens: { page: "places", id: "office" },
    });
    expect(logs).toEqual([]);
  });

  it("enriches record-backed items via describe (preserving voice & photo fields) and falls back cleanly on gone or refusal", async () => {
    const atMs = Date.UTC(2026, 10, 18, 9, 15);
    const voiceRec = { source: "whatsapp:15550000001:iphone-0001", kind: "msg", key: "v-1" };
    const photoRec = { source: "apple-photos:local:iphone-0001", kind: "photo", key: "ph-1" };
    const goneRec = { source: "notes:local:mac-0001", kind: "note", key: "n-gone" };
    const voiceRef = makeRef("record", voiceRec);
    const photoRef = makeRef("record", photoRec);
    const goneRef = makeRef("record", goneRec);

    const entries: V2HandleEntry[] = [
      entry("i1", "rec:v-1", {
        kind: "item",
        title: "Voice memo from Alex",
        family: "messages",
        record: voiceRec,
        day: "2026-11-18",
        at_ms: atMs,
      }),
      entry("i2", "rec:ph-1", {
        kind: "item",
        title: "Whiteboard sketch",
        family: "photos",
        record: photoRec,
        image_blob: `sha256:${"a".repeat(64)}`,
        day: "2026-11-18",
        at_ms: atMs,
      }),
      entry("i3", "rec:n-gone", {
        kind: "item",
        title: "Fallback Note",
        family: "notes",
        record: goneRec,
        day: "2026-11-18",
        at_ms: atMs,
      }),
    ];

    const voiceCitation: Citation = {
      ref: voiceRef,
      kind: "message",
      day: "2026-11-18",
      at: instantIn(atMs, "UTC"),
      title: "Voice memo from Alex",
      chat: makeRef("chat", { key: "whatsapp:alex-dm" }),
      chat_title: "Alex Rivera",
      opens: { page: "days", day: "2026-11-18", focus: `rec:${voiceRec.source} ${voiceRec.kind} ${voiceRec.key}` },
      voice: { audio: "b".repeat(64), record: voiceRef, seconds: 45, from_s: 12, from: "Alex Rivera" },
    };
    const photoCitation: Citation = {
      ref: photoRef,
      kind: "photo",
      image: "a".repeat(64),
      day: "2026-11-18",
      at: instantIn(atMs, "UTC"),
      title: "Whiteboard sketch",
      opens: { page: "days", day: "2026-11-18" },
    };

    const asked: string[][] = [];
    const resolved = await resolveV2Citations(entries, {
      zone: "UTC",
      log: () => undefined,
      describe: async (refs) => {
        asked.push([...refs]);
        const described = refs.map((ref): Citation => {
          if (ref === voiceRef) return voiceCitation;
          if (ref === photoRef) return photoCitation;
          return { ref, kind: "gone", why: "erased" };
        });
        return { described };
      },
    });

    expect(asked).toEqual([[voiceRef, photoRef, goneRef]]);
    expect(resolved.citations.i1).toEqual(voiceCitation);
    expect(resolved.citations.i2).toEqual(photoCitation);
    expect(resolved.citations.i3).toEqual({
      ref: goneRef,
      kind: "record",
      day: "2026-11-18",
      at: instantIn(atMs, "UTC"),
      title: "Fallback Note",
      opens: { page: "days", day: "2026-11-18", focus: `rec:${goneRec.source} ${goneRec.kind} ${goneRec.key}` },
    });

    const logs: JsonObject[] = [];
    const onRefusal = await resolveV2Citations([entries[0]!], {
      zone: "UTC",
      log: (line) => logs.push(line),
      describe: async () => {
        throw new Refusal(503, "NOT_NOW", "index busy", RETRY_SOON_S);
      },
    });
    expect(logs).toEqual([{ event: "citations_unsaid", code: "NOT_NOW" }]);
    expect(onRefusal.citations.i1).toMatchObject({
      ref: voiceRef,
      kind: "message",
      day: "2026-11-18",
      title: "Voice memo from Alex",
    });

    const photoFallback = await resolveV2Citations([entries[1]!], {
      zone: "UTC",
      log: () => undefined,
    });
    expect(photoFallback.citations.i2).toEqual({
      ref: photoRef,
      kind: "photo",
      image: `sha256:${"a".repeat(64)}`,
      day: "2026-11-18",
      at: instantIn(atMs, "UTC"),
      title: "Whiteboard sketch",
      opens: { page: "days", day: "2026-11-18", focus: `rec:${photoRec.source} ${photoRec.kind} ${photoRec.key}` },
    });
  });

  it("describes callaudio segments via line ref for from_s seek and falls back to record ref on gone", async () => {
    const atMs = Date.UTC(2026, 10, 18, 11, 0);
    const callRec = { source: "mac-audio:local:mac-0001", kind: "call", key: "call-1" };
    const callRecordRef = makeRef("record", callRec);
    const seg1 = entry("i1", "item:callaudio\0seg-1", {
      kind: "item",
      title: "Weekly Sync",
      family: "callaudio",
      unit: "callaudio:call-1",
      record: callRec,
      item: "seg-1",
      day: "2026-11-18",
      at_ms: atMs,
    });
    const seg2 = entry("i2", "item:callaudio\0seg-2", {
      kind: "item",
      title: "Weekly Sync",
      family: "callaudio",
      unit: "callaudio:call-1",
      record: callRec,
      item: "seg-2",
      day: "2026-11-18",
      at_ms: atMs + 30_000,
    });

    const batches: string[][] = [];
    const resolved = await resolveV2Citations([seg1, seg2], {
      zone: "UTC",
      log: () => undefined,
      describe: async (refs) => {
        batches.push([...refs]);
        return {
          described: refs.map((ref): Citation => {
            const parsed = readRef(ref);
            if (parsed.kind === "line" && parsed.parts.item === "seg-1") {
              return {
                ref,
                kind: "line",
                day: "2026-11-18",
                title: "Weekly Sync",
                opens: { page: "days", day: "2026-11-18" },
                voice: { audio: `sha256:${"c".repeat(64)}`, record: callRecordRef, seconds: 120, from_s: 45, from: "Alex" },
              };
            }
            if (parsed.kind === "line") {
              return { ref, kind: "gone", why: "segment not in index" };
            }
            return {
              ref,
              kind: "record",
              day: "2026-11-18",
              title: "Weekly Sync",
              opens: { page: "days", day: "2026-11-18" },
              voice: { audio: `sha256:${"c".repeat(64)}`, record: callRecordRef, seconds: 120 },
            };
          }),
        };
      },
    });

    expect(batches).toHaveLength(2);
    expect(batches[0]!.every((r) => readRef(r).kind === "line")).toBe(true);
    expect(batches[1]).toEqual([callRecordRef]);
    expect(resolved.citations.i1).toMatchObject({
      kind: "line",
      voice: { from_s: 45, seconds: 120 },
    });
    expect(resolved.citations.i2).toMatchObject({
      ref: callRecordRef,
      kind: "record",
      voice: { seconds: 120 },
    });
  });
});
