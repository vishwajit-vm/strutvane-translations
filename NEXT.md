# NEXT.md: `feat/translations-0.1`

## Done
- Scaffold: synced library files from strutvane-tooling `origin/main` (17e5c34) via `sync.mjs --repo translations` with a temporary, uncommitted manifest entry (this repo is not a manifest target yet); package.json; minor changeset.
- RFC-0039 drafted: hub branch `rfc/translations`, draft PR vishwajit-vm/strutvane#97.
- Implementation of RFC-0039 0.1: settings, validation, override store + cache, source catalog + resolution order, strings service (t, bundle, set, forget, list, detail, missing, import, export), model content (side tables, fallback, batches), `whereTranslation` / `sortByTranslation`, HTTP API, two screens, four commands, installer, provider.
- Tests: units, fuzz (fast-check), service, models, http (attack-style), rls (PGlite runtime role), provider + commands, installer, type-level. SQLite and PGlite.

## Gate (coordinator re-run pending)
- 2026-12-29, head 7156afa, lane c: `npm ci` then `npm run ci` 3x in a row green, 165 tests each; coverage 97.39 / 93.85 / 99.7 / 98.17 (statements / branches / functions / lines) *(agent-reported)*.
- Security review done; every finding fixed with a regression test.

## RFC-0039 §17 follow-ups (in progress, 2026-12-29)
- Done in code (wip commit): 1 model routes only with ModelCatalogToken (`src/records.ts`, PolicyRegistry lookup removed, `register()` deprecated, `plainRows`, model-name mismatch → `translations_invalid_config` at boot or first use); 2 hidden fields refused + `filterableFields` on model reads/writes/deletes; 3 framework-rendered keys (`errors.*`, `validation.*`) not overridable, bundle serves them from code; 4 boot time as `updatedAt`; 5 installer: table-clash refusal, computed-tenancy refusal, auth `wildcardExclude`; `translations:table` refuses an existing side table and non-text fields; 6 tenancy read like the runtime, tenant while tenancy off → 503; 7 fallbackLocale = framework's, `und` refused; 8 503 only for database failures, issue messages in the catalog; 9 info log per write + per-process cache warning; 10 bundle locale from the framework's negotiated locale; 11 `sortByTranslation` `@experimental`.
- Half-done: new tests for items 1–10 (`test/followups.test.ts`), README (items 12 MySQL note, 13), changeset, CLAUDE.md, security review, gate 3×.
- How to verify: `npm ci && npm run ci`.

## Next
- Package PR held until RFC-0039 (hub#97) is accepted; GitHub CI on the PR.

## How to verify
- `npm ci && npm run ci` (no Docker needed).

## Framework gaps (RFC-0039 §11; designed around, not copied)
1. `MessagesToken` has no override layer: overrides reach `translations().t()` and the bundle, not `Messages.format()`.
2. Request locale negotiation uses `Messages.locales()`, not the enabled locales.
3. Screens are read-only (no actions in `table-timeline`).
4. No CRUD serialiser hook to inline translations into generated resources.
5. `Messages` can't list keys or read one locale layer (keys come from `missingKeys('und')`; the key list is the Messages fallback locale's, so `fallbackLocale` should equal it).
6. No `orderBy` over a related row (sorting is in memory, ≤ 1000 rows).
7. `table-timeline` requires a time field (`updatedAt: null` for untouched keys).
8. RFC-0029 items: untyped `Model` bridge (`src/orm.ts`), no package model registry.
9. `isInternalTable` / naming helpers are internal (copied list in `src/names.ts`).
10. No exported safe JSON parser for files: the import command uses `JSON.parse` with a reviver refusing prototype keys.

## Follow-ups outside this repo
- Add `translations` to strutvane-tooling `manifest.json` targets.
