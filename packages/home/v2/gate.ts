import type Database from "better-sqlite3";
import { accountOf, TYPES, type OpenView, type RecordRef, type Type } from "@lifestreamprotocol/core";
import type { Connector } from "@lifestreamprotocol/connect";
import type { Family } from "@lifestreamprotocol/families";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import {
  categoryOf,
  compile,
  decide,
  earliest,
  type Access,
  type Gate,
  type Why,
} from "@lifestreamprotocol/privacy";
import { fullAccess } from "../access.js";
import { offeredOf } from "../access-routes.js";
import type { WithheldBy as HomeWithheldBy } from "../call.js";
import {
  personEntityId,
  readEntitiesById,
  readPersonThreads,
  readSelfEntity,
  readThreadByKey,
  type DirectoryThreadInfo,
  type EntityRecord,
  type ThreadKind,
} from "../directory.js";
import { screenAccounts as readScreenAccounts } from "../screen-reads.js";
import { readsSource } from "../sources-read.js";
import { Work } from "../work.js";
import { COLLECTION_CATALOG, COLLECTION_FAMILY, type V2Collection, type V2Family } from "./contract.js";
import { isLineTargetKey } from "./handles.js";
import { accountsRestedOn, canonicalHandle, type IndexV2Read } from "./index-db.js";

const DEFAULT_GATE_WORK_BUDGET = 100_000;
const MAX_SEALED_THREADS_PER_PERSON = 500;

const FAMILY_TO_TYPE: Readonly<Record<string, Type>> = {
  messages: "messages",
  mail: "mail",
  calls: "calls",
  callaudio: "calls",
  phone: "calls",
  calendar: "plans",
  plans: "plans",
  notes: "notes",
  ai: "ai",
  web: "web",
  screen: "device-activity",
  "device-activity": "device-activity",
  photos: "photos",
  health: "health",
  money: "money",
  physical: "places",
  place: "places",
  places: "places",
  listening: "listening",
  voice: "voice",
  social: "social",
};

const PRODUCT_TO_FAMILY: Readonly<Record<string, readonly V2Family[]>> = {
  whatsapp: ["messages"],
  imessage: ["messages"],
  messages: ["messages"],
  sms: ["messages"],
  telegram: ["messages"],
  signal: ["messages"],
  slack: ["messages"],
  discord: ["messages"],
  instagram: ["messages", "social"],
  x: ["messages", "social"],
  threads: ["messages", "social"],
  facebook: ["messages", "social"],
  social: ["social"],
  gmail: ["mail"],
  mail: ["mail"],
  imap: ["mail"],
  superhuman: ["mail"],
  outlook: ["mail"],
  fastmail: ["mail"],
  calls: ["calls"],
  phone: ["calls"],
  facetime: ["calls"],
  "mac-audio": ["callaudio"],
  callaudio: ["callaudio"],
  "google-calendar": ["calendar"],
  "apple-calendar": ["calendar"],
  calendar: ["calendar"],
  "apple-notes": ["notes"],
  notes: ["notes"],
  obsidian: ["notes"],
  notion: ["notes"],
  granola: ["notes"],
  claude: ["ai"],
  chatgpt: ["ai"],
  codex: ["ai"],
  ask: ["ai"],
  ai: ["ai"],
  chrome: ["web"],
  safari: ["web"],
  arc: ["web"],
  firefox: ["web"],
  web: ["web"],
  "mac-screen": ["screen"],
  screen: ["screen"],
  "apple-photos": ["photos"],
  photos: ["photos"],
  "apple-health": ["health"],
  whoop: ["health"],
  oura: ["health"],
  health: ["health"],
  bank: ["money"],
  splitwise: ["money"],
  money: ["money"],
  location: ["physical"],
  places: ["physical"],
  physical: ["physical"],
  spotify: ["listening"],
  "apple-music": ["listening"],
  listening: ["listening"],
  voice: ["voice"],
};

export const GATE_INDEX_SQL = {
  threadAccounts: "SELECT accounts, source FROM search_units INDEXED BY search_units_thread WHERE thread_key = ? LIMIT ?",
} as const;

export interface WithheldBy {
  readonly access?: true;
  readonly seal?: true;
}

export type V2SealInput =
  | { readonly people: Iterable<string>; readonly handles?: Iterable<string> }
  | { readonly except: Iterable<string>; readonly ownerId?: string };

export interface V2GateOptions {
  readonly access?: Access;
  readonly sealed?: V2SealInput | null;
  readonly sealedPersonIds?: Iterable<string>;
  readonly sealedExceptIds?: Iterable<string>;
  readonly sealedHandles?: Iterable<string>;
  readonly sealedThreads?: Iterable<string>;
  readonly peopleDb?: Database.Database | null;
  readonly indexV2?: IndexV2Read | null;
  readonly screenAccounts?: ReadonlyMap<string, readonly string[]>;
  readonly existingAccounts?: ReadonlySet<string>;
  readonly connectors?: readonly Connector[];
  readonly families?: readonly Family[];
  readonly view?: OpenView;
  readonly sourceAccountOf?: (sourceId: string) => { readonly type: string; readonly account?: string } | undefined;
  readonly recordTimeOf?: (ref: RecordRef) => number | null;
  readonly nowMs?: number;
  readonly work?: Work;
}

export interface V2ThreadGateInput {
  readonly thread_key: string;
  readonly source_slug: string;
  readonly is_group: boolean;
  readonly last_ms?: number;
  readonly members?: readonly string[];
  readonly kind?: ThreadKind;
  readonly entity?: EntityRecord;
}

export interface V2Gate {
  readonly open: boolean;
  readonly isNarrowed: boolean;
  readonly hasSeal: boolean;
  readonly exceptMode: boolean;
  readonly sealedHandles: ReadonlySet<string>;
  readonly whyCounts: Readonly<HomeWithheldBy>;
  noteWithheld(reason: "grant" | "seal"): void;
  withheld(): WithheldBy | undefined;
  resetWithheld(): void;
  allowsFamily(family: V2Family | string): boolean;
  allowsAccount(type: string, account: string | undefined, atMs: number | null, tally?: boolean): boolean;
  allowsAccounts(tokens: readonly string[], atMs: number | null, tally?: boolean): boolean;
  allowsRecord(ref: RecordRef, atMs?: number | null, tally?: boolean): boolean;
  allowsScreen(machine: string, startMs: number, tally?: boolean): boolean;
  allowsHandles(rawHandles: readonly string[]): boolean;
  isPersonSealed(entityId: string, isSelf?: boolean): boolean;
  isThreadSealed(
    threadKey: string,
    opts?: { readonly isGroup?: boolean | undefined; readonly entity?: EntityRecord | undefined; readonly members?: readonly string[] | undefined },
  ): boolean;
  personDecision(entity: Pick<EntityRecord, "entity_id" | "is_self" | "handles" | "reach">): "allow" | "seal" | "grant";
  threadDecision(thread: V2ThreadGateInput): "allow" | "seal" | "grant";
  allowsEntry(entry: V2HandleEntry, opts?: { readonly indexV2?: IndexV2Read | null | undefined; readonly work?: Work | undefined }): boolean;
}

function accountTokenOf(raw: string): string {
  const first = raw.indexOf(":");
  if (first <= 0) return raw;
  const last = raw.lastIndexOf(":");
  return last > first ? accountOf(raw) : raw;
}

function productOf(token: string): string {
  const cut = token.indexOf(":");
  return (cut < 0 ? token : token.slice(0, cut)).toLowerCase();
}

function typeOfString(value: string): Type | null {
  const lowered = value.toLowerCase();
  if (Object.hasOwn(FAMILY_TO_TYPE, lowered)) return FAMILY_TO_TYPE[lowered]!;
  if (Object.hasOwn(TYPES, lowered)) return lowered as Type;
  const families = familiesOfProduct(lowered);
  const only = families.length === 1 ? families[0]! : undefined;
  if (only !== undefined && Object.hasOwn(FAMILY_TO_TYPE, only)) return FAMILY_TO_TYPE[only]!;
  return null;
}

function inferCategoryFromAccount(account: string): Type | null {
  return typeOfString(productOf(account));
}

function familiesOfAccount(account: string): readonly V2Family[] {
  return familiesOfProduct(productOf(account));
}

function familiesOfProduct(slug: string): readonly V2Family[] {
  return Object.hasOwn(PRODUCT_TO_FAMILY, slug) ? PRODUCT_TO_FAMILY[slug]! : [];
}

function normalizeAccountInput(type: string, account: string): string {
  const trimmed = account.trim();
  if (trimmed.includes(":")) return accountTokenOf(trimmed);
  const cleanType = type.trim();
  return cleanType !== "" ? `${cleanType}:${trimmed}` : trimmed;
}

function collectEntityHandles(entity: Pick<EntityRecord, "handles">, target: Set<string>): void {
  for (const h of entity.handles) {
    if (h.id.trim() !== "") target.add(canonicalHandle(h.id));
    if (h.value.trim() !== "") target.add(canonicalHandle(h.value));
  }
}

function stripThreadPrefix(key: string): string {
  return key.startsWith("thread:") ? key.slice("thread:".length) : key;
}

export function openV2Gate(opts: V2GateOptions = {}): V2Gate {
  const nowMs = opts.nowMs ?? Date.now();
  const work = opts.work ?? new Work(DEFAULT_GATE_WORK_BUDGET, false);
  const access = opts.access ?? fullAccess("none");
  const peopleDb = opts.peopleDb ?? null;
  const defaultIndexV2 = opts.indexV2 ?? null;

  const hasView = opts.view !== undefined;
  const sources = opts.view !== undefined ? opts.view.sources() : [];
  const screenAccountsMap: ReadonlyMap<string, readonly string[]> | undefined = opts.screenAccounts !== undefined
    ? opts.screenAccounts
    : (opts.view !== undefined && opts.families !== undefined ? readScreenAccounts(opts.view, opts.families) : undefined);

  const offered = hasView ? offeredOf(sources, opts.connectors ?? [], opts.families ?? []) : [];
  const viewCategory = hasView ? categoryOf(offered) : null;

  const category = (account: string): Type | null => {
    if (viewCategory !== null) {
      const fromView = viewCategory(account);
      if (fromView !== null) return fromView;
    }
    if (opts.sourceAccountOf !== undefined) {
      const mapped = opts.sourceAccountOf(account);
      if (mapped !== undefined) {
        const mappedType = typeOfString(mapped.type);
        if (mappedType !== null) return mappedType;
      }
    }
    if (!hasView) return inferCategoryFromAccount(account);
    return null;
  };

  const compiled: Gate | null = compile(access, nowMs, category);
  const isNarrowed = compiled !== null;

  const accountsByFamily = new Map<string, Set<string>>();
  if (hasView && opts.families !== undefined) {
    for (const row of sources) {
      const acc = accountOf(row.id);
      for (const fam of opts.families) {
        if (readsSource(fam, row)) {
          let set = accountsByFamily.get(fam.name);
          if (set === undefined) {
            set = new Set<string>();
            accountsByFamily.set(fam.name, set);
          }
          set.add(acc);
        }
      }
    }
  }
  if (screenAccountsMap !== undefined) {
    for (const accs of screenAccountsMap.values()) {
      let set = accountsByFamily.get("screen");
      if (set === undefined) {
        set = new Set<string>();
        accountsByFamily.set("screen", set);
      }
      for (const acc of accs) {
        set.add(normalizeAccountInput("mac-screen", acc));
      }
    }
  }

  const sealedPersonIds = new Set<string>();
  const allowedExceptIds = new Set<string>();
  const sealedHandles = new Set<string>();
  const allowedHandles = new Set<string>();
  const sealedThreads = new Set<string>();
  let exceptMode = false;
  let sealInputRequiresPeopleDb = false;
  let selfEntityId: string | undefined;

  if (opts.sealedPersonIds !== undefined) {
    for (const raw of opts.sealedPersonIds) {
      if (raw.trim() !== "") sealedPersonIds.add(personEntityId(raw.trim()));
    }
  }
  if (opts.sealedHandles !== undefined) {
    for (const raw of opts.sealedHandles) {
      if (raw.trim() !== "") sealedHandles.add(canonicalHandle(raw));
    }
  }
  if (opts.sealedThreads !== undefined) {
    for (const raw of opts.sealedThreads) {
      if (raw.trim() !== "") sealedThreads.add(stripThreadPrefix(raw.trim()));
    }
  }
  if (opts.sealedExceptIds !== undefined) {
    exceptMode = true;
    for (const raw of opts.sealedExceptIds) {
      if (raw.trim() !== "") allowedExceptIds.add(personEntityId(raw.trim()));
    }
  }
  if (opts.sealed !== undefined && opts.sealed !== null) {
    if ("people" in opts.sealed) {
      let anyPerson = false;
      for (const raw of opts.sealed.people) {
        if (raw.trim() !== "") {
          sealedPersonIds.add(personEntityId(raw.trim()));
          anyPerson = true;
        }
      }
      if (anyPerson) sealInputRequiresPeopleDb = true;
      if (opts.sealed.handles !== undefined) {
        for (const raw of opts.sealed.handles) {
          if (raw.trim() !== "") sealedHandles.add(canonicalHandle(raw));
        }
      }
    } else {
      exceptMode = true;
      sealInputRequiresPeopleDb = true;
      for (const raw of opts.sealed.except) {
        if (raw.trim() !== "") allowedExceptIds.add(personEntityId(raw.trim()));
      }
      if (opts.sealed.ownerId !== undefined && opts.sealed.ownerId.trim() !== "") {
        allowedExceptIds.add(personEntityId(opts.sealed.ownerId.trim()));
      }
    }
  }

  const hasSeal = exceptMode
    || sealedPersonIds.size > 0
    || sealedHandles.size > 0
    || sealedThreads.size > 0;
  const failClosedSeal = sealInputRequiresPeopleDb && peopleDb === null;

  if (hasSeal && peopleDb !== null) {
    const self = readSelfEntity(peopleDb, work);
    if (self !== undefined) {
      selfEntityId = personEntityId(self.entity_id);
      if (exceptMode && !sealedPersonIds.has(selfEntityId)) {
        allowedExceptIds.add(selfEntityId);
        collectEntityHandles(self, allowedHandles);
      }
    }

    if (sealedPersonIds.size > 0) {
      const ids = [...sealedPersonIds];
      const entities = readEntitiesById(peopleDb, ids, work);
      for (const entity of entities.values()) collectEntityHandles(entity, sealedHandles);
      for (const pid of ids) {
        const threads = readPersonThreads(peopleDb, pid, { limit: MAX_SEALED_THREADS_PER_PERSON }, work);
        for (const t of threads) {
          if (!t.is_group) sealedThreads.add(t.thread_key);
        }
      }
    }

    if (exceptMode && allowedExceptIds.size > 0) {
      const allowedList = [...allowedExceptIds].filter((pid) => pid !== selfEntityId);
      if (allowedList.length > 0) {
        const allowedEntities = readEntitiesById(peopleDb, allowedList, work);
        for (const entity of allowedEntities.values()) collectEntityHandles(entity, allowedHandles);
      }
    }
  }

  let withheldAccess = false;
  let withheldSeal = false;
  const whyCounts: HomeWithheldBy = {};
  const threadInfoCache = new Map<string, DirectoryThreadInfo | null>();
  const exceptThreadSealedCache = new Map<string, boolean>();

  const readThreadInfoCached = (rawKey: string): DirectoryThreadInfo | undefined => {
    if (peopleDb === null) return undefined;
    if (threadInfoCache.has(rawKey)) return threadInfoCache.get(rawKey) ?? undefined;
    const info = readThreadByKey(peopleDb, rawKey, work) ?? null;
    threadInfoCache.set(rawKey, info);
    return info ?? undefined;
  };

  const noteWithheld = (reason: "grant" | "seal"): void => {
    if (reason === "grant") withheldAccess = true;
    else withheldSeal = true;
  };

  const recordWhy = (why: Why, tally: boolean): void => {
    if (why !== "allowed" && tally) {
      withheldAccess = true;
      whyCounts[why] = (whyCounts[why] ?? 0) + 1;
    }
  };

  const withheld = (): WithheldBy | undefined => {
    if (!withheldAccess && !withheldSeal) return undefined;
    return {
      ...(withheldAccess ? { access: true as const } : {}),
      ...(withheldSeal ? { seal: true as const } : {}),
    };
  };

  const resetWithheld = (): void => {
    withheldAccess = false;
    withheldSeal = false;
    for (const key of Object.keys(whyCounts) as (keyof HomeWithheldBy)[]) {
      delete whyCounts[key];
    }
  };

  const allowsAccounts = (tokens: readonly string[], atMs: number | null, tally = true): boolean => {
    if (compiled === null) return true;
    const filtered = tokens
      .map((t) => t.trim())
      .filter((t) => t !== "")
      .map((t) => (t.includes(":") ? accountTokenOf(t) : t));
    if (atMs === null) {
      const floor = earliest(compiled, filtered);
      const allowed = floor !== undefined;
      if (!allowed) recordWhy(decide(compiled, { accounts: filtered, start_ms: nowMs }).why, tally);
      return allowed;
    }
    const decision = decide(compiled, { accounts: filtered, start_ms: atMs });
    if (!decision.allowed) recordWhy(decision.why, tally);
    return decision.allowed;
  };

  const allowsTypeWithoutAccount = (type: string, atMs: number | null, tally: boolean): boolean => {
    if (compiled === null) return true;
    if (atMs !== null && compiled.since_ms !== null && atMs < compiled.since_ms) {
      recordWhy("window", tally);
      return false;
    }
    const cat = typeOfString(type);
    const matchingTime = compiled.allows.filter((a) => atMs === null || a.since_ms === null || atMs >= a.since_ms);
    const ok = matchingTime.some((allow) => {
      if ("all" in allow.reach) {
        return allow.reach.but.length === 0 || (cat !== null && !allow.reach.but.includes(cat));
      }
      if ("type" in allow.reach) {
        const excluded = allow.reach.but;
        if (cat === null || allow.reach.type !== cat) return false;
        if (opts.existingAccounts !== undefined && opts.existingAccounts.size > 0) {
          const ofType = [...opts.existingAccounts].filter((acc) => category(acc) === cat);
          if (ofType.length > 0) return ofType.some((acc) => !excluded.includes(acc));
        }
        return true;
      }
      return false;
    });
    if (!ok) recordWhy(matchingTime.length === 0 && compiled.allows.length > 0 ? "window" : "no-line", tally);
    return ok;
  };

  const allowsAccount = (type: string, account: string | undefined, atMs: number | null, tally = true): boolean => {
    if (compiled === null) return true;
    if (account === undefined || account.trim() === "") {
      return allowsTypeWithoutAccount(type, atMs, tally);
    }
    const normalized = normalizeAccountInput(type, account);
    return allowsAccounts([normalized], atMs, tally);
  };

  const allowsFamily = (family: V2Family | string): boolean => {
    if (compiled === null) return true;
    if (family === "phone") return allowsFamily("calls") || allowsFamily("callaudio");
    const accs = accountsByFamily.get(family);
    if (accs !== undefined && accs.size > 0) {
      for (const acc of accs) {
        if (earliest(compiled, [acc]) !== undefined) return true;
      }
      return false;
    }
    const cat = typeOfString(family);
    for (const allow of compiled.allows) {
      if ("all" in allow.reach) {
        if (allow.reach.but.length === 0 || (cat !== null && !allow.reach.but.includes(cat))) return true;
      } else if ("type" in allow.reach) {
        if (cat !== null && allow.reach.type === cat) return true;
      } else {
        if (familiesOfAccount(allow.reach.account).some((each) => each === family) || (cat !== null && category(allow.reach.account) === cat)) {
          return true;
        }
      }
    }
    return false;
  };

  const allowsProductAt = (slug: string, atMs: number | null): boolean => {
    if (compiled === null) return true;
    if (atMs !== null && compiled.since_ms !== null && atMs < compiled.since_ms) return false;
    const lowered = slug.toLowerCase();
    const cat = typeOfString(lowered);
    const matchingTime = compiled.allows.filter((a) => atMs === null || a.since_ms === null || atMs >= a.since_ms);
    return matchingTime.some((allow) => {
      if ("all" in allow.reach) {
        return allow.reach.but.length === 0 || (cat !== null && !allow.reach.but.includes(cat));
      }
      if ("type" in allow.reach) {
        return cat !== null && allow.reach.type === cat;
      }
      return productOf(allow.reach.account) === lowered;
    });
  };

  const allowsRecord = (ref: RecordRef, atMs?: number | null, tally = true): boolean => {
    if (compiled === null) return true;
    const effectiveMs = atMs !== undefined ? atMs : (opts.recordTimeOf?.(ref) ?? null);
    const mapped = opts.sourceAccountOf?.(ref.source);
    const acc = mapped?.account !== undefined && mapped.account !== ""
      ? normalizeAccountInput(mapped.type, mapped.account)
      : accountTokenOf(ref.source);
    return allowsAccounts([acc], effectiveMs, tally);
  };

  const allowsScreen = (machine: string, startMs: number, tally = true): boolean => {
    if (compiled === null) return true;
    if (screenAccountsMap !== undefined) {
      const accounts = screenAccountsMap.get(machine);
      if (accounts !== undefined && accounts.length > 0) {
        for (const acc of accounts) {
          if (allowsAccount("mac-screen", acc, startMs, false)) return true;
        }
        if (tally) {
          const normalized = normalizeAccountInput("mac-screen", accounts[0]!);
          recordWhy(decide(compiled, { accounts: [normalized], start_ms: startMs }).why, true);
        }
        return false;
      }
      recordWhy("no-line", tally);
      return false;
    }
    return allowsAccount("mac-screen", undefined, startMs, tally);
  };

  const allowsHandles = (rawHandles: readonly string[]): boolean => {
    if (!hasSeal) return true;
    if (failClosedSeal) {
      noteWithheld("seal");
      return false;
    }
    const normalized: string[] = [];
    for (const raw of rawHandles) {
      if (raw.trim() !== "") normalized.push(canonicalHandle(raw));
    }
    if (normalized.length === 0) return true;
    if (exceptMode) {
      for (const h of normalized) {
        if (sealedHandles.has(h) || !allowedHandles.has(h)) {
          noteWithheld("seal");
          return false;
        }
      }
      return true;
    }
    for (const h of normalized) {
      if (sealedHandles.has(h)) {
        noteWithheld("seal");
        return false;
      }
    }
    return true;
  };

  const isPersonSealed = (entityId: string, isSelf?: boolean): boolean => {
    if (!hasSeal) return false;
    if (failClosedSeal) return true;
    const pid = personEntityId(entityId);
    if (sealedPersonIds.has(pid)) return true;
    if (exceptMode) {
      if (isSelf === true || entityId === "p0" || (selfEntityId !== undefined && pid === selfEntityId)) return false;
      return !allowedExceptIds.has(pid);
    }
    return false;
  };

  const isThreadSealed = (
    threadKey: string,
    threadOpts?: { readonly isGroup?: boolean | undefined; readonly entity?: EntityRecord | undefined; readonly members?: readonly string[] | undefined },
  ): boolean => {
    if (!hasSeal) return false;
    if (failClosedSeal) return true;
    const rawKey = stripThreadPrefix(threadKey);
    if (threadOpts?.isGroup === true) return false;
    if (sealedThreads.has(rawKey)) return true;

    const canUseExceptCache = exceptMode
      && threadOpts?.isGroup === undefined
      && threadOpts?.members === undefined
      && threadOpts?.entity === undefined;
    if (canUseExceptCache) {
      const cached = exceptThreadSealedCache.get(rawKey);
      if (cached !== undefined) return cached;
    }

    const entity = threadOpts?.entity;
    const info = threadOpts?.isGroup === undefined || threadOpts?.members === undefined
      ? readThreadInfoCached(rawKey)
      : undefined;
    const isGroup = threadOpts?.isGroup
      ?? entity?.thread?.is_group
      ?? info?.is_group
      ?? (entity?.subtitle != null && /\bgroup\b/iu.test(entity.subtitle));
    if (isGroup) {
      if (canUseExceptCache) exceptThreadSealedCache.set(rawKey, false);
      return false;
    }

    const members = threadOpts?.members ?? info?.members;
    if (members !== undefined && members.length > 0) {
      for (const member of members) {
        const pid = personEntityId(member);
        if (selfEntityId !== undefined && pid === selfEntityId) continue;
        if (isPersonSealed(pid)) {
          if (canUseExceptCache) exceptThreadSealedCache.set(rawKey, true);
          return true;
        }
      }
    }

    if (sealedHandles.size > 0 && entity !== undefined) {
      for (const h of entity.handles) {
        if (
          (h.id.trim() !== "" && sealedHandles.has(canonicalHandle(h.id)))
          || (h.value.trim() !== "" && sealedHandles.has(canonicalHandle(h.value)))
        ) {
          if (canUseExceptCache) exceptThreadSealedCache.set(rawKey, true);
          return true;
        }
      }
    }

    if (exceptMode) {
      let sealedResult = true;
      if (members !== undefined && members.length > 0) {
        const anyDisallowed = members.some((member) => {
          const pid = personEntityId(member);
          if (selfEntityId !== undefined && pid === selfEntityId) return false;
          return sealedPersonIds.has(pid) || !allowedExceptIds.has(pid);
        });
        if (!anyDisallowed) sealedResult = false;
      } else if (entity !== undefined && entity.handles.length > 0) {
        const nonEmpty = entity.handles.flatMap((h) => [h.id, h.value].filter((v) => v.trim() !== "").map(canonicalHandle));
        if (nonEmpty.length > 0 && nonEmpty.every((h) => allowedHandles.has(h) && !sealedHandles.has(h))) {
          sealedResult = false;
        }
      }
      if (canUseExceptCache) exceptThreadSealedCache.set(rawKey, sealedResult);
      return sealedResult;
    }

    return false;
  };

  const personDecision = (
    entity: Pick<EntityRecord, "entity_id" | "is_self" | "handles" | "reach">,
  ): "allow" | "seal" | "grant" => {
    if (isPersonSealed(entity.entity_id, entity.is_self)) {
      noteWithheld("seal");
      return "seal";
    }
    if (!isNarrowed || entity.is_self) return "allow";
    const reachKeys = Object.keys(entity.reach);
    if (reachKeys.length > 0) {
      const anyFamilyAllowed = reachKeys.some((col) => {
        const fam = Object.hasOwn(COLLECTION_FAMILY, col) ? COLLECTION_FAMILY[col as V2Collection] : col;
        return allowsFamily(fam);
      });
      if (!anyFamilyAllowed) {
        noteWithheld("grant");
        return "grant";
      }
    }
    if (
      entity.handles.length > 0
      && entity.handles.every((h) => h.account != null && h.account !== "")
      && !entity.handles.some((h) => allowsAccounts([h.account!], null, false))
    ) {
      noteWithheld("grant");
      return "grant";
    }
    return "allow";
  };

  const threadDecision = (thread: V2ThreadGateInput): "allow" | "seal" | "grant" => {
    if (!thread.is_group) {
      if (thread.members !== undefined && thread.members.length > 0) {
        for (const m of thread.members) {
          const pid = personEntityId(m);
          if (selfEntityId !== undefined && pid === selfEntityId) continue;
          if (isPersonSealed(pid)) {
            noteWithheld("seal");
            return "seal";
          }
        }
      }
      if (isThreadSealed(thread.thread_key, { isGroup: thread.is_group, entity: thread.entity, members: thread.members })) {
        noteWithheld("seal");
        return "seal";
      }
    }
    if (!isNarrowed) return "allow";
    const family: ThreadKind = thread.kind
      ?? (thread.entity?.reach.callaudio !== undefined
        ? "callaudio"
        : thread.entity?.reach.ai !== undefined
          ? "ai"
          : "messages");
    if (!allowsFamily(family)) {
      noteWithheld("grant");
      return "grant";
    }
    const atMs = thread.last_ms !== undefined && thread.last_ms > 0 ? thread.last_ms : null;
    if (thread.source_slug.trim() !== "") {
      if (thread.source_slug.includes(":")) {
        if (!allowsAccounts([thread.source_slug], atMs, false)) {
          noteWithheld("grant");
          return "grant";
        }
      } else if (!allowsProductAt(thread.source_slug, atMs)) {
        noteWithheld("grant");
        return "grant";
      }
    }
    return "allow";
  };

  const allowsEntry = (
    entry: V2HandleEntry,
    entryOpts?: { readonly indexV2?: IndexV2Read | null | undefined; readonly work?: Work | undefined },
  ): boolean => {
    const meta = entry.meta;
    const indexV2 = entryOpts?.indexV2 ?? defaultIndexV2;
    const meter = entryOpts?.work ?? work;

    if (meta.kind === "person") {
      if (isPersonSealed(meta.entity_id, meta.is_self)) {
        noteWithheld("seal");
        return false;
      }
      if (isNarrowed && peopleDb !== null) {
        const found = readEntitiesById(peopleDb, [personEntityId(meta.entity_id)], meter).get(personEntityId(meta.entity_id));
        if (found !== undefined) return personDecision(found) === "allow";
      }
      return true;
    }

    if (meta.kind === "thread") {
      const info = readThreadInfoCached(stripThreadPrefix(meta.thread_key));
      const decision = threadDecision({
        thread_key: meta.thread_key,
        source_slug: meta.source || info?.source_slug || "",
        is_group: meta.is_group ?? info?.is_group ?? false,
        ...(info?.last_ms === undefined ? {} : { last_ms: info.last_ms }),
        ...(info?.members === undefined ? {} : { members: info.members }),
        kind: meta.family,
      });
      if (decision !== "allow") return false;
      if (!isNarrowed) return true;
      if (meta.source.includes(":")) {
        return allowsAccounts([accountTokenOf(meta.source)], null, false);
      }
      if (indexV2 !== null) {
        const { rows } = meter.walk<{ accounts: string; source: string }>(
          indexV2.db.prepare(GATE_INDEX_SQL.threadAccounts),
          [meta.thread_key],
          5,
        );
        const rested = rows.map(accountsRestedOn).filter((accounts) => accounts.length > 0);
        if (rested.length > 0) return rested.some((accounts) => allowsAccounts(accounts, null, false));
      }
      return allowsFamily(meta.family);
    }

    if (meta.kind === "place") {
      if (!isNarrowed) return true;
      if (!allowsFamily("physical")) {
        noteWithheld("grant");
        return false;
      }
      return true;
    }

    if (meta.kind === "episode") {
      return allowsScreen(meta.machine, meta.start_ms, false);
    }

    if (meta.kind === "item") {
      if (hasSeal && meta.chat_key !== undefined && isThreadSealed(meta.chat_key)) {
        noteWithheld("seal");
        return false;
      }
      if (indexV2 !== null) {
        const unitMatch = /^unit:(\d+):(\d+)$/u.exec(entry.target_key);
        if (unitMatch !== null) {
          const unit = indexV2.pointUnit(Number(unitMatch[1]), meter);
          if (unit !== undefined) {
            if (hasSeal) {
              try {
                const slices = JSON.parse(unit.items_json) as readonly { sender?: string[]; who?: string[]; is_group?: boolean }[];
                const isGroup = slices.some((s) => s.is_group === true);
                if (unit.thread_key !== null && isThreadSealed(unit.thread_key, { isGroup })) {
                  noteWithheld("seal");
                  return false;
                }
                const rawHandles: string[] = [];
                for (const s of slices) {
                  for (const h of s.sender ?? []) rawHandles.push(h);
                  for (const h of s.who ?? []) rawHandles.push(h);
                }
                if (!allowsHandles(rawHandles)) return false;
              } catch {}
            }
            if (!isNarrowed) return true;
            const accounts = accountsRestedOn(unit);
            if (accounts.length > 0) return allowsAccounts(accounts, meta.at_ms ?? unit.start_ms, false);
          }
        }
      }
      if (!isNarrowed) return true;
      if (meta.record !== undefined) return allowsRecord(meta.record, meta.at_ms ?? null, false);
      if (meta.unit !== undefined && meta.unit.includes(":") && !isLineTargetKey(entry.target_key)) {
        return allowsAccounts([accountTokenOf(meta.unit)], meta.at_ms ?? null, false);
      }
      if (!allowsFamily(meta.family)) {
        noteWithheld("grant");
        return false;
      }
      return true;
    }

    if (!isNarrowed) return true;
    const col = COLLECTION_CATALOG[meta.collection as V2Collection];
    if (col !== undefined && !allowsFamily(col.family)) {
      noteWithheld("grant");
      return false;
    }
    if (meta.sources !== undefined && meta.sources.length > 0) {
      const ok = meta.sources.some((s) => (s.includes(":") ? allowsAccounts([accountTokenOf(s)], null, false) : allowsProductAt(s, null)));
      if (!ok) {
        noteWithheld("grant");
        return false;
      }
    }
    return true;
  };

  return {
    open: !isNarrowed && !hasSeal,
    isNarrowed,
    hasSeal,
    exceptMode,
    sealedHandles,
    whyCounts,
    noteWithheld,
    withheld,
    resetWithheld,
    allowsFamily,
    allowsAccount,
    allowsAccounts,
    allowsRecord,
    allowsScreen,
    allowsHandles,
    isPersonSealed,
    isThreadSealed,
    personDecision,
    threadDecision,
    allowsEntry,
  };
}

export function openFullV2Gate(): V2Gate {
  return openV2Gate({});
}
