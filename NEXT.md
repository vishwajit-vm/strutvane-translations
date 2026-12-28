# NEXT.md: `feat/translations-0.1`

## Done
- Scaffold: synced library files from strutvane-tooling `origin/main` (17e5c34) via `sync.mjs --repo translations` with a temporary, uncommitted manifest entry (this repo is not a manifest target yet); package.json; minor changeset.
- RFC-0039 drafted: hub branch `rfc/translations`, draft PR vishwajit-vm/strutvane#97.
- Implementation of RFC-0039 0.1: settings, validation, override store + cache, source catalog + resolution order, strings service (t, bundle, set, forget, list, detail, missing, import, export), model content (side tables, fallback, batches), `whereTranslation` / `sortByTranslation`, HTTP API, two screens, four commands, installer, provider.
- Tests: units, fuzz (fast-check), service, models, http (attack-style), rls (PGlite runtime role), provider + commands, installer, type-level. SQLite and PGlite.

## Gate (coordinator re-run pending)
- 2026-12-29, head 7156afa, lane c: `npm ci` then `npm run ci` 3x in a row green, 165 tests each; coverage 97.39 / 93.85 / 99.7 / 98.17 (statements / branches / functions / lines) *(agent-reported)*.
- Security review done; every finding fixed with a regression test.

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
