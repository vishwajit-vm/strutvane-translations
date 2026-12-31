# @strutvane/translations

## 0.1.1

### Patch Changes

- f373191: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.0

### Minor Changes

- ff8d080: First release of `@strutvane/translations`, database-backed UI strings and translatable model content for `@strutvane/framework` 0.5, in the spirit of spatie/laravel-translation-loader and spatie/laravel-translatable. Operators override catalog strings per locale for the whole app, and teams for themselves, without a deploy: overrides sit over the code catalogs in a documented order, are cached in the app's cache store and forgotten on write, and are validated before they are stored (ICU syntax, placeholders equal to the source string, no HTML unless a key is allow-listed, no invisible or bidi control characters). Flat JSON import and export (all-or-nothing, with a dry run), a missing-key report and a locale bundle for the browser with an `ETag` come with it. Model fields are translated in one side table per model (`node strut translations:table posts`), with a fallback chain to the column's source value, `translate` / `withTranslations` for reads and `whereTranslation` for queries. A JSON API under `/api/_translations` is deny-by-default (permissions for strings, the record's own policy for content) and tenant-scoped (row-level security on PostgreSQL), and two read-only admin screens appear in `@strutvane/ui` through the manifest. `node strut install:translations` writes the config, the migration and the provider. Model routes are served only with the framework's model catalog (0.6+) and answer one identical `404` for every record a caller may not see; keys the framework renders are not overridable; PostgreSQL and SQLite are supported, MySQL and MariaDB not yet.
