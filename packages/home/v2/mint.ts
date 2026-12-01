import { createHash } from "node:crypto";
import {
  civilDay,
  TYPES,
  type DaySettings,
  type JsonObject,
  type RecordRef,
  type Type,
} from "@lifestreamprotocol/core";
import type {
  CallItem,
  OutboundRef,
  V2EpisodeHandleMeta,
  V2GroupHandleMeta,
  V2ItemHandleMeta,
  V2PersonHandleMeta,
  V2PlaceHandleMeta,
  V2ThreadHandleMeta,
} from "@lifestreamprotocol/model";
import type { EditorAccount } from "../access-edit.js";
import { makeRef, personRef } from "../refs.js";
import {
  COLLECTION_CATALOG,
  HANDLE_RE,
  V2Error,
  type V2AmbiguousCandidate,
  type V2Collection,
} from "./contract.js";
import { defaultSourceSlug } from "./count.js";
import {
  substituteDraftTokens,
  targetKeyOfRefSlot,
  V2_DRAFT_TOKEN_RE,
  V2_REF_TOKEN_PREFIX,
  type V2AuditEntry,
  type V2Draft,
  type V2PageSide,
  type V2ReadWireData,
  type V2RefSlot,
  type V2RowLedger,
  type V2ToolName,
  type V2WireData,
} from "./draft.js";
import type {
  V2CursorBook,
  V2HandleAllocator,
  V2HandleCandidate,
} from "./handles.js";
import { threadFamilyOf } from "./reader.js";
import {
  printRead,
  renderCount,
  renderResolve,
  renderSearch,
  V2_MAX_CHARS_CEILING,
  type V2CountData,
  type V2Image,
  type V2KeptRows,
  type V2ReadPaper,
  type V2ResolveData,
  type V2SearchData,
  type V2WireResult,
} from "./render.js";

const V2_FAMILY_TYPES: Readonly<Record<string, Type>> = {
  calendar: "plans",
  screen: "device-activity",
  physical: "places",
  place: "places",
  callaudio: "calls",
  phone: "calls",
};
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/u;

function accountFromSourceOrAccount(value: string): string | null {
  const first = value.indexOf(":");
  if (first <= 0) return null;
  const last = value.lastIndexOf(":");
  return last > first ? value.slice(0, last) : value;
}

function sameDigest16(key: string): string {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function v1KindOf(
  family: string,
  source: string | null | undefined,
  categoryMap: ReadonlyMap<string, Type | null>,
): string {
  if (source !== undefined && source !== null) {
    const acc = accountFromSourceOrAccount(source);
    if (acc !== null) {
      const cat = categoryMap.get(acc);
      if (cat !== undefined && cat !== null) return cat;
    }
  }
  const mapped = V2_FAMILY_TYPES[family] ?? family;
  return Object.hasOwn(TYPES, mapped) ? mapped : family;
}

export function buildCategoryMap(existing: readonly Pick<EditorAccount, "account" | "category">[]): ReadonlyMap<string, Type | null> {
  return new Map(existing.map((each) => [each.account, each.category] as const));
}

function safeDay(day: string | null | undefined, fallback: string): string {
  return day !== undefined && day !== null && DAY_RE.test(day) ? day : fallback;
}

function recordCallItem(
  family: string,
  record: RecordRef,
  day: string | null,
  categoryMap: ReadonlyMap<string, Type | null>,
): CallItem {
  return {
    kind: v1KindOf(family, record.source, categoryMap),
    ref: makeRef("record", { source: record.source, kind: record.kind, key: record.key }),
    source: record.source,
    rkind: record.kind,
    key: record.key,
    day,
  };
}

function lineCallItem(
  family: string,
  source: string | null | undefined,
  day: string | null | undefined,
  fallbackDay: string,
  unit: string,
  item: string | null,
  keyForSame: string,
  categoryMap: ReadonlyMap<string, Type | null>,
): CallItem {
  const validDay = safeDay(day, fallbackDay);
  const safeUnit = unit.trim() !== "" ? unit : keyForSame;
  const safeItem = item !== null && item.trim() !== "" ? item : null;
  return {
    kind: v1KindOf(family, source, categoryMap),
    ref: makeRef("line", { day: validDay, same: sameDigest16(keyForSame), m: 0, unit: safeUnit, item: safeItem }),
    source: null,
    rkind: null,
    key: null,
    day: validDay,
  };
}

function chatCallItem(
  family: string,
  source: string | null | undefined,
  threadKey: string,
  day: string | null,
  categoryMap: ReadonlyMap<string, Type | null>,
): CallItem {
  return {
    kind: v1KindOf(family, source, categoryMap),
    ref: makeRef("chat", { key: threadKey }),
    source: null,
    rkind: null,
    key: null,
    day,
  };
}

function windowCallItem(
  machineName: string,
  day: string,
  app: string,
  site: string,
  title: string,
  startMs: number | null,
): CallItem {
  return {
    kind: "device-activity",
    ref: makeRef("window", {
      machine: machineName.trim() !== "" ? machineName : "unknown",
      day,
      app: app.trim() !== "" ? app : "Screen",
      site,
      name: title,
      at_ms: startMs === null ? null : Math.trunc(startMs),
    }),
    source: null,
    rkind: null,
    key: null,
    day,
  };
}

function personCallItem(entityId: string, handles: readonly string[] = []): CallItem {
  return {
    kind: "person",
    ref: personRef({ id: entityId, handles }),
    source: null,
    rkind: null,
    key: null,
    day: null,
  };
}

function placeCallItem(placeId: string): CallItem {
  return {
    kind: "places",
    ref: makeRef("place", { id: placeId }),
    source: null,
    rkind: null,
    key: null,
    day: null,
  };
}

function groupCallItem(
  collection: V2Collection,
  rowRef: string,
  day: string | null,
  categoryMap: ReadonlyMap<string, Type | null>,
): CallItem {
  return {
    kind: v1KindOf(COLLECTION_CATALOG[collection].family, null, categoryMap),
    ref: rowRef,
    source: null,
    rkind: null,
    key: null,
    day,
  };
}

function auditEntryToCallItem(
  entry: V2AuditEntry,
  today: string,
  categoryMap: ReadonlyMap<string, Type | null>,
): CallItem {
  switch (entry.kind) {
    case "record":
      return recordCallItem(entry.family, entry.record, entry.day, categoryMap);
    case "line":
      return lineCallItem(entry.family, entry.source, entry.day, today, entry.unit, entry.item, entry.keyForSame, categoryMap);
    case "chat":
      return chatCallItem(entry.family, entry.source, entry.threadKey, entry.day, categoryMap);
    case "window":
      return windowCallItem(entry.machine, entry.day, entry.app, entry.site, entry.title, entry.startMs);
    case "person":
      return personCallItem(entry.entityId, entry.handles);
    case "place":
      return placeCallItem(entry.placeId);
    case "group":
      return groupCallItem(entry.collection, entry.rowRef, entry.day, categoryMap);
  }
}

export function dedupeOutboundRefs(refs: readonly OutboundRef[]): OutboundRef[] {
  const seen = new Set<string>();
  const out: OutboundRef[] = [];
  for (const ref of refs) {
    const key = "day" in ref ? `day:${ref.day}` : `rec:${ref.source}\0${ref.kind}\0${ref.key}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

function candidateAndAuditForSlot(
  slot: V2RefSlot,
  today: string,
  categoryMap: ReadonlyMap<string, Type | null>,
): {
  readonly candidate: V2HandleCandidate;
  readonly callItem?: CallItem;
  readonly outboundRefs: readonly OutboundRef[];
} {
  const emitAudit = slot.audit !== false;
  switch (slot.kind) {
    case "person": {
      const meta: V2PersonHandleMeta = {
        kind: "person",
        entity_id: slot.entityId,
        title: slot.title,
        ...(slot.role === undefined ? {} : { role: slot.role }),
        ...(slot.subtitle === undefined ? {} : { subtitle: slot.subtitle }),
        ...(slot.isSelf === true ? { is_self: true } : {}),
      };
      return {
        candidate: {
          prefix: "p",
          target_key: slot.entityId,
          meta,
          ...(slot.preferZero === true ? { preferZero: true } : {}),
        },
        ...(emitAudit ? { callItem: personCallItem(slot.entityId, slot.contactHandleIds ?? []) } : {}),
        outboundRefs: [],
      };
    }
    case "place": {
      const meta: V2PlaceHandleMeta = {
        kind: "place",
        place_id: slot.placeId,
        title: slot.title,
        ...(slot.subtitle === undefined ? {} : { subtitle: slot.subtitle }),
      };
      return {
        candidate: {
          prefix: "l",
          target_key: slot.placeId,
          meta,
        },
        ...(emitAudit ? { callItem: placeCallItem(slot.placeId) } : {}),
        outboundRefs: [],
      };
    }
    case "thread": {
      const meta: V2ThreadHandleMeta = {
        kind: "thread",
        thread_key: slot.threadKey,
        title: slot.title,
        family: slot.family,
        source: slot.source,
        ...(slot.isGroup === undefined ? {} : { is_group: slot.isGroup }),
        ...(slot.opensDay === undefined ? {} : { opens: { page: "days", day: slot.opensDay } }),
      };
      const auditDay = slot.auditDay ?? null;
      return {
        candidate: {
          prefix: "c",
          target_key: slot.targetKey,
          meta,
        },
        ...(emitAudit ? { callItem: chatCallItem(slot.family, slot.source, slot.threadKey, auditDay, categoryMap) } : {}),
        outboundRefs: auditDay === null ? [] : [{ day: auditDay }],
      };
    }
    case "item": {
      const meta: V2ItemHandleMeta = {
        kind: "item",
        title: slot.title,
        family: slot.family,
        ...(slot.unit === undefined ? {} : { unit: slot.unit }),
        ...(slot.record === undefined ? {} : { record: slot.record }),
        ...(slot.item === undefined ? {} : { item: slot.item }),
        day: slot.day,
        ...(slot.atMs === undefined ? {} : { at_ms: slot.atMs }),
        ...(slot.endMs === undefined ? {} : { end_ms: slot.endMs }),
        ...(slot.chatKey === undefined ? {} : { chat_key: slot.chatKey }),
        ...(slot.imageBlob === undefined ? {} : { image_blob: slot.imageBlob }),
        ...(slot.opensDay === undefined ? {} : { opens: { page: "days", day: slot.opensDay } }),
      };
      const callItem = !emitAudit
        ? undefined
        : slot.record !== undefined
          ? recordCallItem(slot.family, slot.record, slot.day, categoryMap)
          : lineCallItem(
              slot.family,
              slot.source,
              slot.day,
              today,
              slot.unit ?? slot.targetKey,
              slot.item ?? null,
              slot.targetKey,
              categoryMap,
            );
      const outboundRefs: OutboundRef[] = [];
      if (slot.record !== undefined) outboundRefs.push(slot.record);
      outboundRefs.push({ day: slot.day });
      return {
        candidate: {
          prefix: "i",
          target_key: slot.targetKey,
          meta,
        },
        ...(callItem === undefined ? {} : { callItem }),
        outboundRefs,
      };
    }
    case "episode": {
      const meta: V2EpisodeHandleMeta = {
        kind: "episode",
        episode_id: slot.episodeId,
        machine: slot.machine,
        day: slot.day,
        app: slot.app,
        ...(slot.site === undefined ? {} : { site: slot.site }),
        title: slot.title,
        start_ms: slot.startMs,
        end_ms: slot.endMs,
        ...(slot.matchedAtMs === undefined ? {} : { matched_at_ms: slot.matchedAtMs }),
        ...(slot.opensDay === undefined ? {} : { opens: { page: "days", day: slot.opensDay } }),
      };
      const auditStartMs = slot.auditStartMs === undefined ? slot.startMs : slot.auditStartMs;
      return {
        candidate: {
          prefix: "w",
          target_key: `episode:${slot.episodeId}`,
          meta,
        },
        ...(emitAudit ? { callItem: windowCallItem(slot.machine, slot.day, slot.app, slot.site ?? "", slot.title, auditStartMs) } : {}),
        outboundRefs: [{ day: slot.day }],
      };
    }
    case "group": {
      const meta: V2GroupHandleMeta = {
        kind: "group",
        title: slot.title,
        row_ref: slot.rowRef,
        collection: slot.collection,
        ...(slot.sources === undefined ? {} : { sources: slot.sources }),
      };
      return {
        candidate: {
          prefix: "g",
          target_key: `group:${slot.rowRef}`,
          meta,
          ...(slot.preferZero === true ? { preferZero: true } : {}),
        },
        ...(emitAudit ? { callItem: groupCallItem(slot.collection, slot.rowRef, slot.auditDay ?? null, categoryMap) } : {}),
        outboundRefs: [],
      };
    }
  }
}

export interface V2CitedHandle {
  readonly handle: string;
  readonly title?: string;
}

export interface V2MintedWire<TData extends V2WireData = V2WireData> extends V2WireResult<TData> {
  readonly cited: readonly V2CitedHandle[];
}

export interface MintDraftInput<TData extends V2WireData = V2WireData, TFinalize = unknown> {
  readonly draft: V2Draft<TData>;
  readonly scope: string;
  readonly epoch: number;
  readonly rawFilter: Record<string, unknown>;
  readonly allocator: V2HandleAllocator<TFinalize>;
  readonly cursorBook: V2CursorBook;
  readonly categoryMap: ReadonlyMap<string, Type | null>;
  readonly clock: DaySettings;
  readonly nowMs: number;
}

export interface MintDraftResult<TData extends V2WireData = V2WireData> {
  readonly wire: V2MintedWire<TData>;
  readonly callItems: readonly CallItem[];
  readonly outboundRefs: readonly OutboundRef[];
  readonly tokenMap: ReadonlyMap<string, string>;
  readonly mintedCursorIds: readonly string[];
  applyRemap(remapped: ReadonlyMap<string, string>): V2MintedWire<TData>;
}

function buildCited(refs: readonly V2RefSlot[], tokenMap: ReadonlyMap<string, string>, unshown: ReadonlySet<string>): V2CitedHandle[] {
  const seen = new Set<string>();
  const out: V2CitedHandle[] = [];
  for (const slot of refs) {
    if (unshown.has(slot.token)) continue;
    const handle = tokenMap.get(slot.token);
    if (handle === undefined || seen.has(handle)) continue;
    seen.add(handle);
    const title = slot.title.trim();
    out.push(title === "" ? { handle } : { handle, title });
  }
  return out;
}

function renderV2Tool<TData extends V2WireData>(draft: V2Draft<TData>, boundData: TData): string {
  if (draft.tool === "resolve") {
    return renderResolve(boundData as V2ResolveData);
  }
  if (draft.tool === "search") {
    return renderSearch(boundData as V2SearchData);
  }
  return renderCount(boundData as V2CountData);
}

type PutCursor = (state: JsonObject, target: { readonly tool?: V2ToolName; readonly targetRefToken?: string; readonly targetId?: string }) => string;

function readPaper(draft: V2Draft, put: PutCursor): V2ReadPaper {
  return (block) => {
    const page = draft.pages?.[block];
    if (page === undefined || page === null) return undefined;
    const at = (side: V2PageSide | undefined): ((row: number) => string) | undefined =>
      side === undefined ? undefined : (row) => put({ ...side.state, ...page.rows[row] }, side);
    const prev = at(page.prev);
    const next = at(page.next);
    return { page, cursors: { ...(prev === undefined ? {} : { prev }), ...(next === undefined ? {} : { next }) } };
  };
}

function refTokensIn(value: unknown, into: Set<string>): Set<string> {
  if (typeof value === "string") {
    if (value.includes(V2_REF_TOKEN_PREFIX)) {
      V2_DRAFT_TOKEN_RE.lastIndex = 0;
      for (const match of value.matchAll(V2_DRAFT_TOKEN_RE)) {
        if (match[0].startsWith(V2_REF_TOKEN_PREFIX)) into.add(match[0]);
      }
    }
  } else if (Array.isArray(value)) {
    for (const item of value) refTokensIn(item, into);
  } else if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) refTokensIn(item, into);
  }
  return into;
}

interface BuiltWire<TData extends V2WireData> {
  readonly wire: V2MintedWire<TData>;
  readonly unshown: ReadonlySet<string>;
  readonly kept: V2KeptRows;
}

function imagesOf(draft: V2Draft, tokenMap: ReadonlyMap<string, string>, unshown: ReadonlySet<string>, remapped?: ReadonlyMap<string, string>): V2Image[] {
  const images: V2Image[] = [];
  (draft.images ?? []).forEach((img, i) => {
    if (img.sourceHandle !== undefined && unshown.has(img.sourceHandle)) return;
    images.push({
      handle: img.sourceHandle === undefined
        ? `img_${i + 1}`
        : (tokenMap.get(img.sourceHandle) ?? remapped?.get(img.sourceHandle) ?? img.sourceHandle),
      media_type: img.mediaType,
      data: img.dataBase64,
      ...(img.caption === undefined ? {} : { caption: img.caption }),
    });
  });
  return images;
}

function buildWire<TData extends V2WireData>(
  draft: V2Draft<TData>,
  tokenMap: ReadonlyMap<string, string>,
  put: PutCursor,
  remapped?: ReadonlyMap<string, string>,
  kept?: V2KeptRows,
): BuiltWire<TData> {
  if (draft.tool !== "read") {
    const boundData = substituteDraftTokens(draft.data, tokenMap);
    const unshown = new Set<string>();
    const wire = { data: boundData, text: renderV2Tool(draft, boundData), cited: buildCited(draft.refs, tokenMap, unshown), images: imagesOf(draft, tokenMap, unshown, remapped) };
    return { wire, unshown, kept: [] };
  }
  const printed = printRead(draft.data as V2ReadWireData, {
    maxChars: draft.maxChars ?? V2_MAX_CHARS_CEILING,
    paper: readPaper(draft, put),
    bind: (block) => substituteDraftTokens(block, tokenMap),
    ...(kept === undefined ? {} : { kept }),
  });
  const unshown = refTokensIn(draft.data, new Set());
  for (const token of refTokensIn(printed.data, new Set())) unshown.delete(token);
  const wire = {
    data: substituteDraftTokens(printed.data, tokenMap) as TData,
    text: printed.text,
    cited: buildCited(draft.refs, tokenMap, unshown),
    images: imagesOf(draft, tokenMap, unshown, remapped),
  };
  return { wire, unshown, kept: printed.kept };
}

function printedRowLedger(draft: V2Draft, kept: V2KeptRows): V2RowLedger[] {
  const out: V2RowLedger[] = [];
  draft.pages?.forEach((page, block) => {
    const range = kept[block];
    if (page === null || page.ledger === undefined || range === null || range === undefined) return;
    for (let row = range[0]; row <= range[1]; row++) {
      const entry = page.ledger[row];
      if (entry !== undefined) out.push(entry);
    }
  });
  return out;
}

export async function mintDraft<TData extends V2WireData = V2WireData, TFinalize = unknown>(
  input: MintDraftInput<TData, TFinalize>,
): Promise<MintDraftResult<TData>> {
  const { draft, scope, epoch, rawFilter, allocator, cursorBook, categoryMap, clock, nowMs } = input;
  const today = civilDay(nowMs, clock);

  const targetKeys = draft.refs.map(targetKeyOfRefSlot);
  await allocator.prepareTargets(targetKeys, { checkG0: draft.tool === "count" });

  const tokenMap = new Map<string, string>();
  const derivedBySlot = draft.refs.map((slot) => {
    const derived = candidateAndAuditForSlot(slot, today, categoryMap);
    tokenMap.set(slot.token, allocator.assign(derived.candidate));
    return derived;
  });

  const mintedCursorIds: string[] = [];
  const putCursorWith = (activeTokenMap: ReadonlyMap<string, string>, remapped?: ReadonlyMap<string, string>): PutCursor => (state, target) => {
    const boundTargetId = target.targetRefToken !== undefined
      ? activeTokenMap.get(target.targetRefToken)
      : (target.targetId !== undefined && remapped !== undefined ? (remapped.get(target.targetId) ?? target.targetId) : target.targetId);
    const cursorId = cursorBook.put({
      scope,
      epoch,
      tool: target.tool ?? draft.tool,
      rawFilter,
      state: substituteDraftTokens(state, activeTokenMap),
      ...(draft.indexRevision === undefined ? {} : { indexRevision: draft.indexRevision }),
      ...(boundTargetId === undefined ? {} : { targetId: boundTargetId }),
      createdMs: nowMs,
    });
    mintedCursorIds.push(cursorId);
    return cursorId;
  };

  const mintCursors = (activeTokenMap: Map<string, string>, remapped?: ReadonlyMap<string, string>): PutCursor => {
    const put = putCursorWith(activeTokenMap, remapped);
    for (const cur of draft.cursors) {
      activeTokenMap.set(cur.token, put(cur.state, cur));
    }
    return put;
  };

  const built = buildWire(draft, tokenMap, mintCursors(tokenMap));
  const wire = built.wire;

  const callItems: CallItem[] = [];
  const rawOutboundRefs: OutboundRef[] = [];
  draft.refs.forEach((slot, i) => {
    if (built.unshown.has(slot.token)) return;
    const derived = derivedBySlot[i]!;
    if (derived.callItem !== undefined) callItems.push(derived.callItem);
    for (const ref of derived.outboundRefs) rawOutboundRefs.push(ref);
  });
  for (const audit of draft.extraAudits ?? []) {
    callItems.push(auditEntryToCallItem(audit, today, categoryMap));
  }
  for (const row of printedRowLedger(draft, built.kept)) {
    callItems.push(auditEntryToCallItem(row.audit, today, categoryMap));
    if (row.outbound !== undefined) rawOutboundRefs.push(row.outbound);
  }
  for (const item of draft.extraCallItems ?? []) {
    callItems.push(item);
  }
  for (const ref of draft.extraOutboundRefs ?? []) {
    rawOutboundRefs.push(ref);
  }

  const applyRemap = (remapped: ReadonlyMap<string, string>): V2MintedWire<TData> => {
    if (remapped.size === 0) return wire;
    const nextTokenMap = new Map<string, string>();
    for (const slot of draft.refs) {
      const original = tokenMap.get(slot.token);
      if (original !== undefined) {
        nextTokenMap.set(slot.token, remapped.get(original) ?? original);
      }
    }
    return buildWire(draft, nextTokenMap, mintCursors(nextTokenMap, remapped), remapped, built.kept).wire;
  };

  return {
    wire,
    callItems,
    outboundRefs: dedupeOutboundRefs(rawOutboundRefs),
    tokenMap,
    mintedCursorIds,
    applyRemap,
  };
}

type RawAmbiguousCandidate = V2AmbiguousCandidate & {
  readonly entity_id?: string;
  readonly source?: string;
  readonly family?: string;
  readonly is_group?: boolean;
};

function toPublicCandidate(c: RawAmbiguousCandidate, handle: string): V2AmbiguousCandidate {
  return {
    handle,
    type: c.type,
    name: c.name,
    ...(c.subtitle === undefined ? {} : { subtitle: c.subtitle }),
    ...(c.span === undefined ? {} : { span: c.span }),
  };
}

export async function mintAmbiguousCandidates<TFinalize = unknown>(
  err: V2Error,
  allocator: V2HandleAllocator<TFinalize>,
  nowMs: number,
): Promise<V2Error | "retry"> {
  const rawCandidates = err.details.candidates as readonly RawAmbiguousCandidate[] | undefined;
  if (err.code !== "AMBIGUOUS_ENTITY" || rawCandidates === undefined || rawCandidates.length === 0) {
    return err;
  }
  const needsMint = rawCandidates.some((c) => c.handle !== "p0" && !HANDLE_RE.test(c.handle));
  if (!needsMint) {
    return new V2Error("AMBIGUOUS_ENTITY", err.message, {
      ...err.details,
      candidates: rawCandidates.map((c) => toPublicCandidate(c, c.handle)),
    });
  }

  const targetKeys = rawCandidates.flatMap((c) => (c.entity_id === undefined ? [] : [c.entity_id]));
  await allocator.prepareTargets(targetKeys);
  const publicCandidates: V2AmbiguousCandidate[] = rawCandidates.map((c) => {
    const entityId = c.entity_id ?? c.handle;
    let handle = c.handle;
    if (c.handle !== "p0" && !HANDLE_RE.test(c.handle)) {
      if (c.type === "place") {
        handle = allocator.assign({
          prefix: "l",
          target_key: entityId,
          meta: { kind: "place", place_id: entityId, title: c.name, ...(c.subtitle === undefined ? {} : { subtitle: c.subtitle }) },
        });
      } else if (c.type === "thread") {
        const threadKey = entityId.startsWith("thread:") ? entityId.slice("thread:".length) : entityId;
        const rawSource = c.source ?? defaultSourceSlug(threadKey);
        const rawFamily = c.family !== undefined ? threadFamilyOf(c.family) : threadFamilyOf(rawSource);
        handle = allocator.assign({
          prefix: "c",
          target_key: entityId,
          meta: {
            kind: "thread",
            thread_key: threadKey,
            title: c.name,
            family: rawFamily,
            source: rawSource,
            ...(c.is_group === undefined ? {} : { is_group: c.is_group }),
          },
        });
      } else {
        handle = allocator.assign({
          prefix: "p",
          target_key: entityId,
          meta: { kind: "person", entity_id: entityId, title: c.name, ...(c.subtitle === undefined ? {} : { subtitle: c.subtitle }) },
        });
      }
    }
    return toPublicCandidate(c, handle);
  });

  const committed = await allocator.commit(nowMs);
  if (!("committed" in committed)) return "retry";
  const finalCandidates = committed.remapped.size === 0
    ? publicCandidates
    : publicCandidates.map((c) => ({ ...c, handle: committed.remapped.get(c.handle) ?? c.handle }));
  return new V2Error("AMBIGUOUS_ENTITY", err.message, { ...err.details, candidates: finalCandidates });
}
