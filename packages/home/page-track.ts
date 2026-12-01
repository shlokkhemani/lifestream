import { sha256 } from "@lifestreamprotocol/core";
import type { AnswerOf, Body, PageAsk, PageHandler } from "./pages.js";
import { refuse } from "./refusal.js";

export interface TrackReads {
  read(ask: PageAsk, params: { readonly track: string; readonly artist: string | null; readonly cursor: string | null }): {
    readonly position: string;
    readonly body: Body<AnswerOf<"track">>;
  };
}

const PARAMS = ["track", "artist", "cursor"] as const;

export function trackPage(reads: TrackReads): PageHandler<AnswerOf<"track">> {
  return {
    params: PARAMS,
    open(ask, use) {
      const track = ask.query.get("track");
      if (track === null || track === "") refuse(422, "BAD_PARAMETER", "track is required");
      const rawArtist = ask.query.get("artist");
      const artist = rawArtist !== null && rawArtist !== "" ? rawArtist : null;
      const rawCursor = ask.query.get("cursor");
      const cursor = rawCursor !== null && rawCursor !== "" ? rawCursor : null;
      const { position, body } = reads.read(ask, { track, artist, cursor });
      return use({ position, inputs: [sha256(JSON.stringify(body))], counting: false, build: () => body });
    },
  };
}
