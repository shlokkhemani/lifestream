import { describe, expect, it, onTestFinished } from "vitest";
import { canonical, type ExtractRow, type ReaderOutput, type RecordRef } from "@lifestreamprotocol/core";
import { buildLabels, photosFamily, socialFamily, type Family } from "@lifestreamprotocol/families";
import { RELEASE_FED } from "./test/fed.js";
import { context, openTestHome, removeDir, sha256, T0, tempDir, writeFolder, type TestHome } from "./test/ops-support.js";
import { INTENT_META, resumeErasure, standingIntent } from "./verbs/erase.js";

const INSTAGRAM = "instagram:person.a:export";
const FACES = "faces:local:macbook-pro-0001";
const DAY = "2026-09-01";
const UNIT = `${INSTAGRAM}/${DAY}`;
const POSTED = ["media/posts/202609/10000000000000101_n.jpg", "media/posts/202609/10000000000000102_n.jpg", "media/posts/202609/10000000000000103_n.jpg"];
const POST: RecordRef = { source: INSTAGRAM, kind: "post", key: "10000000000000101_n.jpg" };
const FACE_KINDS = ["image", "scan", "faces", "model-image"];
const baseName = (uri: string) => uri.slice(uri.lastIndexOf("/") + 1);
const bytesOf = (uri: string) => Buffer.from(`a synthetic posted picture ${uri}`);
const hexOf = (uri: string) => sha256(bytesOf(uri));

function rows(): ReaderOutput[] {
  const time = { start_ms: T0, precision: "s" as const };
  return [
    {
      kind: "post", key: POST.key, time,
      content: {
        type: "instagram.post", timestamp: T0 / 1000, media: [],
        label_values: [{ label: "Caption", value: "Sunday market haul" }, { label: "Media", media: POSTED.map((uri) => ({ uri, creation_timestamp: T0 / 1000, title: "" })) }],
      },
    },
    ...POSTED.flatMap((uri): ReaderOutput[] => {
      const hash = `sha256:${hexOf(uri)}`;
      return [
        { kind: "img", key: baseName(uri), content: { type: "instagram.img", uri }, time },
        {
          kind: "img-file", key: baseName(uri), blobs: [hash], media: { [hash]: "image/jpeg" },
          content: { type: "instagram.img-file", file: uri, blobs: [{ hash, bytes: bytesOf(uri).length, media_type: "image/jpeg", role: "attachment", file: uri }] },
        },
      ];
    }),
  ];
}

function landed(home: TestHome, source: string, list: readonly ReaderOutput[]): void {
  home.db.commit((tx) => {
    if (tx.tables.sources.get(source) === undefined) tx.tables.sources.add({ id: source, vendor: "synthetic", connector: "synthetic", added_ms: T0 });
    const run = tx.tables.runs.start({ kind: "import", subject: source, started_ms: T0 });
    tx.records.land(run, { id: `${source}/d1`, source, stated_ms: T0 }, list, Object.fromEntries(list.map((row) => [row.kind, () => []])), { has: () => true });
    tx.tables.runs.end(run, { ended_ms: T0, outcome: "ok" });
  });
}

function posted(): { home: TestHome; families: Family[]; social: Family } {
  const root = tempDir("erasure-posted");
  onTestFinished(() => removeDir(root));
  writeFolder(root);
  const home = openTestHome(root);
  onTestFinished(() => home.close());
  for (const uri of POSTED) home.blobs.put(bytesOf(uri));
  landed(home, INSTAGRAM, rows());
  landed(home, FACES, POSTED.flatMap((uri) => FACE_KINDS.map((kind) => ({ kind, key: hexOf(uri), content: { synthetic: kind } }))));
  const social = socialFamily(RELEASE_FED.social);
  const families = [social, photosFamily({ faces: true })(RELEASE_FED.photos)];
  home.db.commit((tx) => {
    for (const uri of POSTED) {
      tx.derived.enrichments.put({
        family: "photos", item: `photo:${hexOf(uri)}`, prompt: "photo-caption", input_hash: `sha256:${hexOf(uri)}`, reply_key: null, reused_from: null,
        content: { text: "a synthetic caption" }, state: "done",
      });
    }
  });
  const day = postLine(home, social);
  home.db.commit((tx) => tx.derived.extracts.put(day.row));
  expect(day.line).toBe("Posted: \"Sunday market haul\" (3 photos)");
  return { home, families, social };
}

function postLine(home: TestHome, social: Family): { row: ExtractRow; line: string | undefined } {
  const view = home.db.view();
  try {
    const built = social.extract(UNIT, view, home.blobs)!;
    const row: ExtractRow = { family: social.name, unit: UNIT, code: social.code, seq: view.through, days: [], ...built };
    row.days = social.days(row, { zone: "UTC", day_start_hour: 4 });
    const sources = new Map(view.sources().map((source) => [source.id, source]));
    const projected = social.day({ day: DAY, settings: { zone: "UTC", day_start_hour: 4 }, extracts: [row], enrichments: new Map(), labels: buildLabels({ people: [], places: [] }), sources, device: () => "" });
    return { row, line: projected.lines.find((line) => line.record?.kind === "post")?.text };
  } finally {
    view.close();
  }
}

async function erased(home: TestHome, families: Family[], family: string, thing: string) {
  const ctx = context(home, { families });
  onTestFinished(() => ctx.close());
  home.db.commit((tx) => tx.tables.meta.set(INTENT_META, canonical({ family, thing, reason: null, purge: false, deliveries: [], at_ms: T0 })));
  return await resumeErasure(ctx, standingIntent(ctx)!);
}

function left(home: TestHome) {
  const captions = home.db.commit((tx) => tx.derived.enrichments.list("photos")).map((row) => row.item).sort();
  const view = home.db.view();
  try {
    const keys = (source: string, kind: string) => [...view.heads(source, kind)].map((head) => head.key).sort();
    return {
      post: keys(INSTAGRAM, "post"), img: keys(INSTAGRAM, "img"), files: keys(INSTAGRAM, "img-file"),
      faces: FACE_KINDS.flatMap((kind) => keys(FACES, kind)).length, captions,
      blobs: POSTED.filter((uri) => home.blobs.has(`sha256:${hexOf(uri)}`)).map(baseName),
      social: view.extract("social", UNIT) !== undefined,
    };
  } finally {
    view.close();
  }
}

describe("an erasure of a post with posted photos, or of one posted photo", () => {
  it("erasing a post leaves one of its photos' records, captions, faces records or bytes", async () => {
    const { home, families } = posted();
    expect(await erased(home, families, "social", `${POST.source}/${POST.kind}/${POST.key}`)).toMatchObject({ applied: true, days: [DAY] });
    expect(left(home)).toEqual({ post: [], img: [], files: [], faces: 0, captions: [], blobs: [], social: false });
  });

  it("erasing a posted photo leaves its bytes or faces records, or the post's day line still counts it", async () => {
    const { home, families, social } = posted();
    const [gone, ...kept] = POSTED;
    expect(await erased(home, families, "photos", `photo:${hexOf(gone!)}`)).toMatchObject({ applied: true, days: [DAY] });
    const after = left(home);
    expect(after).toEqual({
      post: [POST.key], img: kept.map(baseName), files: kept.map(baseName), faces: kept.length * FACE_KINDS.length,
      captions: kept.map((uri) => `photo:${hexOf(uri)}`).sort(), blobs: kept.map(baseName), social: false,
    });
    expect(postLine(home, social).line).toBe("Posted: \"Sunday market haul\" (2 photos)");
  });
});
