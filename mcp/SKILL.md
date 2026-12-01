---
name: lifestream-retrieval
description: How to resolve entities, search, count, and read a person's Lifestream record accurately and efficiently using resolve, search, count, and read.
---

## Retrieval Method
1. **Pick the right primitive:**
   - Specific people, groups, or saved places (`Home`, `Office`) → `resolve` (batch all names in `queries` in ONE call; skip `resolve` for plain topics, merchants, albums, apps, or cities/countries—pass cities/countries directly to `place`).
   - Finding events, messages, documents, or things seen on screen → `search` (try 2–3 synonyms with `OR`; check both primary records and `[screen]` hits).
   - Any count, sum, average, min/max, streak, or frequency → `count` over a catalog `collection` (never count `search` hits).
   - Inspecting evidence, surrounding conversation, or a time span → `read`.
2. **Verify before claiming:**
   - Snippets and `summary` lines are pointers. Even when `search` marks a short message `(full)`, **call `read` on conversational threads (`messages`, `ai`, `callaudio`) whenever replies or later messages could qualify, reverse, or answer the line**; `(full)` skips `read` only for self-contained standalone records (`mail`, `notes`, `calendar`, `payments`).
   - Distinguish **done/said** (messages, payments, stays, calls) from **planned/seen** (calendar invites, `[screen · seen]` browser windows, AI claims). Cross-check `stays` and `payments` when asked whether a plan actually happened.
3. **Recent & "did it sync?" questions:**
   - Call `read({ last: "2h" })` (or `"24h"`). Use `freshness` to distinguish *"nothing happened"* (synced recently) from *"not synced since HH:MM"* (unknown after that time).
4. **Follow pagination when completeness matters:**
   - Whole-day/week narratives, multi-photo sets, and *"how did X end up?"* must follow `next_cursor` (or `prev_cursor` for origin) until `none`, or state exact coverage.
5. **Citations:**
   - Cite factual claims inline immediately with their exact handle (`[i12]` or `[i12, w5]`), never ranges (`[i10-i14]`) and never invented IDs.
