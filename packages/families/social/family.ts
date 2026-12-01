import {
  accountOf, dayBounds, daysOf, digest, GONE, instant, networkHandle, render,
  type Handle, type Instant, type Json, type Precision, type RecordRef, type SocialAct, type SocialAdapter, type SocialItem, type SocialTarget, type SourceRow, type Version, type View,
} from "@lifestreamprotocol/core";
import { factId, quoted, type Change, type Collection, type DayFact, type DayInput, type DayLine, type DayProjection, type Family, type FamilyInput, type Given, type Labels, type Replicas, type Touched } from "../family.js";
import { PHOTOS_FAMILY, photoThing } from "../photos/family.js";
import { PHOTO_KIND, PHOTO_KINDS } from "../photos/read.js";
import { nameId, printed, type Printable, type Printed } from "../shared/cast.js";
import { recordRead, recordText } from "../shared/text.js";

export const SOCIAL_FAMILY = "social";

const ACTS: Readonly<Record<SocialAct, true>> = { post: true, story: true, repost: true, reply: true, comment: true, like: true, bookmark: true };
export const SOCIAL_ACTS = Object.keys(ACTS) as readonly SocialAct[];

const PRINTING: ReadonlySet<SocialAct> = new Set(["post", "story", "repost", "reply", "comment"]);
const PLACED: ReadonlySet<Precision> = new Set(["ms", "s", "minute", "day"]);
const DAY_MS = 86_400_000;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export const SOCIAL_COLLECTIONS: Readonly<Record<string, Collection>> = {
  social: { keys: ["act", "product"], measures: {} },
};

export interface SocialEntry {
  start_ms: number;
  end_ms?: number;
  precision: Precision;
  act: SocialAct;
  text?: string;
  on?: SocialTarget;
  mentions?: string[];
  pictures: number;
  video?: number;
  deleted?: true;
  kind: string;
  key: string;
}

export interface SocialDay {
  product: string;
  name: string;
  items: SocialEntry[];
}

interface Shown {
  entry: SocialEntry;
  unit: string;
  source: string;
  product: string;
  name: string;
}

export function socialFamily(given: readonly Given<SocialAdapter>[]): Family {
  const byProduct = new Map(given.map((each) => [each.product, each]));
  const adapterOf = (source: SourceRow | undefined, kind: string): Given<SocialAdapter> | undefined => {
    const fed = source === undefined ? undefined : byProduct.get(source.product);
    return fed?.adapter.kinds.includes(kind) === true ? fed : undefined;
  };
  const read = (record: RecordRef, version: Version, view: View): { fed: Given<SocialAdapter>; item: SocialItem } | null => {
    const source = view.source(record.source);
    const fed = adapterOf(source, record.kind);
    const item = fed === undefined ? null : itemOf(fed, source!, version);
    return item === null ? null : { fed: fed!, item };
  };
  const inputs: FamilyInput[] = given.flatMap((each): FamilyInput[] => [
    { sources: { product: [each.product] }, kinds: [...each.adapter.kinds], role: "evidence" },
    { sources: { product: [each.product] }, kinds: [PHOTO_KIND], role: "labels" },
  ]);
  return {
    name: SOCIAL_FAMILY,
    type: "social",
    code: "1",
    inputs,
    collections: SOCIAL_COLLECTIONS,

    text: {
      version: "1",
      kinds: [...new Set(given.flatMap((each) => each.adapter.kinds))].sort(compare),
      of(record, version, _files, view) {
        const got = read(record, version, view);
        return got === null ? null : recordText(searched(got.fed, got.item));
      },
    },

    read: {
      of(record, version, _files, view) {
        const got = read(record, version, view);
        return got === null ? null : recordRead(searched(got.fed, got.item));
      },
    },

    touched(changes: readonly Change[], view: View): Touched[] {
      const units = new Set<string>();
      const naming = postsNaming(byProduct, view);
      for (const { record, before, after } of changes) {
        const source = view.source(record.source);
        if (record.kind === PHOTO_KIND && source !== undefined) {
          for (const version of [before, after]) if (version?.time !== undefined) naming(source, record.key, version.time.start_ms).forEach((unit) => units.add(unit));
          continue;
        }
        const fed = adapterOf(source, record.kind);
        if (fed === undefined) continue;
        for (const version of [before, after]) {
          const time = version === undefined ? undefined : placedTime(version);
          if (time === undefined) continue;
          const item = itemOf(fed, source!, version!);
          if (item !== null && item.act !== "bookmark") units.add(`${record.source}/${utcDay(time.start_ms)}`);
        }
      }
      return [...units].sort(compare).map((unit) => ({ unit }));
    },

    extract(unit: string, view: View) {
      const parsed = parseUnit(unit);
      const source = parsed === null ? undefined : view.source(parsed.source);
      const fed = source === undefined ? undefined : byProduct.get(source.product);
      if (parsed === null || source === undefined || fed === undefined) return null;
      const start = instant(parsed.day, "date").start_ms;
      const items: SocialEntry[] = [];
      for (const kind of fed.adapter.kinds) {
        for (const { head, version } of view.records(source.id, kind, { start_ms: start, end_ms: start + DAY_MS })) {
          if (head.start_ms === null || head.start_ms < start || head.start_ms >= start + DAY_MS) continue;
          const time = placedTime(version);
          const item = time === undefined ? null : itemOf(fed, source, version);
          if (item === null || item.act === "bookmark") continue;
          items.push(entryOf({ ...item, pictures: item.pictures.filter((picture) => !view.erasedUnder(source.id, PHOTO_KIND, picture.name)) }, time!, kind, head.key));
        }
      }
      if (items.length === 0) return null;
      items.sort((left, right) => left.start_ms - right.start_ms || compare(left.kind, right.kind) || compare(left.key, right.key));
      const content: SocialDay = { product: fed.product, name: fed.name, items };
      return {
        content: content as unknown as Json,
        start_ms: Math.min(...items.map((item) => item.start_ms)),
        end_ms: Math.max(...items.map((item) => item.end_ms ?? item.start_ms)),
        reading: digest(content as unknown as Json),
      };
    },

    days(extract, settings) {
      const { items } = extract.content as unknown as SocialDay;
      return [...new Set(items.flatMap((item) => daysOf(timeOf(item), settings)))].sort(compare);
    },

    day: (input) => socialDay(input),

    replicas(thing: string, view: View): Replicas {
      const asked = parseThing(thing);
      const product = asked === null ? undefined : view.source(asked.source)?.product;
      const fed = product === undefined ? undefined : byProduct.get(product);
      if (asked === null || fed === undefined || !fed.adapter.kinds.includes(asked.kind)) return { records: [], items: [] };
      const records = new Map<string, RecordRef>();
      const photos: string[] = [];
      const add = (record: RecordRef) => records.set(`${record.source}\0${record.kind}\0${record.key}`, record);
      for (const source of view.sources({ product: [fed.product] })) {
        const record = { source: source.id, kind: asked.kind, key: asked.key };
        if (view.head(record) === undefined) continue;
        add(record);
        const names = new Set<string>();
        for (const id of new Set(view.history(record).map((statement) => statement.version))) {
          if (id === GONE) continue;
          for (const picture of itemOf(fed, source, view.version(id))?.pictures ?? []) names.add(picture.name);
        }
        for (const name of names) {
          for (const kind of PHOTO_KINDS) {
            const picture = { source: source.id, kind, key: name };
            if (view.head(picture) !== undefined) add(picture);
          }
          if (view.head({ source: source.id, kind: PHOTO_KIND, key: name }) !== undefined) photos.push(photoThing({ source: source.id, key: name }));
        }
      }
      const sorted = [...records.values()].sort((left, right) => compare(left.source, right.source) || compare(left.kind, right.kind) || compare(left.key, right.key));
      return { records: sorted, items: [], ...(photos.length === 0 ? {} : { also: photos.sort(compare).map((each) => ({ family: PHOTOS_FAMILY, thing: each })) }) };
    },
  };
}

export function socialThing(record: RecordRef): string {
  return `${record.source}/${record.kind}/${record.key}`;
}

function parseThing(thing: string): RecordRef | null {
  const first = thing.indexOf("/");
  const second = first < 0 ? -1 : thing.indexOf("/", first + 1);
  if (first <= 0 || second <= first + 1 || second === thing.length - 1) return null;
  return { source: thing.slice(0, first), kind: thing.slice(first + 1, second), key: thing.slice(second + 1) };
}

function postsNaming(byProduct: ReadonlyMap<string, Given<SocialAdapter>>, view: View): (source: SourceRow, name: string, at_ms: number) => string[] {
  const days = new Map<string, Map<string, Set<string>>>();
  const dayOf = (source: SourceRow, fed: Given<SocialAdapter>, start: number): Map<string, Set<string>> => {
    const id = `${source.id}\0${start}`;
    let named = days.get(id);
    if (named !== undefined) return named;
    days.set(id, (named = new Map()));
    for (const kind of fed.adapter.kinds) {
      for (const { head, version } of view.records(source.id, kind, { start_ms: start, end_ms: start + DAY_MS })) {
        const time = placedTime(version);
        if (time === undefined || head.start_ms === null || head.start_ms < start || head.start_ms >= start + DAY_MS) continue;
        for (const picture of itemOf(fed, source, version)?.pictures ?? []) {
          const units = named.get(picture.name) ?? new Set<string>();
          units.add(`${source.id}/${utcDay(time.start_ms)}`);
          named.set(picture.name, units);
        }
      }
    }
    return named;
  };
  return (source, name, at_ms) => {
    const fed = byProduct.get(source.product);
    if (fed === undefined) return [];
    const day = Math.floor(at_ms / DAY_MS) * DAY_MS;
    return [day - DAY_MS, day, day + DAY_MS].flatMap((start) => [...dayOf(source, fed, start).get(name) ?? []]);
  };
}

function socialDay(input: DayInput): DayProjection {
  const window = dayBounds(input.day, input.settings);
  const chosen = new Map<string, Shown>();
  for (const extract of input.extracts) {
    const parsed = parseUnit(extract.unit);
    if (parsed === null) continue;
    const day = extract.content as unknown as SocialDay;
    for (const entry of day.items) {
      const id = `${day.product}\0${entry.kind}\0${entry.key}`;
      const held = chosen.get(id);
      if (held === undefined || compare(parsed.source, held.source) < 0) chosen.set(id, { entry, unit: extract.unit, source: parsed.source, product: day.product, name: day.name });
    }
  }
  const shown = [...chosen.values()].sort((left, right) => left.entry.start_ms - right.entry.start_ms || compare(left.product, right.product)
    || compare(left.entry.kind, right.entry.kind) || compare(left.entry.key, right.entry.key) || compare(left.source, right.source));
  const lines: DayLine[] = [];
  const facts: DayFact[] = [];
  const likes = new Map<string, Shown[]>();
  for (const each of shown) {
    if (each.entry.act === "like") {
      if (onDay(each.entry, input.day, window, input)) likes.set(each.product, [...(likes.get(each.product) ?? []), each]);
      continue;
    }
    if (!PRINTING.has(each.entry.act)) continue;
    const record = recordOf(each);
    const words = lineWords(each.entry, each.product, input.labels);
    const line = lines.push({
      family: SOCIAL_FAMILY, unit: each.unit, units: [each.unit], ...placed(each.entry),
      text: words.text, ...(words.names.length === 0 ? {} : { names: words.names }),
      record, block: { key: each.product, title: each.name }, type: "social",
      ...(each.entry.pictures > 0 ? { pictures: each.entry.pictures } : {}),
    }) - 1;
    facts.push(factOf(each, line));
  }
  for (const [product, liked] of [...likes].sort(([left], [right]) => compare(left, right))) {
    const units = [...new Set(liked.map((each) => each.unit))].sort(compare);
    const line = lines.push({
      family: SOCIAL_FAMILY, unit: units[0]!, units, accounts: [...new Set(liked.map((each) => accountOf(each.source)))].sort(compare),
      start_ms: null, end_ms: null, text: likesWords(liked), block: { key: product, title: liked[0]!.name }, type: "social",
    }) - 1;
    for (const each of liked) facts.push(factOf(each, line));
  }
  return { lines, facts };
}

function onDay(entry: SocialEntry, day: string, window: { start_ms: number; end_ms: number }, input: DayInput): boolean {
  return entry.precision === "day" ? daysOf(timeOf(entry), input.settings).includes(day) : entry.start_ms >= window.start_ms && entry.start_ms < window.end_ms;
}

function recordOf(each: Shown): RecordRef {
  return { source: each.source, kind: each.entry.kind, key: each.entry.key };
}

function factOf(each: Shown, line: number): DayFact {
  const { entry } = each;
  const dated = entry.precision === "day" && entry.start_ms % DAY_MS === 0;
  const end = dated ? entry.start_ms : Math.max(entry.start_ms, entry.end_ms ?? entry.start_ms);
  const handles = [...new Set([...(entry.on?.author === undefined ? [] : [entry.on.author]), ...(entry.mentions ?? [])].flatMap((handle) => networkHandle(each.product, handle) ?? []))].sort(compare);
  return {
    of: "social", id: factId("social", `${each.product}:${accountOf(each.source)}:${entry.kind}:${entry.key}`),
    time_ms: entry.start_ms, start_ms: entry.start_ms, end_ms: end, ...(dated ? { date_only: true as const } : {}),
    keys: { act: entry.act, product: each.product }, measures: {},
    who: handles.map((handle) => ({ handle, role: "receiver" as const })),
    from: { units: [each.unit], record: recordOf(each), alone: true },
    lines: [line],
  };
}

function lineWords(entry: SocialEntry, product: string, labels: Labels): Printed {
  const media = mediaWords(entry);
  const said = entry.text === undefined ? null : `"${entry.text}"`;
  const target = entry.on?.what === "story" ? "story" : "post";
  const author = entry.on?.author === undefined ? null : authorOf(entry.on.author, product, labels);
  const after = `${media === null ? "" : ` (${media.short})`}${entry.deleted === true ? " (deleted since)" : ""}`;
  switch (entry.act) {
    case "post":
      if (said !== null) return printed`Posted: ${said}${after}`;
      return printed`Posted${media === null ? "" : ` ${media.long}`}${entry.deleted === true ? " (deleted since)" : ""}`;
    case "story":
      return printed`Posted a story${media === null ? "" : ` (${media.short})`}${said === null ? "" : `: ${said}`}${entry.deleted === true ? " (deleted since)" : ""}`;
    case "repost": {
      const theirs = entry.on?.text === undefined ? null : `"${entry.on.text}"`;
      if (theirs !== null) return printed`Reposted ${author ?? `a ${target}`}: ${theirs}${after}`;
      return author === null ? printed`Reposted a ${target}${after}` : printed`Reposted ${possessive(author)} ${target}${after}`;
    }
    case "reply":
      return printed`Replied to ${author ?? `a ${target}`}${said === null ? "" : `: ${said}`}${after}`;
    default:
      return printed`Commented on ${author === null ? `a ${target}` : printed`${possessive(author)} ${target}`}${said === null ? "" : `: ${said}`}${after}`;
  }
}

function authorOf(handle: string, product: string, labels: Labels): Printable {
  const named = nameId(handle, labels, "network", product);
  return named.by === "none" ? `@${handle}` : named;
}

function possessive(author: Printable): Printed {
  return printed`${author}'s`;
}

function mediaWords(entry: SocialEntry): { short: string; long: string } | null {
  const videos = entry.video ?? 0;
  const photos = entry.pictures - videos;
  if (entry.pictures === 0) return null;
  const counted = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  if (videos === 0) return photos === 1 ? { short: "photo", long: "a photo" } : { short: counted(photos, "photo"), long: counted(photos, "photo") };
  if (photos === 0) return videos === 1 ? { short: "video", long: "a video" } : { short: counted(videos, "video"), long: counted(videos, "video") };
  const both = `${counted(photos, "photo")} and ${counted(videos, "video")}`;
  return { short: both, long: both };
}

function likesWords(liked: readonly Shown[]): string {
  const stories = liked.filter((each) => each.entry.on?.what === "story").length;
  const posts = liked.length - stories;
  return `Liked ${[...(posts === 0 ? [] : [`${posts} ${posts === 1 ? "post" : "posts"}`]), ...(stories === 0 ? [] : [`${stories} ${stories === 1 ? "story" : "stories"}`])].join(" and ")}`;
}

function searched(fed: Given<SocialAdapter>, item: SocialItem): { title: string; text: string | null; who: Handle[]; link: string | null } {
  const on = item.on;
  const target = on?.what === "story" ? "story" : "post";
  const whose = on?.author === undefined ? `a ${target}` : `@${on.author}'s ${target}`;
  const handles = (list: readonly string[]): Handle[] => [...new Set(list)].flatMap((handle) => {
    const value = networkHandle(fed.product, handle);
    return value === null ? [] : [{ kind: "network" as const, value }];
  });
  const author = on?.author === undefined ? [] : [on.author];
  switch (item.act) {
    case "post":
    case "story":
    case "reply": {
      const title = item.act === "post" ? `Posted on ${fed.name}` : item.act === "story" ? `Posted a story on ${fed.name}` : `Replied on ${fed.name}`;
      return { title, text: item.text, who: handles([...item.mentions, ...author]), link: item.link };
    }
    case "repost":
      return { title: `Reposted ${on?.author === undefined ? `a ${target}` : `@${on.author}`} on ${fed.name}`, text: on?.text ?? null, who: handles(author), link: on?.link ?? null };
    case "comment":
      return { title: `Commented on ${whose} on ${fed.name}`, text: item.text, who: handles(author), link: null };
    case "like":
      return { title: `Liked ${whose} on ${fed.name}`, text: on?.text ?? null, who: handles(author), link: on?.link ?? null };
    default:
      return { title: `Saved ${whose} on ${fed.name}`, text: on?.text ?? null, who: handles(author), link: on?.link ?? null };
  }
}

function entryOf(item: SocialItem, time: Instant, kind: string, key: string): SocialEntry {
  const videos = item.pictures.filter((picture) => picture.video).length;
  return {
    start_ms: time.start_ms, ...(time.end_ms === undefined ? {} : { end_ms: time.end_ms }), precision: time.precision, act: item.act,
    ...(item.text === null || item.text.trim() === "" ? {} : { text: item.text.trim() }),
    ...(item.on === null ? {} : { on: targetOf(item.on) }),
    ...(item.mentions.length === 0 ? {} : { mentions: [...new Set(item.mentions)] }),
    pictures: item.pictures.length, ...(videos === 0 ? {} : { video: videos }),
    ...(item.deleted ? { deleted: true as const } : {}),
    kind, key,
  };
}

function targetOf(on: SocialTarget): SocialTarget {
  return {
    ...(on.author === undefined ? {} : { author: on.author }), ...(on.link === undefined ? {} : { link: on.link }),
    ...(on.text === undefined || on.text.trim() === "" ? {} : { text: on.text.trim() }), ...(on.what === undefined ? {} : { what: on.what }),
  };
}

function itemOf(fed: Given<SocialAdapter>, source: SourceRow, version: Version): SocialItem | null {
  const item = fed.adapter.item({ source, version });
  if (item === null) return null;
  const fault = itemFaults(item)[0];
  if (fault !== undefined) throw new TypeError(`the social adapter of ${fed.product} gives ${version.kind} ${version.key} an item against its rule: ${fault}`);
  return item;
}

function placedTime(version: Version): Instant | undefined {
  const time = version.time;
  return time !== undefined && PLACED.has(time.precision) ? time : undefined;
}

function placed(entry: SocialEntry): Pick<DayLine, "start_ms" | "end_ms" | "date_only"> {
  if (entry.precision !== "day") return { start_ms: entry.start_ms, end_ms: entry.end_ms ?? null };
  const several = entry.end_ms !== undefined && entry.end_ms - entry.start_ms > DAY_MS;
  return { start_ms: entry.start_ms, end_ms: several ? entry.end_ms! : null, date_only: true };
}

function timeOf(entry: SocialEntry): Instant {
  return { start_ms: entry.start_ms, ...(entry.end_ms === undefined ? {} : { end_ms: entry.end_ms }), precision: entry.precision };
}

function parseUnit(unit: string): { source: string; day: string } | null {
  const slash = unit.lastIndexOf("/");
  const day = unit.slice(slash + 1);
  return slash < 0 || !DATE.test(day) ? null : { source: unit.slice(0, slash), day };
}

function utcDay(ms: number): string {
  return render(ms, "UTC", "day");
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function itemFaults(item: SocialItem): string[] {
  const faults: string[] = [];
  if (!(SOCIAL_ACTS as readonly unknown[]).includes(item.act)) faults.push(`\`act\` is one of ${SOCIAL_ACTS.join(", ")}: ${quoted(item.act)} is none`);
  if (item.text !== null && typeof item.text !== "string") faults.push(`\`text\` is words or null: ${quoted(item.text)} is neither`);
  const handles = [...(item.on?.author === undefined ? [] : [{ at: "on.author", handle: item.on.author as unknown }]), ...listOf(item.mentions).map((handle, index) => ({ at: `mentions[${index}]`, handle }))];
  for (const { at, handle } of handles) {
    if (typeof handle !== "string" || handle === "" || /\s/u.test(handle) || handle.startsWith("@")) faults.push(`\`${at}\` is a handle as the network spells it, not empty, with no space and no leading \`@\`: ${quoted(handle)} is none`);
  }
  listOf(item.pictures).forEach((picture, index) => {
    const name = (picture as { name?: unknown } | null)?.name;
    if (typeof name !== "string" || name === "" || name.includes("/")) faults.push(`\`pictures[${index}].name\` is a file's base name, not empty and with no \`/\`: ${quoted(name)} is none`);
  });
  return faults;
}

function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}
