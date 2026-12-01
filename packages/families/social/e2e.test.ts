import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { handleId, type DaySettings, type Handle, type JsonObject, type PersonRecord, type ReaderOutput } from "@lifestreamprotocol/core";
import type { DayDocument } from "../days.js";
import { buildLabels } from "../shared/labels.js";
import type { RecordState } from "../shared/people.js";
import { blobName, TestHome } from "../test/drive.js";
import { FED } from "../test/fed.js";
import { pin } from "../test/pin.js";
import { photosFamily } from "../photos/family.js";
import { socialFamily, socialThing, type SocialDay } from "./family.js";

const X = FED.social.find((each) => each.product === "x")!;
const SOURCE = "x:1000000000000000001:export";
const SECOND = "x:1000000000000000009:export";
const SETTINGS: DaySettings = { zone: "America/New_York", day_start_hour: 4 };
const DAY = "2026-09-01";
const GOLDEN = new URL("./test/", import.meta.url);
const WRITE = process.env.LIFESTREAM_FIXTURES === "write" || process.env.LIFESTREAM_UPDATE_GOLDEN === "1";
const at = (hour: number, minute = 0) => Date.UTC(2026, 8, 1, hour + 4, minute);
const PHOTOS = ["1800000000000000001-SyntheticPhotoA1.jpg", "1800000000000000001-SyntheticPhotoA2.jpg"];

const person = (slug: string, name: string, handle: Handle): RecordState => {
  const record: PersonRecord = {
    slug, name, full_name: null, show: "name", entity: "person", relationship: null, hidden: false, me: false,
    anchor: handle, handles: [], excluded: [], dismissed: [], merged_into: null, also_called: [],
  };
  return { record, since: new Map([[handleId(handle), 1]]), me_since: null, merged_since: null };
};

const LABELS = buildLabels({ people: [person("person-b", "Person B", { kind: "network", value: "x:person_b" })], places: [] });
const INSTAGRAM = "instagram:person.a:export";
const INSTAGRAM_LABELS = buildLabels({ people: [person("person-b", "Person B", { kind: "network", value: "instagram:person.b" })], places: [] });
const seconds = (ms: number) => ms / 1000;

function photo(name: string, n: number): JsonObject {
  return {
    url: `https://t.co/SYNTHETIC${n}`, media_url_https: `https://pbs.twimg.com/media/${name}`, id_str: `180000000000000010${n}`, type: "photo",
    expanded_url: `https://x.com/person_a/status/1800000000000000001/photo/${n}`, display_url: `pic.x.com/SYNTHETIC${n}`,
  };
}

function post(id: string, time: number, full_text: string, more: JsonObject = {}): ReaderOutput {
  return {
    kind: "post", key: id,
    content: { type: "x.post", tweet: { id_str: id, id, created_at: "synthetic", full_text, entities: { hashtags: [], user_mentions: [], urls: [] }, ...more } },
    time: { start_ms: time, precision: "s" },
  };
}

function like(id: string, fullText: string): ReaderOutput {
  return { kind: "like", key: id, content: { type: "x.like", like: { tweetId: id, fullText, expandedUrl: `https://x.com/i/web/status/${id}` } } };
}

const POSTS: readonly ReaderOutput[] = [
  post("1800000000000000001", at(9, 14), "Sunday market haul https://t.co/SYNTHETIC1", {
    entities: { hashtags: [], user_mentions: [], urls: [], media: [photo("SyntheticPhotoA1.jpg", 1)] },
    extended_entities: { media: [photo("SyntheticPhotoA1.jpg", 1), photo("SyntheticPhotoA2.jpg", 2)] },
  }),
  post("1800000000000000002", at(10), "RT @person_c: Their synthetic words &amp; more", {
    entities: { hashtags: [], user_mentions: [{ screen_name: "person_c", name: "Person C", id_str: "1000000000000000003" }], urls: [] },
  }),
  post("1800000000000000003", at(11), "A short clip https://t.co/SYNTHETIC3 and https://t.co/LINK0001", {
    entities: { hashtags: [], user_mentions: [], urls: [{ url: "https://t.co/LINK0001", expanded_url: "https://example.com/clip-notes" }] },
    extended_entities: { media: [{
      url: "https://t.co/SYNTHETIC3", type: "video", media_url_https: "https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/SyntheticThumb03.jpg",
      video_info: { variants: [
        { bitrate: "256000", content_type: "video/mp4", url: "https://video.twimg.com/ext_tw_video/1/pu/vid/SyntheticLow.mp4?tag=12" },
        { bitrate: "832000", content_type: "video/mp4", url: "https://video.twimg.com/ext_tw_video/1/pu/vid/SyntheticHigh.mp4?tag=12" },
        { content_type: "application/x-mpegURL", url: "https://video.twimg.com/ext_tw_video/1/pu/pl/Synthetic.m3u8" },
      ] },
    }] },
  }),
  post("1800000000000000004", at(12), "Gone now", { deleted_at: "Sat Sep 05 07:00:00 +0000 2026" }),
  post("1800000000000000005", at(21, 30), "@person_b Agreed, see you Friday", {
    entities: { hashtags: [], user_mentions: [{ screen_name: "person_b", name: "Person B", id_str: "1000000000000000002" }], urls: [] },
    in_reply_to_status_id_str: "1700000000000000001", in_reply_to_screen_name: "person_b",
  }),
];

const LIKES: readonly ReaderOutput[] = [like("1600000000000000001", "A synthetic liked post about sourdough"), like("1600000000000000002", "Another synthetic liked post")];

const homes: TestHome[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) home.close();
});

function newHome(): TestHome {
  const home = new TestHome("families-social-", { families: [socialFamily([X])], settings: SETTINGS });
  homes.push(home);
  return home;
}

function golden(name: string, text: string): void {
  const path = new URL(name, GOLDEN);
  if (WRITE) writeFileSync(path, text);
  expect(existsSync(path), `${path.pathname} is missing: LIFESTREAM_FIXTURES=write writes it`).toBe(true);
  expect(text).toBe(readFileSync(path, "utf8"));
}

describe("social family over X's archive: what must be impossible", () => {
  it("a post, repost, reply or deleted post prints otherwise than its words at its time, a like reaches a day, or the day's facts miss one", () => {
    const home = newHome();
    const landed = home.deliver(SOURCE, at(23), [...POSTS, ...LIKES]);
    expect(landed.written).toEqual([`social ${SOURCE}/2026-09-01`, `social ${SOURCE}/2026-09-02`]);
    const items = home.extracts("social").flatMap((row) => (row.content as unknown as SocialDay).items.map((item) => item.key));
    expect(items).toEqual(POSTS.map((row) => row.key));
    const rendered = home.render(DAY, LABELS);
    const document = JSON.parse(rendered.json) as DayDocument;
    expect(document.atoms.map(({ text, local_start, record, pictures }) => ({ text, at: local_start, key: record?.key, pictures: pictures ?? 0 }))).toEqual([
      { text: "Posted: \"Sunday market haul\" (2 photos)", at: "09:14", key: "1800000000000000001", pictures: 2 },
      { text: "Reposted @person_c: \"Their synthetic words & more\"", at: "10:00", key: "1800000000000000002", pictures: 0 },
      { text: "Posted: \"A short clip and https://example.com/clip-notes\" (video)", at: "11:00", key: "1800000000000000003", pictures: 1 },
      { text: "Posted: \"Gone now\" (deleted since)", at: "12:00", key: "1800000000000000004", pictures: 0 },
      { text: "Replied to Person B: \"Agreed, see you Friday\"", at: "21:30", key: "1800000000000000005", pictures: 0 },
    ]);
    expect(document.facts.map((fact) => [fact.keys.act, fact.who.map((each) => each.handle)])).toEqual([
      ["post", []], ["repost", ["x:person_c"]], ["post", []], ["post", []], ["reply", ["x:person_b"]],
    ]);
    pin(home.families[0]!, { social: [X] }, home.extracts("social"));
    golden(`${DAY}.day.txt`, rendered.txt);
    home.artifact("day.json", document);
  });

  it("an X like lands in a unit or on a day, or search loses its words; a post reads otherwise than its words, people and link", () => {
    const home = newHome();
    expect(home.deliver(SOURCE, at(23), LIKES).written).toEqual([]);
    home.deliver(SOURCE, at(23), POSTS);
    const family = home.families[0]!;
    const texts = home.texts(family);
    expect(Object.fromEntries(texts.map(({ record, text }) => [record.slice(SOURCE.length + 1), text]))).toEqual({
      "like 1600000000000000001": { title: "Liked a post on X", text: "A synthetic liked post about sourdough", link: "https://x.com/i/web/status/1600000000000000001" },
      "like 1600000000000000002": { title: "Liked a post on X", text: "Another synthetic liked post", link: "https://x.com/i/web/status/1600000000000000002" },
      "post 1800000000000000001": { title: "Posted on X", text: "Sunday market haul", link: "https://x.com/i/web/status/1800000000000000001" },
      "post 1800000000000000002": { title: "Reposted @person_c on X", text: "Their synthetic words & more", who: ["x:person_c"] },
      "post 1800000000000000003": { title: "Posted on X", text: "A short clip and https://example.com/clip-notes", link: "https://x.com/i/web/status/1800000000000000003" },
      "post 1800000000000000004": { title: "Posted on X", text: "Gone now", link: "https://x.com/i/web/status/1800000000000000004" },
      "post 1800000000000000005": { title: "Replied on X", text: "Agreed, see you Friday", who: ["x:person_b"], link: "https://x.com/i/web/status/1800000000000000005" },
    });
    const read = home.read((view) => [...view.records(SOURCE, "post")].map(({ head, version }) => family.read!.of({ source: SOURCE, kind: "post", key: head.key }, version, home.blobs, view)));
    expect(read.at(-1)).toEqual({ title: "Replied on X", text: "Agreed, see you Friday", who: ["x:person_b"], link: "https://x.com/i/web/status/1800000000000000005" });
    expect(home.extracts("social").every((row) => (row.content as unknown as SocialDay).items.every((item) => item.kind === "post"))).toBe(true);
  });

  it("one post in two X sources prints twice or states two facts", () => {
    const home = newHome();
    home.deliver(SECOND, at(23), POSTS.slice(0, 1));
    home.deliver(SOURCE, at(23), POSTS.slice(0, 1));
    const document = JSON.parse(home.render(DAY, LABELS).json) as DayDocument;
    expect(document.atoms.map((atom) => atom.record)).toEqual([{ source: SOURCE, kind: "post", key: "1800000000000000001" }]);
    expect(document.facts.map((fact) => fact.from.record?.source)).toEqual([SOURCE]);
  });

  it("erasing a post leaves its photos, takes another post's, or misses its copy in another source", () => {
    const home = newHome();
    const pictures = (source: string, names: readonly string[]): ReaderOutput[] => names.flatMap((name) => [
      { kind: "img", key: name, content: { type: "x.img", uri: `data/tweets_media/${name}` }, time: { start_ms: at(9, 14), precision: "s" as const } },
      { kind: "img-file", key: name, content: { type: "x.img-file", file: name } },
    ]);
    home.deliver(SOURCE, at(23), [...POSTS, ...pictures(SOURCE, [...PHOTOS, "1800000000000000009-SyntheticOther.jpg"])]);
    home.deliver(SECOND, at(23), [POSTS[0]!, ...pictures(SECOND, PHOTOS.slice(0, 1))]);
    const family = home.families[0]!;
    const replicas = home.read((view) => family.replicas!(socialThing({ source: SOURCE, kind: "post", key: "1800000000000000001" }), view, LABELS));
    expect(replicas).toEqual({
      records: [
        ...[SOURCE].flatMap((source) => [
          ...PHOTOS.map((key) => ({ source, kind: "img", key })), ...PHOTOS.map((key) => ({ source, kind: "img-file", key })),
          { source, kind: "post", key: "1800000000000000001" },
        ]),
        { source: SECOND, kind: "img", key: PHOTOS[0] }, { source: SECOND, kind: "img-file", key: PHOTOS[0] },
        { source: SECOND, kind: "post", key: "1800000000000000001" },
      ],
      items: [],
      also: [...PHOTOS.map((key) => `photo:${SOURCE}/${key}`), `photo:${SECOND}/${PHOTOS[0]}`].map((thing) => ({ family: "photos", thing })),
    });
    const none = home.read((view) => [
      family.replicas!(socialThing({ source: SOURCE, kind: "post", key: "1800000000000000099" }), view, LABELS),
      family.replicas!("no thing", view, LABELS),
    ]);
    expect(none).toEqual([{ records: [], items: [] }, { records: [], items: [] }]);
  });
});

describe("social family over Instagram's export, its media in a second delivery: what must be impossible", () => {
  const posted = ["media/posts/202609/10000000000000101_n.jpg", "media/posts/202609/10000000000000102_n.jpg", "media/posts/202609/10000000000000103_n.jpg"];
  const story = "media/stories/202609/10000000000000104_n.jpg";
  const timed = (ms: number) => ({ time: { start_ms: ms, precision: "s" as const } });
  const owner = (username: string): JsonObject => ({ title: "Owner", dict: [{ dict: [{ label: "Name", value: "Synthetic Owner" }, { label: "Username", value: username }], title: "" }] });
  const like = (link: string, by: string, ms: number): ReaderOutput => ({
    kind: "like", key: link, ...timed(ms),
    content: { type: "instagram.like", timestamp: seconds(ms), media: [], label_values: [{ label: "URL", value: link, href: link }, { label: "Caption", value: `A synthetic caption by ${by}` }, owner(by)] },
  });
  const img = (uri: string, ms: number): ReaderOutput => ({ kind: "img", key: uri.slice(uri.lastIndexOf("/") + 1), content: { type: "instagram.img", uri }, ...timed(ms) });
  const file = (uri: string): ReaderOutput => {
    const hash = blobName(`synthetic picture ${uri}`);
    return {
      kind: "img-file", key: uri.slice(uri.lastIndexOf("/") + 1), blobs: [hash], media: { [hash]: "image/jpeg" },
      content: { type: "instagram.img-file", file: uri, blobs: [{ hash, bytes: 32, media_type: "image/jpeg", role: "attachment", file: uri }] },
    };
  };
  const JSON_PART: readonly ReaderOutput[] = [
    {
      kind: "post", key: "10000000000000101_n.jpg", ...timed(at(9, 14)),
      content: {
        type: "instagram.post", timestamp: seconds(at(9, 14)), media: [],
        label_values: [{ label: "Caption", value: "Sunday market haul" }, { label: "Media", media: posted.map((uri) => ({ uri, creation_timestamp: seconds(at(9, 14)), title: "" })) }],
      },
    },
    ...posted.map((uri) => img(uri, at(9, 14))),
    {
      kind: "comment", key: "sha256:0000000000000000000000000000000000000000000000000000000000000001", ...timed(at(11, 2)),
      content: { type: "instagram.comment", media_list_data: [{ uri: "" }], string_map_data: { Comment: { value: "So good" }, "Media Owner": { value: "person.b" }, Time: { timestamp: seconds(at(11, 2)) } } },
    },
    { kind: "story", key: "10000000000000104_n.jpg", ...timed(at(11, 40)), content: { type: "instagram.story", uri: story, creation_timestamp: seconds(at(11, 40)), title: "" } },
    img(story, at(11, 40)),
    {
      kind: "bookmark", key: "https://www.instagram.com/p/AAAAAAAAAB1/", ...timed(at(12)),
      content: { type: "instagram.bookmark", timestamp: seconds(at(12)), label_values: [{ label: "URL", value: "https://www.instagram.com/p/AAAAAAAAAB1/", href: "https://www.instagram.com/p/AAAAAAAAAB1/" }, owner("person.d")] },
    },
    ...[1, 2, 3, 4].map((n) => like(`https://www.instagram.com/p/AAAAAAAAAC${n}/`, n % 2 === 0 ? "person.b" : "person.c", at(20, n))),
    ...[5, 6].map((n) => like(`https://www.instagram.com/stories/person.b/300000000000000000${n}`, "person.b", at(20, n))),
  ];
  const MEDIA_PART = [...posted, story].map(file);

  it("a post's pictures join the day's photos before their files arrive, or not once they have; a comment, story or likes line prints otherwise than section 3.3's words; a saved post reaches the day", () => {
    const instagram = FED.social.find((each) => each.product === "instagram")!;
    const home = new TestHome("families-social-instagram-", { families: [socialFamily(FED.social), photosFamily({ faces: false })(FED.photos)], settings: SETTINGS });
    homes.push(home);
    expect(instagram.name).toBe("Instagram");
    home.deliver(INSTAGRAM, at(23), JSON_PART);
    const before = JSON.parse(home.render(DAY, INSTAGRAM_LABELS).json) as DayDocument;
    expect(before.atoms.filter((atom) => atom.family === "photos")).toEqual([]);
    home.deliver(INSTAGRAM, at(23, 30), MEDIA_PART);
    const rendered = home.render(DAY, INSTAGRAM_LABELS);
    const document = JSON.parse(rendered.json) as DayDocument;
    const social = document.atoms.filter((atom) => atom.family === "social");
    expect(social.map(({ text, local_start, record, pictures }) => ({ text, at: local_start, key: record?.key, pictures: pictures ?? 0 }))).toEqual([
      { text: "Posted: \"Sunday market haul\" (3 photos)", at: "09:14", key: "10000000000000101_n.jpg", pictures: 3 },
      { text: "Commented on Person B's post: \"So good\"", at: "11:02", key: "sha256:0000000000000000000000000000000000000000000000000000000000000001", pictures: 0 },
      { text: "Posted a story (photo)", at: "11:40", key: "10000000000000104_n.jpg", pictures: 1 },
      { text: "Liked 4 posts and 2 stories", at: null, key: undefined, pictures: 0 },
    ]);
    expect(social.map((atom) => atom.block?.title)).toEqual(["Instagram", "Instagram", "Instagram", "Instagram"]);
    expect(document.atoms.filter((atom) => atom.family === "photos").map(({ text, local_start }) => [text, local_start])).toEqual([["Photo", "09:14"], ["Photo", "09:14"], ["Photo", "09:14"], ["Photo", "11:40"]]);
    expect(document.facts.filter((fact) => fact.of === "social").map((fact) => [fact.keys.act, fact.who.map((each) => each.handle)])).toEqual([
      ["post", []], ["comment", ["instagram:person.b"]], ["story", []],
      ["like", ["instagram:person.c"]], ["like", ["instagram:person.b"]], ["like", ["instagram:person.c"]], ["like", ["instagram:person.b"]], ["like", ["instagram:person.b"]], ["like", ["instagram:person.b"]],
    ]);
    const family = home.families[0]!;
    const texts = Object.fromEntries(home.texts(family).map(({ record, text }) => [record.slice(INSTAGRAM.length + 1), text]));
    expect(texts["bookmark https://www.instagram.com/p/AAAAAAAAAB1/"]).toEqual({ title: "Saved @person.d's post on Instagram", text: "", who: ["instagram:person.d"], link: "https://www.instagram.com/p/AAAAAAAAAB1/" });
    expect(texts["like https://www.instagram.com/p/AAAAAAAAAC1/"]).toEqual({
      title: "Liked @person.c's post on Instagram", text: "A synthetic caption by person.c", who: ["instagram:person.c"], link: "https://www.instagram.com/p/AAAAAAAAAC1/",
    });
    const replicas = home.read((view) => family.replicas!(socialThing({ source: INSTAGRAM, kind: "post", key: "10000000000000101_n.jpg" }), view, INSTAGRAM_LABELS));
    expect(replicas.records).toEqual([
      ...["img", "img-file"].flatMap((kind) => posted.map((uri) => ({ source: INSTAGRAM, kind, key: uri.slice(uri.lastIndexOf("/") + 1) }))),
      { source: INSTAGRAM, kind: "post", key: "10000000000000101_n.jpg" },
    ]);
    expect(replicas.also).toEqual(posted.map((uri) => ({ family: "photos", thing: `photo:${INSTAGRAM}/${uri.slice(uri.lastIndexOf("/") + 1)}` })));
    golden(`instagram-${DAY}.day.txt`, rendered.txt);
    home.artifact("instagram-day.json", document);
  });
});

describe("social family over Threads' export: what must be impossible", () => {
  const THREADS = "threads:person.a:export";
  const THREADS_LABELS = buildLabels({ people: [person("person-b", "Person B", { kind: "network", value: "threads:person.b" })], places: [] });
  const photo = "media/posts/20000000000000001/20000000000000001.jpg";
  const timed = (ms: number) => ({ time: { start_ms: ms, precision: "s" as const } });
  const media = (uri: string, title: string, ms: number, reply = false): JsonObject => ({
    uri, title, creation_timestamp: seconds(ms), cross_post_source: { source_app: "THREADS" }, text_app_post: { is_reply: reply, reply_control: "everyone", geo_gated_country_list: [] }, media_metadata: {},
  });
  const like = (by: string, post: string, ms: number): ReaderOutput => ({
    kind: "like", key: `https://www.threads.net/@${by}/post/${post}`, ...timed(ms),
    content: { type: "threads.like", title: by, string_list_data: [{ href: `https://www.threads.net/@${by}/post/${post}`, value: "", timestamp: seconds(ms) }] },
  });
  const hash = blobName("synthetic threads picture");
  const ROWS: readonly ReaderOutput[] = [
    { kind: "post", key: "20000000000000001.jpg", ...timed(at(13, 5)), content: { type: "threads.post", media: [media(photo, "Long day, good day", at(13, 5))] } },
    { kind: "post", key: "sha256:0000000000000000000000000000000000000000000000000000000000000002", ...timed(at(15)), content: { type: "threads.post", media: [media("", "Agreed, @person.b", at(15), true)] } },
    { kind: "img", key: "20000000000000001.jpg", content: { type: "threads.img", uri: photo }, ...timed(at(13, 5)) },
    {
      kind: "img-file", key: "20000000000000001.jpg", blobs: [hash], media: { [hash]: "image/jpeg" },
      content: { type: "threads.img-file", file: photo, blobs: [{ hash, bytes: 32, media_type: "image/jpeg", role: "attachment", file: photo }] },
    },
    like("person.b", "AAAAAAAAAA1", at(20)),
    like("person.c", "AAAAAAAAAA2", at(20, 5)),
  ];

  it("a thread or reply prints otherwise than its words at its time, its picture leaves the day's photos, or its likes print otherwise than one count line", () => {
    const threads = FED.social.find((each) => each.product === "threads")!;
    expect([threads.name, [...threads.adapter.kinds]]).toEqual(["Threads", ["post", "like"]]);
    const home = new TestHome("families-social-threads-", { families: [socialFamily(FED.social), photosFamily({ faces: false })(FED.photos)], settings: SETTINGS });
    homes.push(home);
    home.deliver(THREADS, at(23), ROWS);
    const rendered = home.render(DAY, THREADS_LABELS);
    const document = JSON.parse(rendered.json) as DayDocument;
    const social = document.atoms.filter((atom) => atom.family === "social");
    expect(social.map(({ text, local_start, record, pictures, block }) => ({ text, at: local_start, key: record?.key, pictures: pictures ?? 0, title: block?.title }))).toEqual([
      { text: "Posted: \"Long day, good day\" (photo)", at: "13:05", key: "20000000000000001.jpg", pictures: 1, title: "Threads" },
      { text: "Posted: \"Agreed, @person.b\"", at: "15:00", key: "sha256:0000000000000000000000000000000000000000000000000000000000000002", pictures: 0, title: "Threads" },
      { text: "Liked 2 posts", at: null, key: undefined, pictures: 0, title: "Threads" },
    ]);
    expect(document.atoms.filter((atom) => atom.family === "photos").map(({ text, local_start }) => [text, local_start])).toEqual([["Photo", "13:05"]]);
    expect(document.facts.filter((fact) => fact.of === "social").map((fact) => [fact.keys.act, fact.keys.product, fact.who.map((each) => each.handle)])).toEqual([
      ["post", "threads", []], ["post", "threads", ["threads:person.b"]], ["like", "threads", ["threads:person.b"]], ["like", "threads", ["threads:person.c"]],
    ]);
    const texts = Object.fromEntries(home.texts(home.families[0]!).map(({ record, text }) => [record.slice(THREADS.length + 1), text]));
    expect(texts["like https://www.threads.net/@person.c/post/AAAAAAAAAA2"]).toEqual({
      title: "Liked @person.c's post on Threads", text: "", who: ["threads:person.c"], link: "https://www.threads.net/@person.c/post/AAAAAAAAAA2",
    });
    golden(`threads-${DAY}.day.txt`, rendered.txt);
    home.artifact("threads-day.json", document);
  });
});
