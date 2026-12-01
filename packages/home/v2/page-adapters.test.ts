import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openHome, openHomeFolder, type DaySettings, type HomeFolder } from "@lifestreamprotocol/core";
import { searchFileOf, type IndexedDay } from "../search-index.js";
import { screenFileOf } from "../screen-index.js";
import { encodeGroupRowRef } from "./handles.js";
import { screenV2BuildingFile, screenV2FileOf } from "./screen-db.js";
import { HOME_FILE, HOME_FORMAT } from "../lifecycle.js";
import { IndexV2, searchV2FileOf } from "./index-db.js";
import { citationOnV2, recordOnV2, screenOnV2, servedRetrieval, v2Filling } from "./page-adapters.js";

const CLOCK: DaySettings = { zone: "UTC", day_start_hour: 0 };
const MOVED_CLOCK: DaySettings = { zone: "Asia/Kolkata", day_start_hour: 4 };
const FIRST = "2026-11-01";
const SECOND = "2026-11-02";

let root: string;
let folder: HomeFolder;
let machine: string;
let file: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lifestream-served-retrieval-"));
  writeFileSync(join(root, HOME_FILE), JSON.stringify({ format: HOME_FORMAT, id: "home-test", created: "2026-10-01T00:00:00Z" }));
  folder = openHomeFolder(root);
  openHome(folder, "migrate").close();
  machine = join(root, "machine");
  file = searchV2FileOf(root, machine);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function published(clock: DaySettings = CLOCK): IndexV2 {
  IndexV2.write(folder, file, () => true, 0, { clock, meaning: false }).finish();
  return IndexV2.write(folder, file, () => true, 0, { clock, meaning: false });
}

function filled(): void {
  const index = published();
  index.markDaysFilled([]);
  index.close();
}

function kept(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
}

function dayOf(day: string): IndexedDay {
  const start = Date.parse(`${day}T00:00:00Z`);
  return { inputs: `sha256:${day}`, mtime_us: 100, atoms: [], facts: { window: { start_ms: start, end_ms: start + 86_400_000 }, facts: [] } };
}

describe("the retrieval the home serves: v2 only when it is set and the v2 index has read every day", () => {
  it("serves v1 while a day file is unread in the v2 index, and v2 once every day is read", () => {
    const index = published();
    expect([servedRetrieval("v2", folder, machine), v2Filling("v2", folder, machine)]).toEqual(["v1", true]);
    index.day(FIRST, dayOf(FIRST));
    index.unread(new Map([[SECOND, 200]]));
    index.markDaysFilled([FIRST, SECOND]);
    expect([servedRetrieval("v2", folder, machine), v2Filling("v2", folder, machine)]).toEqual(["v1", true]);
    index.day(SECOND, dayOf(SECOND));
    index.markDaysFilled([FIRST, SECOND]);
    index.close();
    expect([servedRetrieval("v2", folder, machine), v2Filling("v2", folder, machine)]).toEqual(["v2", false]);
  });

  it("an unread day whose file is gone holds nothing back", () => {
    const index = published();
    index.day(FIRST, dayOf(FIRST));
    index.unread(new Map([[SECOND, 200]]));
    index.markDaysFilled([FIRST]);
    index.close();
    expect(servedRetrieval("v2", folder, machine)).toBe("v2");
  });

  it("serves v1 when the setting is v1, whatever the index holds, and when no v2 index exists", () => {
    expect([servedRetrieval("v2", folder, machine), servedRetrieval("v1", folder, machine)]).toEqual(["v1", "v1"]);
    const index = published();
    index.markDaysFilled([]);
    index.close();
    expect([servedRetrieval("v1", folder, machine), v2Filling("v1", folder, machine)]).toEqual(["v1", false]);
    expect(servedRetrieval("v2", folder, machine)).toBe("v2");
  });

  it("an index built again serves v1 until it too has read every day", () => {
    const first = published();
    first.markDaysFilled([]);
    first.close();
    expect(servedRetrieval("v2", folder, machine)).toBe("v2");
    published(MOVED_CLOCK).close();
    expect(servedRetrieval("v2", folder, machine)).toBe("v1");
  });

  it("a day file the index holds no row for holds v2 back", () => {
    const index = published();
    index.day(FIRST, dayOf(FIRST));
    index.markDaysFilled([FIRST, SECOND]);
    expect(servedRetrieval("v2", folder, machine)).toBe("v1");
    index.day(SECOND, dayOf(SECOND));
    index.markDaysFilled([FIRST, SECOND]);
    index.close();
    expect(servedRetrieval("v2", folder, machine)).toBe("v2");
  });

  it("serves v1 while the v2 screen index is unpublished or building beside a v1 screen index, and v2 once it is published", () => {
    filled();
    const v1Screen = screenFileOf(searchFileOf(root, machine));
    const v2Screen = screenV2FileOf(root, machine);
    kept(screenV2BuildingFile(v2Screen));
    expect(servedRetrieval("v2", folder, machine)).toBe("v2");
    kept(v1Screen);
    expect([servedRetrieval("v2", folder, machine), screenOnV2("v2", folder, machine)]).toEqual(["v1", false]);
    kept(v2Screen);
    expect([servedRetrieval("v2", folder, machine), v2Filling("v2", folder, machine)]).toEqual(["v1", true]);
    rmSync(screenV2BuildingFile(v2Screen));
    expect([servedRetrieval("v2", folder, machine), screenOnV2("v2", folder, machine), recordOnV2("v2", folder, machine)]).toEqual(["v2", true, true]);
  });

  it("opens a citation through v2 only once v2 is served, or when its ref is v2's", () => {
    const v1Ref = "row:messages:2026-11-01:chat-0001";
    const v2Ref = encodeGroupRowRef({ collection: "messages", time: { from: FIRST, to: SECOND } });
    kept(searchFileOf(root, machine));
    const index = published();
    expect([citationOnV2("v2", folder, machine, v1Ref), citationOnV2("v2", folder, machine, v2Ref), recordOnV2("v2", folder, machine)]).toEqual([false, true, false]);
    index.markDaysFilled([]);
    index.close();
    expect([citationOnV2("v2", folder, machine, v1Ref), citationOnV2("v1", folder, machine, v1Ref)]).toEqual([true, false]);
    rmSync(searchFileOf(root, machine));
    expect(citationOnV2("v1", folder, machine, v1Ref)).toBe(true);
  });
});
