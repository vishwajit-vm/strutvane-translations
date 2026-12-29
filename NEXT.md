# NEXT.md: `feat/translations-0.1`

## Done
- Scaffold: synced library files from strutvane-tooling `origin/main` (17e5c34) via `sync.mjs --repo translations` with a temporary, uncommitted manifest entry (this repo is not a manifest target yet); package.json; minor changeset.
- RFC-0039 drafted: hub branch `rfc/translations`, draft PR vishwajit-vm/strutvane#97.
- Implementation of RFC-0039 0.1: settings, validation, override store + cache, source catalog + resolution order, strings service (t, bundle, set, forget, list, detail, missing, import, export), model content (side tables, fallback, batches), `whereTranslation` / `sortByTranslation`, HTTP API, two screens, four commands, installer, provider.
- Tests: units, fuzz (fast-check), service, models, http (attack-style), rls (PGlite runtime role), provider + commands, installer, type-level. SQLite and PGlite.

## Gate (coordinator re-run pending)
- 2026-12-29, head 7156afa, lane c: `npm ci` then `npm run ci` 3x in a row green, 165 tests each; coverage 97.39 / 93.85 / 99.7 / 98.17 (statements / branches / functions / lines) *(agent-reported)*.
- 2026-12-29, head 2b24ee6: **3x gate NOT run.** The lane-c wrapper `capped-c.cmd` named in the brief was not in the coordinator's scratchpad, so the agent stopped rather than run an uncapped gate. Per-file runs of every suite were green on the way (agent-reported; not a gate). GitHub CI on the PR is the other evidence.

## RFC-0039 accepted (hub#97, decision #169): §17 follow-ups, done 2026-12-29
1. Model routes only with `ModelCatalogToken` (load + authorize with the catalog's class and policy only; PolicyRegistry lookup removed); 404 + one boot warning on 0.5.8; `register()` `@deprecated`; `plainRows`; a `models.<table>.model` the catalog disagrees with stops the boot.
2. Hidden fields refused at boot; `filterableFields` (asked under the framework's resource name, `post` for `posts`, confirmed against `ResourceCatalogToken`) and the policy's `readableFields` intersected on model reads, writes and deletes.
3. Framework-rendered keys (`errors.*`, validation codes) not overridable; the bundle serves them from code.
4. Boot time as `updatedAt` for untouched rows; manifest names a time field.
5. Installer: auth `wildcardExclude`, table-clash refusal, computed-tenancy refusal (a ternary or operator after the literal counts as computed); `translations:table` refuses an existing side table and non-text fields; in a tenancy app every side table is per tenant, a global parent's too.
6. Tenancy read like the runtime; a tenant while tenancy is off, or a tenant the database layer is not in, is refused (503), never the app scope.
7. `fallbackLocale` must equal the framework's; a catalog defining `und` stops the boot.
8. 503 only for database/driver failures (SQLSTATE by class prefix) and the tenancy cases; everything else the framework's 500; a catalog message per issue code.
9. One info log line per set/forget/import (never the value); per-process cache warning.
10. Bundle default locale from the framework's negotiated locale first.
11. `sortByTranslation` `@experimental`.
12. README: MySQL and MariaDB unsupported in 0.1 (collation reason).
13. README: `registerSource` example for `ui.*` keys, how an app hands the bundle to ui's registry, per-locale grants need a provider that forwards `context`.
- Tests: `test/followups.test.ts` (one block per item plus review regressions: byte-identical 404s on GET/PUT/DELETE for every hidden record, cross-team isolation of a global table's translations on PGlite under RLS, global side table refused, field rules by resource name, tenant mismatch on every route, plain-row views, catalog-lookup failures), `test/provider.test.ts`, `test/installer.test.ts`. The test app now has a global `countries` table.
- Docs: README, CLAUDE.md, changeset updated.

## Security review of the delta (7156afa..eb0263e), 2026-12-29
- security-reviewer: 1 high, 1 medium, 3 low, 4 info. Fixed with regression tests: the high, the medium, all lows, 2 info (4cb562a, e60bbc3). Documented only: 2 info and one accepted residual item (details in the private findings file).

## Next
- Coordinator: lane-c gate 3x at head 2b24ee6 (the wrapper was missing for the agent), then record numbers here and in the PR.
- GitHub CI on the PR (all 9 checks), then the lead's review; RFC-0039 is accepted, so the PR is no longer held for it.
- Do not merge before the gate; then set up the npm trusted publisher and `RELEASE_ENABLED` (the lead), then `changeset version`.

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
