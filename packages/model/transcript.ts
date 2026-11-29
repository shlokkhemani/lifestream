import { canonical, type JsonObject } from "@lifestreamprotocol/core";
import { bare } from "./answer-types.js";

export const TIMED_TRANSCRIPT: JsonObject = {
  type: "object",
  properties: {
    segments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          start: { type: ["string", "null"] },
          end: { type: ["string", "null"] },
          text: { type: ["string", "null"] },
        },
        required: ["start", "end", "text"],
        additionalProperties: false,
      },
    },
  },
  required: ["segments"],
  additionalProperties: false,
};

export interface TimedSegment {
  readonly start: string | null;
  readonly end: string | null;
  readonly text: string | null;
}

export interface TimedTranscript {
  readonly segments: readonly TimedSegment[];
}

const TIMED = canonical(TIMED_TRANSCRIPT);

export function isTimedSchema(schema: JsonObject): boolean {
  return canonical(bare(schema)) === TIMED;
}
