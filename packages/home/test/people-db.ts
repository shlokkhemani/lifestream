import Database from "better-sqlite3";
import type { JsonObject } from "@lifestreamprotocol/core";
import { writeEntityDirectory, type EntityDirInput, type EntityThreadInput } from "../directory.js";
import { fillPrepared, PEOPLE } from "../prepared.js";
import { canonicalHandle } from "../v2/index-facts.js";

export function aliasRows(entries: readonly EntityDirInput[]): Map<string, JsonObject> {
  const rows = new Map<string, JsonObject>();
  for (const entry of entries) {
    if (entry.type === "thread" || entry.type === "place") continue;
    rows.set(entry.entity_id, { id: entry.entity_id });
    for (const handle of entry.handles ?? []) {
      for (const spelled of [handle.id, handle.value]) {
        if (spelled.trim() !== "") rows.set(canonicalHandle(spelled), { id: entry.entity_id });
      }
    }
  }
  return rows;
}

export function openPeopleDb(
  entries: readonly EntityDirInput[],
  threads: readonly EntityThreadInput[] = [],
  alias: Map<string, JsonObject> = aliasRows(entries),
): Database.Database {
  const db = new Database(":memory:");
  fillPrepared(db, PEOPLE, {
    rows: new Map([["alias", alias]]),
    position: "1",
    own: (each) => writeEntityDirectory(each, entries, threads),
  });
  return db;
}
