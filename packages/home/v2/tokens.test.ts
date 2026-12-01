import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { assertPoint, assertWalk, Work } from "../work.js";
import {
  backoffDiscount,
  buildRareTermBackoff,
  compileFtsQuery,
  extractHandles,
  foldText,
  indexCodeVariants,
  matchesParsedQuery,
  matchesTermInText,
  normalizeEmail,
  normalizePhone,
  openSkeletons,
  parseQuery,
  SKELETON_FREQ_SQL,
  SKELETON_LOOKUP_SQL,
  SKELETONS_SCHEMA,
  skeletonOf,
  stripForEmbedding,
  tokenizeForIndex,
  tokenizeWords,
} from "./tokens.js";

describe("Unicode normalization, word tokenization, and handle extraction", () => {
  it("folds diacritics and splits apostrophes, hyphens, and punctuation cleanly", () => {
    expect(foldText("Café Crème Brûlée")).toBe("cafe creme brulee");
    expect(tokenizeWords("O'Brien")).toEqual(["o", "brien"]);
    expect(tokenizeWords("Jean-Luc")).toEqual(["jean", "luc"]);
    expect(tokenizeWords("Dr. Smith")).toEqual(["dr", "smith"]);
    expect(tokenizeWords("Café résumé — naïve")).toEqual(["cafe", "resume", "naive"]);
  });

  it("normalizes phones and full local@domain emails", () => {
    expect(normalizePhone("+1 (555) 000-0012")).toBe("15550000012");
    expect(normalizePhone("555.000.0099")).toBe("5550000099");
    expect(normalizePhone("123")).toBeNull();
    expect(normalizePhone("abc-1234567")).toBeNull();

    expect(normalizeEmail("Person.A+tag@Example.COM")).toBe("person.a+tag@example.com");
    expect(normalizeEmail("not-an-email")).toBeNull();

    const handles = extractHandles("Reach Person A on +1 (555) 000-0012 or person-a@example.com on 2026-11-20.");
    expect(handles.phones).toEqual(["15550000012"]);
    expect(handles.emails).toEqual(["person-a@example.com"]);

    const indexed = tokenizeForIndex("Flight 6E-402 at 10am with person-a@example.com");
    expect(indexed.emails).toEqual(["person-a@example.com"]);
    expect(indexed.codeVariants).toBe("6e 402 6e402 10 am 10am");
  });
});

describe("index-time compound alphanumeric code and unit emission", () => {
  it("emits split and fused forms for carrier codes and units while skipping hashes and ordinals", () => {
    expect(indexCodeVariants("6E-402")).toBe("6e 402 6e402");
    expect(indexCodeVariants("AI410")).toBe("ai 410 ai410");
    expect(indexCodeVariants("10am")).toBe("10 am 10am");
    expect(indexCodeVariants("5km 250gb 30min")).toBe("5 km 5km 250 gb 250gb 30 min 30min");
    expect(indexCodeVariants("PNR K8M2PQ")).toBe("");
    expect(indexCodeVariants("1st 2nd 3rd 4th 21st")).toBe("");
    expect(indexCodeVariants("macbook-pro-0001 on 2026-11-20")).toBe("");
    expect(indexCodeVariants("Flight 6E-402 and 6E-402 at 10am")).toBe("6e 402 6e402 10 am 10am");
  });
});

describe("query-time FTS5 compilation, scoping, pure negation, and backoff", () => {
  it("binds OR tighter than implicit AND, keeps filler words, and scopes strictly to text columns", () => {
    const compiled = compileFtsQuery('uber OR ola "airport pickup" -cancelled -"red eye"');
    expect(compiled.pureNegation).toBe(false);
    expect(compiled.lexicalHeavy).toBe(true);
    expect(compiled.match).toBe(
      '({title_col meta_col body_col} : (("uber" OR "ola") AND "airport pickup")) NOT ({title_col meta_col body_col} : ("cancelled" OR "red eye"))',
    );

    const noFillerStrip = compileFtsQuery("what did i see on the screen");
    expect(noFillerStrip.match).toBe(
      '{title_col meta_col body_col} : ("what" AND "did" AND "i" AND "see" AND "on" AND "the" AND "screen")',
    );
  });

  it("expands only single unquoted fused code/unit tokens and excludes ordinals and multi-transition hashes", () => {
    expect(compileFtsQuery("6E402").match).toBe('{title_col meta_col body_col} : ((("6e" AND "402") OR "6e402"))');
    expect(compileFtsQuery("AI410").match).toBe('{title_col meta_col body_col} : ((("ai" AND "410") OR "ai410"))');
    expect(compileFtsQuery("10am").match).toBe('{title_col meta_col body_col} : (("10am" OR "10 am"))');
    expect(compileFtsQuery('"6E402"').match).toBe('{title_col meta_col body_col} : ("6e402")');
    expect(compileFtsQuery('"10am"').match).toBe('{title_col meta_col body_col} : ("10am")');
    expect(compileFtsQuery("1st 2nd 3rd 4th").match).toBe('{title_col meta_col body_col} : ("1st" AND "2nd" AND "3rd" AND "4th")');
    expect(compileFtsQuery("K8M2PQ").match).toBe('{title_col meta_col body_col} : ("k8m2pq")');
    expect(compileFtsQuery("6E 402").match).toBe('{title_col meta_col body_col} : ("6e" AND "402")');
  });

  it("anchors pure-negation queries on tags_col with zall or filter", () => {
    const bare = compileFtsQuery('-spam -"promo code"');
    expect(bare.pureNegation).toBe(true);
    expect(bare.match).toBe('(tags_col : zall) NOT ({title_col meta_col body_col} : ("spam" OR "promo code"))');

    const filtered = compileFtsQuery("-spam", { tagsFilter: "zfm_mail AND zss_gmail" });
    expect(filtered.pureNegation).toBe(true);
    expect(filtered.match).toBe('(tags_col : (zfm_mail AND zss_gmail)) NOT ({title_col meta_col body_col} : ("spam"))');
  });

  it("executes compiled FTS5 queries on SQLite and blocks tags_col injection", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE VIRTUAL TABLE fts_2026 USING fts5(
          title_col, meta_col, body_col, tags_col,
          content='', contentless_delete=1,
          tokenize='unicode61 remove_diacritics 2',
          prefix='3'
        );
      `);
      const insert = db.prepare("INSERT INTO fts_2026(rowid, title_col, meta_col, body_col, tags_col) VALUES (?, ?, ?, ?, ?)");
      insert.run(1, "Booking Confirmation", indexCodeVariants("6E-402 10am"), "Flight 6E-402 departing 10am PNR K8M2PQ", "zall zfm_mail");
      insert.run(2, "Promo Newsletter", "", "Spam discount promo code today", "zall zfm_mail");
      insert.run(3, "Chat with O'Brien", "", "Café catchup with Jean-Luc", "zall zfm_messages");

      const find = (match: string): number[] =>
        (db.prepare("SELECT rowid FROM fts_2026 WHERE fts_2026 MATCH ? ORDER BY rowid").pluck().all(match) as number[]);

      expect(find(compileFtsQuery("6E402").match!)).toEqual([1]);
      expect(find(compileFtsQuery("6E-402").match!)).toEqual([1]);
      expect(find(compileFtsQuery("10am").match!)).toEqual([1]);
      expect(find(compileFtsQuery("10 am").match!)).toEqual([1]);
      expect(find(compileFtsQuery("K8M2PQ").match!)).toEqual([1]);
      expect(find(compileFtsQuery("O'Brien cafe").match!)).toEqual([3]);
      expect(find(compileFtsQuery("-spam", { tagsFilter: "zfm_mail" }).match!)).toEqual([1]);
      expect(find(compileFtsQuery("-spam").match!)).toEqual([1, 3]);
      expect(find(compileFtsQuery("zfm_mail").match!)).toEqual([]);
      expect(find(compileFtsQuery("tags_col:zfm_mail").match!)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("builds bounded rare-term OR backoff keeping quoted, negated, and tags required", () => {
    const shortParsed = parseQuery("flight delay");
    expect(buildRareTermBackoff(shortParsed, () => 10)).toBeNull();

    const parsed = parseQuery('"exact phrase" alpha beta gamma delta epsilon -noise');
    const freqs: Record<string, number> = { alpha: 500, beta: 2, gamma: 50, delta: 5, epsilon: 12 };
    const backoff = buildRareTermBackoff(parsed, (word) => freqs[word] ?? 100, { tagsFilter: "zfm_mail" });
    expect(backoff).not.toBeNull();
    expect(backoff!.totalTerms).toBe(6);
    expect(backoff!.keptTerms).toEqual(["beta", "delta", "epsilon", "gamma"]);
    expect(backoff!.match).toBe(
      '((tags_col : zfm_mail) AND ({title_col meta_col body_col} : ("exact phrase" AND ("beta" OR "delta" OR "epsilon" OR "gamma")))) NOT ({title_col meta_col body_col} : ("noise"))',
    );
    expect(backoffDiscount(3, 6)).toBeCloseTo(0.65, 6);
    expect(backoffDiscount(6, 6)).toBeCloseTo(0.8, 6);

    const db = new Database(":memory:");
    try {
      db.exec(SKELETONS_SCHEMA);
      const store = openSkeletons(db);
      store.increment(["pharmacy"]);
      store.increment(["receipt", "lantern", "schedule"]);
      store.increment(["lantern", "schedule"]);
      store.increment(["schedule"]);
      const withStopwords = parseQuery("the have about lantern pharmacy receipt schedule");
      const stopBackoff = buildRareTermBackoff(withStopwords, (word) => store.docFreq(word));
      expect(stopBackoff).not.toBeNull();
      expect(stopBackoff!.keptTerms).toEqual(["pharmacy", "receipt", "lantern", "schedule"]);
    } finally {
      db.close();
    }
  });

  it("strips negated clauses, OR, and quotes in stripForEmbedding", () => {
    expect(stripForEmbedding('flight "window seat" -cancelled -"red eye" OR hotel')).toBe("flight window seat hotel");
    expect(stripForEmbedding('-spam -"junk mail"')).toBe("");
    expect(stripForEmbedding("uber OR ola receipt")).toBe("uber ola receipt");
  });
});

describe("skeletons schema, assertWalk verification, and doc_freq pruning", () => {
  it("computes consonant skeletons, verifies assertWalk/assertPoint, and deletes rows at doc_freq <= 0", () => {
    expect(skeletonOf("restaurant")).toBe("rstrnt");
    expect(skeletonOf("restuarant")).toBe("rstrnt");
    expect(skeletonOf("accommodate")).toBe("cmdt");
    expect(skeletonOf("café")).toBe("cf");

    const db = new Database(":memory:");
    try {
      db.exec(SKELETONS_SCHEMA);
      assertWalk(db, SKELETON_LOOKUP_SQL);
      assertPoint(db, SKELETON_FREQ_SQL);

      const store = openSkeletons(db);
      store.increment(["restaurant", "restaurant", "restuarant", "booking"]);
      store.increment(["restaurant", "restoration"]);
      store.increment(["restaurant"]);

      expect(store.docFreq("restaurant")).toBe(3);
      expect(store.docFreq("restuarant")).toBe(1);

      const work = new Work(100);
      const candidates = store.lookup("restuarant", { work });
      expect(candidates).toEqual([{ word: "restaurant", doc_freq: 3 }]);
      expect(store.docFreq("restaurant", work)).toBe(3);
      expect(work.spent).toBeGreaterThan(0);

      store.decrement(["restuarant"]);
      expect(store.docFreq("restuarant")).toBe(0);
      const remaining = db.prepare("SELECT word, doc_freq FROM skeletons ORDER BY word").all();
      expect(remaining).toEqual([
        { word: "booking", doc_freq: 1 },
        { word: "restaurant", doc_freq: 3 },
        { word: "restoration", doc_freq: 1 },
      ]);

      store.decrement(["restaurant"]);
      expect(store.docFreq("restaurant")).toBe(2);
      store.decrement(["restaurant"]);
      store.decrement(["restaurant"]);
      expect(store.docFreq("restaurant")).toBe(0);
      const row = db.prepare("SELECT * FROM skeletons WHERE word = ?").get("restaurant");
      expect(row).toBeUndefined();
    } finally {
      db.close();
    }
  });
});

describe("shared query post-filter matching", () => {
  it("matches positive terms, OR groups, quoted phrases, fused codes/units, prefixes, variants, and negated exclusions", () => {
    const text = "Booking confirmation for Café flight 6E-402 departing at 10 am with airport pickup included";
    const folded = foldText(text);
    const words = tokenizeWords(text);

    const parsedPositive = parseQuery('uber OR "airport pickup" cafe 6E402 10am conf -cancelled');
    expect(matchesParsedQuery(text, parsedPositive)).toBe(true);
    expect(matchesParsedQuery(`${text} cancelled`, parsedPositive)).toBe(false);

    const negPrefixSafe = parseQuery("confirmation -cat");
    expect(matchesParsedQuery("Catering confirmation received", negPrefixSafe)).toBe(true);
    expect(matchesParsedQuery("Cat confirmation received", negPrefixSafe)).toBe(false);

    const quotedExact = parseQuery('"conf"');
    expect(matchesParsedQuery(text, quotedExact)).toBe(false);
    expect(matchesParsedQuery(text, parseQuery('"airport pickup"'))).toBe(true);
    expect(matchesParsedQuery("pickup at the airport", parseQuery('"airport pickup"'))).toBe(false);

    const variantsMap = new Map<string, readonly string[]>([["flight", ["airfare", "boarding pass"]]]);
    const flightTerm = parseQuery("flight").terms[0]!;
    expect(matchesTermInText(folded, words, flightTerm)).toBe(true);
    expect(matchesTermInText("boarding pass ready", ["boarding", "pass", "ready"], flightTerm, variantsMap)).toBe(true);
    expect(matchesParsedQuery("Your airfare receipt", parseQuery("flight"), variantsMap)).toBe(true);
    expect(matchesParsedQuery("Your airfare receipt", parseQuery('"flight"'), variantsMap)).toBe(false);
    expect(matchesParsedQuery("Your airfare receipt", parseQuery("flight"), { flight: ["airfare"] })).toBe(true);

    const unitParsed = parseQuery("10am");
    expect(matchesParsedQuery("Leaves 10 am sharp", unitParsed)).toBe(true);
    expect(matchesParsedQuery("Leaves 10 then am later", unitParsed)).toBe(false);

    const negPhrase = parseQuery('flight -"red eye"');
    expect(matchesParsedQuery("Morning flight", negPhrase)).toBe(true);
    expect(matchesParsedQuery("Red eye flight", negPhrase)).toBe(false);
  });
});
