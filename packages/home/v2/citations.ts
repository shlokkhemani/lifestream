import { createHash } from "node:crypto";
import { instantIn, type JsonObject } from "@lifestreamprotocol/core";
import type {
  V2EpisodeHandleMeta,
  V2GroupHandleMeta,
  V2HandleEntry,
  V2ItemHandleMeta,
  V2OpensDay,
  V2PersonHandleMeta,
  V2PlaceHandleMeta,
  V2ThreadHandleMeta,
} from "@lifestreamprotocol/model";
import { makeRef, personRef } from "../refs.js";
import { Refusal } from "../refusal.js";
import {
  REFS_CHARS,
  REFS_MOST,
  type Citation,
  type DescribeAnswer,
  type Opens,
} from "../search-contract.js";
import { ALL_CITED_BLOCK_RE, HANDLE_RE } from "./contract.js";
import { decodeGroupRowRef } from "./handles.js";

export const V2_CITED_HANDLE_RE = HANDLE_RE;
export { ALL_CITED_BLOCK_RE };

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;
const FOCUS_RE = /^(?:rec:\S+ \S+ \S.*|u:\S.*)$/su;
const IMAGE_BLOB_RE = /^sha256:[0-9a-f]{64}$/u;

export interface ResolveV2CitationsOptions {
  readonly describe?: ((refs: readonly string[]) => Promise<DescribeAnswer>) | undefined;
  readonly preDescribed?: ReadonlyMap<string, Citation> | null | undefined;
  readonly zone: string;
  readonly log: (line: JsonObject) => void;
}

export interface ResolvedV2Citations {
  readonly refs: { handle: string; ref: string }[];
  readonly citations: Record<string, Citation>;
}

export function citedHandlesIn(text: string): string[] {
  return [...new Set([...text.matchAll(ALL_CITED_BLOCK_RE)].flatMap((match) => match[1]!.split(/\s*,\s*/u)))];
}

function safeInstant(ms: number | undefined, zone: string): string | undefined {
  if (ms === undefined || !Number.isSafeInteger(ms)) return undefined;
  try {
    return instantIn(ms, zone);
  } catch {
    return undefined;
  }
}

function opensFromDay(opens: V2OpensDay | undefined, fallbackDay?: string, fallbackFocus?: string): Opens {
  const day = opens !== undefined && DAY_RE.test(opens.day)
    ? opens.day
    : (fallbackDay !== undefined && DAY_RE.test(fallbackDay) ? fallbackDay : undefined);
  if (day === undefined) return { page: "read" };
  const candidateFocus = opens?.focus ?? fallbackFocus;
  const focus = candidateFocus !== undefined && FOCUS_RE.test(candidateFocus) ? candidateFocus : undefined;
  return { page: "days", day, ...(focus === undefined ? {} : { focus }) };
}

export function stripPrefix(value: string, prefix: string): string {
  return value.startsWith(prefix) && value.length > prefix.length ? value.slice(prefix.length) : value;
}

export function sameDigest16(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function callaudioLineRef(entry: V2HandleEntry, meta: V2ItemHandleMeta): string | undefined {
  if (
    meta.family !== "callaudio"
    || !DAY_RE.test(meta.day)
    || meta.unit === undefined
    || meta.unit.trim() === ""
    || (meta.item === undefined && meta.at_ms === undefined)
  ) {
    return undefined;
  }
  const item = meta.item !== undefined && meta.item.trim() !== "" ? meta.item : null;
  return makeRef("line", { day: meta.day, same: sameDigest16(entry.target_key), m: 0, unit: meta.unit, item });
}

function canonicalItemRef(entry: V2HandleEntry, meta: V2ItemHandleMeta): string {
  if (meta.record !== undefined) {
    return makeRef("record", { source: meta.record.source, kind: meta.record.kind, key: meta.record.key });
  }
  if (meta.image_blob !== undefined && IMAGE_BLOB_RE.test(meta.image_blob)) {
    return makeRef("picture", { image: meta.image_blob });
  }
  if (DAY_RE.test(meta.day)) {
    const unit = meta.unit !== undefined && meta.unit.trim() !== "" ? meta.unit : entry.target_key;
    const item = meta.item !== undefined && meta.item.trim() !== "" ? meta.item : null;
    return makeRef("line", { day: meta.day, same: sameDigest16(entry.target_key), m: 0, unit, item });
  }
  return entry.target_key;
}

function fallbackItemCitation(entry: V2HandleEntry, meta: V2ItemHandleMeta, ref: string, zone: string): Citation {
  const day = DAY_RE.test(meta.day) ? meta.day : undefined;
  const at = safeInstant(meta.at_ms, zone);
  const title = meta.title.trim() !== "" ? meta.title : undefined;
  const chat = meta.chat_key !== undefined && meta.chat_key.trim() !== ""
    ? makeRef("chat", { key: meta.chat_key })
    : undefined;
  const defaultFocus = meta.record !== undefined
    ? `rec:${meta.record.source} ${meta.record.kind} ${meta.record.key}`
    : (meta.unit !== undefined && meta.unit.trim() !== "" ? `u:${meta.unit}` : undefined);
  const opens = opensFromDay(meta.opens, day, defaultFocus);
  const placed = {
    ...(day === undefined ? {} : { day }),
    ...(at === undefined ? {} : { at }),
    ...(title === undefined ? {} : { title }),
    ...(chat === undefined ? {} : { chat }),
  };

  if (meta.family === "photos" && meta.image_blob !== undefined && meta.image_blob.trim() !== "") {
    const image = meta.image_blob.startsWith("sha256:") ? meta.image_blob : `sha256:${meta.image_blob}`;
    return {
      ref,
      kind: "photo",
      image,
      opens,
      ...placed,
    };
  }
  if (meta.family === "messages") {
    return { ref, kind: "message", opens, ...placed };
  }
  if (meta.family === "ai") {
    return { ref, kind: "turn", opens, ...placed };
  }
  if (meta.record !== undefined) {
    return { ref, kind: "record", opens, ...placed };
  }
  return { ref, kind: "line", opens, ...placed };
}

function episodeCitation(entry: V2HandleEntry, meta: V2EpisodeHandleMeta, zone: string): Citation {
  const atMs = meta.matched_at_ms ?? meta.start_ms;
  const ref = DAY_RE.test(meta.day)
    ? makeRef("window", {
        machine: meta.machine.trim() !== "" ? meta.machine : "unknown",
        day: meta.day,
        app: meta.app.trim() !== "" ? meta.app : "Screen",
        site: meta.site ?? "",
        name: meta.title,
        at_ms: Number.isSafeInteger(atMs) ? Math.trunc(atMs) : null,
      })
    : entry.target_key;
  const at = safeInstant(atMs, zone);
  const opens = opensFromDay(meta.opens, meta.day);
  return {
    ref,
    kind: "window",
    day: meta.day,
    app: meta.app,
    title: meta.title.trim() !== "" ? meta.title : meta.app,
    ...(at === undefined ? {} : { at }),
    opens,
  };
}

function decodedGroupN(rowRef: string): number {
  const decoded = decodeGroupRowRef<{ readonly collection: string; readonly n?: unknown }>(rowRef);
  return decoded !== null && typeof decoded.n === "number" && Number.isInteger(decoded.n) && decoded.n > 0
    ? decoded.n
    : 0;
}

function groupCitation(meta: V2GroupHandleMeta, described?: Citation): Citation {
  const embedded = decodedGroupN(meta.row_ref);
  const n = embedded > 0
    ? embedded
    : (described?.kind === "row" && described.n > 0 ? described.n : 0);
  return {
    ref: meta.row_ref,
    kind: "row",
    asked: meta.title.trim() !== "" ? meta.title : meta.collection,
    n,
    opens: { page: "read" },
  };
}

function personCitation(meta: V2PersonHandleMeta): Citation {
  return {
    ref: personRef({ id: meta.entity_id, handles: [] }),
    kind: "person",
    name: meta.title,
    opens: { page: "people", id: meta.entity_id },
  };
}

function threadCitation(entry: V2HandleEntry, meta: V2ThreadHandleMeta): Citation {
  const ref = meta.thread_key.trim() !== ""
    ? makeRef("chat", { key: meta.thread_key })
    : entry.target_key;
  const opens = meta.opens !== undefined && DAY_RE.test(meta.opens.day)
    ? opensFromDay(meta.opens)
    : ({ page: "read" } as const);
  return {
    ref,
    kind: "chat",
    name: meta.title,
    opens,
  };
}

function placeCitation(meta: V2PlaceHandleMeta): Citation {
  const rawPlaceId = stripPrefix(meta.place_id, "place:");
  return {
    ref: makeRef("place", { id: rawPlaceId }),
    kind: "place",
    name: meta.title,
    opens: { page: "places", id: rawPlaceId },
  };
}

function describedAtOnce(refs: readonly { handle: string; ref: string }[]): { handle: string; ref: string }[] {
  let chars = 0;
  const taken = refs.slice(0, REFS_MOST).filter(({ ref }) => (chars += ref.length) <= REFS_CHARS);
  return taken.length === 0 ? refs.slice(0, 1) : taken;
}

export async function describeRefsBatch(
  describe: ResolveV2CitationsOptions["describe"],
  refs: readonly { handle: string; ref: string }[],
  log: ResolveV2CitationsOptions["log"],
): Promise<Map<string, Citation> | undefined> {
  if (describe === undefined) return undefined;
  const out = new Map<string, Citation>();
  if (refs.length === 0) return out;

  for (let left = [...refs]; left.length > 0;) {
    const batch = describedAtOnce(left);
    let answer: DescribeAnswer;
    try {
      answer = await describe(batch.map(({ ref }) => ref));
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      if (error.code === "TOO_BROAD") {
        left = left.slice(1);
        continue;
      }
      log({ event: "citations_unsaid", code: error.code });
      return undefined;
    }
    if (answer.described.length === 0) {
      left = left.slice(1);
      continue;
    }
    answer.described.forEach((cited, index) => {
      const target = batch[index];
      if (target !== undefined) out.set(target.handle, cited);
    });
    left = [...batch.slice(answer.described.length), ...left.slice(batch.length)];
  }
  return out;
}

export function v2DescribeTargets(entries: readonly V2HandleEntry[]): { handle: string; ref: string }[] {
  const targets: { handle: string; ref: string }[] = [];
  for (const entry of entries) {
    if (entry.meta.kind === "group") {
      if (decodedGroupN(entry.meta.row_ref) === 0) {
        targets.push({ handle: entry.handle, ref: entry.meta.row_ref });
      }
      continue;
    }
    if (entry.meta.kind !== "item") continue;
    const lineRef = callaudioLineRef(entry, entry.meta);
    if (lineRef !== undefined) {
      targets.push({ handle: entry.handle, ref: lineRef });
    } else if (entry.meta.record !== undefined) {
      targets.push({ handle: entry.handle, ref: canonicalItemRef(entry, entry.meta) });
    }
  }
  return targets;
}

export async function resolveV2Citations(
  entries: readonly V2HandleEntry[],
  opts: ResolveV2CitationsOptions,
): Promise<ResolvedV2Citations> {
  const itemRefs = new Map<string, string>();
  const callaudioEntries: { entry: V2HandleEntry; meta: V2ItemHandleMeta }[] = [];

  for (const entry of entries) {
    if (entry.meta.kind === "item") {
      itemRefs.set(entry.handle, canonicalItemRef(entry, entry.meta));
      if (callaudioLineRef(entry, entry.meta) !== undefined && entry.meta.record !== undefined) {
        callaudioEntries.push({ entry, meta: entry.meta });
      }
    }
  }

  let describedMap: Map<string, Citation> | undefined;
  if (opts.preDescribed === undefined) {
    describedMap = await describeRefsBatch(opts.describe, v2DescribeTargets(entries), opts.log);
  } else if (opts.preDescribed !== null) {
    describedMap = new Map(opts.preDescribed);
  }

  if (describedMap !== undefined && opts.describe !== undefined && callaudioEntries.length > 0) {
    const fallbacks: { handle: string; ref: string }[] = [];
    for (const { entry, meta } of callaudioEntries) {
      const first = describedMap.get(entry.handle);
      if (first === undefined || first.kind === "gone") {
        fallbacks.push({ handle: entry.handle, ref: makeRef("record", meta.record!) });
      }
    }
    if (fallbacks.length > 0) {
      const fallbackMap = await describeRefsBatch(opts.describe, fallbacks, opts.log);
      if (fallbackMap !== undefined) {
        for (const [handle, cited] of fallbackMap) {
          describedMap.set(handle, cited);
        }
      }
    }
  }

  const refs: { handle: string; ref: string }[] = [];
  const citations: Record<string, Citation> = {};

  for (const entry of entries) {
    const { meta } = entry;
    let resolved: Citation;
    switch (meta.kind) {
      case "item": {
        const ref = itemRefs.get(entry.handle) ?? canonicalItemRef(entry, meta);
        const described = describedMap?.get(entry.handle);
        resolved = described !== undefined && described.kind !== "gone"
          ? described
          : fallbackItemCitation(entry, meta, ref, opts.zone);
        break;
      }
      case "episode":
        resolved = episodeCitation(entry, meta, opts.zone);
        break;
      case "group":
        resolved = groupCitation(meta, describedMap?.get(entry.handle));
        break;
      case "person":
        resolved = personCitation(meta);
        break;
      case "thread":
        resolved = threadCitation(entry, meta);
        break;
      case "place":
        resolved = placeCitation(meta);
        break;
    }
    refs.push({ handle: entry.handle, ref: resolved.ref });
    citations[entry.handle] = resolved;
  }

  return { refs, citations };
}
