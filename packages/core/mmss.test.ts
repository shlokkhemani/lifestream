import { describe, expect, it } from "vitest";
import { mmss, mmssSeconds } from "./mmss.js";

describe("a clock time into the audio", () => {
  it("reads minutes and seconds, with hours and a fraction when stated, and nothing else", () => {
    expect(["00:00", "01:05", "1:05", "09:59", "105:00", "01:05.5", "01:05.28", "1:00:05", "1:00:05.125", " 02:30 "].map(mmssSeconds))
      .toEqual([0, 65, 65, 599, 6_300, 65.5, 65.28, 3_605, 3_605.125, 150]);
    expect(["", "65", "1:5", "01:60", "01:05.", "01:05.1234", "1:60:00", "-01:05", "01:05s", "1:2:03", "1,05"].map(mmssSeconds)).toEqual(Array(11).fill(null));
  });

  it("writes seconds as minutes and seconds, hours from the first, the fraction to the millisecond with no trailing zero, and reads back what it wrote", () => {
    expect([0, 65, 65.28, 599.999, 3_599.9996, 3_605.125, 1.2].map(mmss)).toEqual(["00:00", "01:05", "01:05.28", "09:59.999", "1:00:00", "1:00:05.125", "00:01.2"]);
    for (const seconds of [0, 0.08, 61.44, 599.92, 600, 3_725.5]) expect(mmssSeconds(mmss(seconds))).toBe(seconds);
  });
});
