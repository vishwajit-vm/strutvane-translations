# @strutvane/translations

Database-backed UI strings and translatable model content for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps, in the spirit of `spatie/laravel-translation-loader` and `spatie/laravel-translatable`.

> **Status: 0.1 in development** (not on npm yet). Design: hub [RFC-0039](https://github.com/vishwajit-vm/strutvane/blob/main/docs/rfcs/0039-translations.md) (draft).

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

List your languages in `config/translations.ts`, and grant `translations.view` / `translations.update` in your app's permission provider (nobody may edit strings until it says so).

## UI strings

```ts
import { translations } from '@strutvane/translations'

await translations().t('invoices.created', { number: 'F-12' }, { locale: 'fr' })
await translations().set('fr', 'invoices.created', 'Facture {number} créée.')
await translations().missing('pt-BR')
```

A lookup in `pt-BR` reads, in order: the team's and the app's `pt-BR` override, then `pt`, then the code catalogs if they translate the key, then the fallback-locale overrides, then the code. A more specific locale always wins, so an English override never hides a Portuguese translation in code.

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

The model's own column holds the source language; the side table never stores it. Register your model classes in a provider's `boot()` (`translations().register(Post)`): records then load through your class, so its global scopes apply, and the HTTP model routes serve only registered tables.

## HTTP API (under `/api/_translations`)

| Route | Needs |
|---|---|
| `GET /bundle?locale=` | nothing while `bundle.public` (default), else a signed-in user |
| `GET /strings`, `/strings/{locale~key}`, `/missing`, `/export` | `translations.view` |
| `PUT`/`DELETE /strings/{locale~key}`, `POST /import` | `translations.update` |
| `GET /models/{table}/{id}` | `view` on the record (its model's policy); only tables whose class you registered with `translations().register(Post)` |
| `PUT`/`DELETE /models/{table}/{id}/{locale}` | `view` and `update` on the record |

The scope comes from the request: a team request reads and writes that team's overrides, a platform request the app's.

## Development

```bash
npm ci
npm run ci   # Biome → tsc → Vitest with coverage → tsdown (SQLite and PGlite in process, no Docker)
```

MIT licensed. See [TRADEMARKS.md](TRADEMARKS.md) for the name and logo.
