import { describe, expect, it } from "vitest";
import type { AdapterSource, AdapterVersion, Instant, Json, PhotoHead, PhotoView, RecordRef } from "@lifestreamprotocol/core";
import { postedPhotos } from "./posted-photos.js";

const SOURCE: AdapterSource = { id: "x:1000000000000000001:export", connector: "x", product: "x", account: "1000000000000000001", copy: "export" };
const KEY = "1800000000000000001-AbCdEfGhIjKlMnO.jpg";
const HEX = "a".repeat(64);
const POSTED_AT = Date.parse("2026-09-01T08:00:00Z");

const picture = (uri = "https://pbs.twimg.com/media/AbCdEfGhIjKlMnO.jpg"): Json => ({ type: "x.img", uri });
const file = (media_type = "image/jpeg", hex = HEX): Json => ({
  type: "x.img-file", file: `tweets_media/${KEY}`, blobs: [{ hash: `sha256:${hex}`, bytes: 25, media_type, role: "attachment", file: KEY }],
});

interface Held {
  kind: string;
  key: string;
  content: Json | "gone";
  time?: Instant;
}

function viewOf(held: readonly Held[]): PhotoView {
  const versions = new Map<string, AdapterVersion>();
  const heads = held.map((each, index): PhotoHead => {
    const id = `v${index}`;
    if (each.content !== "gone") versions.set(id, { kind: each.kind, key: each.key, content: each.content, ...(each.time === undefined ? {} : { time: each.time }) });
    return { source: SOURCE.id, kind: each.kind, key: each.key, version: each.content === "gone" ? "gone" : id, start_ms: each.time?.start_ms ?? null };
  });
  const find = (ref: RecordRef) => heads.find((head) => head.source === ref.source && head.kind === ref.kind && head.key === ref.key);
  return {
    head: find,
    heads: (source, kind) => heads.filter((head) => head.source === source && head.kind === kind),
    keyedUnder: (source, kind, prefix) => heads.filter((head) => head.source === source && head.kind === kind && head.key.startsWith(prefix)),
    erasedUnder: () => false,
    version: (id) => versions.get(id)!,
  };
}

const posted: Held = { kind: "img", key: KEY, content: picture(), time: { start_ms: POSTED_AT, precision: "s" } };
const fetched: Held = { kind: "img-file", key: KEY, content: file() };

describe("posted photos: each of these is impossible", () => {
  it("a post's picture and its file make no photo, or another than when it was posted, in either order they arrive", () => {
    for (const order of [[posted, fetched], [fetched, posted]]) {
      expect(postedPhotos.copy(viewOf(order), SOURCE, KEY)).toEqual({
        id: KEY, records: [{ source: SOURCE.id, kind: "img", key: KEY }, { source: SOURCE.id, kind: "img-file", key: KEY }],
        at_ms: POSTED_AT, cloud: null, names: [KEY], video: false,
        originals: [{ sha256: HEX, media_type: "image/jpeg" }], renders: [], motion: { renders: [], originals: [] }, duration_ms: null,
        files: [HEX], resources: [{ type: "original", name: KEY, size: 25, files: [HEX], refused: false }],
        modified_ms: Number.MIN_SAFE_INTEGER, erased: false,
      });
    }
  });

  it("a picture with no file, a file no post states (a repost's), or either one gone makes a photo", () => {
    expect(postedPhotos.copy(viewOf([posted]), SOURCE, KEY)).toBeNull();
    expect(postedPhotos.copy(viewOf([fetched]), SOURCE, KEY)).toBeNull();
    expect(postedPhotos.copy(viewOf([{ ...posted, content: "gone" }, fetched]), SOURCE, KEY)).toBeNull();
    expect(postedPhotos.copy(viewOf([posted, { ...fetched, content: "gone" }]), SOURCE, KEY)).toBeNull();
    expect(postedPhotos.copy(viewOf([posted, { ...fetched, content: { type: "x.img-file", file: KEY } }]), SOURCE, KEY)).toBeNull();
  });

  it("a posted video is a still, shows an image, or the file's bytes are not what joins it to another route's copy", () => {
    const video = postedPhotos.copy(viewOf([posted, { ...fetched, content: file("video/mp4") }]), SOURCE, KEY)!;
    expect([video.video, video.originals]).toEqual([true, [{ sha256: HEX, media_type: "video/mp4" }]]);
    const view = viewOf([posted, fetched]);
    const asVersion = (held: Held): AdapterVersion => ({ kind: held.kind, key: held.key, content: held.content as Json, ...(held.time === undefined ? {} : { time: held.time }) });
    expect(postedPhotos.files(asVersion(fetched), KEY)).toEqual([HEX]);
    expect(postedPhotos.files(asVersion(posted), KEY)).toEqual([]);
    expect(postedPhotos.image(view, SOURCE, asVersion(fetched), KEY)).toBe(HEX);
    expect(postedPhotos.image(view, SOURCE, asVersion(posted), KEY)).toBe(HEX);
    expect(postedPhotos.image(viewOf([posted]), SOURCE, asVersion(posted), KEY)).toBeNull();
    expect(postedPhotos.image(view, SOURCE, asVersion({ ...fetched, content: file("video/mp4") }), KEY)).toBeNull();
  });

  it("a post places the person somewhere, its photo is timed by another record, or it ranks before a library, Takeout or the camera", () => {
    expect(postedPhotos.position({ kind: "img", key: KEY, content: picture() })).toEqual({ position: null });
    expect(postedPhotos.position({ kind: "img-file", key: KEY, content: file() })).toBeNull();
    expect(postedPhotos.placedBy({ kind: "img", key: KEY, content: picture() }, KEY)).toBeNull();
    expect(postedPhotos.rank(SOURCE)).toBe(4);
    expect([postedPhotos.library, postedPhotos.keyed]).toEqual([undefined, undefined]);
  });
});
