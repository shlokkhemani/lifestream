import type { DaySettings, Handle, Json, MessagesAdapter, PersonRecord, SourceRow, Version, View } from "@lifestreamprotocol/core";
import { handleId } from "@lifestreamprotocol/core";
import { describe, expect, it } from "vitest";
import type { Given, ProviderLabel } from "../family.js";
import { tableUnits } from "../days.js";
import { chatName, nameId, partyNamed } from "../shared/cast.js";
import { buildLabels, labelsFrom, labelTable, ownCountry, ownHandles, personHandles, resolvedName } from "../shared/labels.js";
import type { RecordState } from "../shared/people.js";
import { dayInput, type Content } from "../test/day-input.js";
import { TestHome } from "../test/drive.js";
import { FED } from "../test/fed.js";
import { messagesFamily, type ChatDay } from "./family.js";
import { namedParty, networksOf, type Naming } from "./networks.js";
import type { Fact } from "./read.js";
import { chatDayPart, peopleOf, spelledId, type GroupSettings } from "./people.js";

const DAY: DaySettings = { zone: "UTC", day_start_hour: 0 };
const AT = Date.parse("2026-10-02T10:00:00Z");

const network = (product: string): Given<MessagesAdapter> => ({
  product, name: `Example ${product}`, vendor: "example", type: "messages",
  adapter: {
    version: "1", kinds: ["msg"], message: () => null,
    group: (chat) => chat.startsWith("room-"),
    members: (chat) => chat.startsWith("room-") ? [] : [{ id: chat, kind: "network" }],
    unknown: (id) => `unknown ${id}`,
  },
});
const NETWORKS = networksOf([network("net-a"), network("net-b")]);

const person = (slug: string, name: string, handles: Handle[]): RecordState => {
  const record: PersonRecord = {
    slug, name, full_name: null, show: "name", entity: "person", relationship: null, hidden: false, me: false,
    anchor: handles[0] ?? null, handles: handles.slice(1), excluded: [], dismissed: [], merged_into: null, also_called: [],
  };
  return { record, since: new Map(handles.map((handle) => [handleId(handle), 1])), me_since: null, merged_since: null };
};
const PERSON_A = person("person-a", "Person A", [{ kind: "network", value: "net-a:user-a1" }]);

function chatDay(product: string, chat: string, from: readonly (string | "me")[]): Json {
  const content: ChatDay = {
    network: product, chat, day: "2026-10-02",
    messages: from.map((id, index) => ({
      source: `${product}:owner-1:iphone-aa01`, key: `${chat}:m${index}`, at: AT + index * 60_000,
      from: id === "me" ? { id: "me", kind: "me" } : { id, kind: "network" }, text: "synthetic words",
    })),
  };
  return content as unknown as Json;
}

const RULES: Record<string, GroupSettings> = {
  "net-a": { archived: true, after_days: null, talk: "all" },
  "net-b": { archived: true, after_days: null, talk: "all" },
};

const PROVIDERS: [string, ReadonlyMap<string, ProviderLabel>][] = [
  ["net-a", new Map<string, ProviderLabel>([["room-1", { name: "Room of net-a", archived: true }], ["123456789", { pushName: "Push Name B" }]])],
  ["net-b", new Map<string, ProviderLabel>([["room-1", { name: "Room of net-b" }]])],
];

function labels() {
  return buildLabels({ people: [PERSON_A], providers: PROVIDERS, networks: NETWORKS, places: [] });
}

function people() {
  const built = labels();
  const part = (content: Json) => chatDayPart(content, DAY, NETWORKS, built);
  return peopleOf({
    networks: NETWORKS, mail: [], labels: built, cards: [], records: [PERSON_A], providers: new Map(built.table.providers), country: null, own: [],
    faces: null, photos: [], details: [], day: DAY, groups: { words: new Map(), rules: RULES },
    chats: [
      part(chatDay("net-a", "123456789", ["123456789", "me", "123456789"])),
      part(chatDay("net-a", "room-1", ["me", "user-a1"])),
      part(chatDay("net-b", "room-1", ["me", "user-b1"])),
    ],
  });
}

describe("a network the release does not know, through People and the labels", () => {
  it("N1: a network's party is its network's handle in People, never a guessed phone, never dropped", () => {
    const answer = people();
    const handles = answer.persons.flatMap((each) => each.handles.map((handle) => handle.id));
    expect(handles).not.toContain("phone:+123456789");
    const numeric = answer.persons.find((each) => each.handles.some((handle) => handle.id === "net-a:123456789"))!;
    expect(numeric.handles).toEqual([{ id: "net-a:123456789", kind: "network", network: "net-a", words: "unknown 123456789", from: null, own: false }]);
    expect([numeric.received, numeric.sent, numeric.chats]).toEqual([2, 1, [{ key: "net-a:123456789", count: 2 }]]);
    const a = answer.persons.find((each) => each.person === "person-a")!;
    expect([a.name, a.received, a.networks, a.chats]).toEqual(["Person A", 1, ["net-a"], [{ key: "net-a:room-1", count: 1 }]]);
    expect(answer.persons.some((each) => each.handles.some((handle) => handle.id === "net-b:user-b1"))).toBe(true);
  });

  it("N2: a network's person is kept under its handle's id and named by it on a day, its push name by its network", () => {
    const built = labels();
    expect([...built.contents.keys()].filter((unit) => unit.includes("user-a1"))).toEqual(["net-a:user-a1"]);
    expect(built.table.people).toEqual([
      ["network", "net-a:123456789", "net-a:123456789", "Push Name B", "push-name", null, false],
      ["network", "net-a:user-a1", "person:person-a", "Person A", "registry", "person-a", false],
    ]);
    expect(labelTable([...built.contents].map(([unit, content]) => ({ unit, content })))).toEqual(built.table);
    expect(nameId("user-a1", built, "network", "net-a")).toEqual({ name: "Person A", by: "registry", person: "person-a", who: "person:person-a" });
    expect(nameId("123456789", built, "network", "net-a")).toEqual({ name: "Push Name B", by: "push-name", person: null, who: "net-a:123456789" });
    expect(chatName(NETWORKS, "net-a", "user-a1", built)).toEqual({ text: "Person A", names: [{ start: 0, end: 8, who: "person:person-a" }] });
    expect(personHandles(built.table, "net-a:user-a1")).toEqual(["net-a:user-a1"]);
  });

  it("N3: a network handle's person id keeps its spelling", () => {
    expect(spelledId("net-a:123456789")).toBe("net-a:123456789");
    expect(spelledId("net-a:user-a1")).toBe("net-a:user-a1");
    expect(spelledId("phone:+1 555 000 0001")).toBe("phone:+15550000001");
    expect(spelledId("jid:15550000001@s.whatsapp.net")).toBe("phone:+15550000001");
  });

  it("N4: two networks with one raw group id keep their own names and archived flags", () => {
    const built = labels();
    expect([built.provider?.("room-1", "net-a"), built.provider?.("room-1", "net-b")]).toEqual([{ name: "Room of net-a", archived: true }, { name: "Room of net-b" }]);
    expect([chatName(NETWORKS, "net-a", "room-1", built), chatName(NETWORKS, "net-b", "room-1", built)]).toEqual([
      { text: "Room of net-a", names: [] }, { text: "Room of net-b", names: [] },
    ]);
    const chats = Object.fromEntries(people().list.chats.map((chat) => [chat.key, [chat.label, chat.quiet?.why ?? null]]));
    expect([chats["net-a:room-1"], chats["net-b:room-1"]]).toEqual([["Room of net-a", "archived"], ["Room of net-b", null]]);
  });
});

const NUMERIC: Given<MessagesAdapter> = {
  product: "net-c", name: "Example net-c", vendor: "example", type: "messages",
  adapter: {
    version: "1", kinds: ["msg"], owner: "account",
    message: ({ version }) => {
      const { chat, from, text } = version.content as { chat: string; from: string; text: string };
      return { chat, from: from === "me" ? { id: "me", kind: "me" } : { id: from, kind: "network" }, text, parts: [], forwarded: false, edited: false, withdrawn: false, reply_to: null };
    },
    group: (chat) => chat.startsWith("g"),
    members: (chat) => chat.startsWith("g") ? [] : [{ id: chat, kind: "network" }],
    labels: { kinds: ["names"] },
    label: ({ version }) => ({ names: (version.content as { names: [string, string][] }).names }),
    labelText: ({ version }) => {
      const { names } = version.content as { names: [string, string][] };
      return { title: names[0]![1], who: names.map(([id]) => id) };
    },
  },
};
const OWNER = "1000000001";
const source = (product: string, account: string): SourceRow => ({
  id: `${product}:${account}:export`, product, account, copy: "export", vendor: "example", connector: product, options: {}, read_through_ms: null, added_ms: 0,
});
const NET_C = source("net-c", OWNER);
const version = (kind: string, key: string, content: Json): Version => ({ id: `v-${key}`, kind, key, content, text: "", time: { start_ms: AT } } as Version);
const holding = (rows: readonly SourceRow[]): View => ({
  sources: (selector: { product?: readonly string[] } = {}) => rows.filter((row) => selector.product?.includes(row.product) ?? true),
  source: (id: string) => rows.find((row) => row.id === id),
}) as unknown as View;

describe("a network of numeric user ids, through search, the owner's handles and the door's names", () => {
  const family = messagesFamily({ books: [] })([NUMERIC]);
  const text = (kind: string, key: string, content: Json) => family.text!.of({ source: NET_C.id, kind, key }, version(kind, key, content), undefined as never, holding([NET_C]));

  it("N5: a message's people and a label record's ids are the network's handles in search, never a phone, never bent", () => {
    expect(text("msg", "1000000002:m1", { chat: "1000000002", from: "1000000002", text: "synthetic hello" })).toEqual({ text: "synthetic hello", who: ["net-c:1000000002"] });
    expect(text("msg", "1000000002:m2", { chat: "1000000002", from: "me", text: "synthetic reply" })).toEqual({ text: "synthetic reply", who: ["net-c:1000000002"] });
    expect(text("msg", "g900:m3", { chat: "g900", from: "@Person.B:Example.org", text: "synthetic group words" })).toEqual({ text: "synthetic group words", who: ["net-c:@Person.B:Example.org"] });
    expect(text("names", "1000000002", { names: [["1000000002", "Person B"], ["g900", "Group Nine"]] })).toEqual({ title: "Person B", text: "", who: ["net-c:1000000002"] });
    const built = buildLabels({ people: [], networks: networksOf([NUMERIC]), places: [], providers: [["net-c", new Map([["1000000002", { name: "Person B" }]])]] });
    expect(personHandles(built.table, "net-c:1000000002")).toEqual(["net-c:1000000002"]);
  });

  it("N5b: a message as it reads names its sender (the owner's own message null, the person) and whom it went to, never a sender by order", () => {
    const read = (key: string, content: Json) => family.read!.of({ source: NET_C.id, kind: "msg", key }, version("msg", key, content), undefined as never, holding([NET_C]));
    expect(read("1000000002:r1", { chat: "1000000002", from: "1000000002", text: "synthetic hello" })).toEqual({ text: "synthetic hello", from: "net-c:1000000002" });
    expect(read("1000000002:r2", { chat: "1000000002", from: "me", text: "synthetic reply" })).toEqual({ text: "synthetic reply", from: null, to: ["net-c:1000000002"] });
    expect(read("g900:r3", { chat: "g900", from: "@Person.B:Example.org", text: "synthetic group words" })).toEqual({ text: "synthetic group words", from: "net-c:@Person.B:Example.org" });
  });

  it("N6: the owner's numeric account on a network is You's handle on that network, and no calling code", () => {
    const [whatsapp, imessage] = (["whatsapp", "imessage"] as const).map((product) => FED.messages.find((each) => each.product === product)!);
    const networks = networksOf([NUMERIC, whatsapp!, imessage!]);
    const rows = [NET_C, source("whatsapp", "15550000000"), source("whatsapp", "+15550000009"), source("imessage", "+15550000003"),
      source("imessage", "15550000004"), source("imessage", "Person-A@Example.com"), source("imessage", "local"), source("gmail", "person-a@example.com")];
    expect(ownHandles(holding(rows), ["gmail", "imessage", "net-c", "whatsapp"], networks)).toEqual([
      { kind: "network", value: "net-c:1000000001", product: "net-c" },
      { kind: "phone", value: "+15550000000", product: "whatsapp" },
      { kind: "phone", value: "+15550000009", product: "whatsapp" },
      { kind: "phone", value: "+15550000003", product: "imessage" },
      { kind: "phone", value: "+15550000004", product: "imessage" },
      { kind: "email", value: "person-a@example.com", product: "imessage" },
      { kind: "email", value: "person-a@example.com", product: "gmail" },
    ]);
    const own: Given<MessagesAdapter> = { ...NUMERIC, adapter: { ...NUMERIC.adapter, self: (account) => account } };
    expect(ownCountry(holding([NET_C]), networksOf([own]))).toBeNull();
    expect(ownCountry(holding([NET_C, source("whatsapp", "915550000000")]), networksOf([own, whatsapp!]))).toBe("91");
    expect(ownCountry(holding([source("imessage", "915550000000")]), networksOf([imessage!]))).toBe("91");
    expect(ownCountry(holding([source("imessage", "person-a@example.com")]), networksOf([imessage!]))).toBeNull();
  });

  it("N7: a network's party asked by its handle's id is served the name its day's line prints", () => {
    const built = labels();
    for (const id of ["123456789", "user-a1", "unknown-c1"]) {
      const line = partyNamed(NETWORKS, "net-a", { id, kind: "network" }, built);
      expect(resolvedName(`net-a:${id}`, built, NETWORKS)).toEqual([`net-a:${id}`, line.name, line.by, line.person]);
    }
    expect(resolvedName("net-a:123456789", built, NETWORKS)).toEqual(["net-a:123456789", "Push Name B", "push-name", null]);
    expect(resolvedName("net-a:unknown-c1", built, NETWORKS)).toEqual(["net-a:unknown-c1", "unknown unknown-c1", "none", null]);
    expect(chatName(NETWORKS, "net-a", "unknown-c1", built)).toEqual({ text: "unknown unknown-c1", names: [] });
    expect(resolvedName("net-z:123456789", built, NETWORKS)[1]).toBe("net-z:123456789");
  });
});

const NAMED_PRODUCT = "net-m";
const META: Given<MessagesAdapter> = {
  product: NAMED_PRODUCT, name: "Example net-m", vendor: "example", type: "messages",
  adapter: {
    version: "1", kinds: ["msg"], owner: "account", asks: ["caption"], senders: "name",
    message: ({ version }) => {
      const { thread, sender, text } = version.content as { thread: string; sender: string; text: string };
      return { chat: thread, from: { id: sender, kind: "name" }, text, parts: [], forwarded: false, edited: false, withdrawn: false, reply_to: null };
    },
    group: (chat) => chat.startsWith("g"),
    members: (chat) => chat.startsWith("g") ? [] : [{ id: `thread-${chat}`, kind: "network" }],
    chatShown: ({ version }) => {
      if (version.kind !== "chat") return null;
      const { chat, participants } = version.content as { chat: string; participants: string[] };
      return [chat, participants.length === 2 ? chat : `g${chat}`];
    },
    unknown: () => "Example chat",
    labels: { kinds: ["chat", "profile"] },
    label: ({ version }) => {
      const content = version.content as { chat?: string; title?: string; names?: string[]; participants?: string[] };
      if (version.kind === "profile") return { names: [], owner: content.names ?? [] };
      if (content.participants!.length !== 2) return { names: [[`g${content.chat}`, content.title!]] };
      const owner = content.participants!.filter((name) => name !== content.title);
      return { names: [[`thread-${content.chat}`, content.title!]], ...(owner.length === 1 ? { owner } : {}) };
    },
  },
};
const NAMED = networksOf([META]);
const PARTNER = { id: "thread-7", kind: "network" };
const ME = { id: "me", kind: "me" };
const BOTH = ["Person B", "Owner A"];
const THREE = ["Owner A", "Person B", "Person C"];
const said = (from: string) => ({ from: { id: from, kind: "name" as const } });
const naming = (owner: string[], title: string | null) => (): Naming => ({ owner, title });

describe("a network that names its senders by display name", () => {
  it("M1: a named sender is the chat's member, the owner or no one, by the rules in their order", () => {
    const party = (chat: string, from: ReturnType<typeof said>, names: () => Naming) => namedParty(NAMED, NAMED_PRODUCT, chat, from, names);
    expect(party("7", said("Person B"), naming([], "Person B"))).toEqual(PARTNER);
    expect(party("7", said("Owner A"), naming(["Owner A"], "Person B"))).toEqual(ME);
    expect(party("7", said("Owner Before"), naming(["Owner Before"], "Person B"))).toEqual(ME);
    expect(party("7", said("Person B Before"), naming([], "Person B"))).toEqual(PARTNER);
    expect(party("7", said("Same Name"), naming(["Same Name"], "Same Name"))).toEqual(PARTNER);
    expect(party("7", said("Owner A"), naming([], null))).toEqual(PARTNER);
    expect(party("g9", said("Owner A"), naming(["Owner A"], null))).toEqual(ME);
    expect(party("g9", said("Person C"), naming(["Owner A"], null))).toEqual({ id: "Person C", kind: "name" });
    expect(party("g9", said(" Owner A\u0301 "), naming(["Owner \u00c1"], null))).toEqual(ME);
    const phone = { from: { id: "+15550000001", kind: "phone" as const } };
    expect(namedParty(NAMED, NAMED_PRODUCT, "7", phone, () => { throw new Error("a party of an id reads no labels"); })).toBe(phone.from);
  });

  const family = messagesFamily({ books: [] })([META]);
  const DAY_ID = "2026-10-02";
  const fact = (key: string, sender: string, text: string, minute: number): Fact => ({
    source: "net-m:owner-a:export", key, at: AT + minute * 60_000, from: { id: sender, kind: "name" }, text,
  });
  const chat = (chatId: string, facts: Fact[]): Content => {
    const content: ChatDay = { network: NAMED_PRODUCT, chat: chatId, day: DAY_ID, messages: facts };
    return { unit: `${DAY_ID}:${NAMED_PRODUCT}:${chatId}`, content, start_ms: facts[0]!.at, end_ms: facts.at(-1)!.at };
  };
  const CONTENTS = [
    chat("7", [fact("7:1", "Person B", "synthetic hello", 0), fact("7:2", "Owner A", "synthetic answer", 1)]),
    chat("9", [fact("9:1", "Owner A", "synthetic group words", 2), fact("9:2", "Person C", "synthetic member words", 3)]),
  ];
  const GROUP_SHOWN = new Map([["9", "g9"]]);
  const render = (owners: readonly (readonly [string, readonly string[]])[], shown: ReadonlyMap<string, string> = GROUP_SHOWN) => {
    const built = buildLabels({ people: [], places: [], networks: NAMED, providers: [[NAMED_PRODUCT, new Map([["thread-7", { name: "Person B" }]])]], owners, chats: [[NAMED_PRODUCT, shown]] });
    const asked = new Set<string>();
    const units = tableUnits(built);
    const labels = labelsFrom((unit) => {
      asked.add(unit);
      return units(unit);
    }, DAY);
    const projection = family.day({ ...dayInput(family, DAY_ID, CONTENTS, DAY), labels });
    return { lines: projection.lines.map((line) => line.text), facts: projection.facts.map((each) => [each.from.record?.key, each.keys.direction, each.who]), asked };
  };

  it("M2: the day reads the owner's names from `owner:<network>`, and renders again when they land", () => {
    const before = render([]);
    expect(before.lines).toEqual(["Person B: synthetic hello", "Person B: synthetic answer", "Owner A: synthetic group words", "Person C: synthetic member words"]);
    expect(before.asked.has("owner:net-m")).toBe(true);
    expect(before.facts).toEqual([
      ["7:1", "received", [{ handle: "net-m:thread-7", role: "sender" }]],
      ["7:2", "received", [{ handle: "net-m:thread-7", role: "sender" }]],
      ["9:1", "received", []],
      ["9:2", "received", []],
    ]);
    const after = render([[NAMED_PRODUCT, ["Owner A"]]]);
    expect(after.lines).toEqual(["Person B: synthetic hello", "the user: synthetic answer", "the user: synthetic group words", "Person C: synthetic member words"]);
    expect(after.facts[1]).toEqual(["7:2", "sent", [{ handle: "net-m:thread-7", role: "receiver" }]]);
    expect(after.facts[2]).toEqual(["9:1", "sent", []]);
    expect(buildLabels({ people: [], places: [], owners: [[NAMED_PRODUCT, ["Owner A"]]] }).contents.get("owner:net-m")).toEqual({ owner: ["Owner A"] });
  });

  it("M2b: a chat's shape is the one `chat:<network>:<chat>` states, read only for a network that states shapes", () => {
    const owned = [[NAMED_PRODUCT, ["Owner A"]]] as const;
    const shaped = render(owned);
    expect([...shaped.asked].filter((unit) => unit.startsWith("chat:")).sort()).toEqual(["chat:net-m:7", "chat:net-m:9"]);
    expect(shaped.facts[3]).toEqual(["9:2", "received", []]);
    const unshaped = render(owned, new Map());
    expect(unshaped.lines[3]).toBe("Example chat: synthetic member words");
    expect(unshaped.facts[3]).toEqual(["9:2", "received", [{ handle: "net-m:thread-9", role: "sender" }]]);
    const contents = buildLabels({ people: [], places: [], networks: NAMED, chats: [[NAMED_PRODUCT, new Map([["7", "7"], ["9", "g9"]])]] }).contents;
    expect([contents.get("chat:net-m:9"), contents.get("chat:net-m:g9"), contents.has("chat:net-m:7")]).toEqual([{ shown: "g9" }, { spelled: ["9"] }, false]);
    const numeric = messagesFamily({ books: [] })([NUMERIC]);
    const plain: ChatDay = { network: "net-c", chat: "15550000001", day: DAY_ID, messages: [{ source: "net-c:owner-a:export", key: "c:1", at: AT, from: { id: "15550000001", kind: "network" }, text: "synthetic plain words" }] };
    const asked = new Set<string>();
    const projection = numeric.day({ ...dayInput(numeric, DAY_ID, [{ unit: `${DAY_ID}:net-c:15550000001`, content: plain, start_ms: AT, end_ms: AT }], DAY), labels: labelsFrom((unit) => {
      asked.add(unit);
      return undefined;
    }, DAY) });
    expect(projection.lines).toHaveLength(1);
    expect([...asked].filter((unit) => unit.startsWith("chat:"))).toEqual([]);
  });

  it("M3: search reads `from` by the owner's names as they stand, and a profile landing later moves the network's messages, a label stating no owner or the same owner names nothing", () => {
    const home = new TestHome("families-named-network-");
    try {
      const SOURCE = "net-m:owner-a:export";
      const time = { start_ms: AT, precision: "ms" as const };
      home.land(SOURCE, 1_000, [
        { kind: "chat", key: "7", content: { chat: "7", title: "Person B", participants: BOTH } },
        { kind: "chat", key: "9", content: { chat: "9", title: "Synthetic Group", participants: THREE } },
        { kind: "msg", key: "7:1", content: { thread: "7", sender: "Owner A", text: "synthetic sent words" }, time },
        { kind: "msg", key: "9:1", content: { thread: "9", sender: "Owner A", text: "synthetic group words" }, time },
      ]);
      const reads = () => home.read((view) => ["7:1", "9:1"].map((key) => {
        const record = { source: SOURCE, kind: "msg", key };
        return family.read!.of(record, view.version(view.head(record)!.version), undefined as never, view);
      }));
      expect(reads()).toEqual([
        { text: "synthetic sent words", from: null, to: ["net-m:thread-7"] },
        { text: "synthetic group words", from: null },
      ]);
      const follow = family.text!.follows![0]!;
      expect([follow.sources, follow.kinds]).toEqual([{ product: [NAMED_PRODUCT] }, ["chat", "profile"]]);
      const moved = (kind: string, key: string) => home.read((view) => {
        const record = { source: SOURCE, kind, key };
        return follow.moved([{ record, after: view.version(view.head(record)!.version) }], view).map((each) => each.key).sort();
      });
      expect(moved("chat", "7")).toEqual(["7:1", "9:1"]);
      expect(moved("chat", "9")).toEqual(["9:1"]);
      home.land(SOURCE, 1_500, [{ kind: "chat", key: "8", content: { chat: "8", title: "Person C", participants: ["Person C", "Owner A"] } }]);
      expect(moved("chat", "8")).toEqual([]);
      home.land(SOURCE, 2_000, [{ kind: "profile", key: "owner-a", content: { names: ["Owner A"] } }]);
      expect(moved("profile", "owner-a")).toEqual([]);
      const profile = { source: SOURCE, kind: "profile", key: "owner-a" };
      const edited = (content: { names: string[]; bio: string }, at: number) => {
        const before = home.read((view) => view.version(view.head(profile)!.version));
        home.land(SOURCE, at, [{ kind: "profile", key: "owner-a", content }]);
        return home.read((view) => follow.moved([{ record: profile, before, after: view.version(view.head(profile)!.version) }], view).map((each) => each.key).sort());
      };
      expect(edited({ names: [" Owner A"], bio: "a synthetic new bio" }, 3_000)).toEqual([]);
      expect(edited({ names: ["Owner A", "Owner Later"], bio: "a synthetic new bio" }, 4_000)).toEqual(["7:1", "9:1"]);
      const group = { source: SOURCE, kind: "chat", key: "9" };
      const wider = home.read((view) => view.version(view.head(group)!.version));
      home.land(SOURCE, 5_000, [{ kind: "chat", key: "9", content: { chat: "9", title: "Synthetic Group", participants: ["Owner A", "Person B"] } }]);
      expect(home.read((view) => follow.moved([{ record: group, before: wider, after: view.version(view.head(group)!.version) }], view).map((each) => each.key))).toEqual(["9:1"]);
      expect(reads()[1]).toEqual({ text: "synthetic group words", from: null, to: ["net-m:thread-9"] });
    } finally {
      home.close();
    }
  });

  it("M4: the family asks a network's work only of a network whose adapter states that ask", () => {
    const both = messagesFamily({ books: [] })([META, NUMERIC]);
    expect(both.works).toEqual({ photos: { product: ["net-c", NAMED_PRODUCT] }, voice: { product: ["net-c"] } });
  });
});
