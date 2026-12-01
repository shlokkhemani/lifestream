import { describe, expect, it } from "vitest";
import { declarations, imports as declared, providers } from "@lifestreamprotocol/connect";
import { lookImport } from "./imports.js";
import { zip } from "./test/support.js";

const drive = (await import(new URL("../connect/test/drive.ts", import.meta.url).href)) as typeof import("../connect/test/drive.js");
const instagram = (await import(new URL("../connect/social/instagram/test/fixtures.ts", import.meta.url).href)) as typeof import("../connect/social/instagram/test/fixtures.js");
const threads = (await import(new URL("../connect/social/threads/test/fixtures.ts", import.meta.url).href)) as typeof import("../connect/social/threads/test/fixtures.js");

const KINDS = declared.importKinds(declarations(), providers().flatMap((provider) => provider.readers));
const kind = (id: string) => declared.importKind(KINDS, id)!;
const NO_META = { get: () => undefined };

async function look(handedTo: string, members: Readonly<Record<string, Buffer>>) {
  const home = drive.openTestHome("import-look-");
  const delivery = drive.deliver(home, "upload:local:macbook-pro-0001", { "download.zip": zip(Object.entries(members)) }, {}, 0);
  const looked = await lookImport(kind(handedTo), delivery, home.blobs, NO_META, null, { offered: KINDS, present: () => true });
  return [looked.refused, looked.named, looked.account];
}

describe("the look at a download handed to a kind", () => {
  it("takes another kind's download for its own and asks whose it is, or refuses its own, or words a download that claims none of its members otherwise", async () => {
    expect(Object.keys(instagram.exportMembers()).some((path) => declared.isOfKind(kind("threads"), [path]))).toBe(true);
    expect(await look("threads", instagram.exportMembers())).toEqual(["This file belongs to Instagram: drop it there.", [], null]);
    expect(await look("instagram", threads.exportMembers())).toEqual(["This file isn’t for Instagram", [], null]);
    expect(await look("threads", threads.exportMembers())).toEqual([null, [threads.HANDLE], threads.HANDLE]);
    expect(await look("instagram", instagram.exportMembers())).toEqual([null, [instagram.HANDLE], instagram.HANDLE]);
  });
});
