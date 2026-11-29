import { describe, expect, it } from "vitest";
import { faults, read } from "./answer-types.js";
import { isTimedSchema, TIMED_TRANSCRIPT } from "./transcript.js";

describe("the timed transcript", () => {
  it("is a type inside the answer subset whose every member of a segment is nullable, so a missing one costs that segment only, its times clock strings", () => {
    expect(faults(TIMED_TRANSCRIPT)).toEqual([]);
    expect(read(TIMED_TRANSCRIPT, '{"segments":[{"start":"00:00","end":"00:01.5","text":"Hello."},{"start":"00:02"}]}')).toEqual({
      value: { segments: [{ start: "00:00", end: "00:01.5", text: "Hello." }, { start: "00:02", end: null, text: null }] },
    });
    expect(read(TIMED_TRANSCRIPT, '{"segments":[]}')).toEqual({ value: { segments: [] } });
    expect(read(TIMED_TRANSCRIPT, '{"segments":[{"start":65,"end":"01:06","text":"Hello."}]}')).toEqual({ violations: [expect.stringContaining("start")] });
  });

  it("is known by its bare type, its descriptions aside, and no other type is", () => {
    expect(isTimedSchema(JSON.parse(JSON.stringify(TIMED_TRANSCRIPT)))).toBe(true);
    expect(isTimedSchema({ ...TIMED_TRANSCRIPT, description: "one side of a call" })).toBe(true);
    expect(isTimedSchema({ type: "object", properties: { segments: { type: "array", items: { type: "string" } } }, required: ["segments"], additionalProperties: false })).toBe(false);
    expect(isTimedSchema({ type: "object", properties: {}, required: [], additionalProperties: false })).toBe(false);
  });
});
