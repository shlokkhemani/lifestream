import type Database from "better-sqlite3";
import type { Work } from "../work.js";

const ASCII = /^[\x00-\x7f]*$/;
const NON_WORD = /[^\p{L}\p{N}]+/gu;
const WORD_MATCH = /[\p{L}\p{N}]+/gu;
const LETTERS_ONLY = /^\p{L}+$/u;
const HAS_ALNUM = /[\p{L}\p{N}]/u;

const UNIT_PATTERN = "am|pm|km|kg|mg|ml|gb|tb|mb|kb|hz|mhz|ghz|ms|min|hr|hrs|sec|lb|lbs|oz|ft|cm|mm|bhk";
const INDEX_CODE_RE = /(?<![\p{L}\p{N}-])([a-z]{1,4}|\d[a-z])-?(\d{1,5}[a-z]?)(?![\p{L}\p{N}-])/gu;
const INDEX_UNIT_RE = new RegExp(`(?<![\\p{L}\\p{N}-])(\\d{1,4})(${UNIT_PATTERN})(?![\\p{L}\\p{N}-])`, "gu");

const QUERY_FUSED_CODE_RE = /^([a-z]{1,4}|\d[a-z])(\d{1,5}[a-z]?)$/u;
const QUERY_FUSED_UNIT_RE = new RegExp(`^(\\d{1,4})(${UNIT_PATTERN})$`, "u");
const ORDINAL_RE = /^\d+(?:st|nd|rd|th)$/u;

const EMAIL_RE = /(?<![\p{L}\p{N}._%+-])([\p{L}\p{N}][\p{L}\p{N}._%+-]*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+)(?![\p{L}\p{N}._%+-])/gu;
const PHONE_CANDIDATE_RE = /(?<![\p{L}\p{N}])(\+?\d[\d\s().-]{5,}\d)(?![\p{L}\p{N}])/gu;
const PHONE_VALID_RE = /^[+\d\s().-]+$/u;
const PHONE_STRIP_RE = /[+\s().-]+/gu;

export const TEXT_COLUMNS = ["title_col", "meta_col", "body_col"] as const;
export const SKELETON_WORD_MIN = 4;
export const SKELETON_WORD_MAX = 32;
export const SKELETON_MIN = 3;
export const SKELETON_LOOKUP_MAX = 50;
export const BACKOFF_MIN_TERMS = 3;
export const BACKOFF_MAX_RARE_TERMS = 4;

export interface WordSpan {
  readonly word: string;
  readonly start: number;
  readonly end: number;
}

export function foldText(text: string): string {
  return ASCII.test(text) ? text.toLowerCase() : text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export function tokenizeWords(text: string): string[] {
  const folded = foldText(text);
  if (folded === "") return [];
  return folded.split(NON_WORD).filter((part) => part !== "");
}

export function wordSpans(text: string): WordSpan[] {
  const out: WordSpan[] = [];
  WORD_MATCH.lastIndex = 0;
  for (const match of text.matchAll(WORD_MATCH)) {
    out.push({ word: foldText(match[0]), start: match.index, end: match.index + match[0].length });
  }
  return out;
}

export function normalizePhone(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "" || !PHONE_VALID_RE.test(trimmed)) return null;
  const digits = trimmed.replace(PHONE_STRIP_RE, "");
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
}

export function normalizeEmail(raw: string): string | null {
  const folded = foldText(raw.trim());
  if (folded === "") return null;
  const at = folded.indexOf("@");
  if (at <= 0 || at !== folded.lastIndexOf("@")) return null;
  const local = folded.slice(0, at);
  const domain = folded.slice(at + 1);
  if (!/^[\p{L}\p{N}._%+-]+$/u.test(local) || !/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+$/u.test(domain)) return null;
  return `${local}@${domain}`;
}

export function extractHandles(text: string): { readonly phones: string[]; readonly emails: string[] } {
  const emails = new Set<string>();
  const phones = new Set<string>();
  const folded = foldText(text);
  for (const match of folded.matchAll(EMAIL_RE)) {
    const normalized = normalizeEmail(match[1]!);
    if (normalized !== null) emails.add(normalized);
  }
  for (const match of text.matchAll(PHONE_CANDIDATE_RE)) {
    const candidate = match[1]!;
    if (/^\d{4}-\d{2}-\d{2}$/u.test(candidate.trim())) continue;
    const normalized = normalizePhone(candidate);
    if (normalized !== null) phones.add(normalized);
  }
  return { phones: [...phones], emails: [...emails] };
}

export function indexCodeVariants(text: string): string {
  const folded = foldText(text);
  if (folded === "") return "";
  const seen = new Set<string>();
  const emitted: string[] = [];
  const push = (token: string): void => {
    if (!seen.has(token)) {
      seen.add(token);
      emitted.push(token);
    }
  };

  const hits: { readonly index: number; readonly parts: readonly string[] }[] = [];

  INDEX_UNIT_RE.lastIndex = 0;
  for (const match of folded.matchAll(INDEX_UNIT_RE)) {
    const left = match[1]!;
    const right = match[2]!;
    hits.push({ index: match.index, parts: [left, right, `${left}${right}`] });
  }

  INDEX_CODE_RE.lastIndex = 0;
  for (const match of folded.matchAll(INDEX_CODE_RE)) {
    const whole = match[0];
    if (ORDINAL_RE.test(whole)) continue;
    const left = match[1]!;
    const right = match[2]!;
    hits.push({ index: match.index, parts: [left, right, `${left}${right}`] });
  }

  hits.sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    for (const part of hit.parts) push(part);
  }
  return emitted.join(" ");
}

export function tokenizeForIndex(text: string): {
  readonly words: string[];
  readonly phones: string[];
  readonly emails: string[];
  readonly codeVariants: string;
} {
  const { phones, emails } = extractHandles(text);
  return {
    words: tokenizeWords(text),
    phones,
    emails,
    codeVariants: indexCodeVariants(text),
  };
}

export interface QueryTerm {
  readonly raw: string;
  readonly words: readonly string[];
  readonly quoted: boolean;
  readonly negated: boolean;
  readonly or: boolean;
  readonly fusedKind?: "code" | "unit";
  readonly fusedParts?: readonly [string, string];
}

export type ParsedTerm = QueryTerm;

export interface ParsedQuery {
  readonly terms: readonly QueryTerm[];
  readonly positiveGroups: readonly (readonly QueryTerm[])[];
  readonly negatedTerms: readonly QueryTerm[];
  readonly hasQuotes: boolean;
  readonly hasDigits: boolean;
  readonly hasCodeOrUnit: boolean;
}

export type QueryVariants = ReadonlyMap<string, readonly string[]> | Readonly<Record<string, readonly string[]>>;

function variantListOf(variants: QueryVariants | undefined, word: string): readonly string[] | undefined {
  if (variants === undefined) return undefined;
  if (variants instanceof Map) return variants.get(word);
  const record = variants as Readonly<Record<string, readonly string[]>>;
  return Object.hasOwn(record, word) ? record[word] : undefined;
}

function containsWordPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0 || words.length < phrase.length) return false;
  for (let i = 0; i <= words.length - phrase.length; i++) {
    let ok = true;
    for (let j = 0; j < phrase.length; j++) {
      if (words[i + j] !== phrase[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

function matchesTermWithSet(
  foldedWords: readonly string[],
  wordSet: ReadonlySet<string>,
  term: ParsedTerm,
  variants?: QueryVariants,
): boolean {
  if (term.fusedKind === "code" && term.fusedParts !== undefined) {
    const [left, right] = term.fusedParts;
    return wordSet.has(`${left}${right}`) || (wordSet.has(left) && wordSet.has(right));
  }
  if (term.fusedKind === "unit" && term.fusedParts !== undefined) {
    const [left, right] = term.fusedParts;
    if (wordSet.has(`${left}${right}`)) return true;
    return containsWordPhrase(foldedWords, [left, right]);
  }
  if (term.words.length === 1) {
    const needle = term.words[0]!;
    if (wordSet.has(needle)) return true;
    if (!term.quoted && !term.negated) {
      const extras = variantListOf(variants, needle);
      if (extras !== undefined) {
        for (const variant of extras) {
          const vWords = tokenizeWords(variant);
          if (vWords.length === 1 ? wordSet.has(vWords[0]!) : containsWordPhrase(foldedWords, vWords)) {
            return true;
          }
        }
      }
      if (needle.length >= 3) {
        for (const word of foldedWords) {
          if (word.startsWith(needle)) return true;
        }
      }
    }
    return false;
  }
  return containsWordPhrase(foldedWords, term.words);
}

export function matchesTermInText(
  foldedText: string,
  foldedWords: readonly string[],
  term: ParsedTerm,
  variants?: QueryVariants,
): boolean {
  const variantWords = tokenizeWords(indexCodeVariants(foldedText));
  const wordSet = new Set<string>([...foldedWords, ...variantWords]);
  return matchesTermWithSet(foldedWords, wordSet, term, variants);
}

export function matchesParsedQuery(
  text: string,
  parsed: ParsedQuery,
  variants?: QueryVariants,
): boolean {
  const foldedWords = tokenizeWords(text);
  const variantWords = tokenizeWords(indexCodeVariants(text));
  const wordSet = new Set<string>([...foldedWords, ...variantWords]);
  for (const neg of parsed.negatedTerms) {
    if (matchesTermWithSet(foldedWords, wordSet, neg)) return false;
  }
  for (const group of parsed.positiveGroups) {
    if (!group.some((term) => matchesTermWithSet(foldedWords, wordSet, term, variants))) return false;
  }
  return true;
}

function detectFused(raw: string, quoted: boolean): { readonly kind: "code" | "unit"; readonly parts: readonly [string, string] } | undefined {
  if (quoted) return undefined;
  const folded = foldText(raw);
  if (ORDINAL_RE.test(folded)) return undefined;
  const unit = QUERY_FUSED_UNIT_RE.exec(folded);
  if (unit !== null) return { kind: "unit", parts: [unit[1]!, unit[2]!] };
  const code = QUERY_FUSED_CODE_RE.exec(folded);
  if (code !== null) return { kind: "code", parts: [code[1]!, code[2]!] };
  return undefined;
}

export function parseQuery(query: string): ParsedQuery {
  const terms: QueryTerm[] = [];
  const pattern = /(-?)"([^"]*)"?|(\S+)/gu;
  let pendingOr = false;

  for (const match of query.matchAll(pattern)) {
    if (match[3] === "OR") {
      pendingOr = terms.length > 0 && !terms.at(-1)!.negated;
      continue;
    }
    const negated = match[1] === "-" || (match[3]?.startsWith("-") === true && match[3].length > 1);
    const raw = match[2] ?? (negated ? match[3]!.slice(1) : match[3]!);
    if (!HAS_ALNUM.test(raw)) {
      pendingOr = false;
      continue;
    }
    const quoted = match[2] !== undefined;
    const words = tokenizeWords(raw);
    if (words.length === 0) {
      pendingOr = false;
      continue;
    }
    const fused = detectFused(raw, quoted);
    terms.push({
      raw,
      words,
      quoted,
      negated,
      or: pendingOr && !negated,
      ...(fused === undefined ? {} : { fusedKind: fused.kind, fusedParts: fused.parts }),
    });
    pendingOr = false;
  }

  const positiveGroups: QueryTerm[][] = [];
  const negatedTerms: QueryTerm[] = [];
  let hasQuotes = false;
  let hasDigits = false;
  let hasCodeOrUnit = false;

  for (const term of terms) {
    if (term.quoted) hasQuotes = true;
    if (/\d/u.test(term.raw)) hasDigits = true;
    if (term.fusedKind !== undefined) hasCodeOrUnit = true;
    if (term.negated) {
      negatedTerms.push(term);
    } else if (term.or && positiveGroups.length > 0) {
      positiveGroups.at(-1)!.push(term);
    } else {
      positiveGroups.push([term]);
    }
  }

  return { terms, positiveGroups, negatedTerms, hasQuotes, hasDigits, hasCodeOrUnit };
}

function ftsQuote(text: string): string {
  return `"${text.replace(/"/gu, '""')}"`;
}

function compileTermAtom(term: QueryTerm, variants?: Readonly<Record<string, readonly string[]>>): string {
  if (term.fusedKind === "code" && term.fusedParts !== undefined) {
    const [left, right] = term.fusedParts;
    return `((${ftsQuote(left)} AND ${ftsQuote(right)}) OR ${ftsQuote(`${left}${right}`)})`;
  }
  if (term.fusedKind === "unit" && term.fusedParts !== undefined) {
    const [left, right] = term.fusedParts;
    return `(${ftsQuote(`${left}${right}`)} OR ${ftsQuote(`${left} ${right}`)})`;
  }
  const base = ftsQuote(term.words.join(" "));
  if (!term.quoted && !term.negated && term.words.length === 1 && variants !== undefined) {
    const word = term.words[0]!;
    const extras = Object.hasOwn(variants, word) ? variants[word] : undefined;
    if (extras !== undefined && extras.length > 0) {
      return `(${[base, ...extras.map((v) => ftsQuote(tokenizeWords(v).join(" ")))].join(" OR ")})`;
    }
  }
  return base;
}

function scopeColumns(columns: readonly string[], expr: string): string {
  const prefix = columns.length === 1 ? columns[0]! : `{${columns.join(" ")}}`;
  return `${prefix} : (${expr})`;
}

export function formatTagsAnchor(tagsFilter?: string): string {
  const trimmed = tagsFilter?.trim() ?? "";
  if (trimmed === "") return "tags_col : zall";
  return /\s/u.test(trimmed) ? `tags_col : (${trimmed})` : `tags_col : ${trimmed}`;
}

export interface CompileFtsOptions {
  readonly columns?: readonly string[];
  readonly tagsFilter?: string;
  readonly variants?: Readonly<Record<string, readonly string[]>>;
}

export interface CompiledFtsQuery {
  readonly match: string | null;
  readonly parsed: ParsedQuery;
  readonly pureNegation: boolean;
  readonly lexicalHeavy: boolean;
}

export function compileFtsQuery(query: string, options: CompileFtsOptions = {}): CompiledFtsQuery {
  const parsed = parseQuery(query);
  const columns = options.columns ?? TEXT_COLUMNS;
  const lexicalHeavy = parsed.hasQuotes || parsed.hasDigits || parsed.hasCodeOrUnit;

  if (parsed.positiveGroups.length === 0 && parsed.negatedTerms.length === 0) {
    return { match: null, parsed, pureNegation: false, lexicalHeavy };
  }

  const compileGroup = (group: readonly QueryTerm[]): string => {
    if (group.length === 1) return compileTermAtom(group[0]!, options.variants);
    return `(${group.map((term) => compileTermAtom(term, options.variants)).join(" OR ")})`;
  };

  const negativeExpr = parsed.negatedTerms.length === 0
    ? null
    : scopeColumns(columns, parsed.negatedTerms.map((term) => compileTermAtom(term)).join(" OR "));

  if (parsed.positiveGroups.length === 0) {
    const anchor = formatTagsAnchor(options.tagsFilter);
    return {
      match: `(${anchor}) NOT (${negativeExpr!})`,
      parsed,
      pureNegation: true,
      lexicalHeavy,
    };
  }

  const positiveBody = parsed.positiveGroups.map(compileGroup).join(" AND ");
  const scopedPositive = scopeColumns(columns, positiveBody);
  const tagsTrimmed = options.tagsFilter?.trim() ?? "";
  const withTags = tagsTrimmed === "" ? scopedPositive : `(${formatTagsAnchor(tagsTrimmed)}) AND (${scopedPositive})`;
  const match = negativeExpr === null ? withTags : `(${withTags}) NOT (${negativeExpr})`;

  return {
    match,
    parsed,
    pureNegation: false,
    lexicalHeavy,
  };
}

export interface BackoffPlan {
  readonly match: string;
  readonly totalTerms: number;
  readonly keptTerms: readonly string[];
}

export function buildRareTermBackoff(
  parsed: ParsedQuery,
  docFreqOf: (word: string) => number,
  options: CompileFtsOptions & { readonly maxRareTerms?: number } = {},
): BackoffPlan | null {
  const totalTerms = parsed.positiveGroups.length;
  if (totalTerms < BACKOFF_MIN_TERMS) return null;

  const requiredQuoted: QueryTerm[] = [];
  const relaxable: { readonly term: QueryTerm; readonly word: string; readonly df: number; readonly order: number }[] = [];
  const effectiveDocFreq = (word: string): number => {
    const raw = docFreqOf(word);
    if (raw > 0) return raw;
    return /\p{N}/u.test(word) || isSkeletonTrackable(word) ? 0 : Number.POSITIVE_INFINITY;
  };

  for (let i = 0; i < parsed.positiveGroups.length; i++) {
    const group = parsed.positiveGroups[i]!;
    if (group.length === 1 && group[0]!.quoted) {
      requiredQuoted.push(group[0]!);
    } else if (group.length === 1 && !group[0]!.quoted) {
      const term = group[0]!;
      const word = term.words[0]!;
      relaxable.push({ term, word, df: effectiveDocFreq(word), order: i });
    } else {
      for (const term of group) {
        if (term.quoted) {
          requiredQuoted.push(term);
        } else {
          const word = term.words[0]!;
          relaxable.push({ term, word, df: effectiveDocFreq(word), order: i });
        }
      }
    }
  }

  if (relaxable.length < 2) return null;

  const maxRare = options.maxRareTerms ?? BACKOFF_MAX_RARE_TERMS;
  const chosen = [...relaxable]
    .sort((a, b) => a.df - b.df || b.word.length - a.word.length || a.order - b.order)
    .slice(0, maxRare);

  const columns = options.columns ?? TEXT_COLUMNS;
  const orClause = `(${chosen.map((each) => compileTermAtom(each.term, options.variants)).join(" OR ")})`;
  const positiveParts = [...requiredQuoted.map((term) => compileTermAtom(term)), orClause];
  const scopedPositive = scopeColumns(columns, positiveParts.join(" AND "));

  const tagsTrimmed = options.tagsFilter?.trim() ?? "";
  const withTags = tagsTrimmed === "" ? scopedPositive : `(${formatTagsAnchor(tagsTrimmed)}) AND (${scopedPositive})`;
  const negativeExpr = parsed.negatedTerms.length === 0
    ? null
    : scopeColumns(columns, parsed.negatedTerms.map((term) => compileTermAtom(term)).join(" OR "));
  const match = negativeExpr === null ? withTags : `(${withTags}) NOT (${negativeExpr})`;

  return {
    match,
    totalTerms,
    keptTerms: chosen.map((each) => each.word),
  };
}

export function backoffDiscount(matchedTerms: number, totalTerms: number): number {
  if (totalTerms <= 0) return 0.5;
  const ratio = Math.max(0, Math.min(1, matchedTerms / totalTerms));
  return 0.5 + 0.3 * ratio;
}

export function stripForEmbedding(query: string): string {
  const parsed = parseQuery(query);
  const parts: string[] = [];
  for (const term of parsed.terms) {
    if (term.negated) continue;
    const cleaned = term.raw.trim();
    if (cleaned !== "") parts.push(cleaned);
  }
  return parts.join(" ").replace(/\s+/gu, " ").trim();
}

export function skeletonOf(word: string): string {
  const consonants = foldText(word).replace(/[aeiou]/gu, "");
  let out = "";
  let prev = "";
  for (const ch of consonants) {
    if (ch !== prev) {
      out += ch;
      prev = ch;
    }
  }
  return out;
}

export function isSkeletonTrackable(word: string): boolean {
  const folded = foldText(word);
  const len = [...folded].length;
  if (len < SKELETON_WORD_MIN || len > SKELETON_WORD_MAX || !LETTERS_ONLY.test(folded)) return false;
  return [...skeletonOf(folded)].length >= SKELETON_MIN;
}

export function vocabularyWordsOf(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of tokenizeWords(text)) {
    if (isSkeletonTrackable(word)) out.add(word);
  }
  return out;
}

export const SKELETONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS skeletons (
  word TEXT PRIMARY KEY,
  skeleton TEXT NOT NULL,
  doc_freq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS skeletons_of ON skeletons(skeleton, doc_freq DESC, word ASC);
`;

export const SKELETON_LOOKUP_SQL = "SELECT word, doc_freq FROM skeletons WHERE skeleton = ? ORDER BY doc_freq DESC, word ASC LIMIT ?";
export const SKELETON_FREQ_SQL = "SELECT doc_freq FROM skeletons WHERE word = ?";
export const SKELETON_INCREMENT_SQL = "INSERT INTO skeletons (word, skeleton, doc_freq) VALUES (?, ?, 1) ON CONFLICT(word) DO UPDATE SET doc_freq = doc_freq + 1";
export const SKELETON_DECREMENT_SQL = "UPDATE skeletons SET doc_freq = doc_freq - 1 WHERE word = ?";
export const SKELETON_PRUNE_SQL = "DELETE FROM skeletons WHERE word = ? AND doc_freq <= 0";

export interface SkeletonCandidate {
  readonly word: string;
  readonly doc_freq: number;
}

export interface SkeletonStore {
  lookup(word: string, opts?: { readonly limit?: number; readonly work?: Work }): SkeletonCandidate[];
  docFreq(word: string, work?: Work): number;
  increment(words: Iterable<string>): void;
  decrement(words: Iterable<string>): void;
}

export function openSkeletons(db: Database.Database): SkeletonStore {
  const lookupStmt = db.prepare(SKELETON_LOOKUP_SQL);
  const freqStmt = db.prepare(SKELETON_FREQ_SQL);
  const incStmt = db.prepare(SKELETON_INCREMENT_SQL);
  const decStmt = db.prepare(SKELETON_DECREMENT_SQL);
  const pruneStmt = db.prepare(SKELETON_PRUNE_SQL);

  return {
    lookup(word, opts = {}) {
      const folded = foldText(word);
      const skeleton = skeletonOf(folded);
      if ([...skeleton].length < SKELETON_MIN) return [];
      const limit = Math.max(1, Math.min(SKELETON_LOOKUP_MAX, opts.limit ?? SKELETON_LOOKUP_MAX));
      const rows = opts.work !== undefined
        ? opts.work.walk<SkeletonCandidate>(lookupStmt, [skeleton], limit).rows
        : (lookupStmt.all(skeleton, limit) as SkeletonCandidate[]);
      return rows
        .filter((row) => row.word !== folded && row.doc_freq > 0)
        .sort((a, b) => b.doc_freq - a.doc_freq || (a.word < b.word ? -1 : a.word > b.word ? 1 : 0));
    },

    docFreq(word, work) {
      const folded = foldText(word);
      const row = work !== undefined
        ? work.point<{ doc_freq: number }>(freqStmt, [folded])
        : (freqStmt.get(folded) as { doc_freq: number } | undefined);
      return row?.doc_freq ?? 0;
    },

    increment(words) {
      const unique = new Set<string>();
      for (const raw of words) {
        const folded = foldText(raw);
        const len = [...folded].length;
        if (len < SKELETON_WORD_MIN || len > SKELETON_WORD_MAX || !LETTERS_ONLY.test(folded)) continue;
        unique.add(folded);
      }
      for (const word of unique) {
        const skeleton = skeletonOf(word);
        if ([...skeleton].length < SKELETON_MIN) continue;
        incStmt.run(word, skeleton);
      }
    },

    decrement(words) {
      const unique = new Set<string>();
      for (const raw of words) {
        const folded = foldText(raw);
        if (folded !== "") unique.add(folded);
      }
      for (const word of unique) {
        decStmt.run(word);
        pruneStmt.run(word);
      }
    },
  };
}
