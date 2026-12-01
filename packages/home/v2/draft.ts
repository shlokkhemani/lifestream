import type { JsonObject, RecordRef } from "@lifestreamprotocol/core";
import type { CallItem, OutboundRef } from "@lifestreamprotocol/model";
import type { WithheldBy } from "../call.js";
import type { V2Collection, V2Error, V2ErrorDetails } from "./contract.js";
import type {
  V2CatalogData,
  V2CountData,
  V2ReadData,
  V2ReadPage,
  V2ResolveData,
  V2SearchData,
} from "./render.js";

export type V2ToolName = "resolve" | "search" | "count" | "read";
export type V2CallerKind = "chat" | "mcp" | "cli";

export type V2ReadBlockWireData = V2ReadData & { readonly closed?: true };
export type V2ReadWireData =
  | V2ReadBlockWireData
  | { readonly blocks: readonly V2ReadBlockWireData[]; readonly closed?: true };
export type V2WireData = V2ResolveData | V2SearchData | V2CountData | V2ReadWireData;

export const V2_REF_TOKEN_PREFIX = "\u0000v2ref:";
export const V2_CUR_TOKEN_PREFIX = "\u0000v2cur:";
export const V2_DRAFT_TOKEN_RE = /\u0000v2(?:ref|cur):\d+\u0000/gu;

export interface SerializedReadImage {
  readonly hash: string;
  readonly mediaType: string;
  readonly dataBase64: string;
  readonly caption?: string;
  readonly sourceHandle?: string;
  readonly row?: number;
}

export interface SerializedV2Error {
  readonly code: V2Error["code"];
  readonly status: number;
  readonly message: string;
  readonly retryAfter?: number;
  readonly details: V2ErrorDetails;
}

export interface V2ReaderTelemetry {
  readonly vecMs?: number;
  readonly capped: boolean;
  readonly scannedFrom?: string;
  readonly itemsReturned: number;
}

export interface V2PersonRefSlot {
  readonly kind: "person";
  readonly token: string;
  readonly entityId: string;
  readonly title: string;
  readonly role?: "person" | "bot" | "business";
  readonly subtitle?: string;
  readonly isSelf?: boolean;
  readonly preferZero?: boolean;
  readonly contactHandleIds?: readonly string[];
  readonly audit?: boolean;
}

export interface V2PlaceRefSlot {
  readonly kind: "place";
  readonly token: string;
  readonly placeId: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly audit?: boolean;
}

export interface V2ThreadRefSlot {
  readonly kind: "thread";
  readonly token: string;
  readonly targetKey: string;
  readonly threadKey: string;
  readonly title: string;
  readonly family: "messages" | "callaudio" | "ai";
  readonly source: string;
  readonly isGroup?: boolean;
  readonly opensDay?: string;
  readonly auditDay?: string | null;
  readonly audit?: boolean;
}

export interface V2ItemRefSlot {
  readonly kind: "item";
  readonly token: string;
  readonly targetKey: string;
  readonly title: string;
  readonly family: string;
  readonly source?: string;
  readonly unit?: string;
  readonly record?: RecordRef;
  readonly item?: string;
  readonly day: string;
  readonly atMs?: number;
  readonly endMs?: number;
  readonly chatKey?: string;
  readonly imageBlob?: string;
  readonly opensDay?: string;
  readonly audit?: boolean;
}

export interface V2EpisodeRefSlot {
  readonly kind: "episode";
  readonly token: string;
  readonly episodeId: string;
  readonly machine: string;
  readonly day: string;
  readonly app: string;
  readonly site?: string;
  readonly title: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly matchedAtMs?: number;
  readonly auditStartMs?: number | null;
  readonly opensDay?: string;
  readonly audit?: boolean;
}

export interface V2GroupRefSlot {
  readonly kind: "group";
  readonly token: string;
  readonly rowRef: string;
  readonly title: string;
  readonly collection: V2Collection;
  readonly sources?: readonly string[];
  readonly preferZero?: boolean;
  readonly auditDay?: string | null;
  readonly audit?: boolean;
}

export type V2RefSlot =
  | V2PersonRefSlot
  | V2PlaceRefSlot
  | V2ThreadRefSlot
  | V2ItemRefSlot
  | V2EpisodeRefSlot
  | V2GroupRefSlot;

export type V2RefSlotInput =
  | Omit<V2PersonRefSlot, "token">
  | Omit<V2PlaceRefSlot, "token">
  | Omit<V2ThreadRefSlot, "token">
  | Omit<V2ItemRefSlot, "token">
  | Omit<V2EpisodeRefSlot, "token">
  | Omit<V2GroupRefSlot, "token">;

export type V2AuditEntry =
  | { readonly kind: "record"; readonly family: string; readonly record: RecordRef; readonly day: string | null }
  | {
      readonly kind: "line";
      readonly family: string;
      readonly source: string | null | undefined;
      readonly day: string | null | undefined;
      readonly unit: string;
      readonly item: string | null;
      readonly keyForSame: string;
    }
  | {
      readonly kind: "chat";
      readonly family: string;
      readonly source: string | null | undefined;
      readonly threadKey: string;
      readonly day: string | null;
    }
  | {
      readonly kind: "window";
      readonly machine: string;
      readonly day: string;
      readonly app: string;
      readonly site: string;
      readonly title: string;
      readonly startMs: number | null;
    }
  | { readonly kind: "person"; readonly entityId: string; readonly handles: readonly string[] }
  | { readonly kind: "place"; readonly placeId: string }
  | { readonly kind: "group"; readonly collection: V2Collection; readonly rowRef: string; readonly day: string | null };

export interface V2CursorSlot {
  readonly token: string;
  readonly tool: V2ToolName;
  readonly state: JsonObject;
  readonly targetRefToken?: string;
  readonly targetId?: string;
}

export interface V2PageSide {
  readonly state: JsonObject;
  readonly targetRefToken?: string;
  readonly targetId?: string;
}

export interface V2RowLedger {
  readonly audit: V2AuditEntry;
  readonly outbound?: OutboundRef;
}

export interface V2DraftPage extends V2ReadPage {
  readonly rows: readonly JsonObject[];
  readonly ledger?: readonly (V2RowLedger | undefined)[];
  readonly prev?: V2PageSide;
  readonly next?: V2PageSide;
}

export interface V2Draft<TData extends V2WireData = V2WireData> {
  readonly tool: V2ToolName;
  readonly data: TData;
  readonly refs: readonly V2RefSlot[];
  readonly cursors: readonly V2CursorSlot[];
  readonly pages?: readonly (V2DraftPage | null)[];
  readonly images?: readonly SerializedReadImage[];
  readonly maxChars?: number;
  readonly extraCallItems?: readonly CallItem[];
  readonly extraAudits?: readonly V2AuditEntry[];
  readonly extraOutboundRefs?: readonly OutboundRef[];
  readonly withheldBy?: WithheldBy;
  readonly withheldLeast?: boolean;
  readonly indexRevision?: string;
  readonly counting?: true;
}

export type V2ReaderPayload =
  | {
      readonly kind: "catalog";
      readonly data: V2CatalogData;
      readonly collections: readonly V2Collection[];
      readonly telemetry: V2ReaderTelemetry;
    }
  | {
      readonly kind: "draft";
      readonly draft: V2Draft;
      readonly telemetry: V2ReaderTelemetry;
    }
  | {
      readonly kind: "error";
      readonly error: SerializedV2Error;
      readonly withheldBy?: WithheldBy;
      readonly telemetry: V2ReaderTelemetry;
    };

export function stripNullBytes(value: string): string {
  return value.includes("\u0000") ? value.replace(/\u0000/gu, "") : value;
}

export function isDraftToken(value: string): boolean {
  if (!value.startsWith("\u0000v2") || !value.endsWith("\u0000")) return false;
  V2_DRAFT_TOKEN_RE.lastIndex = 0;
  const match = V2_DRAFT_TOKEN_RE.exec(value);
  return match !== null && match[0] === value;
}

export function targetKeyOfRefSlot(slot: V2RefSlot | V2RefSlotInput): string {
  switch (slot.kind) {
    case "person":
      return slot.entityId;
    case "place":
      return slot.placeId;
    case "thread":
      return slot.targetKey;
    case "item":
      return slot.targetKey;
    case "episode":
      return `episode:${slot.episodeId}`;
    case "group":
      return `group:${slot.rowRef}`;
  }
}

function mergeRefSlot<T extends V2RefSlot>(prev: T, next: V2RefSlotInput): T {
  if (prev.kind !== next.kind) return prev;
  const merged: Record<string, unknown> = { ...prev };
  for (const [k, nextVal] of Object.entries(next)) {
    if (k === "audit" || k === "token" || nextVal === undefined) continue;
    const prevVal = merged[k];
    if (k === "contactHandleIds" && Array.isArray(prevVal) && prevVal.length === 0) {
      merged[k] = nextVal;
    } else if (prevVal === undefined || prevVal === null) {
      merged[k] = nextVal;
    }
  }
  const mergedAudit = prev.audit === false && next.audit === false
    ? false
    : (prev.audit === true || next.audit === true ? true : undefined);
  if (mergedAudit === undefined) delete merged.audit;
  else merged.audit = mergedAudit;
  return merged as T;
}

export class DraftCollector {
  readonly #refs: V2RefSlot[] = [];
  readonly #byTarget = new Map<string, string>();
  readonly #indexByTarget = new Map<string, number>();
  readonly #cursors: V2CursorSlot[] = [];
  readonly #extraCallItems: CallItem[] = [];
  readonly #extraAudits: V2AuditEntry[] = [];
  readonly #extraOutboundRefs: OutboundRef[] = [];

  ref(input: V2RefSlotInput): string {
    const key = targetKeyOfRefSlot(input);
    const existing = this.#byTarget.get(key);
    if (existing !== undefined) {
      const idx = this.#indexByTarget.get(key);
      if (idx !== undefined) {
        this.#refs[idx] = mergeRefSlot(this.#refs[idx]!, input);
      }
      return existing;
    }
    const idx = this.#refs.length;
    const token = `${V2_REF_TOKEN_PREFIX}${idx}\u0000`;
    this.#byTarget.set(key, token);
    this.#indexByTarget.set(key, idx);
    this.#refs.push({ ...input, token } as V2RefSlot);
    return token;
  }

  cursor(input: {
    readonly tool: V2ToolName;
    readonly state: JsonObject;
    readonly targetRefToken?: string;
    readonly targetId?: string;
  }): string {
    const token = `${V2_CUR_TOKEN_PREFIX}${this.#cursors.length}\u0000`;
    this.#cursors.push({
      token,
      tool: input.tool,
      state: input.state,
      ...(input.targetRefToken === undefined ? {} : { targetRefToken: input.targetRefToken }),
      ...(input.targetId === undefined ? {} : { targetId: input.targetId }),
    });
    return token;
  }

  callItem(item: CallItem): void {
    this.#extraCallItems.push(item);
  }

  audit(entry: V2AuditEntry): void {
    this.#extraAudits.push(entry);
  }

  outbound(ref: OutboundRef): void {
    this.#extraOutboundRefs.push(ref);
  }

  get refs(): readonly V2RefSlot[] {
    return this.#refs;
  }

  get cursors(): readonly V2CursorSlot[] {
    return this.#cursors;
  }

  get extraCallItems(): readonly CallItem[] {
    return this.#extraCallItems;
  }

  get extraAudits(): readonly V2AuditEntry[] {
    return this.#extraAudits;
  }

  get extraOutboundRefs(): readonly OutboundRef[] {
    return this.#extraOutboundRefs;
  }
}

function replaceStringTokens(value: string, tokenMap: ReadonlyMap<string, string>): string {
  if (!value.includes("\u0000")) return value;
  return value.replace(V2_DRAFT_TOKEN_RE, (match) => tokenMap.get(match) ?? match);
}

function substituteValue(value: unknown, tokenMap: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") {
    return replaceStringTokens(value, tokenMap);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = substituteValue(item, tokenMap);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (typeof value === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto !== Object.prototype && proto !== null) return value;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextKey = replaceStringTokens(k, tokenMap);
      const nextVal = substituteValue(v, tokenMap);
      if (nextKey !== k || nextVal !== v) changed = true;
      out[nextKey] = nextVal;
    }
    return changed ? out : value;
  }
  return value;
}

export function substituteDraftTokens<TData>(data: TData, tokenMap: ReadonlyMap<string, string>): TData {
  if (tokenMap.size === 0) return data;
  return substituteValue(data, tokenMap) as TData;
}

export function mapDraftRefSlots(
  refs: readonly V2RefSlot[],
  mapText: (slot: V2RefSlot, index: number) => { readonly title: string; readonly subtitle?: string },
): V2RefSlot[] {
  return refs.map((slot, index): V2RefSlot => {
    const next = mapText(slot, index);
    if (slot.kind === "person" || slot.kind === "place") {
      return {
        ...slot,
        title: next.title,
        ...(next.subtitle === undefined ? {} : { subtitle: next.subtitle }),
      };
    }
    return {
      ...slot,
      title: next.title,
    };
  });
}
