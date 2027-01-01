---
"@strutvane/translations": patch
---

Two fixes from the hospital stress test.

- `node strut translations:table`, `:import`, `:export` and `:missing` now exist (#13). `node strut` finds a package's commands through package.json `strutvane.commands` before the app boots, and this package declared none, so all four answered "Unknown command" (and the boot warning's `translations:table` hint led nowhere). The new `dist/cli.mjs` module exposes the provider's commands, each booting the app and running the command the provider registered; a missing provider is a configuration error (exit 3).
- A language listed in `config/translations.ts` without a code catalog is now negotiated (#14). The framework picks the request locale only among its catalogs' locales, so with `locales: ['en', 'hi']` and no `lang/hi/`, `Accept-Language: hi` got English, Hindi overrides included. The provider now registers an empty catalog per listed locale: `hi` becomes the request locale, and the bundle default and `translations().t()` serve its overrides. Lookups are otherwise unchanged (an empty catalog defines no key). Replies the framework and other packages render still come from code catalogs until the framework has an override layer (strutvane-framework#99); the README says so.

README: the status line no longer says "not on npm yet".
