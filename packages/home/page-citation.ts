import { sha256 } from "@lifestreamprotocol/core";
import type { AnswerOf, Body, PageAsk, PageHandler } from "./pages.js";
import { refuse } from "./refusal.js";

export interface CitationReads {
  read(ask: PageAsk, params: { readonly ref: string; readonly cursor: string | null }): {
    readonly position: string;
    readonly body: Body<AnswerOf<"citation">>;
  };
}

const PARAMS = ["ref", "cursor"] as const;

export function citationPage(reads: CitationReads): PageHandler<AnswerOf<"citation">> {
  return {
    params: PARAMS,
    open(ask, use) {
      const ref = ask.query.get("ref");
      if (ref === null || ref === "") refuse(422, "BAD_PARAMETER", "ref is required");
      const rawCursor = ask.query.get("cursor");
      const cursor = rawCursor !== null && rawCursor !== "" ? rawCursor : null;
      const { position, body } = reads.read(ask, { ref, cursor });
      return use({ position, inputs: [sha256(JSON.stringify(body))], counting: false, build: () => body });
    },
  };
}
