import { describe, expect, it } from "vitest";
import type { DaySettings } from "@lifestreamprotocol/core";
import { buildLabels } from "../shared/labels.js";
import type { RecordState } from "../shared/people.js";
import { FED } from "../test/fed.js";
import { factsConform, insertKeepsFacts } from "../test/facts.js";
import { dayInput, type Content } from "../test/day-input.js";
import { notesFamily, type Meeting, type Note } from "./family.js";

const SETTINGS: DaySettings = { zone: "America/New_York", day_start_hour: 4 };
const NOTES = notesFamily({ books: FED.labels, calls: FED.calls })(FED.notes);
const ACCOUNT = "person-a@example.com";
const SOURCE = `granola:${ACCOUNT}:macbook-pro-0001`;
const at = (local: string) => Date.parse(`${local}-04:00`);

function meeting(key: string, said: Partial<Meeting> & Pick<Meeting, "start_ms" | "end_ms">): Content {
  const content: Meeting = { product: "granola", source: SOURCE, key, title: key, people: ["Person B", "Person C"], call: null, ...said };
  return { unit: `granola:${ACCOUNT}/${key}`, content, start_ms: content.start_ms, end_ms: content.end_ms };
}

const NOTE: Note = {
  source: `apple-notes:${ACCOUNT}:macbook-pro-0001`, key: "n1", title: "Groceries", locked: false, trashed: false,
  start_ms: at("2026-10-25T10:00"), end_ms: null, excerpt: "Milk", words: 2,
};
const RECORD: Content[] = [
  meeting("review", { start_ms: at("2026-10-25T09:00"), end_ms: at("2026-10-25T09:33") }),
  meeting("late", { start_ms: at("2026-10-25T03:30"), end_ms: at("2026-10-25T04:30") }),
  meeting("open", { start_ms: at("2026-10-25T15:00"), end_ms: null }),
  { unit: `apple-notes:${ACCOUNT}/n1`, content: NOTE, start_ms: NOTE.start_ms, end_ms: null },
];
const PERSON_B: RecordState = {
  record: {
    slug: "person-b", name: "Person B", full_name: null, show: "name", entity: "person", relationship: null, hidden: false, me: false,
    anchor: { kind: "phone", value: "+15550000002" }, handles: [], excluded: [], dismissed: [], merged_into: null, also_called: [],
  },
  since: new Map(), me_since: null, merged_since: null,
};
const input = (day: string, contents: readonly Content[] = RECORD) => dayInput(NOTES, day, contents, SETTINGS);
const facts = (day: string, contents?: readonly Content[]) => NOTES.day(input(day, contents)).facts;

describe("notes facts", () => {
  it("a meeting states one fact, its id its unit whichever copy is shown, and a note none", () => {
    const moved = meeting("review", { source: `granola:${ACCOUNT}:mac-mini`, start_ms: at("2026-10-25T09:00"), end_ms: at("2026-10-25T09:40"), title: "Review, renamed" });
    const review = facts("2026-10-25").find((fact) => fact.keys["title"] === "review")!;
    expect(facts("2026-10-25", [moved])[0]!.id).toBe(review.id);
    expect(facts("2026-10-25").map((fact) => fact.keys["title"]).sort()).toEqual(["open", "review"]);
    expect([review.measures, review.who]).toEqual([{ minutes: 33 }, []]);
  });

  it("a meeting's recorded minutes stay whole on the day it began; one with no end states none", () => {
    expect(facts("2026-10-24").map((fact) => [fact.keys["title"], fact.measures])).toEqual([["late", { minutes: 60 }]]);
    expect(facts("2026-10-25").find((fact) => fact.keys["title"] === "open")!.measures).toEqual({});
  });

  it("a meeting held on a call names the call's handles as attendees and rests on both records; one on no call rests on its own", () => {
    const call = { record: { source: "test-calls:other@example.com:iphone-aa01", kind: "call", key: "CALL-0001" }, handles: ["phone:+15550000002"], other: { id: "+15550000002", kind: "phone" } };
    const held = meeting("held", { start_ms: at("2026-10-25T11:00"), end_ms: at("2026-10-25T11:30"), people: [], call });
    const [fact] = facts("2026-10-25", [held]);
    expect(fact!.who).toEqual([{ handle: "phone:+15550000002", role: "attendee" }]);
    expect(fact!.from).toEqual({ units: [held.unit], record: { source: SOURCE, kind: "note", key: "held" }, accounts: [`granola:${ACCOUNT}`, "test-calls:other@example.com"] });
    const review = facts("2026-10-25").find((each) => each.keys["title"] === "review")!;
    expect(review.from.alone).toBe(true);
    expect(review.from.accounts).toBeUndefined();
  });

  it("a meeting held on a one-to-one call prints the call's other party without resting on the call, or prints one the meeting already names twice", () => {
    const call = { record: { source: "test-calls:other@example.com:iphone-aa01", kind: "call", key: "CALL-0001" }, handles: ["phone:+15550000002"], other: { id: "+15550000002", kind: "phone" } };
    const labels = buildLabels({ people: [PERSON_B], places: [] });
    const lineOf = (said: Partial<Meeting>) => {
      const held = meeting("held", { start_ms: at("2026-10-25T11:00"), end_ms: at("2026-10-25T11:32"), people: [], call, ...said });
      return NOTES.day(dayInput(NOTES, "2026-10-25", [held], SETTINGS, { labels })).lines[0]!;
    };
    const named = lineOf({});
    expect(named.text).toBe("Meeting “held” with Person B, 32 min");
    expect(named.text.slice(named.names![0]!.start, named.names![0]!.end)).toBe("Person B");
    expect(named.accounts).toEqual([`granola:${ACCOUNT}`, "test-calls:other@example.com"]);
    const already = lineOf({ people: ["Person B"] });
    expect([already.text, already.accounts, already.names]).toEqual(["Meeting “held” with Person B, 32 min", undefined, undefined]);
    const group = lineOf({ call: { ...call, other: null } });
    expect([group.text, group.accounts]).toEqual(["Meeting “held”, 32 min", undefined]);
  });

  it("holds to F1's conformance: order, one day's statement and an inserted line", () => {
    expect(factsConform(NOTES, ["2026-10-24", "2026-10-25"].map((day) => input(day)))).toEqual([]);
    const earlier = meeting("early", { start_ms: at("2026-10-25T08:00"), end_ms: at("2026-10-25T08:15") });
    expect(insertKeepsFacts(NOTES, input("2026-10-25"), input("2026-10-25", [earlier, ...RECORD]))).toEqual([]);
  });
});
