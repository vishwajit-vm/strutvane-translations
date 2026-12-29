/**
 * The resolution order of a catalog string (RFC §4.1), as one pure function so every reader (the
 * service's `t()`, the bundle, the strings list) agrees.
 *
 * For a key in locale `L`, with fallback `F` and `S` = `[L, base(L)]` without `F`:
 *
 * 1. for each `l` in `S`: the tenant override in `l`, then the app override in `l`;
 * 2. the code catalogs, when they translate the key into `L` or `base(L)`;
 * 3. the tenant override in `F`, then the app override in `F`;
 * 4. the code catalogs (their own chain ends in `F`).
 *
 * A more specific locale wins over a less specific one; at the same level the database wins over
 * code and the team wins over the app. So an English override never hides a Portuguese
 * translation that exists in code.
 *
 * @module
 */
import { baseLanguage } from '@strutvane/framework/core'
import type { Dictionary } from './cache.ts'
import type { SourceCatalog } from './catalog.ts'

/** Overrides of one locale: the app's, and the current tenant's when there is one. */
export interface LocaleOverrides {
  readonly app: Dictionary
  readonly tenant: Dictionary | undefined
}

/** Where a resolved template came from. */
export type Origin = 'tenant' | 'app' | 'code' | 'none'

/**
 * The locales whose overrides a lookup in `locale` reads, most specific first (`S` then `F`).
 *
 * @example
 * lookupLocales('pt-BR', 'en') // ['pt-BR', 'pt', 'en']
 */
export function lookupLocales(locale: string, fallback: string): readonly string[] {
  return [...new Set([locale, baseLanguage(locale), fallback])]
}

/**
 * Resolve one key (see the module docs). `overrides(l)` returns the preloaded overrides of a
 * locale from {@link lookupLocales}.
 *
 * @example
 * resolveTemplate('nav.home', 'fr', catalog, (l) => loaded[l])
 */
export function resolveTemplate(
  key: string,
  locale: string,
  catalog: SourceCatalog,
  overrides: (locale: string) => LocaleOverrides | undefined,
): { readonly template: string | undefined; readonly origin: Origin } {
  const fallback = catalog.fallback
  const specific = [...new Set([locale, baseLanguage(locale)])].filter((l) => l !== fallback)
  for (const l of specific) {
    const hit = pick(key, overrides(l))
    if (hit !== undefined) return hit
  }
  if (specific.length > 0 && catalog.covers(key, locale))
    return { template: catalog.code(key, locale), origin: 'code' }
  const last = pick(key, overrides(fallback))
  if (last !== undefined) return last
  const code = catalog.code(key, locale)
  return code === undefined
    ? { template: undefined, origin: 'none' }
    : { template: code, origin: 'code' }
}

function pick(
  key: string,
  found: LocaleOverrides | undefined,
): { readonly template: string; readonly origin: Origin } | undefined {
  if (found === undefined) return undefined
  if (found.tenant !== undefined && Object.hasOwn(found.tenant, key)) {
    const value = found.tenant[key]
    if (value !== undefined) return { template: value, origin: 'tenant' }
  }
  if (Object.hasOwn(found.app, key)) {
    const value = found.app[key]
    if (value !== undefined) return { template: value, origin: 'app' }
  }
  return undefined
}
