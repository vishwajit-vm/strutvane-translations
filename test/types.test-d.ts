/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import { TranslationsError, type TranslationsErrorCode } from '../src/errors.ts'
import { type TranslatableQuery, type TranslationMatch, whereTranslation } from '../src/query.ts'
import type { TranslationService } from '../src/service.ts'
import type { TranslationsSettings } from '../src/settings.ts'
import type { ScopeName } from '../src/strings.ts'

declare const query: TranslatableQuery<{ readonly marker: 'posts' }>
declare const service: TranslationService

describe('public types', () => {
  it('codes are a closed union', () => {
    // @ts-expect-error: not an error code
    const bad = new TranslationsError('translations_whatever')
    expectTypeOf(bad.code).toEqualTypeOf<TranslationsErrorCode>()
  })

  it('whereTranslation keeps the caller’s builder type and takes a value or a prefix', () => {
    expectTypeOf(whereTranslation(query, 'title', 'x', { locale: 'fr' })).toEqualTypeOf<{
      readonly marker: 'posts'
    }>()
    const prefix: TranslationMatch = { startsWith: 'Bon' }
    expectTypeOf(prefix).not.toBeAny()
    // @ts-expect-error: a match is a string or { startsWith }
    const wrong: TranslationMatch = { contains: 'x' }
    expectTypeOf(wrong).not.toBeAny()
    // @ts-expect-error: the locale is required
    whereTranslation(query, 'title', 'x', {})
    // @ts-expect-error: the first argument must be a query with whereHas
    whereTranslation({}, 'title', 'x', { locale: 'fr' })
  })

  it('scopes and settings are read-only and closed', () => {
    expectTypeOf<ScopeName>().toEqualTypeOf<'app' | 'tenant'>()
    // @ts-expect-error: not a scope
    void service.set('fr', 'k', 'v', { scope: 'global' })
    // @ts-expect-error: values are strings
    void service.set('fr', 'k', 3)
    // @ts-expect-error: field values are strings or null
    void service.setTranslations({ table: 'posts', id: 1 }, 'fr', { title: 3 })
    // @ts-expect-error: settings are read-only
    const mutate = (s: TranslationsSettings) => (s.locales = [])
    expectTypeOf(mutate).not.toBeAny()
    expectTypeOf(service.t('k')).toEqualTypeOf<Promise<string>>()
  })
})
