import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { DaySettings, JsonObject, ReaderOutput } from "@lifestreamprotocol/core";
import type { DayDocument } from "../days.js";
import type { Family } from "../family.js";
import { readLabels } from "../shared/labels.js";
import { TestHome } from "../test/drive.js";
import { FED, NETWORKED } from "../test/fed.js";
import { messagesFamily, type ChatDay } from "./family.js";
import { networksOf, resolveChat } from "./networks.js";
import { chatDayPart, handleWords } from "./people.js";

const SOURCE = "instagram:person-a:export";
const SETTINGS: DaySettings = { zone: "UTC", day_start_hour: 4 };
const DAY = "2026-09-10";
const LATER_DAY = "2026-09-20";
const GOLDEN = new URL("./test/", import.meta.url);
const WRITE = process.env.LIFESTREAM_FIXTURES === "write" || process.env.LIFESTREAM_UPDATE_GOLDEN === "1";
const ONE = "1000000000000001";
const GROUP = "1000000000000002";
const PAIR = [{ name: "Person B" }, { name: "Person A" }];
const THREE = [{ name: "Person A" }, { name: "Person B" }, { name: "Person C" }];
const NARROWED = [{ name: "Person B" }, { name: "Person A" }];
const PHOTO = `sha256:${"1".repeat(64)}`;
const at = (clock: string, day = DAY) => Date.parse(`${day}T${clock}Z`);

const homes: TestHome[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) home.close();
});

function chat(thread: string, title: string, participants: JsonObject[]): ReaderOutput {
  return { kind: "chat", key: thread, content: { type: "instagram.chat", participants, title, is_still_participant: true, thread_path: `inbox/synthetic_${thread}`, magic_words: [] } };
}

function msg(thread: string, sender: string, clock: string, fields: JsonObject, day = DAY): ReaderOutput {
  const timestamp_ms = at(clock, day);
  return {
    kind: "msg", key: `${thread}:${timestamp_ms}`,
    content: { type: "instagram.msg", thread_path: `inbox/synthetic_${thread}`, sender_name: sender, timestamp_ms, ...fields, is_geoblocked_for_viewer: false },
    time: { start_ms: timestamp_ms, precision: "ms" },
  };
}

const PROFILE: ReaderOutput = {
  kind: "profile", key: "person-a",
  content: { type: "instagram.profile", profile_user: [{ title: "", string_map_data: { Username: { href: "", value: "person-a", timestamp: 0 }, Name: { href: "", value: "Person A", timestamp: 0 } } }] },
};

const ONE_TO_ONE: readonly ReaderOutput[] = [
  chat(ONE, "Person B", PAIR),
  msg(ONE, "Person B", "09:00:00.125", { content: "Hello, see you at 6", reactions: [{ reaction: "❤", actor: "Person A", timestamp: at("09:01:00") / 1000 }] }),
  msg(ONE, "Person A", "09:02:00", { photos: [{ uri: `your_instagram_activity/messages/inbox/synthetic_${ONE}/photos/1_n.jpg`, creation_timestamp: at("09:02:00") / 1000 }],
    blobs: [{ hash: PHOTO, bytes: 17, media_type: "image/jpeg", role: "attachment", file: `your_instagram_activity/messages/inbox/synthetic_${ONE}/photos/1_n.jpg` }] }),
  msg(ONE, "Person B", "09:03:00", { share: { link: "https://www.instagram.com/p/AAAAAAAAAA3/", share_text: "A shared synthetic post", original_content_owner: "person-c" } }),
  msg(ONE, "Person A", "09:04:00", { content: "Taken back", is_unsent: true }),
];

const GROUP_THREAD: readonly ReaderOutput[] = [
  chat(GROUP, "Weekend Plans", THREE),
  msg(GROUP, "Person C", "10:00:00", { content: "Who brings snacks?" }),
  msg(GROUP, "Person A", "10:01:00", { content: "I will" }),
];

const RECENT = msg(GROUP, "Person B", "11:00:00", { content: "Recent synthetic words" }, LATER_DAY);

function golden(name: string, text: string): void {
  const path = new URL(name, GOLDEN);
  if (WRITE) writeFileSync(path, text);
  expect(existsSync(path), `${path.pathname} is missing: LIFESTREAM_FIXTURES=write writes it`).toBe(true);
  expect(text).toBe(readFileSync(path, "utf8"));
}

const lines = (text: string) => text.split("\n").filter((line) => line.startsWith("  ")).map((line) => line.trim());

function instagramHome(): { home: TestHome; messages: Family; labels: () => ReturnType<typeof readLabels> } {
  const messages = messagesFamily({ books: FED.labels })(FED.messages);
  const home = new TestHome("families-messages-instagram-", { families: [messages], settings: SETTINGS });
  homes.push(home);
  return { home, messages, labels: () => home.read((view) => readLabels(view, null, NETWORKED)) };
}

describe("Instagram's direct messages on a day: what must be impossible", () => {
  it("the owner's lines print as received once a one-to-one thread names them, before or after the profile lands, a thread party is named otherwise than by its thread's title, or its handle is spelled", () => {
    const { home, labels } = instagramHome();
    expect(home.deliver(SOURCE, at("12:00:00"), GROUP_THREAD).days).toEqual([DAY]);
    expect(lines(home.render(DAY, labels()).txt)).toEqual(["10:00 Person C: Who brings snacks?", "10:01 Person A: I will"]);

    expect(home.deliver(SOURCE, at("12:30:00"), ONE_TO_ONE).days).toEqual([DAY]);
    const before = home.render(DAY, labels());
    expect(lines(before.txt)).toEqual([
      "09:00 Person B: Hello, see you at 6",
      "09:02 the user: [photo]",
      "09:03 Person B: A shared synthetic post [shared post: https://www.instagram.com/p/AAAAAAAAAA3/]",
      "09:04 the user: Taken back",
      "10:00 Person C: Who brings snacks?",
      "10:01 the user: I will",
    ]);
    expect(before.txt).toContain("09:00–09:04 Person B (4)\n");
    expect(before.txt).toContain("10:00–10:01 Weekend Plans (2)\n");

    home.deliver(SOURCE, at("13:00:00"), [PROFILE]);
    const after = home.render(DAY, labels());
    expect(lines(after.txt)).toEqual(lines(before.txt));
    const document = JSON.parse(after.json) as DayDocument;
    home.artifact("instagram-day.json", document);
    golden(`instagram-${DAY}.day.txt`, after.txt);
    golden(`instagram-${DAY}-before-profile.day.txt`, before.txt);

    expect(handleWords({ kind: "network", value: `instagram:thread-${ONE}` }, networksOf(FED.messages))).toBe("Instagram chat");
  });

  it("a group thread that a later, narrower export lists with two participants is two chats on a day, in People or in search", () => {
    const { home, messages, labels } = instagramHome();
    const networks = networksOf(FED.messages);
    const chats = (day: string) => {
      const document = JSON.parse(home.render(day, labels()).json) as DayDocument;
      return document.atoms.filter((atom) => atom.unit.includes(`:instagram:${GROUP}`)).map((atom) => atom.chat);
    };
    expect(home.deliver(SOURCE, at("12:00:00", LATER_DAY), [...ONE_TO_ONE, ...GROUP_THREAD, RECENT]).days).toEqual([DAY, LATER_DAY]);
    expect([...chats(DAY), ...chats(LATER_DAY)]).toEqual(Array(3).fill(`instagram:g${GROUP}`));
    const narrowed = chat(GROUP, "Weekend Plans", NARROWED);
    const newer = msg(GROUP, "Person A", "11:05:00", { content: "Newer synthetic words" }, LATER_DAY);
    expect(home.deliver(SOURCE, at("12:00:00", "2026-09-25"), [narrowed, RECENT, newer]).days).toEqual([LATER_DAY]);
    expect([...chats(DAY), ...chats(LATER_DAY)]).toEqual(Array(4).fill(`instagram:${GROUP}`));
    expect(lines(home.render(DAY, labels()).txt).slice(-2)).toEqual(["10:00 Weekend Plans: Who brings snacks?", "10:01 the user: I will"]);
    expect(lines(home.render(LATER_DAY, labels()).txt)).toEqual(["11:00 Weekend Plans: Recent synthetic words", "11:05 the user: Newer synthetic words"]);

    const built = labels();
    const parts = home.extracts("messages").filter((row) => (row.content as unknown as ChatDay).chat === GROUP)
      .map((row) => chatDayPart(row.content, SETTINGS, networks, built));
    expect(parts.map((part) => [part.chat, resolveChat(networks, part.network, part.chat, built), part.other])).toEqual(
      Array(2).fill([GROUP, GROUP, { id: `thread-${GROUP}`, kind: "network" }]),
    );

    const who = home.texts(messages).filter((each) => each.record.startsWith(`${SOURCE} msg ${GROUP}:`)).map((each) => each.text?.who ?? []);
    expect(who).toHaveLength(4);
    for (const each of who) expect(each).toContain(`instagram:thread-${GROUP}`);
  });
});
