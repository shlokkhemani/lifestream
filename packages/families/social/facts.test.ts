import { afterEach, describe, expect, it } from "vitest";
import { handleId, type DaySettings, type Handle, type Json, type JsonObject, type PersonRecord, type ReaderOutput, type SocialAdapter, type SocialItem } from "@lifestreamprotocol/core";
import type { DayDocument } from "../days.js";
import type { Given } from "../family.js";
import { buildLabels } from "../shared/labels.js";
import type { RecordState } from "../shared/people.js";
import { TestHome } from "../test/drive.js";
import { socialFamily, type SocialDay } from "./family.js";

const PRODUCT = "example-social";
const FIRST = `${PRODUCT}:person-a:export`;
const SECOND = `${PRODUCT}:person-z:export`;
const SETTINGS: DaySettings = { zone: "America/New_York", day_start_hour: 0 };
const DAY = "2026-09-03";
const local = (hour: number, minute = 0, day = 3) => Date.UTC(2026, 8, day, hour + 4, minute);

const adapter: SocialAdapter = {
  version: "1",
  kinds: ["post", "story", "comment", "like", "bookmark"],
  item({ version }) {
    const content = version.content as JsonObject;
    return {
      act: content.act, text: content.text ?? null, on: content.on ?? null, mentions: content.mentions ?? [], pictures: content.pictures ?? [],
      link: content.link ?? null, deleted: content.deleted === true,
    } as unknown as SocialItem;
  },
};

const given: Given<SocialAdapter> = { product: PRODUCT, name: "Example Social", vendor: "example", type: "social", adapter };

const person = (slug: string, name: string, handle: Handle): RecordState => {
  const record: PersonRecord = {
    slug, name, full_name: null, show: "name", entity: "person", relationship: null, hidden: false, me: false,
    anchor: handle, handles: [], excluded: [], dismissed: [], merged_into: null, also_called: [],
  };
  return { record, since: new Map([[handleId(handle), 1]]), me_since: null, merged_since: null };
};

const LABELS = buildLabels({ people: [person("person-b", "Person B", { kind: "network", value: `${PRODUCT}:person.b` })], places: [] });

const photo = (n: number) => ({ name: `photo-000${n}.jpg`, video: false });

function item(act: string, key: string, at: number | null, content: JsonObject = {}): ReaderOutput {
  return { kind: act, key, content: { act, ...content } as Json, ...(at === null ? {} : { time: { start_ms: at, precision: "ms" as const } }) };
}

function like(key: string, at: number | null, what: "post" | "story" = "post"): ReaderOutput {
  return item("like", key, at, { on: { author: "person.b", link: `https://social.example.com/p/${key}`, text: `liked words ${key}`, what } });
}

const homes: TestHome[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) home.close();
});

function newHome(): TestHome {
  const home = new TestHome("families-social-facts-", { families: [socialFamily([given])], settings: SETTINGS });
  homes.push(home);
  return home;
}

function documentOf(home: TestHome, day: string): DayDocument {
  return JSON.parse(home.render(day, LABELS).json) as DayDocument;
}

describe("social family: what must be impossible", () => {
  it("a like becomes a line, a bookmark a line or a fact, or a post, a story or a comment prints otherwise than its words", () => {
    const home = newHome();
    home.deliver(FIRST, local(23), [
      item("post", "p1", local(9, 14), { text: "Sunday market haul", pictures: [photo(1), photo(2), photo(3)] }),
      item("bookmark", "b1", local(10), { on: { author: "person.c", link: "https://social.example.com/p/b1", text: "saved words" } }),
      item("comment", "c1", local(11, 2), { text: "So good", on: { author: "person.b", what: "post" } }),
      item("story", "s1", local(11, 40), { pictures: [photo(4)] }),
      item("story", "s2", local(12), { text: "Late lunch", pictures: [{ name: "clip-0001.mp4", video: true }] }),
      item("comment", "c2", local(13), { text: "Nice", on: null }),
      like("l1", local(8)), like("l2", local(14)), like("l3", local(15)), like("l4", local(16)),
      like("l5", local(17), "story"), like("l6", local(18), "story"),
    ]);
    expect(home.extracts("social").flatMap((row) => (row.content as unknown as SocialDay).items.map((each) => each.key))).not.toContain("b1");
    const document = documentOf(home, DAY);
    expect(document.atoms.map(({ text, flags, record, pictures }) => ({ text, flags, key: record?.key ?? null, pictures: pictures ?? 0 }))).toEqual([
      { text: "Posted: \"Sunday market haul\" (3 photos)", flags: [], key: "p1", pictures: 3 },
      { text: "Commented on Person B's post: \"So good\"", flags: [], key: "c1", pictures: 0 },
      { text: "Posted a story (photo)", flags: [], key: "s1", pictures: 1 },
      { text: "Posted a story (video): \"Late lunch\"", flags: [], key: "s2", pictures: 1 },
      { text: "Commented on a post: \"Nice\"", flags: [], key: "c2", pictures: 0 },
      { text: "Liked 4 posts and 2 stories", flags: ["no_time"], key: null, pictures: 0 },
    ]);
    expect(document.atoms[1]!.names).toEqual([{ start: 13, end: 21, who: expect.any(String) }]);
    expect(document.atoms.every((atom) => atom.block?.key === PRODUCT && atom.block.title === "Example Social" && atom.type === "social")).toBe(true);
    expect(document.atoms.at(-1)!.accounts).toEqual(["example-social:person-a"]);
    const acts = document.facts.map((fact) => fact.keys.act);
    expect([acts.filter((act) => act === "like").length, acts.filter((act) => act !== "like").sort()]).toEqual([6, ["comment", "comment", "post", "story", "story"]]);
    expect(document.facts.every((fact) => fact.of === "social" && fact.keys.product === PRODUCT)).toBe(true);
    expect(document.facts.filter((fact) => fact.keys.act === "like").every((fact) => fact.lines.length === 1 && fact.lines[0] === document.atoms.length)).toBe(true);
    expect(document.facts.find((fact) => fact.from.record?.key === "c1")!.who).toEqual([{ handle: `${PRODUCT}:person.b`, role: "receiver" }]);
    expect(document.facts.some((fact) => fact.from.record?.key === "b1")).toBe(false);
  });

  it("two days disagree on a like near midnight, or a day's likes line counts another day's like", () => {
    const home = newHome();
    home.deliver(FIRST, local(23), [like("late", local(23, 59)), like("early", local(0, 1, 4)), like("story", local(0, 2, 4), "story")]);
    const [before, after] = [DAY, "2026-09-04"].map((day) => documentOf(home, day));
    expect([before!.atoms.map((atom) => atom.text), after!.atoms.map((atom) => atom.text)]).toEqual([["Liked 1 post"], ["Liked 1 post and 1 story"]]);
    expect([before!.facts.map((fact) => fact.from.record?.key), after!.facts.map((fact) => fact.from.record?.key).sort()]).toEqual([["late"], ["early", "story"]]);
    expect(home.extracts("social").map((row) => row.unit)).toEqual([`${FIRST}/2026-09-04`]);
    expect(home.extracts("social")[0]!.days).toEqual([DAY, "2026-09-04"]);
  });

  it("a like with no time lands in a unit, on 1970-01-01 or on any day, or is lost to search", () => {
    const home = newHome();
    const landed = home.deliver(FIRST, local(23), [like("untimed", null), item("bookmark", "saved", null, { on: { link: "https://social.example.com/p/saved" } })]);
    expect([landed.touched, landed.written, home.extracts("social")]).toEqual([[], [], []]);
    expect(documentOf(home, "1970-01-01").atoms).toEqual([]);
    const family = home.families[0]!;
    const texts = home.read((view) => [...view.records(FIRST, "like"), ...view.records(FIRST, "bookmark")]
      .map(({ head, version }) => family.text!.of({ source: FIRST, kind: head.kind, key: head.key }, version, home.blobs, view)));
    expect(texts).toEqual([
      { title: "Liked @person.b's post on Example Social", text: "liked words untimed", who: [`${PRODUCT}:person.b`], link: "https://social.example.com/p/untimed" },
      { title: "Saved a post on Example Social", text: "", link: "https://social.example.com/p/saved" },
    ]);
    expect(family.text!.kinds).toEqual(["bookmark", "comment", "like", "post", "story"]);
  });

  it("one item in two sources of one product prints twice, states two facts, or counts its like twice", () => {
    const home = newHome();
    const rows = [item("post", "p1", local(9), { text: "One post" }), like("l1", local(10))];
    home.deliver(SECOND, local(23), rows);
    home.deliver(FIRST, local(23), [...rows, like("l2", local(11))]);
    const document = documentOf(home, DAY);
    expect(document.atoms.map(({ text, record, accounts }) => ({ text, source: record?.source ?? null, accounts: accounts ?? null }))).toEqual([
      { text: "Posted: \"One post\"", source: FIRST, accounts: null },
      { text: "Liked 2 posts", source: null, accounts: ["example-social:person-a"] },
    ]);
    expect(document.facts.map((fact) => [fact.keys.act, fact.from.record?.source])).toEqual([["post", FIRST], ["like", FIRST], ["like", FIRST]]);
    expect(new Set(document.facts.map((fact) => fact.id)).size).toBe(3);
    const alone = newHome();
    alone.deliver(SECOND, local(23), rows);
    const other = documentOf(alone, DAY).facts.map((fact) => fact.id);
    expect(other.some((id) => document.facts.some((fact) => fact.id === id))).toBe(false);
  });
});
