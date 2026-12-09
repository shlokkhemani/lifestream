import { describe, expect, it } from "vitest";
import { addressTransport } from "./address.js";

describe("the Other server transport", () => {
  it("lists each model the server names, its declared one first, each suggested for Photos, Text and Chat, so Default models lists it (GitHub issue #27)", async () => {
    const asked: string[] = [];
    const fetcher = (async (url: string) => {
      asked.push(url);
      return Response.json({ data: [{ id: "synthetic-served" }, { id: "synthetic-served" }, { id: "" }, { id: "synthetic-other" }] });
    }) as typeof fetch;
    const transport = addressTransport({ url: "http://127.0.0.1:9931/v1/", input: ["text"], model: "synthetic-declared", held: () => true, key: () => undefined, fetch: fetcher });
    const listed = await transport.list!();
    expect(asked).toEqual(["http://127.0.0.1:9931/v1/models"]);
    expect(listed.map(({ model, input, tools, suggested }) => ({ model, input, tools, suggested }))).toEqual([
      { model: "synthetic-served", input: ["text"], tools: true, suggested: ["pictures", "text", "chat"] },
      { model: "synthetic-other", input: ["text"], tools: true, suggested: ["pictures", "text", "chat"] },
    ]);
    expect((await transport.models()).map(({ model, suggested }) => [model, suggested])).toEqual([["synthetic-declared", ["pictures", "text", "chat"]]]);
  });
});
