# CLAUDE.md: Strutvane Translations (`@strutvane/translations`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Database-backed UI strings and translatable model content for Strutvane apps (spatie/laravel-translation-loader + spatie/laravel-translatable): per-locale overrides of catalog strings, app-wide and per tenant, merged over the RFC-0003 code catalogs; per-model side tables (`post_translations`) for translated fields; a locale bundle endpoint with `ETag`; flat-JSON import/export; a missing-key report; two read-only admin screens. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.5.0`; dev pinned to 0.5.8) through its public subpaths, never on another add-on. Design: hub RFC-0039 (`docs/rfcs/0039-translations.md`), accepted in hub#97 (decision #169); §17 lists the amendments this branch adopted.

## Status

- 0.1 in development on `feat/translations-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were written by tooling `origin/main`'s `sync.mjs` through a temporary manifest entry (see NEXT.md).

## Gotchas

- Overrides reach `translations().t()` and the bundle only: the framework's `MessagesToken` has no override layer (RFC §11 gap 1, framework#99).
- The provider registers an empty catalog per listed locale (`negotiableLocales`) so the framework negotiates it (#14): a database-only language is a request locale. Never put keys in those catalogs.
- `src/cli.ts` is the `strutvane.commands` module (`dist/cli.mjs`): `node strut` finds commands there, not from providers (#13); `test/cli.test.ts` checks every documented command resolves.
- The key list comes from `Messages.missingKeys('und')` (no key-listing API, gap 5).
- Two override tables: `translation_overrides` (global) and `tenant_translation_overrides` (tenant, only with tenancy). Scope comes from the request, never the body.
- Model translations never store the fallback (source) locale: the column holds it.
- Every value is validated in `src/validate.ts`; nothing writes the tables except this package (`{ internal: true }`).
- Model routes are served only with the framework's `ModelCatalogToken` (0.6+, read by name in `src/records.ts`) and authorize with the catalog's policy only; on 0.5.8 they answer 404. `register()` is deprecated. Every hidden case answers the same 404 (`test/followups.test.ts` asserts byte-identical answers).
- Keys the framework renders (`errors.*`, validation issue codes) are not overridable; the bundle serves them from code.
- `fallbackLocale` must equal the framework's message fallback locale; a catalog defining `und` stops the boot.
- `503 translations_unavailable` only for database or driver failures (`isDatabaseFailure` in `src/errors.ts`) and a tenant while tenancy reads as off; everything else is the framework's 500.
- MySQL/MariaDB are unsupported in 0.1 (README § Databases).

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite run in process; migrations replay through the framework's real sandbox.

## Boundaries (non-negotiable)

- Connections used: container tokens (`MessagesToken`, `PermissionProviderToken`, `ScreenRegistryToken`, `CacheManagerToken`, `DatabaseConnectionToken`, `LoggerToken`, `ClockToken`, `ModelCatalogToken` when bound; its own `TranslationServiceToken`), HTTP routes (`app.addRoutes`), the manifest's screens, console commands, the installer.
