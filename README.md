# @strutvane/translations

Database-backed UI strings and translatable model content for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps: translate your interface text from the database, and store each model field in several languages.

> **Status: 0.1 on npm** (`npm install @strutvane/translations`). Design: hub [RFC-0039](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0039-translations.md) (accepted). Needs `@strutvane/framework` 0.5 or 0.6; PostgreSQL or SQLite (MySQL and MariaDB are [not supported in 0.1](#databases)).

- **UI string overrides** per locale, app-wide and per team, merged over the code catalogs (RFC-0003), cached, with a missing-key report and flat-JSON import/export.
- **Translated model fields** in one side table per model (`post_translations`), with a fallback chain (`pt-BR` → `pt` → the column), batch loading, filtering and sorting by the translation.
- **A locale bundle** for the browser (`GET /api/_translations/bundle`) with a strong `ETag` and `304`s.
- **Two read-only admin screens** (strings and missing keys) through `@strutvane/ui`.

## Install

```bash
npm install @strutvane/translations
node strut install:translations   # config/translations.ts, the override migration, the provider
node strut migrate
```

List your languages in `config/translations.ts`, and grant `translations.view` / `translations.update` in your app's permission provider (nobody may edit strings until it says so). `fallbackLocale` must be the framework's message fallback locale (the boot says so if not).

With `@strutvane/auth` installed, the installer adds `translations` to `wildcardExclude` in `config/auth.ts`, so a role's `*` never grants string editing (an app-wide override changes text for every team): grant the two permissions by name. It refuses to run, changing nothing, when the app already declares one of its tables, or when `config/tenancy.ts` computes `enabled` (answer with `--tenancy` or `--no-tenancy`).

## UI strings

```ts
import { translations } from '@strutvane/translations'

await translations().t('invoices.created', { number: 'F-12' }, { locale: 'fr' })
await translations().set('fr', 'invoices.created', 'Facture {number} créée.')
await translations().missing('pt-BR')
```

A lookup in `pt-BR` reads, in order: the team's and the app's `pt-BR` override, then `pt`, then the code catalogs if they translate the key, then the fallback-locale overrides, then the code. A more specific locale always wins, so an English override never hides a Portuguese translation in code.

**A language needs no code catalog.** Every language listed in `locales` joins the framework's `Accept-Language` negotiation (the provider registers an empty catalog for each), so with `locales: ['en', 'hi']` and no `lang/hi/`, a request with `Accept-Language: hi` has the request locale `hi`, and the bundle's default and `translations().t()` serve the Hindi overrides. What the framework and other packages render on the server (a `Problem`, a package's own reply text) still comes from the code catalogs and falls back to `fallbackLocale`: the framework has no override layer yet (strutvane-framework#99). To translate those replies, add `lang/hi/*.ts`.

Only keys the code catalogs define can be overridden (`unknown_message` otherwise). Keys the framework itself puts into responses (validation issue codes such as `required`, and `errors.*`) are not overridable in 0.1, so they read the same in the bundle and in every server `Problem`: reword them in `lang/<locale>/*.ts`.

Every value is validated before it is stored: the framework's message syntax, the same placeholders as the source string, no control or bidi characters, and no HTML unless the key is listed under `html` (then only `<b> <strong> <i> <em> <code> <br>`, without attributes). **Translated text is data, not markup**: render it escaped (`escapeHtml`, re-exported here, or your UI framework's text binding).

Import and export flat JSON (`{ "locale": "fr", "messages": { "some.key": "Texte" } }`):

```bash
node strut translations:import lang/fr.json [--tenant=<id>] [--replace] [--dry-run]
node strut translations:export --locale=fr [--effective] [--out=lang/fr.json]
node strut translations:missing --locale=pt-BR
```

## Model content

```ts
// config/translations.ts
models: { posts: { fields: ['title', 'body'] } }
```

```bash
node strut translations:table posts && node strut migrate
```

```ts
import { sortByTranslation, translations, whereTranslation } from '@strutvane/translations'

await translations().setTranslations(post, 'fr', { title: 'Bonjour' })
const view = await translations().translate(post, { locale: 'fr-CA' }) // title: 'Bonjour'
const rows = await translations().withTranslations(posts, { locale: 'fr' })
sortByTranslation(rows, 'title', { locale: 'fr' })

// With translations() { return this.hasMany(PostTranslation, 'post_id') } on the Post model:
await whereTranslation(Post.query(), 'title', { startsWith: 'Bon' }, { locale: 'fr' }).get()
```

The model's own column holds the source language; the side table never stores it. A listed field the model marks `hidden` stops the boot: a hidden column is never served as translatable. In a tenancy app every side table is per team, a shared (global) table's too: each team translates `countries` for itself, and no team's text reaches another.

How a `{ table, id }` reference is loaded:

- **Framework with the model catalog (0.6+):** through the framework's class for the table, so its global scopes apply. A `models.<table>.model` the catalog disagrees with stops the boot.
- **Framework 0.5.8:** register the class in a provider's `boot()` with `translations().register(Post)` (deprecated: ignored, with a warning, once the catalog is bound), or set `models.<table>.plainRows: true` to read plain rows without your class's scopes (a plain-row record read by reference then shows only its `id` and the listed fields; pass your own instance for the whole record). `sortByTranslation` is `@experimental` (sorted in memory, at most 1,000 records).

## HTTP API (under `/api/_translations`)

| Route | Needs |
|---|---|
| `GET /bundle?locale=` | nothing while `bundle.public` (default), else a signed-in user |
| `GET /strings`, `/strings/{locale~key}`, `/missing`, `/export` | `translations.view` |
| `PUT`/`DELETE /strings/{locale~key}`, `POST /import` | `translations.update` |
| `GET /models/{table}/{id}` | `view` on the record under the policy the framework's model catalog names for the table (framework 0.6+) |
| `PUT`/`DELETE /models/{table}/{id}/{locale}` | `view` and `update` on the record |

The scope comes from the request: a team request reads and writes that team's overrides, a platform request the app's. A request with a tenant while tenancy reads as off is refused (`503`), never served the app's overrides.

**Model routes** are served only when the framework's model catalog is bound (0.6+); on 0.5.8 they answer `404` and the boot logs one warning (app code still works through the service). Only a literal `true` from the policy allows. An unlisted or admin-only table, a malformed id, and a missing, trashed, foreign or hidden record all answer the same `404`. When your permission provider implements `filterableFields`, or the policy `readableFields`, the routes serve and accept only those fields. Field rules are asked under the framework's resource name (`post` for `posts`), the one its CRUD API uses, so one rule covers both.

**Per-locale grants.** Each check passes `{ locale, scope }` as the permission context (an import names the locale in its body), so a provider can let a translator edit French only. That needs a permission provider that reads `context`: `@strutvane/auth`'s does not yet, so with auth the grant covers every locale.

`503 translations_unavailable` means a database failure or a missing table (run `node strut migrate`); every other error is the framework's `500`. Each `set`, `forget` and `import` logs one info line (scope, tenant, actor, locale, and the key or the number written; never the text). With a per-process cache store (memory, file) the boot warns that other servers may show old text for up to `cacheTtl` seconds.

## UI strings in the browser (`@strutvane/ui`)

The bundle's default locale is the framework's negotiated request locale when you list it (every listed locale is negotiated, see "A language needs no code catalog"), else the best `Accept-Language` match among `locales` (the framework may pick a code catalog's locale you don't list, such as `pt` for `pt-BR`). ui's own `ui.*` strings are not in the server's catalogs; to make them overridable, register them as a source in a provider's `boot()` (app code only, never an add-on):

```ts
import { defineMessages } from '@strutvane/framework/core'
import { translations } from '@strutvane/translations'
import { defaultMessages } from '@strutvane/ui/core'

const uiKeys = Object.fromEntries(Object.entries(defaultMessages).filter(([key]) => key.startsWith('ui.')))
translations().registerSource([defineMessages('en', uiKeys)])
```

Only `ui.*`: ui's other keys are the framework's validation codes, which are not overridable. ui never calls this package; the app loads the bundle and hands it to ui's registry:

```ts
import { mergeRegistry } from '@strutvane/ui/core'
import { defaultRegistry } from '@strutvane/ui/react'

const { messages } = await (await fetch('/api/_translations/bundle', { credentials: 'same-origin' })).json()
const registry = mergeRegistry(defaultRegistry, { messages })
```

ui renders the subset of message syntax it supports.

## Databases

PostgreSQL (with row-level security for team overrides) and SQLite are tested. **MySQL and MariaDB are not supported in 0.1**: their default collations compare `key`, `locale` and `field` case- and accent-insensitively, so two keys that differ only in case could collide in a unique index or read each other's text. Support comes with a CI run on MySQL 8.4 and binary collation on those columns.

## Development

```bash
npm ci
npm run ci   # Biome → tsc → Vitest with coverage → tsdown (SQLite and PGlite in process, no Docker)
```

MIT licensed. See [TRADEMARKS.md](TRADEMARKS.md) for the name and logo.

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
