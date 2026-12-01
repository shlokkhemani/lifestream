import type Database from "better-sqlite3";
import { civilDay, type DaySettings } from "@lifestreamprotocol/core";
import type { V2HandleEntry } from "@lifestreamprotocol/model";
import {
  compareMatches,
  readPersonThreads,
  readThreadByKey,
  searchEntityDir,
  threadEntityId,
  type EntityFilterType,
  type EntityRecord,
  type EntityThread,
} from "../directory.js";
import type { PlaceTerm, Presence } from "../presence.js";
import { Work } from "../work.js";
import {
  coerceSelfHandle,
  parseHandle,
  v2Error,
  type ParsedResolveRequest,
  type ResolveType,
  type TimeWindow,
} from "./contract.js";
import { openFullV2Gate, type V2Gate } from "./gate.js";
import type { IndexV2Read } from "./index-db.js";
import {
  isPersonEntityType,
  LOOKUP_SQL,
  openV2Lookup,
  recomputeEntityUnderNarrowAccess,
  resolveVisiblePersonOutcome,
  resolveVisiblePlaceOutcome,
  resolveVisibleThreadOutcome,
  windowActivityOf,
  type ActivityWindow,
  type AmbiguousCandidate,
  type V2Lookup,
  type V2LookupStores,
  type WindowActivity,
} from "./lookup.js";
import { foldText } from "./tokens.js";

const DEFAULT_WORK_BUDGET = 100_000;
const THREADS_PER_KIND = 5;
const SUPPRESSION_THREADS_PER_KIND = 50;
const SELF_ALIASES = new Set(["me", "self", "myself", "p0"]);
const WINDOW_RANKED = 60;

export const RESOLVE_SQL = LOOKUP_SQL;

export type { AmbiguousCandidate };

export interface ResolveEnv {
  readonly peopleDb?: Database.Database | null;
  readonly placesDb?: Database.Database | null;
  readonly placesConfigured?: boolean;
  readonly indexV2?: IndexV2Read | null;
  readonly presence?: Presence | null;
  readonly handles?: ReadonlyMap<string, V2HandleEntry>;
  readonly clock?: DaySettings;
  readonly nowMs?: number;
  readonly gate?: V2Gate;
  readonly lookup?: V2Lookup;
  readonly work?: Work;
  readonly updating?: boolean;
  readonly building?: readonly string[];
}

export interface ResolveCursorState {
  readonly offset: number;
}

export interface GroupedPersonThreads {
  readonly messages: readonly EntityThread[];
  readonly messagesTotal: number;
  readonly callaudio: readonly EntityThread[];
  readonly ai: readonly EntityThread[];
}

export interface ResolvedEntityMatch {
  readonly entity: EntityRecord;
  readonly canonicalHandle?: "p0";
  readonly threads: GroupedPersonThreads;
  readonly window?: WindowActivity | "uncounted";
}

export interface ResolveWindow extends ActivityWindow {
  readonly fromDay: string;
  readonly toDay: string;
}

export interface ResolveQuerySection {
  readonly query: string;
  readonly matches: readonly ResolvedEntityMatch[];
  readonly totalAvailable: number;
  readonly hasMore: boolean;
}

export interface ResolveResult {
  readonly sections: readonly ResolveQuerySection[];
  readonly ids: readonly ResolvedEntityMatch[];
  readonly window?: ResolveWindow;
  readonly totalMatches: number;
  readonly nextCursor?: ResolveCursorState;
  readonly remaining: number;
  readonly withheld: boolean;
  readonly updating?: boolean;
}

export interface ResolvedFilterPerson {
  readonly entity: EntityRecord;
  readonly threads: readonly EntityThread[];
  readonly canonicalHandle?: "p0";
}

export type ResolvedFilterPlace =
  | { readonly kind: "entity"; readonly entity: EntityRecord }
  | { readonly kind: "text"; readonly query: string; readonly terms: readonly PlaceTerm[] };

interface InternalCandidate {
  readonly entity: EntityRecord;
  readonly rawThreads: readonly EntityThread[];
  readonly tier: number;
  readonly rank: number;
  readonly canonicalHandle?: "p0";
  readonly window?: WindowActivity | "uncounted";
}

const EMPTY_THREADS: GroupedPersonThreads = { messages: [], messagesTotal: 0, callaudio: [], ai: [] };

function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolveWindowOf(time: TimeWindow | undefined, stores: V2LookupStores): ResolveWindow | undefined {
  if (time === undefined) return undefined;
  const fromMs = time.from_ms ?? 0;
  const toMs = time.to_ms ?? stores.nowMs;
  return {
    fromMs,
    toMs,
    fromDay: time.from_day ?? civilDay(fromMs, stores.clock),
    toDay: time.to_day ?? civilDay(toMs, stores.clock),
  };
}

function windowWorkOf(stores: V2LookupStores): Work {
  return stores.work.inner(Math.max(0, Math.floor(stores.work.left / 2)));
}

function windowOfEntity(
  entity: EntityRecord,
  threads: readonly EntityThread[],
  window: ActivityWindow | undefined,
  env: ResolveEnv,
  stores: V2LookupStores,
  work: Work,
): WindowActivity | "uncounted" | undefined {
  if (window === undefined || env.indexV2 === null || env.indexV2 === undefined) return undefined;
  if (!isPersonEntityType(entity.type) && entity.type !== "thread") return undefined;
  if (work.out) return "uncounted";
  return windowActivityOf(entity, threads, env.indexV2, stores.gate, stores.clock, work, window);
}

function windowTotal(cand: InternalCandidate): number {
  return cand.window === undefined || cand.window === "uncounted" ? 0 : cand.window.total;
}

function rankByWindow(
  gated: readonly InternalCandidate[],
  window: ActivityWindow,
  env: ResolveEnv,
  stores: V2LookupStores,
): InternalCandidate[] {
  const work = windowWorkOf(stores);
  const counted: InternalCandidate[] = [];
  let at = 0;
  for (; at < gated.length && at < WINDOW_RANKED && !work.out; at++) {
    const cand = gated[at]!;
    const activity = windowOfEntity(cand.entity, cand.rawThreads, window, env, stores, work);
    counted.push(activity === undefined ? cand : { ...cand, window: activity });
  }
  counted.sort((left, right) =>
    right.tier - left.tier
    || Number(left.entity.type === "thread") - Number(right.entity.type === "thread")
    || windowTotal(right) - windowTotal(left));
  const uncounted = gated.slice(at).map((cand) => (isPersonEntityType(cand.entity.type) || cand.entity.type === "thread" ? { ...cand, window: "uncounted" as const } : cand));
  return [...counted, ...uncounted];
}

function clockOf(env: ResolveEnv): DaySettings {
  return env.clock ?? env.indexV2?.clock ?? { zone: "UTC", day_start_hour: 0 };
}

function buildStores(env: ResolveEnv): { readonly stores: V2LookupStores; readonly lookup: V2Lookup } {
  const work = env.work ?? new Work(DEFAULT_WORK_BUDGET, false);
  const gate = env.gate ?? openFullV2Gate();
  const clock = clockOf(env);
  const nowMs = env.nowMs ?? Date.now();
  const stores: V2LookupStores = {
    ...(env.peopleDb === undefined ? {} : { peopleDb: env.peopleDb }),
    ...(env.placesDb === undefined ? {} : { placesDb: env.placesDb }),
    ...(env.indexV2 === undefined ? {} : { index: env.indexV2 }),
    ...(env.presence === undefined ? {} : { presence: env.presence }),
    ...(env.handles === undefined ? {} : { handles: env.handles }),
    gate,
    work,
    clock,
    nowMs,
    ...(env.placesConfigured === undefined ? {} : { placesConfigured: env.placesConfigured }),
    ...(env.building === undefined ? {} : { building: env.building }),
  };
  const lookup = env.lookup ?? openV2Lookup(stores);
  return { stores, lookup };
}

function needsPeopleDbForTypes(types: readonly ResolveType[]): boolean {
  return types.includes("person") || types.includes("thread");
}

function needsPlacesDbForTypes(types: readonly ResolveType[]): boolean {
  return types.includes("place");
}

function classifyEntityId(entityId: string): "people" | "places" | "unknown" {
  if (entityId.startsWith("person:") || entityId.startsWith("thread:")) return "people";
  if (entityId.startsWith("place:")) return "places";
  return "unknown";
}

function assertNeededStores(env: ResolveEnv, needPeople: boolean, needPlaces: boolean): void {
  const missing: string[] = [];
  if (needPeople && (env.peopleDb === null || env.peopleDb === undefined)) missing.push("people");
  if (needPlaces && env.placesConfigured !== false && (env.placesDb === null || env.placesDb === undefined)) missing.push("places");
  if (missing.length === 0) return;
  const building = [...new Set([...missing, ...(env.building ?? [])])];
  v2Error(
    "INDEX_BUILDING",
    `entity directory is still building (${building.join(", ")}); retry shortly`,
    { building, retry_after: 5 },
  );
}

function assertNarrowAccessIndex(env: ResolveEnv, gate: V2Gate): void {
  if (!gate.isNarrowed) return;
  if (env.indexV2 !== null && env.indexV2 !== undefined) return;
  const building = [...new Set(["index-v2", ...(env.building ?? [])])];
  v2Error(
    "INDEX_BUILDING",
    "index-v2 is still building and is required to filter entity activity under narrow access.",
    { building, retry_after: 5 },
  );
}

function groupThreads(threads: readonly EntityThread[], entityThreadCount: number): GroupedPersonThreads {
  const messages: EntityThread[] = [];
  const callaudio: EntityThread[] = [];
  const ai: EntityThread[] = [];
  for (const thread of threads) {
    if (thread.kind === "messages") messages.push(thread);
    else if (thread.kind === "callaudio") callaudio.push(thread);
    else if (thread.kind === "ai") ai.push(thread);
  }
  const byRank = (a: EntityThread, b: EntityThread) => b.rank_score - a.rank_score || compareStr(a.thread_key, b.thread_key);
  messages.sort(byRank);
  callaudio.sort(byRank);
  ai.sort(byRank);
  return {
    messages: messages.slice(0, THREADS_PER_KIND),
    messagesTotal: Math.max(entityThreadCount, messages.length),
    callaudio: callaudio.slice(0, THREADS_PER_KIND),
    ai: ai.slice(0, THREADS_PER_KIND),
  };
}

function searchSingleQuery(
  query: string,
  types: readonly ResolveType[],
  offset: number,
  limit: number,
  window: ActivityWindow | undefined,
  env: ResolveEnv,
  stores: V2LookupStores,
): { matches: ResolvedEntityMatch[]; totalAvailable: number; hasMore: boolean; withheld: boolean; budgetExhausted: boolean } {
  const { gate, work, clock } = stores;
  const folded = foldText(query).trim();
  let withheld = false;
  let budgetExhausted = false;

  if (SELF_ALIASES.has(folded) && types.includes("person") && env.peopleDb !== null && env.peopleDb !== undefined) {
    const outcome = resolveVisiblePersonOutcome("self", stores);
    if (outcome.status === "sealed") {
      return { matches: [], totalAvailable: 0, hasMore: false, withheld: false, budgetExhausted: false };
    }
    if (outcome.status === "outside_access") {
      return { matches: [], totalAvailable: 0, hasMore: false, withheld: true, budgetExhausted: false };
    }
    if (outcome.status === "ok") {
      const selfWindow = windowOfEntity(outcome.value.entity, outcome.value.threads, window, env, stores, windowWorkOf(stores));
      const match: ResolvedEntityMatch = {
        entity: outcome.value.entity,
        canonicalHandle: "p0",
        threads: groupThreads(outcome.value.threads, outcome.value.entity.thread_count),
        ...(selfWindow === undefined ? {} : { window: selfWindow }),
      };
      return {
        matches: offset === 0 ? [match] : [],
        totalAvailable: 1,
        hasMore: false,
        withheld: outcome.value.withheld,
        budgetExhausted: outcome.value.budgetExhausted,
      };
    }
  }

  const fetchLimit = Math.min(500, Math.max(offset + limit * 4 + 25, 120));
  const candidates: InternalCandidate[] = [];

  const peopleTypes = types.filter((t): t is EntityFilterType => t === "person" || t === "thread");
  if (peopleTypes.length > 0 && env.peopleDb !== null && env.peopleDb !== undefined) {
    const hits = searchEntityDir(env.peopleDb, query, { types: peopleTypes, limit: fetchLimit, threadsPerKind: THREADS_PER_KIND }, work);
    for (const hit of hits) {
      candidates.push({
        entity: hit.entity,
        rawThreads: hit.threads,
        tier: hit.tier,
        rank: hit.rank,
        ...(hit.entity.is_self ? { canonicalHandle: "p0" as const } : {}),
      });
    }
  }

  if (types.includes("place") && env.placesDb !== null && env.placesDb !== undefined) {
    const hits = searchEntityDir(env.placesDb, query, { types: ["place"], limit: fetchLimit, threadsPerKind: 0 }, work);
    for (const hit of hits) {
      candidates.push({
        entity: hit.entity,
        rawThreads: hit.threads,
        tier: hit.tier,
        rank: hit.rank,
      });
    }
  }

  const gated: InternalCandidate[] = [];
  for (const cand of candidates) {
    if (isPersonEntityType(cand.entity.type)) {
      const decision = gate.personDecision(cand.entity);
      if (decision === "seal") continue;
      if (decision === "grant") {
        withheld = true;
        continue;
      }
    } else if (cand.entity.type === "thread") {
      const rawKey = cand.entity.entity_id.startsWith("thread:")
        ? cand.entity.entity_id.slice("thread:".length)
        : cand.entity.entity_id;
      const info = env.peopleDb !== null && env.peopleDb !== undefined
        ? readThreadByKey(env.peopleDb, rawKey, work)
        : undefined;
      const isGroup = cand.entity.thread?.is_group
        ?? info?.is_group
        ?? (cand.entity.subtitle != null && /\bgroup\b/iu.test(cand.entity.subtitle));
      const decision = gate.threadDecision({
        thread_key: rawKey,
        source_slug: cand.entity.thread?.source_slug ?? info?.source_slug ?? "",
        is_group: isGroup,
        last_ms: cand.entity.last_ms,
        ...(info?.members === undefined ? {} : { members: info.members }),
        ...(cand.entity.thread?.kind === undefined ? {} : { kind: cand.entity.thread.kind }),
        entity: cand.entity,
      });
      if (decision === "seal") continue;
      if (decision === "grant") {
        withheld = true;
        continue;
      }
    } else if (gate.isNarrowed && !gate.allowsFamily("physical")) {
      gate.noteWithheld("grant");
      withheld = true;
      continue;
    }

    if (gate.isNarrowed) {
      const res = recomputeEntityUnderNarrowAccess(cand.entity, cand.rawThreads, env.indexV2, gate, clock, work, env.building);
      if (res.withheld) withheld = true;
      if (res.budgetExhausted) budgetExhausted = true;
      if (!res.visible) continue;
      gated.push({
        ...cand,
        entity: res.entity,
        rawThreads: res.threads,
      });
    } else {
      const visibleThreads = cand.rawThreads.filter((t) => {
        const decision = gate.threadDecision({
          thread_key: t.thread_key,
          source_slug: t.source_slug,
          is_group: t.is_group,
          last_ms: t.last_ms,
          kind: t.kind,
        });
        if (decision === "grant") withheld = true;
        return decision === "allow";
      });
      gated.push({
        ...cand,
        rawThreads: visibleThreads,
      });
    }
  }

  gated.sort(compareMatches);
  const ranked = window === undefined ? gated : rankByWindow(gated, window, env, stores);

  const dedupedById: InternalCandidate[] = [];
  const seenEntityIds = new Set<string>();
  for (const cand of ranked) {
    if (seenEntityIds.has(cand.entity.entity_id)) continue;
    seenEntityIds.add(cand.entity.entity_id);
    dedupedById.push(cand);
  }

  const hasStandaloneThreads = dedupedById.some((cand) => cand.entity.type === "thread");
  const suppressed1on1Threads = new Set<string>();
  for (const cand of dedupedById) {
    if (!isPersonEntityType(cand.entity.type)) continue;
    for (const thread of cand.rawThreads) {
      if (!thread.is_group) suppressed1on1Threads.add(threadEntityId(thread.thread_key));
    }
    if (hasStandaloneThreads && env.peopleDb !== null && env.peopleDb !== undefined && !work.out) {
      for (const kind of ["messages", "callaudio", "ai"] as const) {
        if (work.out) break;
        const moreThreads = readPersonThreads(env.peopleDb, cand.entity.entity_id, { kind, limit: SUPPRESSION_THREADS_PER_KIND }, work);
        for (const thread of moreThreads) {
          if (!thread.is_group) suppressed1on1Threads.add(threadEntityId(thread.thread_key));
        }
      }
    }
  }
  const withoutDuplicateThreads = dedupedById.filter((cand) => !suppressed1on1Threads.has(cand.entity.entity_id));

  const totalAvailable = withoutDuplicateThreads.length;
  const pageSlice = withoutDuplicateThreads.slice(offset, offset + limit);
  const hasMore = offset + limit < totalAvailable;

  const built: ResolvedEntityMatch[] = pageSlice.map((cand) => ({
    entity: cand.entity,
    ...(cand.canonicalHandle === undefined ? {} : { canonicalHandle: cand.canonicalHandle }),
    threads: isPersonEntityType(cand.entity.type)
      ? groupThreads(cand.rawThreads, cand.entity.thread_count)
      : EMPTY_THREADS,
    ...(cand.window === undefined ? {} : { window: cand.window }),
  }));

  return {
    matches: built,
    totalAvailable,
    hasMore,
    withheld,
    budgetExhausted,
  };
}

function lookupEntityById(
  rawId: string,
  env: ResolveEnv,
  stores: V2LookupStores,
  lookup: V2Lookup,
): { match: ResolvedEntityMatch; threads: readonly EntityThread[]; withheld: boolean; budgetExhausted: boolean } {
  const coerced = coerceSelfHandle(rawId);

  if (coerced === "p0") {
    assertNeededStores(env, true, false);
    const outcome = resolveVisiblePersonOutcome("self", stores);
    if (outcome.status === "not_found" || outcome.status === "sealed") {
      v2Error("ENTITY_NOT_FOUND", `entity ${JSON.stringify(rawId)} was not found`, { field: "ids" });
    }
    if (outcome.status === "outside_access") {
      v2Error("OUTSIDE_ACCESS", `entity ${JSON.stringify(rawId)} lies outside your access`, { field: "ids" });
    }
    return {
      match: {
        entity: outcome.value.entity,
        canonicalHandle: "p0",
        threads: groupThreads(outcome.value.threads, outcome.value.entity.thread_count),
      },
      threads: outcome.value.threads,
      withheld: outcome.value.withheld,
      budgetExhausted: outcome.value.budgetExhausted,
    };
  }

  const handleEntry = lookup.entry(coerced);
  if (handleEntry !== undefined) {
    const meta = handleEntry.meta;
    if (meta.kind === "place") {
      assertNeededStores(env, false, true);
      const outcome = resolveVisiblePlaceOutcome(meta.place_id, stores);
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `place ${JSON.stringify(rawId)} was not found`, { field: "ids" });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `place ${JSON.stringify(rawId)} lies outside your access`, { field: "ids" });
      }
      return {
        match: { entity: outcome.value.entity, threads: EMPTY_THREADS },
        threads: [],
        withheld: outcome.value.withheld,
        budgetExhausted: outcome.value.budgetExhausted,
      };
    }
    if (meta.kind === "person") {
      assertNeededStores(env, true, false);
      const outcome = resolveVisiblePersonOutcome(meta.entity_id, stores);
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `entity ${JSON.stringify(rawId)} was not found`, { field: "ids" });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `entity ${JSON.stringify(rawId)} lies outside your access`, { field: "ids" });
      }
      return {
        match: {
          entity: outcome.value.entity,
          ...(outcome.value.canonicalHandle === undefined ? {} : { canonicalHandle: outcome.value.canonicalHandle }),
          threads: groupThreads(outcome.value.threads, outcome.value.entity.thread_count),
        },
        threads: outcome.value.threads,
        withheld: outcome.value.withheld,
        budgetExhausted: outcome.value.budgetExhausted,
      };
    }
    if (meta.kind === "thread") {
      assertNeededStores(env, true, false);
      const outcome = resolveVisibleThreadOutcome(meta.thread_key, stores, {
        ...(meta.is_group === undefined ? {} : { isGroup: meta.is_group }),
      });
      if (outcome.status === "not_found" || outcome.status === "sealed") {
        v2Error("ENTITY_NOT_FOUND", `entity ${JSON.stringify(rawId)} was not found`, { field: "ids" });
      }
      if (outcome.status === "outside_access") {
        v2Error("OUTSIDE_ACCESS", `entity ${JSON.stringify(rawId)} lies outside your access`, { field: "ids" });
      }
      return {
        match: { entity: outcome.value.entity, threads: EMPTY_THREADS },
        threads: [],
        withheld: outcome.value.withheld,
        budgetExhausted: outcome.value.budgetExhausted,
      };
    }
    v2Error("ENTITY_NOT_FOUND", `entity handle ${JSON.stringify(rawId)} was not found; try \`resolve\` with a name`, { field: "ids" });
  }

  if (coerced.startsWith("place:")) {
    assertNeededStores(env, false, true);
    const outcome = resolveVisiblePlaceOutcome(coerced, stores);
    if (outcome.status === "not_found" || outcome.status === "sealed") {
      v2Error("ENTITY_NOT_FOUND", `place ${JSON.stringify(rawId)} was not found`, { field: "ids" });
    }
    if (outcome.status === "outside_access") {
      v2Error("OUTSIDE_ACCESS", `place ${JSON.stringify(rawId)} lies outside your access`, { field: "ids" });
    }
    return {
      match: { entity: outcome.value.entity, threads: EMPTY_THREADS },
      threads: [],
      withheld: outcome.value.withheld,
      budgetExhausted: outcome.value.budgetExhausted,
    };
  }

  if (coerced.startsWith("person:")) {
    assertNeededStores(env, true, false);
    const outcome = resolveVisiblePersonOutcome(coerced, stores);
    if (outcome.status === "not_found" || outcome.status === "sealed") {
      v2Error("ENTITY_NOT_FOUND", `entity ${JSON.stringify(rawId)} was not found`, { field: "ids" });
    }
    if (outcome.status === "outside_access") {
      v2Error("OUTSIDE_ACCESS", `entity ${JSON.stringify(rawId)} lies outside your access`, { field: "ids" });
    }
    return {
      match: {
        entity: outcome.value.entity,
        ...(outcome.value.canonicalHandle === undefined ? {} : { canonicalHandle: outcome.value.canonicalHandle }),
        threads: groupThreads(outcome.value.threads, outcome.value.entity.thread_count),
      },
      threads: outcome.value.threads,
      withheld: outcome.value.withheld,
      budgetExhausted: outcome.value.budgetExhausted,
    };
  }

  if (coerced.startsWith("thread:")) {
    assertNeededStores(env, true, false);
    const outcome = resolveVisibleThreadOutcome(coerced, stores);
    if (outcome.status === "not_found" || outcome.status === "sealed") {
      v2Error("ENTITY_NOT_FOUND", `entity ${JSON.stringify(rawId)} was not found`, { field: "ids" });
    }
    if (outcome.status === "outside_access") {
      v2Error("OUTSIDE_ACCESS", `entity ${JSON.stringify(rawId)} lies outside your access`, { field: "ids" });
    }
    return {
      match: { entity: outcome.value.entity, threads: EMPTY_THREADS },
      threads: [],
      withheld: outcome.value.withheld,
      budgetExhausted: outcome.value.budgetExhausted,
    };
  }

  v2Error("ENTITY_NOT_FOUND", `entity handle ${JSON.stringify(rawId)} was not found; try \`resolve\` with a name`, { field: "ids" });
}

export function executeResolve(
  req: ParsedResolveRequest,
  env: ResolveEnv,
  cursorState?: ResolveCursorState,
): ResolveResult {
  const { stores, lookup } = buildStores(env);
  const queries = req.queries ?? [];
  const ids = req.ids ?? [];
  const types = req.types;
  const limit = req.limit;
  const offset = cursorState?.offset ?? 0;
  const window = resolveWindowOf(req.time, stores);

  let needPeople = queries.length > 0 && needsPeopleDbForTypes(types);
  let needPlaces = queries.length > 0 && needsPlacesDbForTypes(types);

  for (const id of ids) {
    const coerced = coerceSelfHandle(id);
    if (coerced === "p0") {
      needPeople = true;
      continue;
    }
    const parsed = parseHandle(coerced);
    if (parsed !== null) {
      if (parsed.kind === "place") needPlaces = true;
      else needPeople = true;
      continue;
    }
    const bucket = classifyEntityId(coerced);
    if (bucket === "places") needPlaces = true;
    else if (bucket === "people") needPeople = true;
  }

  assertNeededStores(env, needPeople, needPlaces);
  assertNarrowAccessIndex(env, stores.gate);

  let withheld = false;
  let anyBudgetExhausted = false;
  const sections: ResolveQuerySection[] = [];
  let maxRemaining = 0;
  let anyMore = false;

  for (const query of queries) {
    const res = searchSingleQuery(query, types, offset, limit, window, env, stores);
    if (res.withheld) withheld = true;
    if (res.budgetExhausted) anyBudgetExhausted = true;
    if (res.hasMore) anyMore = true;
    const rem = Math.max(0, res.totalAvailable - (offset + res.matches.length));
    if (rem > maxRemaining) maxRemaining = rem;
    sections.push({
      query,
      matches: res.matches,
      totalAvailable: res.totalAvailable,
      hasMore: res.hasMore,
    });
  }

  const resolvedIds: ResolvedEntityMatch[] = [];
  if (offset === 0) {
    for (const id of ids) {
      const res = lookupEntityById(id, env, stores, lookup);
      if (res.withheld) withheld = true;
      if (res.budgetExhausted) anyBudgetExhausted = true;
      const idWindow = windowOfEntity(res.match.entity, res.threads, window, env, stores, windowWorkOf(stores));
      resolvedIds.push(idWindow === undefined ? res.match : { ...res.match, window: idWindow });
    }
  }

  const totalMatches = sections.reduce((sum, s) => sum + s.matches.length, 0) + resolvedIds.length;
  const updating = env.updating === true || anyBudgetExhausted;

  return {
    sections,
    ids: resolvedIds,
    ...(window === undefined ? {} : { window }),
    totalMatches,
    ...(anyMore ? { nextCursor: { offset: offset + limit } } : {}),
    remaining: maxRemaining,
    withheld,
    ...(updating ? { updating: true } : {}),
  };
}

export function resolveFilterPerson(input: string, env: ResolveEnv): ResolvedFilterPerson {
  const { lookup } = buildStores(env);
  const res = lookup.person(input, "people");
  return {
    entity: res.entity,
    threads: res.threads,
    ...(res.canonicalHandle === undefined ? {} : { canonicalHandle: res.canonicalHandle }),
  };
}

export function resolveFilterPlace(input: string, env: ResolveEnv): ResolvedFilterPlace {
  const { lookup } = buildStores(env);
  const res = lookup.place(input, "place");
  if (res.kind === "entity") {
    return { kind: "entity", entity: res.entity };
  }
  return { kind: "text", query: res.query, terms: res.terms };
}
