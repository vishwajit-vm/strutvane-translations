# @strutvane/translations

## 0.1.3

### Patch Changes

- cf861db: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.2

### Patch Changes

- 4790b7e: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.
- ff9a9ba: Two fixes from the hospital stress test.
  
  - `node strut translations:table`, `:import`, `:export` and `:missing` now exist (#13). `node strut` finds a package's commands through package.json `strutvane.commands` before the app boots, and this package declared none, so all four answered "Unknown command" (and the boot warning's `translations:table` hint led nowhere). The new `dist/cli.mjs` module exposes the provider's commands, each booting the app and running the command the provider registered; a missing provider is a configuration error (exit 3).
  - A language listed in `config/translations.ts` without a code catalog is now negotiated (#14). The framework picks the request locale only among its catalogs' locales, so with `locales: ['en', 'hi']` and no `lang/hi/`, `Accept-Language: hi` got English, Hindi overrides included. The provider now registers an empty catalog per listed locale: `hi` becomes the request locale, and the bundle default and `translations().t()` serve its overrides. Lookups are otherwise unchanged (an empty catalog defines no key). Replies the framework and other packages render still come from code catalogs until the framework has an override layer (strutvane-framework#99); the README says so.
  
  README: the status line no longer says "not on npm yet".

## 0.1.1

### Patch Changes

- f373191: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.0

### Minor Changes

- ff8d080: First release of `@strutvane/translations`, database-backed UI strings and translatable model content for `@strutvane/framework` 0.5, in the spirit of spatie/laravel-translation-loader and spatie/laravel-translatable. Operators override catalog strings per locale for the whole app, and teams for themselves, without a deploy: overrides sit over the code catalogs in a documented order, are cached in the app's cache store and forgotten on write, and are validated before they are stored (ICU syntax, placeholders equal to the source string, no HTML unless a key is allow-listed, no invisible or bidi control characters). Flat JSON import and export (all-or-nothing, with a dry run), a missing-key report and a locale bundle for the browser with an `ETag` come with it. Model fields are translated in one side table per model (`node strut translations:table posts`), with a fallback chain to the column's source value, `translate` / `withTranslations` for reads and `whereTranslation` for queries. A JSON API under `/api/_translations` is deny-by-default (permissions for strings, the record's own policy for content) and tenant-scoped (row-level security on PostgreSQL), and two read-only admin screens appear in `@strutvane/ui` through the manifest. `node strut install:translations` writes the config, the migration and the provider. Model routes are served only with the framework's model catalog (0.6+) and answer one identical `404` for every record a caller may not see; keys the framework renders are not overridable; PostgreSQL and SQLite are supported, MySQL and MariaDB not yet.
